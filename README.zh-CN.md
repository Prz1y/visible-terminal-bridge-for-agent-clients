# Visible Terminal Bridge for Agent Clients

[English](README.md) | 简体中文

让人类和多个 Agent 客户端（如 Codex、Google Antigravity 以及其他支持 CLI / MCP 的客户端）共享同一个真实、可见的终端会话，支持持久 SSH 连接、实时围观、人工随时接管和无损交接。

> **候选版本 `0.3.0-rc.3`** 使用协议 2。Windows 11 是本机验收环境。Linux 与 macOS 按独立平台验收。跨版本升级前请先查看 [Broker 生命周期与升级](bridge/BROKER.md)。

- [Agent 调用与交接](bridge/CLIENTS.md) · [SSH 转发](bridge/REMOTE.md) · [安装与兼容性验收](bridge/RELEASE.md)

---

## 1. 它解决什么问题？

平时让 AI Agent 帮你操作远程服务器或运行测试时，常见的问题有三个：

1. **看不到过程**：Agent 的命令工具通常运行在隐藏的后台终端里，你看不到实时输出和交互界面（如 `vim`、向导程序、调试器）。
2. **难以接管与配合**：遇到需要手动输密码、确认提示或临时插手排查的情况，你没法直接敲进 Agent 正在用的那个 SSH 会话，只能另开连接。
3. **容易抢控制权或断会话**：多个 Agent 或人和 Agent 同时往一个终端写东西容易互相踩踏；关掉客户端或窗口又容易把正在跑的 SSH 或测试进程连带杀掉。

**使用体验大概是这样的：**

- Agent 打开一个你能直接看到的终端窗口，在里面连上测试机或跑交互式测试。
- 你什么都不敲时，屏幕实时刷新，底部状态栏显示蓝色的 `AGENT codex`，你可以安心旁观，**不会**抢走 Agent 的控制权。
- 在交互视图中，按键会从 Agent 手中接管输入。遇到密码提示，先按 `Ctrl+] p`，等状态栏确认进入私密模式，并核对程序已关闭回显。恢复共享的条件见[私密交互说明](bridge/SECRETS.md)。
- 你处理完后按 `Ctrl+]` 再按 `g`，状态栏变成黄色的 `AVAILABLE`，Agent 重新申请新租约、读最新屏幕后就能接着用同一个 Shell 和 SSH 连接继续工作。
- 即使你断开窗口，甚至 Agent 客户端退出，底层的终端进程和正在跑的任务依然活着。

### 它是怎么实现的？

```text
人类可见终端 (attach / Windows Terminal) ----+
                                            |
Agent CLI (node src/cli.js) ----------------+-- 本地 broker -- 真实 PTY -- Shell / SSH
                                            |     （内置 @xterm/headless）
Agent MCP (stdio) --------------------------+
```

核心设计只有三点：

- **进程归属本地 broker**：真正运行 Shell / SSH 的 PTY（伪终端）由本地 `broker` 进程托管。人类终端窗口和各个 Agent 都只是连接它的客户端；断开任意客户端都不会终止底层进程。
- **内置无头终端模拟器**：`broker` 使用 `@xterm/headless` 把 PTY 原始输出解析成屏幕单元（字符、颜色、样式和光标）。人类终端只渲染这些解析结果；程序发出的终端设备查询（如光标位置查询）由 `broker` 内部直接回答，不会把终端自动生成的回包误当成人类按键。
- **租约仲裁与人类优先**：同一会话最多允许一个 Agent 持有输入租约（一次性 UUID），其他 Agent 和人类可以随时只读观察；只要人类敲下任意普通按键，旧租约立即失效。

---

## 2. 核心功能与典型场景

| 场景 | 解决方式 |
| --- | --- |
| **共享持久 SSH 会话** | 在共享终端里手动执行 `ssh -tt user@host`，保持正常的主机指纹校验并由人工输入密码（或使用 SSH 密钥）；登录后的同一个 Shell、环境变量与连接状态可由人和 Agent 交替复用。 |
| **交互式测试与全屏 TUI** | 支持普通 Shell 与全屏 alternate-screen 程序（`arrow`、`tab`、`esc`、`ctrl-c`、`F1`–`F12` 等按键）。底部保留独立 1 行状态栏，不遮挡 Shell/TUI 光标，也不会混进 Agent 读到的屏幕内容里。 |
| **人工随时接管与让权** | 查看画面不影响 Agent 租约；终端焦点切换事件会被过滤；人工敲键立即接管，不会中断正在执行的命令；处理完毕通过 `Ctrl+] g` 交回控制权。 |
| **多终端 / 多 Agent 协作** | 每个会话拥有独立名称、UUID、PTY 和输入租约。同一会话可以多开窗口或标签页（如多个 Windows Terminal 视图），也可同时供一个控制 Agent 和多个只读观察 Agent 查看。 |
| **敏感环境变量一次性注入** | 启动受信任的新程序（如 `ipmitool -E sol activate`）时，可通过本地管道 `secret --stdin` 登记一次性引用，避免把密码放进命令行参数、MCP 参数、Shell 历史或日志。 |
| **自动等待与结果回执** | 发送命令时可同时指定观察条件（屏幕变化、字面标记、变化后静默、进程退出），一次调用即可拿回最新快照与等待原因，并结合 `--expect` 防止基于过期屏幕误操作。 |

