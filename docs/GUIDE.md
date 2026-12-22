# 下载管理器 · Download manager

Manage real background HTTP(S) downloads started through DeepSeek Harness, with live progress and speed in a right-sidebar **下载 / Downloads** tab. The plugin is built for DSH 0.3.0-rc.4 and ships no third-party runtime dependencies.

## 中文使用说明

### 它做什么

- 给 DSH 增加一个 `download_manager` 工具。模型可以用 `start` 启动一个后台 HTTP(S) 下载，用 `list` / `status` 查看，用 `pause` / `resume` / `cancel` 控制任务。
- 每个下载同时是真正的 DSH 后台任务（kind 为 `download`），所以 `job_list`、`job_output`、`job_kill`、内置的 Background jobs 区域和完成通知都能看到它。任务属于发起它的 Session，其他 Session 不能查看或控制。
- **自动识别已有的普通后台任务**：如果当前 Session 里已经有 `pwsh` / `bash` 等后台任务（例如模型用 Python 脚本下载模型），面板会读取该任务的保留输出；识别到常见进度行时显示文件/模型名、百分比、速度和 ETA。这类任务标为「自动识别」，只能查看或取消，不能由本插件暂停/继续。
- 网页端在右侧栏注册 **下载** 标签，并在每个会话的标题栏放一个 **下载** 按钮（带活动任务数量）。开始新下载时标签会自动打开；如果手动关闭，已有任务不会反复弹窗。
- 面板实时显示：状态、百分比或不确定进度、已下载 / 总大小、滑动平均速度、预计剩余时间、文件保存路径；提供 **暂停 / 继续 / 取消**（取消需要再确认一次）。

### 怎么开始下载

直接对 DeepSeek 说，例如：

> 帮我用下载管理器在后台下载 `https://example.com/big-file.zip`，放到 `downloads`。

模型会调用 `download_manager`，例如：

```json
{ "action": "start", "url": "https://example.com/big-file.zip", "directory": "downloads", "file_name": "big-file.zip" }
```

它会立即返回后台任务 ID。之后可以：

```json
{ "action": "list" }
{ "action": "status", "job_id": "<id>" }
{ "action": "pause", "job_id": "<id>" }
{ "action": "resume", "job_id": "<id>" }
{ "action": "cancel", "job_id": "<id>" }
```

也可以继续用 DSH 内置的 `job_output(job_id, wait=true)` 等待完成，或者 `job_kill` 结束任务。`download_manager` 的 `pause` 不会结束 DSH 任务，`resume` 会在同一个任务里继续。

### 已有的 `pwsh` / `bash` 下载任务怎么显示

- 不需要重新启动。下载管理器会观察同一 Session 中不属于本插件的活动后台任务（包括已经运行中的）；遍历的是 `ctx.jobs` 返回的全部 kind，不只 `pwsh` / `bash`。`download_manager` 的 `list` / `status` 也返回这些任务，附 `external: true`。
- 共用的进度片段解析（来自 dsh-transfer-dock 的 MIT 代码，见 `THIRD_PARTY_NOTICES.md`）覆盖：aria2c、git clone 的 `Receiving objects`、docker pull、pip、yt-dlp、wget、tqdm / Hugging Face / ModelScope、curl `-#`、带百分比的通用进度行，以及本项目原先的 `name: 8.40 / 13.86 GiB (5.75 MiB/s, ETA 16 min)` 自定义脚本格式。git 的 `Counting / Compressing / Resolving` 等本地阶段不会误当下载进度。
- 裸百分比行（例如服务日志里的 `Loading model: 44%`）只作弱证据：没有下载命令、下载线索或特定下载格式时，不会因此把本地服务/模型加载误判为下载任务。
- 命令识别还覆盖 `git clone/fetch/pull`、`pip`、`uv`、`hf download`、`modelscope download`、`npm/pnpm/yarn/bun install`、`aria2c`、`curl`、`wget`、`yt-dlp`、带 `-OutFile` 的 PowerShell `Invoke-WebRequest`、`Start-BitsTransfer`、`winget/choco/scoop/nuget`、`cargo/go`、`docker pull` 等。命中后即使输出暂时为空，也会显示文件名和工具名，并用磁盘增量与 HEAD 探测补充进度。
- 进度（已下载 / 总大小 / 百分比）在任务**打印新行时**更新。速度在日志稀疏时会另外用磁盘增量按秒估算，所以脚本每 30 秒才打印一次时，速度和 ETA 仍然可以每秒刷新；没有可用的磁盘采样时才回退到脚本打印的速度。为了不把本地服务等普通进程混进下载列表，只有命中下载命令、命令含下载线索（download、下载、`.tmp-pdl.py` 等）或输出出现可识别进度行的活动任务才会列出。
- 自动识别任务不走 `download_manager` 自己的下载状态机，所以 **暂停 / 继续不可用**；UI 只显示取消（同样需要二次确认），取消底层调用 `ctx.jobs.kill`，不改动 Agent 的 `job_output` 消费游标。
- 已结束的普通任务如果此前解析出过进度，会在面板「已结束」中保留 15 分钟；没有可识别进度的普通探测/构建任务结束后不再显示。

