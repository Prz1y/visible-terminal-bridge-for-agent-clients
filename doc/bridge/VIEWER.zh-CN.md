# 原生终端视图

[English](VIEWER.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

**会话**负责运行程序，**视图**负责显示和操作。多一个人看同一屏，就加一个视图。想要在 SSH 测试时[另外看串口输出](SIT.zh-CN.md)，就再建一个会话。

在源码 `bridge/` 或安装包根目录运行下面的示例，使用协议 3 的配套客户端、已获授权的凭据和目标会话的运行目录。以下假设已有名为 `demo` 的会话。重名时请用准确的会话 UUID。查看器呈现 Broker 的[结构化屏幕](SCREEN.zh-CN.md)。

## 打开窗口或标签页

每个终端选一条命令执行。第一条只旁观，无法输入或调整共享尺寸。第二条允许有权限的人接管。

```powershell
node src/cli.js attach demo --read-only
node src/cli.js attach demo
```

每条命令在独立交互终端中运行。也可以在已有的交互终端中手动连接，包括本地 Agent 客户端提供的终端。Windows 上，有 `open` 权限的调用方可以申请专用的 Windows Terminal 窗口或其中的标签页。

```powershell
$a = node src/cli.js open demo | ConvertFrom-Json
if ($LASTEXITCODE -or $a.state -ne 'attached') { throw 'Check the demo session and window' }
$watch = node src/cli.js open demo --tab-of $a.viewId --read-only | ConvertFrom-Json
if ($LASTEXITCODE -or $watch.state -ne 'attached') { throw 'Check the host window and tab' }
node src/cli.js list
node src/cli.js focus $watch.viewId
node src/cli.js close-view $watch.viewId
```

Windows Broker 依次检查 `VTB_WT_PATH` 指定的 `wt.exe` 本地绝对路径、WindowsApps 别名和 `PATH` 内的本地绝对目录。需要指定路径时，在启动 Broker 前设置。窗口能否置前由系统决定。

## 创建时自动打开视图

这条命令创建会话并申请窗口，异常退出时保留最终画面。若开窗失败，保留 `$task.id`，用 `node src/cli.js open $task.id` 重新打开已有会话。

```powershell
$task = node src/cli.js new --name task --attach --hold-on-exit onError | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($task.attachError) { $task.attachError } else { $task.view }
```

首个窗口打开后，用 `new --attach --tab-of $task.view.viewId` 可以给另一个程序新建标签页。如果是想旁观**同一个**程序，用 `open $task.id --tab-of $task.view.viewId --read-only`。

设置 `VTB_AUTO_ATTACH=1`（或 `true`）可以默认启用 CLI `new` 和 MCP `terminal_create` 的创建时开窗。CLI 的 `--attach` 和 `--no-attach` 可以覆盖此默认值。MCP 的启动参数 `--auto-attach` 可直接启用，即使环境变量设为关闭。MCP 调用中的显式 `attach: true` 或 `attach: false` 优先。关闭值为 `0` 和 `false`。启用开窗时可在 `attachOptions` 中指定 `tabOf`、`readOnly` 和 `requestId`。

创建成功始终返回 PTY。请求开窗时，`view` 记录已完成的连接，`attachError` 记录开窗失败原因。平台不支持或开窗失败时，PTY 可能仍在运行。核对精确的会话 ID 后可通过 `open` 再次打开。使用同一个创建 `operationId` 重试会复用原创建和开窗回执，请通过 `list` 查询当前视图状态。创建和打开视图不会申请输入控制权。

## 退出后保留视图

可选的 `create.holdOnExit`（CLI `--hold-on-exit`）。

| 值 | 自然结束时 Broker 启动的窗口 |
| --- | --- |
| `never`（默认） | 分离。 |
| `onError` | 非零退出码、收到退出信号或 PTY 丢失时保留最终画面。 |
| `always` | 所有自然退出和丢失均保留最终画面。 |

符合保留策略时，进程若在窗口连接前退出，查看器会以只读模式打开最终画面。已有手动视图自然退出时同样保留最终画面。任何保留视图均为只读，显式关闭会话时分离其视图。交互私密输入仍处于激活状态时，退出会分离查看器，终端内容仍受限制。对私密环境变量引用会话，已有披露权限的本地操作员可查看最终画面，私密会话仍无法回看历史或进入复制模式。

Broker 在所有已退出会话中至多自动保留 `VTB_RETAIN_VIEWS` 个窗口（默认 16）。达到上限时，最早符合淘汰条件的保留窗口会分离。正在为新标签页提供宿主的视图受保护。每个会话仍独立受 `VTB_MAX_VIEWS` 限制，手动视图不占自动保留队列。可从分离原因中查看 `HELD_VIEW_LIMIT`。最终画面仍受会话保留上限制约。

退出后，底栏显示退出码或 PTY 丢失状态及本地时间。用滚轮或 **PgUp/PgDn** 回看获准历史，按 **Ctrl+] c** 进入复制模式，**Esc** 返回最终画面。在最终画面按 **Enter**、**q** 或 **Ctrl+] d** 关闭视图，复制模式下忽略 Enter 和 q。其他按键、鼠标、粘贴及调整窗口尺寸不再操作 PTY。

