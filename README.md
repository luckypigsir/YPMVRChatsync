# YPM VRChat Sync

首次运行请先安装依赖。

基于 [NcmVRChatSync](https://github.com/wling-art/NcmVRChatSyncV2) 修改的、适配 **YesPlayMusic** 的 VRChat 聊天框音乐同步工具。
可以把你在 YesPlayMusic 中播放的歌曲同步到 VRChat 聊天气泡里。

项目地址：https://github.com/luckypigsir/YPMVRChatsync
YPMVRChatSync.exe 下载地址：https://github.com/luckypigsir/YPMVRChatsync/releases

## 支持同步的内容

- 歌曲名称
- 歌曲作者
- 播放进度（可用文本拼出真实进度条）
- 当前歌词
- 下句歌词
- 歌词翻译（跟随 YesPlayMusic 的歌词源）

## ⚠️ YesPlayMusic 3.0 适配说明（0.2.0 起）

YesPlayMusic 3.0 起从 Electron 迁移到 **Flutter（mpv + QuickJS）**，不再提供
`--remote-debugging-port` 调试端口，旧版通过 CDP 读取 `window.yesplaymusic.player`
的方式已经彻底失效。

新版改为通过 YesPlayMusic 内置的 **本地 MCP 服务器** 读取播放状态与歌词：

1. 打开 YesPlayMusic →「设置」→「MCP」
2. 勾选「启用本地 MCP 服务器」（默认端口 `18888`，只监听 `127.0.0.1`）
3. 同步器里的「MCP 端口」保持默认 `18888` 即可；如果你在 YesPlayMusic 里改过端口，
   同步器也会自动读取 YesPlayMusic 的配置来发现端口
4. 如果开启了「要求 Bearer Token」，把对应 Token 填进同步器的「MCP Token」

> 同步器只读取播放状态，不控制播放，所以 MCP 的「只读模式」可以放心开启。

## 使用教程

1. 运行 `YPMVRChatSync.exe`
2. 点击「选择路径」，选中 YesPlayMusic 的可执行文件
3. 按上面的说明在 YesPlayMusic 里开启本地 MCP 服务器
4. 点击「连接 YesPlayMusic」（若 YesPlayMusic 没启动，会自动帮你拉起）
5. 在 VRChat 里打开 OSC 开关（默认 `9000` 端口）
6. 点击「启动 OSC」，完成

## 兼容性

| YesPlayMusic 版本 | 接入方式 | 说明 |
| --- | --- | --- |
| 3.x | 本地 MCP 服务 | 当前版本（0.2.0+） |
| 2.x | Chromium 调试端口（CDP） | 请使用 0.1.x 版本 |

## 常见问题

**提示「未能连接到 YesPlayMusic 的本地 MCP 服务」**
先去 YesPlayMusic 的「设置 → MCP」勾选「启用本地 MCP 服务器」，再回到同步器点一次连接。

**换了端口就连不上**
把同步器「基础配置」里的「MCP 端口」改成 YesPlayMusic 里显示的端口，保存后再连接。

**歌词是空的**
部分音源（本地文件、Emby/Jellyfin/Plex/Subsonic）本身不提供歌词；网易云音源会走 YesPlayMusic 自己的歌词接口。

## 感谢

如需屏幕歌词显示可以尝试热词
热词项目地址：https://www.microsoft.com/store/productId/9MXFFHVQVBV9

由衷感谢 NcmVRChatSync 作者、YesPlayMusic 作者，以及 ChatGPT 与 DeepSeek 联合开发此项目。
其他问题联系邮箱：3309592066@qq.com

By 孤单的猪小明