### 整合 `dsh-transfer-dock` 的能力

右侧栏「下载」标签借鉴并整合了 `dsh-transfer-dock` 的优点（MIT 许可，原作者 imnotRiv3r）：

- **紧凑进度卡片**：文件名首字符徽标、工具名（如 `curl` / `git` / `pip`，自定义脚本显示 `pwsh`）、百分比 · 工具、速度 · 剩余时间 · 已用时间；不用展开详情就能读到这些字段。
- **不确定态**：没有可用总大小时显示流动斜纹，而不是假百分比；错误或取消且从未拿到百分比时不会显示为 100%。`prefers-reduced-motion` 下条纹静止。
- **输出片段解析**：合并了上面列出的多工具进度行格式，不再只识别 tqdm。
- **磁盘采样与总量探测**：对能够识别工具的外部任务，按命令解析目标路径、临时目录前缀与半成品后缀，用首次测量作为基线，只统计任务运行期间的增量（带 220ms 预算与 4000 条目录上限）。单个 HTTP(S) URL 且日志无总大小时，Host 会发一次 HEAD `content-length` 探测（3 秒超时、最多 3 次重定向），让静默下载也能显示百分比。
- **保留原有优势**：它依然在右侧栏里而不是悬浮在界面上；`download_manager` 自己的任务仍有暂停、继续（HTTP Range）和取消能力。

### 文件放在哪里

- 省略 `directory`：保存到当前 Session 工作区的 `downloads/` 子目录。
- 相对 `directory`：相对当前 Session 工作区解析。
- 绝对 `directory` 也必须位于当前工作区内；插件会拒绝把文件写到工作区外。
- `file_name` 省略时，依次使用响应头 `Content-Disposition`、URL 最后一段路径或 `download-<时间>.bin`。
- 默认不覆盖已有文件：重名时自动改为 `name (1).ext`、`name (2).ext`。设置 `overwrite: true` 才会在完成时替换目标文件。
- 下载中的内容写入 `目标文件.part`，完成后才原子重命名成最终文件。暂停、取消或失败时保留 `.part` 以便继续或排查。

### 进度和速度怎么算

