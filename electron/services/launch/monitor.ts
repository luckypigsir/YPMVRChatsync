import { BrowserWindow } from "electron";
import { getCurrentLyric } from "../../../utils/format";
import { parseLrc, readLyricCache, type LyricLine } from "../ypm/lyrics";
import { YpmMcpClient, type NowPlayingTrack } from "../ypm/mcp";

export type { LyricLine } from "../ypm/lyrics";

// 配置
const ENABLE_LYRICS_TRANSLATION = true; // 开关翻译歌词
const MAX_RECONNECT_ATTEMPTS = 5;

export interface PlayStatus {
    playId: string | null;
    current: number | null;
    cacheProgress: number | null;
    lastUpdate: number | null;
    state: number | null; // 1=playing, 2=pause
    isPlaying: boolean;
    songInfo?: SongInfo;
}

export interface SongInfo {
    title: string;
    artist: string;
    duration: number;
    lyrics: LyricLine[];
}

/**
 * 通过 YesPlayMusic 3.x 的本地 MCP 服务读取播放状态。
 * （旧版基于 CDP + WebSocket 的实现已在 3.0 失效，此处整体替换）
 */
export class NeteasePlayMonitor {
    private client: YpmMcpClient;
    private songCache = new Map<string, SongInfo>();
    private abortController = new AbortController();
    private reconnectAttempts = 0;
    private isManualDisconnect = false;

    constructor(
        private win: BrowserWindow,
        port: number,
        token = ""
    ) {
        this.client = new YpmMcpClient(port, token);
    }

    /** 建立 MCP 会话并确认能读到播放状态 */
    async connect(): Promise<void> {
        await this.client.initialize();
        const nowPlaying = await this.client.getNowPlaying();
        console.log(
            `[Monitor] MCP 已连接，当前：${
                nowPlaying?.track ? `${nowPlaying.track.title} - ${nowPlaying.track.artist}` : "无播放内容"
            }`
        );
    }

    private buildPlayId(track: NowPlayingTrack, activeSource?: string): string {
        const id = track.id != null && String(track.id) !== "" ? String(track.id) : `${track.title}|${track.artist}`;
        return `${track.source || activeSource || "netease"}:${id}`;
    }

    async getPlayStatus(): Promise<PlayStatus> {
        const nowPlaying = await this.client.getNowPlaying();

        if (!nowPlaying?.track) {
            return { playId: null, current: null, cacheProgress: null, lastUpdate: null, state: null, isPlaying: false };
        }

        const track = nowPlaying.track;
        const playId = this.buildPlayId(track, nowPlaying.activeSource);
        const current = Number(nowPlaying.position);

        const status: PlayStatus = {
            playId,
            current: Number.isFinite(current) ? current : 0,
            cacheProgress: null,
            lastUpdate: Date.now(),
            state: nowPlaying.playing ? 1 : 2,
            isPlaying: !!nowPlaying.playing
        };

        const cachedInfo = this.songCache.get(playId);
        if (cachedInfo) status.songInfo = cachedInfo;

        return status;
    }

    /** 取翻译歌词：优先使用 YPM 的本地歌词缓存，其次走网易歌词接口 */
    private async fetchTranslation(source: string, id: string, cachedTlyric?: string): Promise<string> {
        if (cachedTlyric && cachedTlyric.trim()) return cachedTlyric;
        if (source !== "netease") return "";

        try {
            const res = await fetch(`https://music.163.com/api/song/lyric?id=${id}&lv=-1&tv=1`, {
                signal: AbortSignal.timeout(4000)
            });
            const data: any = await res.json();
            return String(data?.tlyric?.lyric || "");
        } catch (error) {
            console.warn("[Lyrics] 翻译歌词获取失败:", (error as Error).message);
            return "";
        }
    }

    /** 歌词来源优先级：MCP get_lyrics → YPM 本地缓存 → 解析失败则留空 */
    private async loadLyrics(track: NowPlayingTrack): Promise<LyricLine[]> {
        const id = track.id != null ? String(track.id) : "";
        const source = track.source || "netease";
        if (!id) return [];

        const cached = readLyricCache(id, source);
        let lines: LyricLine[] = [];
        let hasTranslation = false;

        try {
            const result = await this.client.getLyrics(id, source);
            if (result?.lines?.length) {
                lines = result.lines
                    .filter((line) => line && typeof line.text === "string" && line.text.trim())
                    .map((line) => ({
                        time: Number(line.startMs) > 0 ? Number(line.startMs) / 1000 : 0,
                        text: line.text.trim(),
                        translatedText:
                            ENABLE_LYRICS_TRANSLATION && line.translation ? String(line.translation).trim() : undefined
                    }))
                    .sort((a, b) => a.time - b.time);

                // MCP 的 lines 格式多数情况自带译文，有就不用再额外请求
                hasTranslation = lines.some((line) => !!line.translatedText);
            } else if (result?.lrc) {
                lines = parseLrc(result.lrc);
            } else if (result?.text) {
                lines = parseLrc(result.text);
            }
        } catch (error) {
            console.warn("[Lyrics] MCP 取词失败，回退到本地缓存:", (error as Error).message);
        }

        if (lines.length === 0 && cached?.lrc) {
            lines = parseLrc(cached.lrc);
        }

        if (ENABLE_LYRICS_TRANSLATION && lines.length > 0 && !hasTranslation) {
            const tlyric = await this.fetchTranslation(source, id, cached?.tlyric);
            if (tlyric) {
                const translatedMap = new Map(
                    parseLrc(tlyric).map((line) => [Math.round(line.time * 1000), line.text] as const)
                );
                for (const line of lines) {
                    const translated = translatedMap.get(Math.round(line.time * 1000));
                    if (translated) line.translatedText = translated;
                }
            }
        }

        return lines;
    }

