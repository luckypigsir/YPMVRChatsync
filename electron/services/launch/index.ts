import { ChildProcess, spawn } from "child_process";
import { app, BrowserWindow } from "electron";
import { existsSync, readFileSync } from "fs";
import net from "net";
import { join } from "path";
import { configManager } from "../config";
import { OSCService } from "../osc";
import { NeteasePlayMonitor } from "./monitor";

let childProcess: ChildProcess | null = null;
let monitor: NeteasePlayMonitor | null = null;
let oscMonitorInterval: NodeJS.Timeout | null = null;
let oscService: OSCService | null = null;
let mainWindow: BrowserWindow | null = null;

// YesPlayMusic 3.x 的 MCP 服务默认端口
const FALLBACK_MCP_PORT = 18888;
const PORT_WAIT_TIMEOUT = 30000;

let launchTask: Promise<void> | null = null;
let closeTask: Promise<void> | null = null;
let operationGeneration = 0;
let isClosingSync = false;

// 检查本机端口是否可以连接。
function checkPort(port: number, timeout = 300): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;

        const finish = (result: boolean) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve(result);
        };

        socket.setTimeout(timeout);
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
        socket.once("timeout", () => finish(false));

        socket.connect(port, "127.0.0.1");
    });
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 读取 YesPlayMusic 自己的配置（%APPDATA%\yesplaymusic\prefs.json），
 * 其中 mcp 字段记录了 MCP 服务的开关、端口与 Token。
 * 用户没在同步器里填端口时，用它自动发现。
 */
function readYpmPrefs(): { enabled: boolean | null; port: number | null; token: string | null } {
    const result: { enabled: boolean | null; port: number | null; token: string | null } = {
        enabled: null,
        port: null,
        token: null
    };

    try {
        const file = join(app.getPath("appData"), "yesplaymusic", "prefs.json");
        if (!existsSync(file)) return result;

        const raw = readFileSync(file, "utf-8").replace(/^\uFEFF/, "");
        const data = JSON.parse(raw);
        const mcp = data?.mcp;
        if (!mcp) return result;

        if (typeof mcp.enabled === "boolean") result.enabled = mcp.enabled;
        if (Number.isInteger(mcp.port)) result.port = mcp.port;
        if (typeof mcp.token === "string") result.token = mcp.token;
    } catch (error) {
        console.warn("[Launch] 读取 YesPlayMusic 配置失败:", (error as Error).message);
    }

    return result;
}

// 候选端口：同步器里填的 → YesPlayMusic 配置里的 → 默认端口
function candidatePorts(preferred: number): number[] {
    const ports = new Set<number>();
    if (preferred > 0) ports.add(preferred);

    const prefs = readYpmPrefs();
    if (prefs.port) ports.add(prefs.port);

    ports.add(FALLBACK_MCP_PORT);
    return [...ports];
}

async function findOpenPort(preferred: number): Promise<number | null> {
    for (const port of candidatePorts(preferred)) {
        if (await checkPort(port, 300)) return port;
    }
    return null;
}

function sendStatus(win: BrowserWindow, status: boolean): void {
    if (!win.isDestroyed()) win.webContents.send("ncm-status", status);
}

function sendError(win: BrowserWindow, message: string): void {
    if (!win.isDestroyed()) win.webContents.send("ncm-error", message);
}

function isCurrentOperation(generation: number): boolean {
    return !isClosingSync && generation === operationGeneration;
}

// 取出当前监控器并清空全局引用。
function takeMonitor(): NeteasePlayMonitor | null {
    const current = monitor;
    monitor = null;
    return current;
}