- **总大小**：优先读取响应头 `Content-Length`。续传响应优先读取 `Content-Range: bytes start-end/total` 中的 `total`。自动识别任务还使用输出里的总大小或单 URL 的 HEAD 探测。都没有时大小未知，面板显示流动斜纹的不确定进度条，只汇报已接收字节数；完成后把最终字节数作为总大小。
- **已下载**：每收到一个响应体数据块并成功交给写入流就累加计数（暂停时会等已缓冲字节刷完）；重定向、请求头、错误正文都不算。
- **暂停和续传**：暂停时先停止读取并等写文件流把已缓冲字节刷完，再用 `Range: bytes=<已有字节>-` 请求剩余部分。若服务器返回 `206 Partial Content` 且起点、总长一致，就在 `.part` 末尾追加；若服务器忽略 Range 返回 `200`，会清空已计数的字节并从头重新下载，避免把两份数据拼在一起。服务器用 `416` 表示已有部分已经覆盖完整对象时，结束并校验本地文件大小。
- **续传一致性**：第一次响应若提供强 ETag 或 Last-Modified，续传请求会带 `If-Range`。服务器若报告的总大小或校验标记在暂停期间改变，续传会失败并保留 `.part`，不会把不同版本的前后半段拼成“已完成”。
- **实时速度（本插件启动的 download 任务）**：Host 端保留最近 **3 秒**的 `(时间, 累计字节)` 样本。`3 秒平均 = Δ字节 / Δ秒`；`瞬时速度 = 最新样本与至少 500ms 前参考样本的 Δ字节 / Δ秒`；显示速度 = **60% × 3 秒平均 + 40% × 瞬时速度**。写入数据时采样，另有 500ms 定时刷新；超过 1.5 秒没有新数据时速度归零。剩余时间 =（总大小 − 已下载）/ 显示速度。面板每 **1 秒**读取一次状态，因此速度和进度数字每秒刷新。
- **自动识别任务的每秒速度**：当当前 Session 只有一个活动的自动识别下载任务时，插件每秒采样磁盘增量，以同样的 **60% × 3 秒平均 + 40% × 最近一次采样瞬时值**估算速度，并用日志或 HEAD 的已下载 / 总大小计算 ETA。对 `curl` / `pip` / `git` / `npm` / `winget` 等已识别工具，目标路径来自命令参数（`-o`、`-OutFile` 等），并采样 `%TEMP%` 中带工具前缀的条目与半成品文件；对自定义 Python 脚本等未命中工具规则的命令，则扫描工作区中的 `.part`、`.partNN`、`.partial`、`.download`、`.crdownload`、`.tmpdownload`、`.aria2`、`.!qB` 分片。文件停止增长后会衰减到 0 B/s。扫描跳过 `node_modules`、`.git`、`.venv` 等目录，并有 220ms 时间预算、4000 条目和深度上限。没有可用磁盘增量时回退到日志速度；多个外部下载同时活动时无法可靠按任务归属，也会回退到日志速度。
- 任务行同时把「下载中 xx% · xx MB/s · 已下载 / 总大小 · 剩余时间」写进 DSH 内置的 Background jobs 进度行；`job_output` 里还能看到保存路径、暂停、从多少字节处续传、服务器是否支持 Range 等短日志。

### 重要限制

- 仅支持单个 HTTP(S) URL 的普通 GET 下载。不解析 HTML 里的链接，不下载 BT/magnet、流媒体分片、需要登录/DRM 的内容，也不支持自定义 Cookie、请求头或代理；需要认证的链接请在 URL 可访问的前提下使用。
- 下载由 DSH Host 用当前用户权限联网并写盘，不是浏览器下载。不会执行下载到的文件。下载的 URL 来自模型输入，请只让模型下载可信地址。
- 实时任务和进度只在当前 DSH 进程内存在；**完全退出 DSH 会中断进行中的下载**，重新打开后不会自动恢复任务或显示旧列表（磁盘上的完整文件和 `.part` 会保留）。插件卸载/重载会取消活动下载。
- 暂停的任务仍占一个 DSH 后台任务并发槽位；DSH 默认每个 Session 最多 10 个同时运行的 job，暂停太多任务可能让新的后台任务被拒绝。
- 速度是字节级的应用层吞吐，不是网卡、TCP 或 HTTP 协议的理论带宽；压缩响应因 `fetch` 会自动解码，大小未知且速度按解码后的字节计。插件请求 `Accept-Encoding: identity`，但服务器仍可能强制编码。
- 任务列表不跨 Session 共享：每个 Session 只显示自己的任务。普通后台任务只有命中下载工具规则、任务命令含下载线索或输出出现上述进度片段时才显示；未被覆盖的自定义脚本日志格式不会自动适配。自动识别任务的总量在无日志、无 HEAD 结果时可能未知，采样目标是按命令字面量推断的（含无法展开变量时宁可不猜）。若同时有多个外部下载且临时文件归属不可判断，速度会回退到日志提供的值。DSH 的 PTY 终端、subagent / workflow 如果不作为 `ctx.jobs` 后台任务暴露，本插件无法读到其输出；要获得完整控制（暂停 / 继续 / 精确到字节的进度），建议让模型用 `download_manager start`。
- 取消会终止任务并保留 `.part` 与已下载但未完成的字节。暂停/失败后若不能或不想继续，可再次 `start` 并设置 `overwrite: false` 自动获得新名字；需要清理残留 `.part` 时手动删除即可。