    async fetchSongDetail(playId: string): Promise<SongInfo | null> {
        const nowPlaying = await this.client.getNowPlaying();
        if (!nowPlaying?.track?.title) return null;

        const track = nowPlaying.track;

        // 换歌竞态：拿到的不再是请求的那首，直接放弃（下一轮会重新取）
        const currentPlayId = this.buildPlayId(track, nowPlaying.activeSource);
        if (playId && currentPlayId !== playId) return null;

        const lyrics = await this.loadLyrics(track);
        const durationSeconds = Number(track.duration ?? nowPlaying.duration) || 0;

        const info: SongInfo = {
            title: track.title.trim(),
            artist: track.artist || "",
            duration: durationSeconds,
            lyrics
        };

        this.songCache.set(currentPlayId, info);
        if (playId && playId !== currentPlayId) this.songCache.set(playId, info);

        // 长时间挂机时避免缓存无上限增长
        if (this.songCache.size > 150) {
            const oldest = this.songCache.keys().next().value;
            if (oldest) this.songCache.delete(oldest);
        }

        console.log(`[Lyrics] ${info.title}：${lyrics.length} 行`);
        return info;
    }

    async startMonitoring(intervalMs = 500): Promise<void> {
        let lastPlayId: string | null = null;
        let lastLyric = "";

        const logSongInfo = (time: string, info: SongInfo, current: number) => {
            const pct = info.duration > 0 ? ((current / info.duration) * 100).toFixed(1) : "0.0";
            console.log(
                `[${time}] 🎵 ${info.title} - ${info.artist} | ${current.toFixed(2)}s / ${info.duration.toFixed(
                    2
                )}s (${pct}%)`
            );
        };

        const poll = async () => {
            if (this.abortController.signal.aborted) return;

            try {
                const status = await this.getPlayStatus();

                if (status.playId) {
                    const time = new Date().toLocaleTimeString();
                    let info = this.songCache.get(status.playId) ?? null;

                    if (status.playId !== lastPlayId) {
                        lastPlayId = status.playId;
                        lastLyric = "";
                        console.log(`[${time}] 检测到曲目切换：${status.playId}`);
                    }

                    if (!info) {
                        info = await this.fetchSongDetail(status.playId);
                        if (info) logSongInfo(time, info, status.current ?? 0);
                    }

                    if (info) {
                        status.songInfo = info;
                        const lyric = getCurrentLyric(info.lyrics, status.current ?? 0);
                        if (lyric && lyric.text !== lastLyric) {
                            lastLyric = lyric.text;
                            console.log(`[${time}] 🎤 ${lyric.text}`);
                            if (ENABLE_LYRICS_TRANSLATION && lyric.translatedText) {
                                console.log(`[${time}] 🌐 ${lyric.translatedText}`);
                            }
                        }
                    }
                } else {
                    lastPlayId = null;
                    lastLyric = "";
                }

                if (!this.win.isDestroyed()) {
                    this.win.webContents.send("ncm-play-state", status);
                }
            } catch (error) {
                const message = (error as Error).message || "";
                console.error("[Monitor] 轮询失败:", message);

                if (this.isManualDisconnect || this.abortController.signal.aborted) return;

                if (message.includes("无法连接") || message.includes("fetch failed")) {
                    void this.tryReconnect();
                }
            }
        };

        await poll();

        const pollLoop = async () => {
            while (!this.abortController.signal.aborted) {
                await new Promise<void>((resolve) => {
                    setTimeout(() => {
                        if (!this.abortController.signal.aborted) resolve();
                    }, intervalMs);
                });

                if (!this.abortController.signal.aborted) await poll();
            }
        };

        pollLoop().catch((error) => {
            if (error?.name !== "AbortError") console.error("[Monitor] 轮询循环异常:", error);
        });
    }

    private async tryReconnect(): Promise<void> {
        if (this.isManualDisconnect || this.abortController.signal.aborted) return;

        while (this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
            this.reconnectAttempts++;
            const delay = Math.min(1000 * 2 ** (this.reconnectAttempts - 1), 8000);
            console.log(
                `[Monitor] 尝试重连 (${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}, ${delay}ms 后)...`
            );

            await new Promise((resolve) => setTimeout(resolve, delay));

            try {
                this.client.reset();
                await this.connect();
                console.log("[Monitor] 重连成功");
                this.reconnectAttempts = 0;
                return;
            } catch (error) {
                console.error("[Monitor] 重连失败:", (error as Error).message);
            }
        }

        console.error("[Monitor] 达到最大重连次数，停止重连。请确认 YesPlayMusic 仍在运行且 MCP 服务已开启。");
        if (!this.win.isDestroyed()) {
            this.win.webContents.send("ncm-status", false);
            this.win.webContents.send(
                "ncm-error",
                "与 YesPlayMusic 的连接已断开。请确认它仍在运行，且「设置 → MCP → 启用本地 MCP 服务器」处于开启状态。"
            );
        }
    }

    disconnect(): void {
        this.isManualDisconnect = true;
        this.abortController.abort();
        this.client.reset();
        this.songCache.clear();
        console.log("[Monitor] 已断开");
    }
}