---

## 3. 安装要求与快速入门

### 环境要求

- **Node.js 20 或更高版本**及 **npm**（`bridge/package.json` 要求 `"node": ">=20"`）。
- **Windows Terminal**（可选）：仅自动弹出独立窗口或标签页（`open` / `terminal_attach`）需要 Windows 上的 `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`。没有它时，仍可在任意交互式终端手动运行 `attach`。
- **Python 3（仅标准库）**（可选）：仅当你使用 `codex/scripts/terminal.py` 直接操作 Windows Codex Desktop 原生内置终端时需要。

### 1. 安装依赖

```powershell
git clone https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
cd visible-terminal-bridge-for-agent-clients/bridge
npm ci
```

说明：

- 安装时请按你本地的 npm 策略审阅原生依赖（`node-pty`）的安装脚本。
- Windows 后端启用了 `node-pty` 的 `useConptyDll` 选项（上游标注为实验性），用于按句柄关闭 PTY，避免默认后端延迟枚举控制台和按数字 PID 回退结束进程的问题。
- `bridge/package.json` 声明了可选的 `vt-bridge` 命令名（`bin`）；如需快捷调用，可自行配置本地 shim，无需全局安装。

### 2. 快速上手（Windows PowerShell）

下面的步骤可以直接在 `bridge/` 目录下复制执行：

```powershell
# 1) 查看当前桥接信息（离线时不会自动启动 broker）
node src/cli.js info

# 2) 创建一个名为 demo 的共享会话（需要时会自动启动本地 broker）
#    会话初始为无头状态（没有可见窗口）
$session = node src/cli.js new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json

# 3) 查看活跃会话
node src/cli.js list --status active
```

接下来打开可见终端（**二选一**）：

- **方式 A（推荐，Windows Terminal 自动弹窗）**：

  ```powershell
  $view = node src/cli.js open $session.id | ConvertFrom-Json
  if ($view.state -ne 'attached') { throw $view.reason }
  ```

- **方式 B（手动附加，任意交互式终端通用）**：在同一个操作系统账户下另开一个终端，进入 `bridge/` 目录后运行：

  ```powershell
  node src/cli.js attach demo
  ```

现在你已经能看到真实的共享终端和底部状态栏了。接着体验 Agent 侧操作：

```powershell
# 4) 申请输入租约（不同 Agent 使用不同的名称，状态栏会显示它）
$lease = (node src/cli.js acquire demo --agent agent-a | ConvertFrom-Json).lease

# 5) 执行命令并等待屏幕上出现唯一标记（用字符串拼接避免误匹配命令回显）
$lease | node src/cli.js line demo --lease-stdin --text "Get-Location; Write-Output ('DEMO_'+'DONE')" --until DEMO_DONE

# 6) 只读查看屏幕、输入未回车的编辑文本、发送按键、最后释放租约
node src/cli.js read demo
$lease | node src/cli.js text demo --lease-stdin --text 'Get-Loc'
$lease | node src/cli.js key demo --lease-stdin tab enter
$lease | node src/cli.js release demo --lease-stdin
```

现在可以在可见窗口里试着交互：

1. 直接敲几个字符（例如 `ssh -tt user@host`）：状态栏立刻切到绿色 `YOU`；此时旧的 `$lease` 会失效。
2. 按 `Ctrl+]` 再按 `g`：状态栏切回黄色 `AVAILABLE`，Agent 需要重新 `acquire` 才能继续输入。
3. 按 `Ctrl+]` 再按 `d`：只断开你当前这个窗口，底层 `demo` 会话和里面的进程仍然运行。

用完测试会话后，如需彻底清理：

```powershell
# 7) 显式终止会话（支持名称或 UUID），然后按精确 UUID 清除已退出记录，最后停止 broker
node src/cli.js close $session.id
node src/cli.js forget $session.id
node src/cli.js stop
```

> **Unix / macOS 提示**：将上述 `--program` 换成你的 Shell（或直接省略，默认使用 `$SHELL` 或 `/bin/sh`），并用方式 B 的 `node src/cli.js attach demo` 手动附加。Unix 端到端行为尚未在实机完成完整验收，详见第 7 节。

### 发现实例与常驻 broker 提示

- `node src/cli.js info` 和 MCP 的 `terminal_info` 返回版本、平台、路径、能力、`runtimeId`、`brokerInstanceId`、`brokerRunning` 和 `health`。MCP 额外包含 `writeEnabled`。查询不会暴露令牌或启动 Broker。详见[常驻启动、保留和恢复](bridge/BROKER.md)。
- 所有需要共享同一批会话的终端和客户端，必须运行在**同一个操作系统用户**下，并使用**同一个 `VTB_RUNTIME_DIR`**（不设置时使用默认私有目录）。
- 如果某个短生命周期客户端会在退出时回收它拉起的子进程（可能连带结束自动启动的 broker），请先在一个长期保持打开的终端中运行：

  ```powershell
  node src/cli.js start --foreground
  ```

  桥接不会尝试提权、逃逸沙箱或脱离作业对象（job breakaway）。

---

## 4. 客户端接入指南

仓库按客户端提供了清晰的分层：