- **已结束记录**：`download_manager` 启动任务和自动识别任务的历史在面板中保留约 15 分钟后自动移除，也可以点「已结束」旁的「清除已结束」立即清理。清理只移除内存中的记录，不删除磁盘上的完整文件或 `.part` 文件；重新加载插件或重启 DSH 也会清空面板历史。

### 安装状态和开发验证

本目录就是可安装的 bundle（`dsh-download-manager` 1.0.0）。可以从 GitHub 安装：`dsh plugin --profile web add github:<owner>/dsh-download-manager`；也可以在 DSH 的 Plugins 页面用 Add plugin 选择这个目录。安装后打开任意 Session，标题栏会出现「下载」按钮。

测试只依赖 Node 标准库，使用内置的本地 HTTP 服务器验证了：限速下载的进度与速度、暂停/续传、取消、服务器忽略 Range 时从头下载、远端文件在暂停期间变化时拒绝续传、404 错误、Content-Disposition 文件名与重名递增；还覆盖了 60/40 速度加权与停滞归零、脚本/tqdm/aria2/git/docker/pip/yt-dlp/wget/curl 进度片段解析、下载命令识别、普通后台任务的增量只读观察、状态映射、取消、临时文件扫描（跳过依赖目录）、命令目标路径的磁盘采样与结算后字节保留，以及稀疏日志下的一秒级速度估算。另有不依赖浏览器的注册测试（Host 工作区围栏、工具 JSON 输出、GET/POST 路由形态、Client 词典和 slot/标签注册）。

```powershell
cd "E:\DSH Workspace\Deepseek Harness配置\download-manager"
npm test
```

目录：

```text
index.js                  Host 插件：工具、授权 HTTP 路由、工作区路径围栏
lib/download-manager.js   下载协调器、Range/进度/速度/状态机
lib/external-jobs.js      其他 DSH 后台任务的只读输出观察、进度解析与磁盘测速
lib/detect.js             下载命令识别与目标路径解析（改编自 dsh-transfer-dock，MIT）
lib/disk-sampler.js       有预算的目标/临时目录字节采样（改编自 dsh-transfer-dock，MIT）
lib/probe.js              单 URL HEAD content-length 探测（改编自 dsh-transfer-dock，MIT）
THIRD_PARTY_NOTICES.md    dsh-transfer-dock 的 MIT 许可与归属声明
client.js                 右侧边栏标签、标题栏按钮、React 界面
locale/                   插件管理器的中英文显示元数据
cordis.patch.yml          安装时插入的插件行
icon.svg                  插件图标
tests/manager.test.mjs    本地 HTTP 集成测试
tests/external-jobs.test.mjs  普通后台任务的进度解析/观察器测试
tests/host-registration.test.mjs   Host 工具与 HTTP 路由注册/围栏测试
tests/client-registration.test.mjs Client 词典、slot 与标签类型注册测试
```

---

## English summary

`dsh-download-manager` 1.0.0 adds a `download_manager` tool and a right-sidebar **Downloads** tab for DSH 0.3.0-rc.4. Starts real DSH background jobs (`kind: "download"`) for HTTP(S) URLs, saves into `<session workspace>/downloads` by default, shows measured or indeterminate striped progress, pause/resume via HTTP Range, and cancel. Displayed speed refreshes once per second as 60% of the 3-second average plus 40% of a recent short-window instant rate. It also observes active ordinary `ctx.jobs` background jobs of any kind in the same Session without consuming the model cursor. With patterns adapted from dsh-transfer-dock (MIT, imnotRiv3r), it detects git/pip/uv/npm/curl/wget/aria2/yt-dlp/hf/PowerShell/winget/cargo/go/docker downloads and parses their common progress lines. A bare percentage line is weak evidence and never turns a server or model-loading job into a download; only a download command, a download hint, or a specific progress format qualifies. For a single active external download, command-derived targets, temporary-directory prefixes, partial files, and a single-URL HEAD probe supply disk bytes/total and per-second speed; custom scripts keep the workspace partial-file fallback. Auto-detected jobs are view/cancel only. Sizes use two decimals; each card shows a file glyph, tool name, and elapsed time. Progress/speed are process-local; fully quitting DSH stops live tasks (completed files and `.part` files remain). See the Chinese sections above for exact behavior, attribution, API calls, and limitations.