## 身份与尺寸

- 手动旁观时，在 `hello` 请求 `role: "observer"`，再用精确会话 ID 调用 `attach`。Broker 取凭据授权和 observer 权限的交集。查看器需要 `read` 和 `attach`，本地历史还需要 `history`。没有 `human-input` 的查看器不能成为主视图、调整尺寸、接管或交还控制权。
- 桌面旁观使用 `open({session, readOnly: true})`。通常使用 observer 连接绑定此次启动。私密环境变量引用会话可以将已有披露权限的本地操作员绑定到只读视图，Broker 独立于登录角色强制执行只读交互限制。待连接视图会拒绝不匹配的认证模式。运行中的会话默认使用交互模式。复用条件包括模式、接管策略、会话、窗口或标签页类型、目标窗口和请求 ID。
- 将标题中的短会话 ID 和完整视图 ID 与 `list` 对照。Broker 用唯一启动标题绑定 Windows Terminal 窗口句柄、进程 ID 及 UI Automation 标签页 ID。即使 Windows 无法提供全部三个标识，视图仍可能正常渲染。
- 首个连接且有 `resize` 权限的交互查看器控制 PTY 尺寸，预留一行显示状态。接替者沿用自己的最后尺寸。其他终端显示同一网格的左上区域，按单元格边界裁剪或补空白。被裁掉或原本隐藏的光标保持隐藏。即使只有一个旁观视图，也不能设置共享尺寸。
- `opening` 持续到渲染握手完成。`attached` 表示查看器已确认渲染。建立连接期间无法输入或接管，Ctrl+] d 仍可分离，此时调整的尺寸会在确认后应用。`failed` 或 `disconnected` 时检查 `reason`。连接丢失时结果未知，核对 Broker 实例和会话 ID，若会话仍在运行就重新连接。不会重放输入。进程确认退出和丢失 PTY 所有权是两种不同的结果。

## Windows 焦点

`focus` 和 `terminal_focus` 需要原窗口、进程和标签页。可在原窗口内追踪改名或调序后的标签页，不会按标题或位置选择替代项。桥接器短暂等候最小化窗口恢复及目标标签页选中。窗口已在前台或准备期间前台窗口发生变化时，跳过激活。

每次请求都检查 `focused` 和 `reason`。成功表示在最终检查时，目标标签页确实处于选中状态，窗口可见、未最小化且在前台。聚焦不会获得输入控制权。

- `foreground-denied` 表示标签页已选中，但窗口不在前台或仍最小化。桥接器会请求任务栏闪烁三次。单击对应 Windows Terminal 窗口，核对视图 ID 后再输入。
- `tab-selection-unsupported` 表示无法识别原标签页或确认其已被选中。请手动选择标签页。
- `window-unavailable` 表示无法识别或恢复窗口。打开另一个视图前先用 `list` 查看视图状态。

