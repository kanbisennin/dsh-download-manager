# DSH 下载管理器

在 DeepSeek Harness 的右侧栏里实时查看、管理通过 DSH 运行的后台下载。

![DeepSeek Harness 右侧栏的下载面板](docs/screenshot.png)

> 图：DeepSeek Harness 右侧栏「下载」标签（示例数据，已脱敏）。标题栏的「下载」按钮可随时打开或收起该标签。

## 用途

- 把长下载挂成真正的 DSH 后台任务，不阻塞对话；完成后仍由 DSH 通知 Agent。
- 每个任务实时显示文件名、工具、进度条、百分比、已下载 / 总大小、速度、剩余时间和已用时间；大小显示到小数点后两位，速度每秒刷新（60% 近 3 秒平均 + 40% 短窗口瞬时值）。
- 插件启动的 `download_manager` 任务支持 **暂停、继续（HTTP Range 断点续传）、取消**；识别到的已有普通后台下载任务支持 **查看、取消**。
- 总大小未知时使用流动斜纹，不显示虚假的百分比；失败时直接显示失败原因。

## 在哪里看

- **右侧栏 →「下载」**：会话标题栏也有「下载」按钮，带未完成数量；开始新下载时会自动打开。
- 每张卡片展示：文件图标、文件名、`自动识别 · 工具名`、状态、进度条、已下载/总大小·百分比、速度、剩余、已用时间，以及可用操作。
- 普通后台下载会自动出现；通过 `download_manager start` 启动的下载还可以在对话里用 `download_manager list/status/pause/resume/cancel` 管理。
- 已结束记录默认 15 分钟后自动从面板清理。
- 「已结束」区域有 **清除已结束** 按钮，可以立即清理。
- 清理只删除面板记录，不会删除磁盘上的完整文件或 `.part` 文件。

## 能识别哪些后台下载

- `download_manager` 启动的全部 HTTP(S) 下载。
- DSH `ctx.jobs` 中的普通后台任务，识别这些命令：`git clone/fetch/pull`、`pip`、`uv`、`hf download`、`modelscope`、`npm/pnpm/yarn/bun`、`curl`、`wget`、`aria2c`、`yt-dlp`、PowerShell `Start-BitsTransfer` / 带 `-OutFile` 的 `Invoke-WebRequest`、`winget/choco/scoop/nuget`、`cargo/go`、`docker pull` 等。
- 进度片段：tqdm / Hugging Face / ModelScope、aria2c、git `Receiving objects`、docker pull、pip、yt-dlp、wget、curl `-#`、自定义 `name: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)` 进度行。
- 支持识别命令中的目标路径 + 临时目录增量采样、工作区 `.part*` 等分片文件；单 URL 且日志无总大小时会发一次 `HEAD` 探测文件大小。
- 不覆盖：PTY 终端、subagent / workflow 等不进入 `ctx.jobs` 的任务；日志无法识别且没有可用磁盘采样的任务只显示状态/等待输出；多个外部下载同时活动时无法按任务归属采样速度。

## 安装

适用于高于 `0.3.0-rc.4` 的 DSH（含 `0.3.0`、`0.4.x` 及之后版本；不包含 `0.3.0-rc.4` 本身）。

从 GitHub 安装：

```bash
dsh plugin --profile web add github:kanbisennin/dsh-download-manager
```

桌面版把 `--profile web` 换成 `--profile desktop`。也可以在插件管理页用本地目录添加本仓库。安装后打开任意 Session，标题栏会出现「下载」按钮。

## 更新记录

### 1.0.2

- `engines.dsh` 从 `^0.3.0-rc.4` 改为 `>0.3.0-rc.4`。旧范围按 SemVer 只覆盖 `0.3.x`，`0.4.0-rc.1` 会被拒绝加载。
- 插件自己挂上 job controller。`0.4` 起，没有 controller 时 `ctx.jobs.start` 会拒绝新任务；以前依赖预设里的 `dsh-tool-jobs`。

### 1.0.1

- 已结束记录默认 15 分钟后自动从面板清理。
- 「已结束」区域新增了 **清除已结束** 按钮，可以立即清理。
- 清理只删除面板记录，不会删除磁盘上的完整文件或 `.part` 文件。

## 更多

- [完整使用说明与限制](docs/GUIDE.md)
- [第三方许可与归属](THIRD_PARTY_NOTICES.md) — 进度解析、命令识别和磁盘采样参考/改编自 [dsh-transfer-dock](https://github.com/imnotRiv3r/dsh-transfer-dock)（MIT）。
- 本项目使用 MIT 许可证，见 [LICENSE](LICENSE)。