- `bridge/`：共享终端桥接本体（broker、CLI、人工视图、stdio MCP 适配器）。
- `codex/`：Codex 技能（同时包含共享桥接路由说明，以及面向 Windows Codex Desktop 原生内置终端的 Python 辅助脚本）。
- `antigravity/`：Google Antigravity（App、IDE、CLI）的便携 MCP 配置示例、技能与可选默认规则。

### 4.1 Codex

Codex 有两种工作方式，按需要选择（二者可并存）：

1. **接入共享桥接（推荐用于多客户端协作、持久托管会话与人工交接）**：直接通过本地 CLI 调用 `node <path-to-bridge>/src/cli.js`，或在 Codex 的 MCP 配置中注册第 4.3 节所示的 stdio MCP 服务。`codex/SKILL.md` 已经内置了共享桥接的发现、租约和交接规则。
2. **操作 Codex Desktop 原生内置终端（仅限 Windows）**：`codex/scripts/terminal.py` 仅依赖 Python 标准库，通过公开 Windows 控制台 API 读写当前 Codex Desktop 可见终端，保留人工接管能力。

**安装 Codex 技能：**

将 `codex/` **目录内的内容**复制到 `$CODEX_HOME/skills/codex-visible-terminal/`（未设置 `CODEX_HOME` 时为 `~/.codex/skills/codex-visible-terminal/`）。注意安装后的目录名应保持为 `codex-visible-terminal`。

在 Codex 中调用 `$codex-visible-terminal` 即可使用。原生 `terminal.py` 辅助脚本会检查当前权限配置（要求 `CODEX_PERMISSION_PROFILE` 为 `danger-full-access`）、目标 Shell 的父进程身份（需为受识别的 Codex Desktop GUI 进程）、Windows 会话、用户 SID 与令牌完整性级别，不请求提权。

详见 [codex/SKILL.md](codex/SKILL.md)。

### 4.2 Google Antigravity（App / IDE / CLI）

详细英文说明见 [antigravity/README.md](antigravity/README.md)。完整接入分为三步：

1. **准备桥接依赖**：在 `bridge/` 下完成 `npm ci`，并确认 `node src/cli.js --help` 可运行。保持 Antigravity 与桥接运行在同一 OS 用户和默认运行时目录下（不要随意分开设置 `VTB_RUNTIME_DIR`）。

