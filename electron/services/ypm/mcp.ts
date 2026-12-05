/**
 * YesPlayMusic 3.x 本地 MCP 客户端
 *
 * 背景：YesPlayMusic 3.0 起从 Electron 迁移到 Flutter（mpv + QuickJS），
 * 不再提供 Chromium 调试端口（--remote-debugging-port / CDP），
 * 因此旧版通过 `window.yesplaymusic.player` 抓取播放状态的方式彻底失效。
 *
 * 3.0 官方对外通道是内置的本地 MCP 服务器（默认关闭）：
 *   POST http://127.0.0.1:<port>/mcp   Streamable HTTP + JSON-RPC 2.0
 *   - 开启位置：YesPlayMusic 设置 → MCP → “启用本地 MCP 服务器”
 *   - 可选 Bearer Token 鉴权（Authorization 头）
 *   - 响应头 mcp-session-id 需要在后续请求中回传
 *
 * 用到的工具：
 *   get_now_playing  读取当前曲目 / 播放状态 / 进度 / 音量 / 队列摘要
 *   get_lyrics       取歌词（format: "lines" 返回带时间戳的行）
 */

export interface NowPlayingTrack {
    title: string;
    artist: string;
    album?: string;
    duration?: number;
    source?: string;
    id?: string;
    albumId?: string;
}

export interface NowPlaying {
    playing: boolean;
    position: number;
    duration: number;
    progress?: number;
    volume?: number;
    muted?: boolean;
    shuffle?: boolean;
    repeat?: boolean;
    liked?: boolean;
    hasLyrics?: boolean;
    queueIndex?: number;
    queueLength?: number;
    queueName?: string;
    activeSource?: string;
    track?: NowPlayingTrack | null;
}

export interface RawLyricLine {
    startMs: number;
    text: string;
    /** lines 格式下可能直接附带译文 */
    translation?: string;
}

export interface LyricsResult {
    source?: string;
    id?: string;
    lines?: RawLyricLine[];
    lrc?: string;
    text?: string;
}

interface McpResponse {
    status: number;
    text: string;
    sessionId: string | null;
    contentType: string | null;
}

/** 从 SSE 响应里取出最后一个 data 事件（服务端可能返回 text/event-stream） */
function extractSsePayload(text: string): string {
    let last: string | null = null;

    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const payload = trimmed.slice(5).trim();
        if (payload) last = payload;
    }

    return last ?? text;
}

export class YpmMcpError extends Error {
    constructor(
        message: string,
        readonly status?: number
    ) {
        super(message);
        this.name = "YpmMcpError";
    }
}

export class YpmMcpClient {
    private sessionId: string | null = null;
    private msgId = 1;

    constructor(
        private readonly port: number,
        private readonly token = "",
        private readonly timeoutMs = 4000
    ) {}

    private get endpoint(): string {
        return `http://127.0.0.1:${this.port}/mcp`;
    }

    private buildHeaders(): Record<string, string> {
        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
        };
        if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
        if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
        return headers;
    }

    private async post(payload: unknown): Promise<McpResponse> {
        let res: Response;

        try {
            res = await fetch(this.endpoint, {
                method: "POST",
                headers: this.buildHeaders(),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(this.timeoutMs)
            });
        } catch (error) {
            throw new YpmMcpError(
                `无法连接 YesPlayMusic MCP 服务（127.0.0.1:${this.port}）：${(error as Error).message}`
            );
        }

        const text = await res.text();

        if (res.status === 401) {
            throw new YpmMcpError("YesPlayMusic MCP 服务要求鉴权，请在配置里填写 Bearer Token", 401);
        }

        return {
            status: res.status,
            text,
            sessionId: res.headers.get("mcp-session-id"),
            contentType: res.headers.get("content-type")
        };
    }

    /** 解析 JSON-RPC 响应；遇到会话失效时自动重建会话并重试一次 */
    private async rpc(payload: Record<string, unknown>, allowRetry = true): Promise<any> {
        const res = await this.post(payload);
        const sessionInvalid = res.status === 400 || res.status === 404;
        const body = extractSsePayload(res.text).trim();

        if (sessionInvalid && allowRetry) {
            this.sessionId = null;
            await this.initialize();
            return this.rpc(payload, false);
        }

        if (!body) {
            if (res.status >= 400) {
                throw new YpmMcpError(`MCP 请求失败（HTTP ${res.status}）`, res.status);
            }
            return null;
        }

        let parsed: any;
        try {
            parsed = JSON.parse(body);
        } catch {
            throw new YpmMcpError(`MCP 返回了无法解析的响应：${body.slice(0, 160)}`, res.status);
        }

        if (parsed?.error) {
            throw new YpmMcpError(String(parsed.error.message || "MCP 调用失败"), res.status);
        }

        return parsed?.result ?? parsed;
    }

    /** 建立 MCP 会话：initialize → notifications/initialized */
    async initialize(): Promise<void> {
        const res = await this.post({
            jsonrpc: "2.0",
            id: this.msgId++,
            method: "initialize",
            params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "YPMVRChatSync", version: "0.2.0" }
            }
        });

        if (res.status >= 400) {
            throw new YpmMcpError(
                res.status === 400
                    ? "MCP 握手失败，请确认 YesPlayMusic 版本为 3.0 及以上并已启用本地 MCP 服务"
                    : `MCP 握手失败（HTTP ${res.status}）`,
                res.status
            );
        }

        this.sessionId = res.sessionId;

        await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    }

    /** 调用 MCP 工具；返回值为工具 content[0].text 解析出的对象 */
    async callTool<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
        if (!this.sessionId) await this.initialize();

        const result = await this.rpc({
            jsonrpc: "2.0",
            id: this.msgId++,
            method: "tools/call",
            params: { name, arguments: args }
        });

        const content: any[] = Array.isArray(result?.content) ? result.content : [];
        const textPart: string | undefined = content.find((item) => item?.type === "text")?.text;

        if (result?.isError) {
            throw new YpmMcpError(textPart || `MCP 工具 ${name} 调用失败`);
        }

        if (result?.structuredContent) {
            return result.structuredContent as T;
        }

        if (typeof textPart === "string") {
            try {
                return JSON.parse(textPart) as T;
            } catch {
                return textPart as unknown as T;
            }
        }

        return result as T;
    }

    async getNowPlaying(): Promise<NowPlaying | null> {
        const data = await this.callTool<NowPlaying>("get_now_playing");
        if (!data || typeof data !== "object") return null;
        return data;
    }

    async getLyrics(id: string, source?: string): Promise<LyricsResult | null> {
        const args: Record<string, unknown> = { id, format: "lines" };
        if (source) args.source = source;
        return this.callTool<LyricsResult>("get_lyrics", args);
    }

    reset(): void {
        this.sessionId = null;
    }
}