// 连接 YesPlayMusic 的 MCP 服务并启动监控。
async function startNeteasePlayMonitoring(win: BrowserWindow, port: number, token: string): Promise<boolean> {
    const previousMonitor = takeMonitor();
    previousMonitor?.disconnect();

    const newMonitor = new NeteasePlayMonitor(win, port, token);
    monitor = newMonitor;

    try {
        await newMonitor.connect();
        await newMonitor.startMonitoring(500);

        console.log(`[Launch] 已通过 MCP(127.0.0.1:${port}) 开始监控`);
        return true;
    } catch (error) {
        console.error("[Launch] 启动监控失败:", (error as Error).message);

        newMonitor.disconnect();

        if (monitor === newMonitor) monitor = null;

        sendError(win, `连接 YesPlayMusic 失败：${(error as Error).message}`);
        return false;
    }
}

// 启动 OSC 同步。
export async function startOSCMonitoring(win: BrowserWindow): Promise<boolean> {
    const currentMonitor = monitor;

    if (!currentMonitor) {
        console.error("[OSC] Monitor not initialized");
        return false;
    }

    stopOSCMonitoring();

    try {
        const settings = configManager.get();
        const service = new OSCService(settings.osc.ip, settings.osc.port);

        oscService = service;

        console.log("[OSC] Service initialized");

        let updating = false;

        oscMonitorInterval = setInterval(async () => {
            // 防止上一次异步更新尚未结束时再次执行。
            if (updating) return;
            updating = true;

            try {
                const playStatus = await currentMonitor.getPlayStatus();

                if (!playStatus.songInfo && playStatus.playId) {
                    const songInfo = await currentMonitor.fetchSongDetail(playStatus.playId);
                    if (songInfo) playStatus.songInfo = songInfo;
                }

                const lyrics = playStatus.songInfo?.lyrics || [];
                const result = await service.updatePlayStatus(playStatus, lyrics);

                if (result && !win.isDestroyed()) win.webContents.send("osc-output", result);
            } catch (error) {
                console.error("[OSC] Monitoring error:", (error as Error).message);
            } finally {
                updating = false;
            }
        }, 300);

        return true;
    } catch (error) {
        console.error("[OSC] Failed to start monitoring:", error);

        oscService?.destroy();
        oscService = null;

        return false;
    }
}

// 停止 OSC 同步，但不关闭 YesPlayMusic。
export function stopOSCMonitoring(): void {
    if (oscMonitorInterval) {
        clearInterval(oscMonitorInterval);
        oscMonitorInterval = null;
        console.log("[OSC] Monitoring stopped");
    }

    oscService?.destroy();
    oscService = null;
}

/**
 * 优先连接已经开放的 MCP 端口。
 * 如果端口没有开放，则启动 YesPlayMusic，再等它的 MCP 服务就绪。
 * 不会为了连接失败而强制结束 YesPlayMusic。
 */