## 自动接管

默认人工输入优先。`VTB_AUTO_TAKEOVER=1` 或未设置时，在交互视图输入会立即从 Agent 手中接管。若设置 `VTB_AUTO_TAKEOVER=0`，Agent 持有租约期间必须按 **Ctrl+]** 再按 **t**。等显示 `YOU` 再输入。被阻止的按键、中断、粘贴或鼠标报告会丢弃，不会在稍后补发。进入私密模式前也受这一限制。租约过期或释放后，第一个普通按键立即生效。

- 把设置放入用于 `open` 或手动 `attach` 的 CLI 环境或 Node 环境文件。stdio MCP 使用原有服务环境，例如 `"env": { "VTB_AUTO_TAKEOVER": "0" }`。编辑环境后只需重启对应的适配器。设置对新视图生效，旧视图不再需要时可分离。
- 若 Broker 启动时值为 `0`，所有新交互视图都需要快捷键接管，包括自动启动的 Broker。要按客户端选择偏好，先以默认值启动共享 Broker。取消设置或设为 `1` 可对新视图使用默认行为。
- 只读访问、私密输入和人工明确交接规则保持不变。另一人工视图仍须显式接管。

协议允许在打开或手动连接时提供 `autoTakeover: false`。Broker 将策略绑定到视图并在 open/attach 回复中报告限制。重复打开只会复用策略匹配的视图。客户端默认省略该字段。关闭自动接管时应使用匹配版本。遇到旧 Broker 拒绝时，不要降低保护条件重试。

## 滚轮回看

在终端内向上滚动就能看历史。具备 `history` 权限时，第一次向上滚会在当前窗口冻结画面，最多读取 1,000 行历史。每滚一格移动 3 行，其他窗口和程序继续运行。底栏显示 `History` 以及相对冻结画面回看的行数。向下滚到底或按 **Esc**，即可看到最新输出。回看期间普通按键不会发给程序。

如果回看时程序退出或 PTY 丢失，保留的手动或自动窗口会退出冻结状态，显示最后可用的画面。PTY 丢失时无法确认退出码。

需要选中文字时，先按 **Ctrl+]**，松开后按 **c**，就能在当前位置进入复制模式，暂停鼠标上报。选中文字后用宿主终端的复制命令。也可以从实时画面直接用这个快捷键。用 **PgUp/PgDn** 翻页，按 **Esc** 返回实时画面。如果宿主不支持滚轮回看，请用这组快捷键。

滚轮回看需要宿主支持 SGR 鼠标上报，并且程序使用普通屏幕。私密会话和备用屏幕不提供滚轮历史。横向滚动会被忽略。即使你已接管，滚轮报告也不会传给 TUI。

在 Windows 上，Node 20 等旧版本进入原始输入模式后可能丢弃鼠标报告。查看器会在这类版本上调用一次 Windows PowerShell，只为自己的控制台输入句柄启用 VT 输入，不修改 Windows Terminal 设置。如果底栏显示 `Wheel unavailable`，键盘仍然可用，按 **Ctrl+]** 再按 **c**，用 **PgUp/PgDn** 翻页。

## 键盘和内容披露

使用 [miniterm](SIT.zh-CN.md#串口控制台) 时，想保留连接就按 `Ctrl+] d` 离开视图。要用默认按键退出 miniterm，先接管，再连按两次 `Ctrl+]`。第一次进入 VTB 快捷键模式，第二次才把一个 `Ctrl+]` 发给串口程序。

底栏的两组快捷键共用一个前缀。看到 `Ctrl+] c Copy  t Take over` 时，先按 **Ctrl+]**，松开后按 **c** 进入复制模式，或按 **t** 接管。接管后，`t Take over` 会换成 `g Hand off`。窄窗口优先保留控制者和接管或交还提示，名称末尾的 `~` 表示已缩短。`YOU` 表示你已接管，`HUMAN` 表示另一个窗口的人正在操作，`HUMAN OFFLINE` 表示该窗口已断开。只读视图提示查看历史。私密视图持续显示 `PRIVATE`。