2. **合并本地 stdio MCP 配置**：先备份已有 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`），再将 [antigravity/mcp_config.example.json](antigravity/mcp_config.example.json) 中的 `visible-terminal-bridge` 条目合并到现有的 `mcpServers` 对象中（保留你原有的其他 MCP 服务）。

   Windows 推荐写完整路径（把占位路径替换为你的实际路径）：

   ```json
   {
     "mcpServers": {
       "visible-terminal-bridge": {
         "command": "C:\\Program Files\\nodejs\\node.exe",
         "args": [
           "C:\\path\\to\\visible-terminal-bridge-for-agent-clients\\bridge\\src\\cli.js",
           "mcp",
           "--allow-write",
           "--agent",
           "antigravity"
         ]
       }
     }
   }
   ```

   - macOS / Linux 可将 `command` 设为 `"node"`（或 Node.js 可执行文件完整路径），`args[0]` 设为对应路径。
   - Windows 上显式填写 `node.exe` 完整路径，可避免 GUI 启动的 Antigravity 因 `PATH` 不同而找不到 `node`。
   - 建议给每个客户端起不同的 `--agent` 名称，方便在底部状态栏区分当前是谁持有租约。
   - 去掉 `--allow-write` 即为只读模式（仅发现和观察，不允许创建、输入或关闭）。

3. **安装技能（及可选规则）**：
   - 将 `antigravity/visible-terminal-bridge` 整个目录复制到全局 `~/.gemini/config/skills/visible-terminal-bridge/`（Windows 为 `%USERPROFILE%\.gemini\config\skills\visible-terminal-bridge\`），或项目级 `<workspace>/.agents/skills/visible-terminal-bridge/`。
   - 可选：如果你希望授权的交互式 SSH 操作默认优先使用本桥接，可将 [antigravity/rules/visible-terminal-bridge.example.md](antigravity/rules/visible-terminal-bridge.example.md) 复制为 `~/.gemini/config/rules/visible-terminal-bridge.md`（或追加到项目 `AGENTS.md` / `GEMINI.md`）。

**重载与快速验证：**

- **Antigravity App (2.x)**：在左侧 **Plugins > Installed > MCP Servers** 查看（若当前是 Knowledge Work 布局而看不到入口，可在 **Settings > General > Interface Layout** 切到 **Software Engineering**）。新加入的 stdio MCP 通常在下一轮对话自动加载；未出现时可在服务菜单中重启或重开应用。
- **Antigravity CLI**：在提示符内执行 `/mcp` 刷新并检查状态。
- **端到端自检**：调用 `terminal_info` 确认 `runtimeId`、`brokerRunning` 与 `writeEnabled` → `terminal_create` 建一个临时会话 → `terminal_acquire` → `terminal_input` 跑一条带 `observe` 标记的简单输出命令 → `terminal_attach` 弹窗并用 `terminal_focus` 请求聚焦 → 敲键盘验证人工接管与 `Ctrl+] g` 让权 → `terminal_close_view` 验证仅关闭视图且进程保留 → 完成后释放租约，或用 `terminal_close`（传精确 UUID、`lease` 与 `confirm: true`）结束临时会话。

### 4.3 其他支持 CLI 或 stdio MCP 的 Agent 客户端

#### 通用 stdio MCP 接入

桥接内置了基于官方 `@modelcontextprotocol/sdk` 的 stdio MCP 适配器。在支持本地 stdio MCP 的任意客户端中填入：

```json
{
  "command": "node",
  "args": [
    "/path/to/visible-terminal-bridge-for-agent-clients/bridge/src/cli.js",
    "mcp",
    "--allow-write",
    "--agent",
    "my-agent"
  ]
}
```

- 省略 `--agent` 时，适配器会自动生成 `mcp-<8位随机字符>` 作为名称。
- MCP 默认提供 10 个只读工具。加上 `--allow-write` 后再开放 10 个工具。每次操作由 Broker 校验实际权限。
- 通过 [`mcp --compact` 或 `vt-bridge --compact read UUID --since REV`](bridge/CLIENTS.md#smaller-agent-responses) 减少重复读屏。精简模式下，支持的 MCP 工具可传 `compact: false` 取回原始格式。应用增量时先按 `scrollUp` 上移，再替换 `changes` 标出的行。基线丢失时重新读全屏。
- 对不含敏感内容的 SOL 类日志，创建会话时用 [`new --capture-output`](bridge/OUTPUT.md) 或 `terminal_create` 的 `captureOutput: true` 开启每会话 16 MiB 内存缓冲。按字节游标分页，`limit: 0` 只查状态。长时间刷屏前另开采集进程执行 `output UUID --save NEW_FILE --follow`，把全文留在本地，模型只读需要的片段。缓冲覆盖或切换私密模式会导致缺口，不能将有缺口的日志判作完整。

| 工具名 | 作用 | 需要 `--allow-write` |
| --- | --- | --- |
| `terminal_info` | 发现运行时 ID、版本、Node/CLI 路径、能力及 MCP 写模式 | 否 |
| `terminal_list` | 列出会话、控制权和视图（可用 `status` 过滤 `active` / `exited` / `lost` / `all`） | 否 |
| `terminal_snapshot` | 读取当前渲染屏幕、光标和版本号（支持 `since` 增量与 `history`） | 否 |
| `terminal_wait` | 在不发送输入的情况下等待屏幕出现字面文本 | 否 |
| `terminal_events` | 读取结构化屏幕或等待一次屏幕、控制权变化 | 否 |
| `terminal_operation_status` | 按会话 UUID、操作 UUID 查询输入提交状态 | 否 |
| `terminal_secret_status` | 查看获授权引用的状态和有效期 | 否 |
| `terminal_logs` | 分页查询授权审计元数据 | 否 |
| `terminal_output` | 按会话 UUID 分页读取已开启捕获的 PTY 输出，检查 `gap` 后将 `next` 作为下一页的 `after` | 否 |
| `terminal_replay` | 分页读取获授权的录制记录 | 否 |
| `terminal_create` | 创建受权 PTY（支持 `envRefs` 与 Windows `wsl: true`） | 是 |
| `terminal_attach` | 在 Windows Terminal 中打开窗口或标签页视图（`tabOf` / `requestId`） | 是 |
| `terminal_focus` | 按 `viewId` 请求并验证前台聚焦 | 是 |
| `terminal_close_view` | 仅断开指定视图，保留底层 PTY、其他视图和控制权 | 是 |
| `terminal_acquire` | 在会话空闲时申请输入租约 | 是 |
| `terminal_renew` | 配合当前租约和控制权代次续租 | 是 |
| `terminal_input` | 在租约下发送 `line` / `text` / `keys`（三选一），可选 `observe` | 是 |
| `terminal_release` | 释放租约，不关闭或中断会话 | 是 |
| `terminal_close` | 在明确授权下结束指定会话（运行中需精确 UUID、`confirm: true` 和当前租约） | 是 |
| `terminal_forget` | 删除已退出或丢失的会话及其最后屏幕记录 | 是 |

#### 通用 CLI 接入

没有 MCP 的客户端直接调用同一个 CLI 即可，所有命令均输出 JSON：

1. 运行 `node <path-to-bridge>/src/cli.js info`（或已配置的 `vt-bridge info`）获取 `nodePath`、`cliPath`、`runtimeDirectory` 与 `capabilities`，**无需**枚举或检查系统进程命令行。
2. 保持与人类和其他客户端相同的 `VTB_RUNTIME_DIR`。
3. 先 `list --status active` 与 `read` 确认会话身份和当前状态，再按 `acquire` → `line`/`text`/`key` → `release` 流程操作。

---

## 5. 创建、多开、交接、关闭窗口与关闭会话的区别

### 5.1 创建会话（`new` / `terminal_create`）

- 首次调用时，若本地 `broker` 尚未运行，会自动拉起它。
- 新建的会话**初始是无头的**（`viewerCount: 0`），不会自动弹窗。
- 名称可选（不指定时取 UUID 前 8 位）；如指定，不可为空、不可是 UUID 格式，且不能与当前仍保留的会话重名（包括已退出但尚未 `forget` 的会话）。
- 默认尺寸为 100 列 × 30 行（允许范围：`cols` 2–1000、`rows` 1–500）。
- 默认程序：Windows 为 `powershell.exe`；Unix 为 `$SHELL` 或 `/bin/sh`。

### 5.2 窗口多开与视图管理（`open` / `terminal_attach` vs `attach`）

在 Windows 上，`open`（MCP 为 `terminal_attach`）通过 `wt.exe` 打开专门的 [Windows Terminal 窗口或标签页](https://learn.microsoft.com/en-us/windows/terminal/command-line-arguments)：

```powershell
# 打开独立窗口（视图 A）
$view = node src/cli.js open $session.id | ConvertFrom-Json