async function launchInternal(appPath: string, win: BrowserWindow, generation: number): Promise<void> {
    mainWindow = win;

    const settings = configManager.get();
    let port = await findOpenPort(settings.mcp.port);

    if (!isCurrentOperation(generation)) return;

    if (port) {
        console.log(`[Launch] 发现已开放的 MCP 端口 ${port}，直接连接现有 YesPlayMusic`);
    } else {
        const prefsBeforeLaunch = readYpmPrefs();

        // YesPlayMusic 明确关掉了 MCP：不用等，直接提示去打开
        if (prefsBeforeLaunch.enabled === false) {
            console.error("[Launch] YesPlayMusic 的本地 MCP 服务器处于关闭状态");
            sendStatus(win, false);
            sendError(
                win,
                "YesPlayMusic 的本地 MCP 服务器没有开启。请打开 YesPlayMusic →「设置」→「MCP」，勾选「启用本地 MCP 服务器」，然后重新点击连接。"
            );
            return;
        }

        if (!appPath) {
            console.error("[Launch] 未收到 YesPlayMusic 可执行文件路径，且没有检测到运行中的实例");
            sendStatus(win, false);
            sendError(
                win,
                "没有检测到正在运行的 YesPlayMusic，也没有选择它的程序路径。请先选择 YesPlayMusic 的 exe 路径。"
            );
            return;
        }

        console.log("[Launch] 未发现 MCP 端口，尝试启动：", appPath);

        const proc = spawn(appPath, [], {
            stdio: "ignore",
            windowsHide: true,
            cwd: join(appPath, "..")
        });

        childProcess = proc;

        proc.once("error", (error) => {
            console.error("[Launch] 启动 YesPlayMusic 失败：", error);
            sendError(win, `启动 YesPlayMusic 失败：${error.message}`);
        });

        proc.once("exit", (code, signal) => {
            console.log(`[Launch] YesPlayMusic 进程退出，code=${code}, signal=${signal}`);
            if (childProcess === proc) childProcess = null;
        });

        // 等 MCP 端口出现（新版由 YesPlayMusic 自己的设置决定端口）
        const deadline = Date.now() + PORT_WAIT_TIMEOUT;
        while (Date.now() < deadline) {
            port = await findOpenPort(settings.mcp.port);
            if (port) break;
            if (!isCurrentOperation(generation)) return;
            await delay(500);
        }

        if (!isCurrentOperation(generation)) return;
    }

    if (!port) {
        console.error("[Launch] 未能连接到 YesPlayMusic 的 MCP 服务");
        sendStatus(win, false);
        sendError(
            win,
            "未能连接到 YesPlayMusic 的本地 MCP 服务。请打开 YesPlayMusic →「设置」→「MCP」，勾选「启用本地 MCP 服务器」，然后重新点击开始同步。"
        );
        return;
    }

    const prefs = readYpmPrefs();
    const token = settings.mcp.token || prefs.token || "";

    const monitoringStarted = await startNeteasePlayMonitoring(win, port, token);

    if (!isCurrentOperation(generation)) {
        takeMonitor()?.disconnect();
        return;
    }

    sendStatus(win, monitoringStarted);
}

/**
 * 启动同步。
 * 同一时间只允许一个启动任务。
 * 如果正在关闭同步，则等待清理结束后再启动。
 */
export function launchWithArgs(appPath: string, win: BrowserWindow): Promise<void> {
    if (closeTask) {
        return closeTask.then(() => launchWithArgs(appPath, win));
    }

    if (launchTask) return launchTask;

    isClosingSync = false;
    mainWindow = win;

    const generation = operationGeneration;
    const task = launchInternal(appPath, win, generation);

    launchTask = task;

    void task.then(
        () => {
            if (launchTask === task) launchTask = null;
        },
        (error) => {
            console.error("[Launch] 启动任务异常：", error);
            if (launchTask === task) launchTask = null;
        }
    );

    return task;
}

// 提供给 IPC 层获取当前监控器。
export function getMonitor(): NeteasePlayMonitor | null {
    return monitor;
}

/**
 * 仅关闭同步功能，不退出 YesPlayMusic。
 * 等待启动流程及监控器清理完成后，才允许再次启动。
 */
export function closeChildProcess(): Promise<void> {
    if (closeTask) return closeTask;

    isClosingSync = true;
    ++operationGeneration;

    stopOSCMonitoring();

    const oldMonitor = takeMonitor();
    oldMonitor?.disconnect();

    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("ncm-status", false);

    const pendingLaunch = launchTask;

    const task = (async (): Promise<void> => {
        // 等待正在进行的启动流程结束。
        if (pendingLaunch) {
            try {
                await pendingLaunch;
            } catch (error) {
                console.error("[Launch] 等待启动任务结束时出错：", error);
            }
        }

        // 再次清理，避免启动流程创建新的监控器。
        stopOSCMonitoring();
        takeMonitor()?.disconnect();

        // 不调用 taskkill，不结束 YesPlayMusic。
        childProcess = null;

        console.log("[Launch] 同步已关闭，YesPlayMusic 保持运行");
    })();

    closeTask = task;

    void task.then(
        () => {
            if (closeTask === task) closeTask = null;
        },
        (error) => {
            console.error("[Launch] 关闭同步时发生错误：", error);
            if (closeTask === task) closeTask = null;
        }
    );

    return task;
}

