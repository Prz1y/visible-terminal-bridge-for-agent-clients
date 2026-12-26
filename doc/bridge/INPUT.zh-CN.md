# 输入控制与提交

[English](INPUT.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

使用相互匹配的协议 3 版本。在 `hello.capabilities` 中检查 `renew`、`operation-status`、`acquire.conversationId` 和 `input.handoff`。使用可选字段前，按[特性发现](PROTOCOL.zh-CN.md#协议-3-特性发现)确认支持情况。重试时保留原对话 ID 与操作 ID。

## 谁可以输入

- 会话空闲时，`acquire {session, agent, conversationId?, ttlMs?}` 只成功一次。将返回的租约保存在所属对话中。租约有效期间，即使凭据、名称和对话 ID 相同，重复申请也会返回 `AGENT_CONTROL`。委派身份的显示名取自授权。若丢失租约或未收到申请回执，等租约释放、过期，或由人显式接管并交还。`renew {session, lease, generation, conversationId?, ttlMs?}` 重新设定时限，保持代次（`generation`）不变。默认时长为 300,000 ms，允许 1,000–3,600,000 ms。`control.expiresAt` 为估算的 UTC 时间或 null。Broker 按实际经过的时间计算租约和回执的期限。调整主机时钟不会延长租约或缩短重试窗口。
- Broker 在接收和提交时都会检查是否过期。释放、过期、轮换或撤销凭据都会使租约失效。单条短连接断开后，原主体仍可凭原令牌及绑定的对话继续使用租约。运行中的程序不受影响。Agent 关闭运行中会话仍需当前租约、关闭权限及明确确认。
- 默认情况下，人在终端按键或按 Ctrl+] t 可立即从 Agent 手中接管。[关闭自动接管](VIEWER.zh-CN.md#自动接管)后，租约期间仅 Ctrl+] t 可以接管。直接输入会收到 `TAKEOVER_REQUIRED`，原租约保留。拥有控制权的人工视图才可以输入。另一获准的人工视图必须按 Ctrl+] t 显式接管，即便原视图已断开。断开后仍保留人工控制权并标记 `disconnected: true`。旁观、切换焦点和终端设备应答不会接管。
- Ctrl+] g 交出**当前输入现场**，包括尚未编辑完的内容。它排在本视图之前发出的写入之后，不会追加换行、中断或编辑按键。通用 PTY 无法获取应用程序的全部编辑缓冲区。现场不适合交接时请保留控制权。

**每次**取得租约后，都要检查返回的快照，或在新代次和当前对话下通过 `snapshot` 或 `wait` 读取屏幕，检查有没有未完成的命令或提示，然后再输入。有过上一位控制者时，Broker 会强制执行此检查，包括 Agent 释放、过期或被撤销后。旁观者、其他绑定对话的读取，或上一位写入者还在等待提交时的读取都不算数。申请前已开始的等待仍可能返回屏幕，但不能让下一位写入者获得输入许可。收到 `SCREEN_REQUIRED` 时重新读取。提交时带上 `expectRevision`，可在读取和提交之间画面变化时拒绝写入。交接过程中桥接器不会自行换行或清空应用输入。

### 申请租约并观察

支持 `acquire.includeSnapshot` 时，可在 `acquire` 或 MCP `terminal_acquire` 中传 `includeSnapshot: true`，也可使用 CLI `acquire --include-snapshot`。回执同时包含完整文本 `snapshot`、租约和当前 `control`。该参数需要 `read` 权限，指定非零 `history` 时还需 `history` 权限。发送输入前检查当前提示和未完成的编辑，用 `snapshot.revision` 作为下次输入的 `expectRevision`。上一位写入者仍有按键在途时，收到 `SCREEN_REQUIRED` 后重读屏幕。需要应用程序的单元格布局时可另取结构化快照。

## 多个对话共用一个客户端

每个对话生成独立的 UUID，同一对话跨调用和重连保持不变。支持 `create.conversationId` 的版本创建会话时也要带上它。在 `acquire`、`snapshot`、`wait`、`input`、`renew`、`release`、`operation-status` 和 Agent 的 `close` 中使用同一 `conversationId`。即使持有原令牌，省略或变更绑定的 ID 也无法使用该租约。读取权限仍由授权决定。Broker 不在控制状态、回复、事件或审计元数据中公开对话 ID。调用方提供的 ID 用于协调互相配合的对话。独立访问或撤销需要[分别授权](ACCESS.zh-CN.md)。同一 UUID 不区分大小写。

共享适配器可以使用[强制提供对话 ID 的授权](ACCESS.zh-CN.md#多个对话共用一份授权)。当 `access.requireConversation` 为 true 时，上述 Agent 操作缺少 ID 会在提交前返回 `CONVERSATION_REQUIRED`。Broker 无法区分使用同一 UUID 的两个对话，应用必须按对话管理 ID。共享 MCP 服务不要使用进程级默认值。

同一个 MCP 服务接入多个对话时，每次调用相关工具都在参数里传 UUID。适配器进程和 `--agent` 标签都无法标识具体对话。CLI 可用 `--conversation-id UUID`，也可在对话独享的环境中设置 `VTB_CONVERSATION_ID`。前者优先。不要为整个客户端统一设置同一个值。在 PowerShell 中，用对话独享的变量保存该值，通过 stdin 传入租约。

```powershell
$chat = [guid]::NewGuid().ToString()
$held = vt-bridge acquire $id --agent review --conversation-id $chat | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not acquire input' }
vt-bridge read $id --conversation-id $chat
$held.lease | vt-bridge renew $id --lease-stdin --generation $held.control.generation --conversation-id $chat
$held.lease | vt-bridge release $id --lease-stdin --conversation-id $chat
```

默认策略下，申请租约时省略 ID 的客户端要一直省略到释放为止。租约仍然独占，但这些调用者共享同一主体下未绑定对话的回执和交接读取范围。迁移时保留首次取得的租约，用 `renew` 续期，下一次申请再绑定对话。

## 每个输入动作只提交一次

调用 `input {session, lease, conversationId?, generation?, operationId?, expectRevision?, ...}` 时，`text`、`line` 和 `keys` 三选一。分别保存操作 UUID 和协议请求 ID。更改操作 UUID 的大小写不会创建新操作。调用方省略操作 ID 时仍可收到提交回执，此时无去重保障。提供 ID 时，回执会包含它。

- `line` 提交一行，正文禁止 CR 和 LF，末尾自动追加 Enter（`\r`）。
- `text` 原样提交所传字符，需要结束符或控制字符时，由调用方明确提供。
- `keys` 提交命名按键，例如 `enter`、`up`、`f1`、`ctrl-c`。方向键遵循终端当前的应用模式。

交互式 SSH、SOL 等远程控制台程序以及其他 TUI，先读当前画面，再选用上述普通输入形式。若已获准中断高速重绘的前台程序，可用当前租约和代次发送 `keys: ["ctrl-c"]`（CLI `key UUID ctrl-c`）。没有稳定屏幕版本时，仅该次中断可省略版本保护，控制权检查仍然有效。

每个会话在内存中最多保留 4,096 条带 ID 的操作记录，操作结束后保存五分钟，包括被拒绝或取消的请求。未完成的记录保留至结束。容量耗尽时新 ID 返回 `OPERATION_LIMIT`。同一主体和对话重复提交完全相同的请求时，会等待原提交或取回原结果。租约、代次、输入、版本条件和观察选项必须一致，否则返回 `OPERATION_CONFLICT`。再次观察时读取的是实时状态。操作记录不保存输入正文、租约值或屏幕。

从同一 Broker 实例调用 `operation-status {session, operationId, conversationId?}` 查询，释放租约后也可以查。其他对话只能拿到自己的记录或 `unknown`。结果包括 ID、状态、代次、写入前的屏幕版本和原因。不可用字段为 null。会话按序提交，状态含义如下。

| 状态 | 能确认的事实 |
| --- | --- |
| queued | 已进入检查队列。取消、交接、过期、屏幕改变或失去权限仍可能阻止提交。 |
| rejected, cancelled | Broker 没有将此操作发送给 PTY 后端。 |
| sent | Broker 已将字节交给后端。Windows 上还在等待 ConPTY 辅助进程确认。 |
| submitted | 原生写入调用已接受数据。命令结果需另查。 |
| unknown | 确认丢失，或当前主体和对话没有可用的保留记录。 |

实例已变更、会话已忘记、记录已过期或缺少回执时均按结果未知处理。不要自动重放。过期 ID 不再保证去重。观察超时也无法说明命令是否执行完毕。仅提交需要等前面的后端确认。只读观察可以跨越交接继续进行，但不会获得进一步的写权限。

### 等待文本

输入时省略 `observe` 会返回提交回执。后续决策需要终端反馈时，可选择一种观察模式。每种模式均可设置 `timeoutMs`，范围 1–300,000 毫秒，默认 10,000。

| 输入 `observe`（MCP 或协议） | CLI 参数 | 成功观察的含义 |
| --- | --- | --- |
| `{}` 或 `{timeoutMs: N}` | `--observe` | `observed` 表示屏幕版本已推进。 |
| `{text: "MARK", settleQuietMs: N}` | `--until MARK [--settle-quiet-ms N]` | `matched` 表示可见屏幕中新出现所需文本。 |
| `{quietMs: N}` | `--quiet N` | `quiet` 表示画面变化后，积压输出已经解析完毕，且保持静默达指定时长。N 必须小于超时。 |
| `{exit: true}` | `--until-exit` | `session-exited` 或 `session-lost` 表示 PTY 本身退出或丢失。 |

CLI 使用 `--timeout MS` 限定观察时间。各种模式都可能因超时或会话状态到达终点而结束。文本模式支持 `input.settleQuietMs`，可指定匹配后等待积压输出解析完毕再静默 100–2000 毫秒。静默期结束后返回带 `reason: "matched"` 和 `settled: true` 的最新画面。匹配后若先到总时限或 PTY 退出，仍返回 `matched` 和 `settled: false`。

普通 `wait` 搜索可见屏幕，遇到会话终点时 `reason` 为 `exited` 或 `lost`。文本匹配会拼接软折行并保留真实换行。使用 `afterRevision` 或输入的 `observe.text` 时，除版本更新外，匹配文本还需新出现或可见次数增加。提交时已接收、尚在排队等待屏幕解析的旧成功标记不会被当作新结果。带版本条件的写入遇到新排队的屏幕变化也会返回 `SCREEN_CHANGED`。重新读取后再决定是否提交新操作。

重绘或滚动后仍留在屏幕上的旧标记也不算新匹配。基线被淘汰时从当前画面开始检查。标记在两帧之间滚出屏幕，或被相同文字替换时，可能检测不到。为每次操作生成新标记，在程序内拼接它，避免输入命令的回显提前满足条件。另行确认退出状态或预期输出。对非敏感的前台 Shell 命令，本机适配器还提供[命令采集](CLIENTS.zh-CN.md#采集前台命令)，包含命令级完成状态、退出结果及分流日志。PTY 退出回执仅确认会话进程的退出情况。

会话在状态变化和提交时产生内部 `decision` 事件，包含 UTC 时间、动作、主体、会话、视图、代次、操作 ID、结果和原因码，不含输入、标签、租约或凭据。`npm run test:lease` 覆盖可重复的阻塞场景，并通过公开协议验证真实 PTY 中的计数器。

## 每次创建只启动一个终端

从 hello 确认 `create.once` 能力。每次准备创建新终端时，先生成并保存新的 `operationId` UUID，即使没有使用秘密引用也一样。省略 ID 会发起一次独立的启动请求。ID 以当前实例内通过认证的主体为范围。首个受理的启动请求绑定其参数。用相同有效参数重复请求时，会等待原启动完成，或返回已有 PTY 的当前信息。比较之前会补默认值，省略参数列表等同于空列表。参数顺序必须一致。操作 UUID 大小写和 JSON 对象成员顺序无关紧要。

变更参数会返回 `OPERATION_CONFLICT`，包括变更或删除之前提供的对话 ID。同一主体的另一对话无法使用相同操作 ID 再启动一个 PTY。创建权限和会话可见范围照常生效，凭据更换后也一样。客户端正常断开不会撤销已经提交的启动请求。

以下示例用于在 Windows 上启动获准的可见会话。沿用上文的对话 UUID `$chat`，另行保存创建操作 ID。Agent 需有 `create`、`read` 和 `open` 权限。有工作目录要求时应明确指定。未收到创建回复时先检查 `list`，同一次操作需沿用创建 ID 和有效参数，包含开窗选项及创建上下文。

```powershell
$createOp = [guid]::NewGuid().ToString()
$created = vt-bridge new --conversation-id $chat --operation-id $createOp --attach --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the original broker and list sessions before retrying' }
$created.id
$created.view
$created.attachError
```

PTY 启动成功后即使返回 `attachError`，会话仍然存在。检查该会话并处理视图故障。以原参数重试会取回原开窗结果，不能再次启动 PTY。需要新视图时，应对已有会话调用 `open`。

Broker 最多保留 4,096 条创建记录，包括等待中和已成功的操作。成功记录会一直保留到会话被忘记或淘汰后五分钟。这五分钟内原样重试会返回 `SESSION_NOT_FOUND`。无法确定启动结果时，Broker 返回 `STATE_UNKNOWN`，并保留该结果五分钟。容量耗尽时拒绝新 ID，返回 `OPERATION_LIMIT`。明确的校验或启动错误可以修正，但已消耗的引用不会恢复。内存记录含标识符、带密钥的参数摘要，以及等待、结果和过期元数据。记录过期或 Broker 重启后，该 ID 不再保证去重。发起新操作前先查看会话清单。