# 在视图 A 所在的同一个 Windows Terminal 窗口里新增标签页（视图 B，仍共享同一个 PTY）
$tab = node src/cli.js open $session.id --tab-of $view.viewId | ConvertFrom-Json

# 给同一个会话额外再开一个独立窗口（使用不同的 request-id）
$extra = node src/cli.js open $session.id --request-id second-window | ConvertFrom-Json

# 请求将某个视图切到前台并验证结果
node src/cli.js focus $view.viewId

# 仅关闭标签页视图 B（视图 A、PTY 进程和当前租约都不受影响）
node src/cli.js close-view $tab.viewId
```

关键规则：

- **同一会话多开 vs 独立会话**：上面示例开的是“同一个 PTY 的多个视图”。如果你需要一个**独立的 Shell 和独立控制权**，请先 `new` 新会话，再对新会话执行 `open`。
- **并发与重复打开自动去重**：相同的会话、视图类型（窗口或标签页）、只读模式、目标窗口与 `requestId`（默认 `default`）会共享同一个 `opening` 或 `attached` 视图。确需再开一个副本时，传入不同的 `--request-id` / `requestId`。
- **`tabOf` 的目标要求**：必须是**已附加且由桥接启动**的视图 ID（手动 `attach` 的终端不能作为 `--tab-of` 宿主）。
- **12 秒握手与失败隔离**：`open` 最多等待 12 秒完成认证附加与首帧渲染确认。请检查返回的 `state`；失败时返回 `state: "failed"` 及具体原因（如 `LAUNCH_FAILED`、`ATTACH_TIMEOUT`、`UNSUPPORTED_HOST`、`UNSUPPORTED_PATH`、`TAB_HOST_CHANGED`），底层 PTY 不会退出，过期握手也不会在之后偷偷连上。`list` 的 `views` 数组会保留 `opening`、`attached`、`failed`、`disconnected` 记录供排查。
- **主视图（`primary`）决定尺寸**：多个视图同时附加同一会话时，按握手顺序第一个有调整尺寸权限的视图为 `primary`，PTY 窗口尺寸跟随它缩放；主视图断开时，下一个仍连接且有调整尺寸权限的视图会自动继任 `primary` 并同步 PTY 尺寸。
- **聚焦（`focus` / `terminal_focus`）不强抢**：Windows 借助 PowerShell、UI Automation 和 [Win32 前台窗口 API](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setforegroundwindow) 校验，并在附加就绪时绑定 HWND、WT 进程 PID 与标签页 Runtime ID（因此用户改标题或拖动重排标签页也不会定位错）。桥接**绝不**模拟按键强行抢焦点，请始终检查返回的 `focused` 与 `reason`（例如系统拒绝时会返回 `foreground-denied`，其他可能原因包括 `tab-selection-unsupported`、`window-unavailable`、`unsupported-host`、`focus-unavailable`、`disconnected`）。
- **手动 `attach SESSION`**：在任意交互式终端运行，视图类型为 `manual`，不依赖 `wt.exe`；对其调用 `focus` 会返回 `unsupported-host`。

### 5.3 操作权交接（Control / Lease）

每个会话有三种控制状态，每次切换时 `generation` 递增：

- `available`（空闲）：没有控制者，任何授权 Agent 都可通过 `acquire` 申请租约。
- `agent` 按授权主体持有写租约，默认 5 分钟有效。续租需提交 `lease` 和当前 `generation`，过期后旧租约失效。详见[输入仲裁](bridge/INPUT.md)。
- `human` 由一个人工视图持有。若该视图意外断开，另一授权人工视图可按 `Ctrl+] t` 取回控制。交还后 Agent 要重新申请租约、读取最新屏幕，再提交输入。

**人类附着视图中的按键规则：**

| 按键 | 行为 |
| --- | --- |
| 实时交互视图中的普通按键 | 优先接管 Agent 并转发输入。其他人工视图已持有控制权时，先显式接管。 |
| `Ctrl+] g` | 交还当前输入上下文，包括未提交的半行，不会自动按回车。 |
| `Ctrl+]` 然后 `t` | 主动接管控制权，但**不**向 Shell 发送任何字符 |
| `Ctrl+]` 然后 `d` | 仅断开当前视图，底层会话和进程继续运行 |
| `Ctrl+]` 然后 `Ctrl+]` | 向底层程序发送字面上的 `Ctrl+]` |

补充：

- 被动打开窗口观看**不会**抢占 Agent 租约；外层终端自动产生的焦点进出事件（`\x1b[I` / `\x1b[O`）会被过滤，不会被误判为人类按键。
- 控制权切换**永远不会**中断正在运行的命令。
- 租约失效后不能复用旧租约；人类让权后，Agent 必须先重新 `acquire` 获取新租约并读最新屏幕再继续操作。

### 5.4 一张表看清“关窗口、放租约、关会话、删记录、停服务”

| 操作 | 命令 / MCP 工具 | 影响底层 PTY 进程？ | 影响其他视图？ | 对输入租约的影响 | 关键说明 |
| --- | --- | --- | --- | --- | --- |
| **关闭单个视图** | `close-view VIEW_ID` / `terminal_close_view` / 视图内 `Ctrl+] d` | **否** | **否** | **不变** | 仅断开该视图；手动终端返回原命令行，独立 WT 窗口按宿主 close-on-exit 随进程退出而关闭，桥接不强杀终端软件本身。 |
| **释放租约** | `release SESSION --lease LEASE` / `terminal_release` | **否** | **否** | 变为 `available` | 不关窗口、不杀进程，仅交出输入权。 |
| **关闭会话** | `close SESSION` / `terminal_close` | **是（终止）** | **是（关闭）** | 会话退出后归为 `available` | 最多等 5 秒并返回 `status`、`exit`、`pending`（仍为 `pending` 时可继续查或按 ID 重试）。CLI 可用名称或 UUID；MCP 对运行中会话必须提供**精确 UUID**、`confirm: true` 和**自己持有的有效租约**。对已退出 ID 重复调用安全幂等。 |
| **忘记会话** | `forget SESSION_ID` / `terminal_forget` | 仅限已退出或丢失的会话 | 清除记录 | — | 默认保留最近结束的 32 个会话，请在忘记、自动清理或停止前保存证据。 |
| **停止 Broker** | `stop`（仅 CLI） | 拒绝有活跃会话时停止 | — | — | 会话正在启动、运行或关闭时拒绝停止。正常停止后清理注册和凭据。 |

> **退出时的小细节**：如果底层进程是自然退出，桥接会保留人类手动 `attach` 的视图并在底部状态栏显示退出码（按任意键后退出）；如果是显式 `close` 终止会话且退出已完成，所有视图（含手动视图）都会被断开。

---

## 6. 状态栏、敏感环境变量、自动等待与执行回执

### 6.1 底部状态栏与窗口标题

底栏只占一行。蓝色 `AGENT codex` 或 `AGENT antigravity` 显示实际控制者的名称。绿色 `YOU` 表示你正在输入，`HUMAN` 表示另一个窗口有人控制，黄色 `AVAILABLE` 表示可以申请控制。只读和私密视图会单独标记。会话和视图的短 ID 在窗口标题中。

默认人类优先，直接输入就能接管。担心滚轮、误按或粘贴打断 Agent 时，可以在打开视图的客户端环境中设置 `VTB_AUTO_TAKEOVER=0`。只有 Agent 正持有租约时，才需要先按 `Ctrl+]` 再按 `t`，等底栏显示 `YOU` 后输入。之前被拦下的内容会丢弃。无人控制时仍可直接输入。设为 `1` 或移除设置即可恢复默认。详见[配置范围](bridge/VIEWER.md#automatic-takeover)。

平时只提示当前可用的操作。按 `Ctrl+]` 再按 `t` 接管，按 `Ctrl+]` 再按 `g` 交还当前输入。交还不会发送回车，Agent 需要重新获取租约。按下 `Ctrl+]` 后，底栏会展开其他快捷键。

- 旁观时用 `attach SESSION --read-only` 或 `open SESSION --read-only`。只读视图不写入或控制共享尺寸。
- 按 `Ctrl+]` 后松开，再按 `c` 冻结以便使用宿主的复制功能，`u` 或 `j` 翻页，`l` 返回实时视图。
- `p` 请求私密输入。确认状态栏已进入私密模式后再输入。`P` 请求恢复公开显示，屏幕或历史仍有残留时继续保密。详见[原生视图](bridge/VIEWER.md)和[私密交互](bridge/SECRETS.md)。
- 观察时可使用 `terminal_events`。发出操作前保存唯一的 `operationId`。若回执丢失，用 `terminal_operation_status` 查询。结果未知时核实实际执行情况，避免重复操作。

### 6.2 敏感环境变量一次性注入（`secret --stdin`）

当你需要把凭据交给一个支持环境变量的**受信任新程序**时，不要把密码放进命令行参数、MCP 参数、交互式键盘输入或日志文件里。改用 `secret --stdin`：

- 必须通过**管道**传入（不接受 TTY），内容为单行非空 UTF-8 文本，最大 **8192 字节**，不允许包含 `\0`、`\r`、`\n`（末尾的一个 `\r\n` 或 `\n` 会被自动去掉）。
- 仅返回 `{ "ref": "<UUID>", "expiresAt": "<ISO时间>" }`。秘密值只保存在 `broker` 内存中，最多保留 **5 分钟**。
- **一次性消费**：通过格式校验的启动尝试会立刻消费该请求里的全部引用——**即使程序启动失败也不退回**。
- **没有**通过 MCP 注册或读取秘密值的工具。
- 环境变量名须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`，不能重复，也不能覆盖保留名称：`__proto__`、`TERM`、`WSLENV`、`VTB_RUNTIME_DIR`、`VTB_CREDENTIAL_FILE`、`CODEX_PERMISSION_PROFILE`（大小写不敏感）。

