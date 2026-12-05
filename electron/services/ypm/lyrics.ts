import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

export interface LyricLine {
    time: number;
    text: string;
    translatedText?: string;
}

const LYRIC_REGEX = /\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)$/gm;

/** 解析 LRC 文本，可附带翻译歌词（按时间戳对齐） */
export function parseLrc(lyricStr: string, translatedStr?: string): LyricLine[] {
    if (!lyricStr) return [];

    const translatedMap = new Map<number, string>();

    if (translatedStr) {
        LYRIC_REGEX.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = LYRIC_REGEX.exec(translatedStr)) !== null) {
            const time = Number(match[1]) * 60 + Number(match[2]) + Number(match[3].padEnd(3, "0")) / 1000;
            const text = match[4].trim();
            if (text) translatedMap.set(Math.round(time * 1000), text);
        }
    }

    const lines: LyricLine[] = [];
    LYRIC_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LYRIC_REGEX.exec(lyricStr)) !== null) {
        const time = Number(match[1]) * 60 + Number(match[2]) + Number(match[3].padEnd(3, "0")) / 1000;
        const text = match[4].trim();
        if (!text) continue;
        lines.push({
            time,
            text,
            translatedText: translatedMap.get(Math.round(time * 1000))
        });
    }

    return lines.sort((a, b) => a.time - b.time);
}

/**
 * YesPlayMusic 3.x 会把歌词缓存到 %LOCALAPPDATA%\ypm-lyric-cache\<歌曲ID>.json，
 * 结构为 { lrc, tlyric }（带 UTF-8 BOM）。读本地缓存比走网络快，也能离线用。
 */
function lyricCacheDir(): string | null {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const dir = join(localAppData, "ypm-lyric-cache");
    return existsSync(dir) ? dir : null;
}

export function readLyricCache(id: string, source?: string): { lrc?: string; tlyric?: string } | null {
    const dir = lyricCacheDir();
    if (!dir || !id) return null;

    const names = [`${id}.json`, source ? `${source}_${id}.json` : "", source ? `${source}-${id}.json` : ""].filter(
        Boolean
    );

    for (const name of names) {
        const file = join(dir, name);
        if (!existsSync(file)) continue;

        try {
            // YPM 写出的 JSON 带 BOM，必须用 utf-8-sig 等价方式读取
            const raw = readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
            const data = JSON.parse(raw);
            if (data && typeof data === "object") return data;
        } catch {
            // 缓存损坏就当没有
        }
    }

    return null;
}