按下 **Ctrl+]**，松开后再按一个键。等待第二个键时，状态行展开显示可用命令。

| 按键 | 作用 |
| --- | --- |
| `c` | 在本地冻结画面，停用鼠标上报。选中文字后使用宿主的复制命令。 |
| `u`、`j` | 在获准的最多 1,000 行回滚历史中上翻或下翻。冻结时也可用 Page Up 和 Page Down。 |
| `l` | 恢复实时显示。冻结时按 Escape 同样有效。 |
| `d` | 只分离此视图。 |
| `t` | 人工接管，不往 PTY 输入字符。 |
| `g` | 交出当前输入现场，包括没编辑完的行。下一个 Agent 必须申请租约并重新读取屏幕。 |
| Ctrl+] | 将字面 Ctrl+] 发送给程序。 |
| `p` | 使用 `private-input` 权限申请私密输入。确认后再输入。 |
| `P` | 请求安全恢复共享，或取消尚未确认的私密请求。 |

观看、复制和翻页不会影响 Agent 租约。冻结期间普通按键留在本地。交互视图处于实时状态时，实际键盘输入或用户主动触发的受支持鼠标事件默认会从 Agent 手中接管。若另一人工视图持有控制权，则必须显式接管。交接不发送 Enter、中断或行编辑命令。状态栏显示控制者、写入方断开、到期及私密状态。

每次提交私密输入都带有标记，Broker 会核对当前视图。进入私密模式申请失败时，后续输入会被阻止，直到重试或明确取消。切换披露状态时，查看器清空本地副本并使尚未返回的历史请求失效。已有旁观者会看到暂停通知。私密期间 Broker 可能拒绝新连接。退出前需由可信程序清空屏幕及历史。`PRIVATE_RESIDUE` 表示仍限制访问。查看器不会自行复制文字到系统剪贴板。宿主剪贴板历史、日志、录屏和已在查看器外披露的数据仍由操作员管理。

## 终端支持范围

- 屏幕使用结构化字形、宽度、颜色和样式，回滚历史为纯文本。最终显示取决于宿主字体及 Unicode 支持。
- Tab、Enter、Escape、Ctrl+C 和方向键遵循当前应用的输入模式。宿主快捷键可能拦截组合键。焦点报告和设备应答不会接管。只有 Broker 回应应用的终端查询。单个 Escape 等待 30 ms 后发送，之后到达的续字节无法与新输入区分。不完整的 CSI 和 SS3 序列会等待补全，包括宿主将单独的 Alt+[ 或 Alt+O 编码成对应前缀时。
- 支持括号粘贴的宿主会为每次粘贴添加边界。只有应用请求时，查看器才保留标记。嵌入的前缀字节按数据处理。粘贴期间控制权变化会使整次粘贴被丢弃，包括起始标记被拆到多次读取中的情况。超过 1,048,576 个 UTF-16 代码单元的粘贴会被拒绝。宿主仅发送普通按键时，无法区分粘贴与键入。
- 支持 VT200、拖动或任意事件跟踪中的 SGR 单元格坐标鼠标报告。查看器在本地处理[滚轮回看](#滚轮回看)，忽略空闲指针移动和状态行。
- 查看器关闭备用屏幕滚动模式（1007），防止 Windows Terminal 将滚轮转换为方向键。正常清理时重新启用 1007，恢复 Windows Terminal 默认值，不探测之前的自定义设置。强制结束进程可能跳过清理。若其他宿主仍发送方向键序列，查看器无法将其与真实按键区分。
- 不支持旧字节鼠标编码、像素上报、图像协议、图形或扩展键盘协商。不转发应用任意的 OSC 字符串。

用 `node test/viewer.js` 单独检查渲染与控制逻辑，`npm test` 检查原生 PTY 和 CLI 路径，在空闲 Windows 桌面运行 `npm run test:windows` 验证真实窗口和标签页的生命周期。