**PowerShell 7 示例（配合 `ipmitool -E` 启动受权 SOL 控制台）：**

参考 [ipmitool 手册](https://github.com/ipmitool/ipmitool/blob/master/doc/ipmitool.1.in) 的 `-E` 选项，以及 Windows 下 [WSLENV 的 `/u` 标志](https://learn.microsoft.com/en-us/windows/wsl/filesystems)。请将 `<host>` 和 `<user>` 替换为经授权的非敏感标识：

```powershell
# PowerShell 7 支持 -MaskInput 进行无回显本地输入
$ref = (Read-Host -MaskInput 'Operator password' | node src/cli.js secret --stdin | ConvertFrom-Json).ref

# --wsl 仅在 Windows 可用，会把引用变量名以 NAME/u 追加到子进程的 WSLENV 中
node src/cli.js new --name console --program wsl.exe --env-ref "IPMITOOL_PASSWORD=$ref" --wsl -- --exec ipmitool -I lanplus -H <host> -U <user> -E sol activate
```

- 原生 Windows 或 Unix 程序不需要 `--wsl`，直接重复传 `--env-ref NAME=REF` 即可。
- 通过 MCP 创建时，使用 `terminal_create` 传入 `envRefs: { "IPMITOOL_PASSWORD": "<一次性 ref>" }`（Windows 传给 WSL 时加 `wsl: true`），**绝不要**传真实密码。
- **安全边界**：未使用的 `ref` 本身也属于敏感凭据；此机制**不能**修改已运行 Shell 的环境变量，也不能阻止子进程主动打印该变量、阻止其子孙进程继承，或阻止同权限/特权进程检查。

### 6.3 自动等待与观察模式

你可以单独调用只读等待，也可以在发送输入时顺带等待结果：

- **单独等待**：`node src/cli.js wait demo --text MARKER [--timeout 10000] [--after REV]`（MCP 为 `terminal_wait`）。等待屏幕上出现字面文本 `MARKER`；会话若先退出则返回 `matched: false, reason: "exited"`。
- **输入前版本校验**：`line` / `text` / `key` 支持 `--expect REV`（MCP 为 `expectRevision`）。若屏幕在读屏之后已经变化，则拒绝写入并返回 `SCREEN_CHANGED`。
- **输入后观察（四选一）**：

| CLI 参数 | MCP `observe` 参数 | 结束原因 `reason` | 触发条件 |
| --- | --- | --- | --- |
| `--observe` | `{}` | `observed` | 屏幕发生下一次 revision 变化 |
| `--until MARKER` | `{"text":"MARKER"}` | `matched` | 之后的屏幕中出现字面文本 `MARKER` |
| `--quiet 250` | `{"quietMs":250}` | `quiet` | 先出现变化，随后连续 250 ms 无新 revision |
| `--until-exit` | `{"exit":true}` | `session-exited` | PTY 进程退出（附带 `exit` 状态） |

规则提示：

- `--timeout` / `timeoutMs` 默认 **10000 ms**，允许范围 **1–300000 ms**；`quietMs` 必须为正整数且严格小于 `timeoutMs`。
- 等待期间如果 PTY 进程退出，也会提前返回 `session-exited`。
- 输入写入完成后，观察阶段变成**纯只读**（即使中途人类接管了会话也不会中止观察）。
- 观察超时返回 `reason: "timeout"` 和当前快照；桥接**绝不会**自动重发输入或重新申请租约。遇到超时请先看 `snapshot` 判断实际状态。

### 6.4 执行回执与读屏差异

- **不带观察参数（快速回执）**：返回 `{ "submitted": true, "session": "<uuid>", "revision": <写入前版本号> }`。这**只代表数据已写入 PTY**，不代表命令已经完成或成功。
- **带观察参数（扩展回执）**：额外包含 `beforeRevision`、`reason` 和完整 `snapshot`（含最新 `revision`、`control`、`cursor`、`buffer`、`lines`、`status`、`exit` 等）。
- **重要提醒**：回显、屏幕变化、`quiet` 静默、甚至 `matched` 命中文本，**都不足以单独证明命令执行成功**。请使用不在命令回显和历史中的唯一标记、实际输出内容、退出码或测试工具自身的结果来确认。
- **增量读屏与历史**：
  - `read demo --since REV`（MCP `since`）：当该 `REV` 仍在最近 **8 次**快照缓存内、buffer 类型与窗口尺寸未变且未请求 `history` 时，返回 `incremental: true` 和逐行差异 `changes`。
  - `read demo --history 50`（MCP `history`）：返回最多 **1000 行**滚动历史（`history`）。

### 6.5 常用输入与按键速查

- `line SESSION --lease LEASE --text COMMAND`：发送单行命令并追加回车（`COMMAND` 中不能包含 `\r` 或 `\n`，不支持 `--stdin`）。
- `text SESSION --lease LEASE (--text TEXT | --stdin)`：原样发送普通文本，不自动回车。注意 `--stdin` 是普通 PTY 输入，可能会被回显和记录，**不要**用于传密码。
- `key SESSION --lease LEASE KEY...`：按顺序发送命名按键，支持：
  - `enter`、`tab`、`esc` / `escape`、`backspace`
  - `up`、`down`、`left`、`right`、`home`、`end`、`delete`、`insert`、`pageup`、`pagedown`
  - `f1`–`f12`
  - `ctrl-a`–`ctrl-z`（不区分大小写，`+` 会被视同 `-`）

完整命令列表可随时运行 `node src/cli.js --help` 查看。

---

## 7. 已验证平台、功能限制与权限模型

### 7.1 已验证平台与测试结果

| 平台 / 组件 | 状态 | 说明 |
| --- | --- | --- |
| **Windows 11（`bridge/`）** | 本机验收 | `npm test` 覆盖实际 PTY、CLI、MCP 和交接。`npm run test:windows` 增加真实窗口、标签页、聚焦结果和跨视图存活检查。其余原生平台请按[验收矩阵](bridge/RELEASE.md)分别记录。 |
| **Windows Codex Desktop（`codex/scripts/terminal.py`）** | **仅限 Windows** | 针对 Codex Desktop 托管的 `powershell.exe` / `pwsh.exe` / `cmd.exe` 设计，使用 Windows 公开控制台 API。 |
| **Unix（Linux / macOS）** | **待端到端验证** | 底层 `node-pty`、Unix domain socket 权限校验及代码路径已实现，但仍需要独立的实机端到端验收；`open`、`focus` 和 `--wsl` 目前仅限 Windows。 |

在本地跑测试（均使用私有临时运行目录，不连接任何远端硬件）：

```powershell
cd bridge
npm test              # 核心 CLI、PTY、人工视图、MCP、秘密引用、生命周期测试
npm run test:windows  # 额外拉起真实 Windows Terminal 窗口与标签页测试（运行期间请勿占用桌面）
```

### 7.2 当前功能限制

- **渲染与交互范围**　支持文本、样式、光标、结构化网格、只读观察、历史浏览和受支持的 TUI 鼠标模式。图像协议不在当前能力内。审计和录制需要授权并单独开启，详见[客户端使用说明](bridge/CLIENTS.md)。
- **Windows 路径限制**：`wt.exe` 会把分号 `;` 解析为命令分隔符；若 `node.exe`、`cli.js` 或 `VTB_RUNTIME_DIR` 路径中包含 `;`，`open` 会返回 `UNSUPPORTED_PATH`。
- **平台限定能力**：自动开窗/标签页（`open` / `terminal_attach`）、`focus` 和 `--wsl` 仅在 Windows 可用；非 Windows 下 `info.capabilities` 会报告 `viewerHost: null`、`focus: false`、`wsl: false`，仍可使用手动 `attach`。
- **操作系统前台限制**：`focus` 在 Windows 上可能返回 `foreground-denied` 或 `tab-selection-unsupported`，这是预期内的显式负结果，桥接不会模拟按键强行绕过。
- **上游依赖注意**：`node-pty` 的 `useConptyDll` 在上游标注为实验性；Windows 上 PTY 退出后，原生 worker 句柄可能偶有延迟释放。
- **环境变量注入范围**：`envRefs` 只能用于新建会话的进程，无法修改已有交互式 Shell 的环境。

### 7.3 权限与安全模型

- **仅本地 IPC，无网络监听**：broker **从不**监听 TCP 端口，只使用本地 Windows 命名管道（`\\.\pipe\visible-terminal-bridge-<哈希>`）或 Unix domain socket（`<runtimeDir>/bridge.sock`）。
- **私有运行时目录和客户端凭据**。默认目录为 Windows `%LOCALAPPDATA%\VisibleTerminalBridge` 或 Unix `$XDG_RUNTIME_DIR/visible-terminal-bridge-<uid>`（回退至临时目录）。[协议 2](bridge/PROTOCOL.md) 的 `broker.json` 仅保存发现信息。[各身份的凭据](bridge/ACCESS.md) 分开存放。通过 `VTB_CREDENTIAL_FILE` 选择授权身份，Broker 统一校验直连、CLI 和 MCP 请求的权限和范围。
- **多实例隔离**：可通过 `VTB_RUNTIME_DIR` 指定独立运行时目录；未授权隔离时，所有参与者须指向同一目录。
- **角色与授权**。操作者可以向 `observer` 授予读屏和被动附加权限，向 `human` 另行授予输入和调整尺寸权限，向 `agent` 授予指定 PTY 和视图操作权限。本地 `control` 身份还可管理凭据、注册秘密值和停止服务。客户端只能缩小已获授权，详见[权限表](bridge/ACCESS.md)。
- **不提权、不绕过沙箱**：broker 和 PTY 继承启动用户的权限，从不请求提权；如果环境变量 `CODEX_PERMISSION_PROFILE` 存在且（去掉前导 `:` 后）不是 `danger-full-access`，CLI 和 broker 会直接以 `RESTRICTED_PROFILE` 拒绝操作。**不得**将本桥接用于绕过被客户端沙箱拒绝的操作。
- **租约是协作协调，不是 OS 隔离**：输入租约用于协调同一授权用户下的合作客户端（防止误操作和互相覆盖），无法抵御运行在同一 OS 用户下的任意恶意进程。
- MCP 写模式必须显式配置 `--allow-write`。关闭运行中的会话需要精确 UUID、`confirm: true` 和当前 MCP Agent 的有效租约。`forget` 仅允许清理已退出或丢失的会话。

---

## 8. 延伸阅读

- [英文总览 README](README.md)
- [桥接详细英文说明（bridge/README.md）](bridge/README.md)
- [Google Antigravity 集成说明（antigravity/README.md）](antigravity/README.md)
- [Codex 技能说明（codex/SKILL.md）](codex/SKILL.md)

---

## 9. 许可证

本项目采用 [Apache License 2.0](LICENSE) 开源许可。
