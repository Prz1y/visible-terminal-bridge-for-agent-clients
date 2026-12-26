# VTB 协议 3

[English](PROTOCOL.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

当前构建只支持协议 3。Broker、查看器、CLI、MCP 服务和 SSH 中继须使用同一协议版本。VTB 0.4.0 正式版使用协议 2。请用原客户端结束旧会话后再升级，或用独立运行目录试用新版。

`list` 的每一项都含有 `createdBy`，记录创建时的认证身份 `principalId`、`displayName` 和 `role`。交接控制权不会改变创建者。恢复会话时若来源未知则返回 `null`。此字段与 `details` 无关。

`src/protocol.js` 定义方法、结果、错误和事件。可以在源码的 `bridge/` 目录或已安装的包根目录执行 `node src/schema.js`。源码还支持 `npm run --silent schema`。安装包包含 `protocol.schema.json`（draft 2020-12）。使用 `$defs["request.<method>"]`、`$defs["success.<method>"]`、`$defs.error` 和 `$defs.event`。按响应 ID 关联的原请求方法选择成功结果定义。运行时还检查状态、授权、平台、字节限制和字段之间的关系。

## 传输规则

消息都是 JSON 对象。本地传输每行一个 UTF-8 对象，以 LF 结束，无 BOM，内嵌换行须转义，允许 LF 前有 CR。两个方向的单帧上限均为 8 MiB，含 LF。UTF-8 无效、JSON 格式错误、帧过大、排队输出超过 8 MiB、缺少或使用无效 ID、重复使用未完成的请求 ID，以及并发请求超过 64 个，都会关闭该连接，其他连接不受影响。不完整的最后一行会被丢弃。其他传输方式也须保持对象边界和顺序。

- 发送 `{id, method, params}`，ID 是正的安全整数。即使参数为空也要传对象。回复只能是 `{id, result}` 或 `{id, error:{code,message}}`。响应可能乱序，也会与事件交错。即使本地超时也要改用新请求 ID。协议不自动重试、取消或重放。
- 三秒内完成 `hello`。传入含上下界的整数 `minProtocol` 和 `maxProtocol`、凭据和可选的 `requireCapabilities`（方法名或特性名）。目前只支持版本 3。成功后返回选定版本、运行目录标识和能力。平台相关特性查看 `info.capabilities`。支持某能力并不授予相应权限。一个连接只能成功完成一次 hello。
- 未指定版本范围或范围不包含 3 时返回 `UNSUPPORTED_VERSION`。本地客户端还会在连接前检查注册信息。未知方法和字段也会被拒绝。先协商可选新方法。信封格式、字段或语义出现不兼容变化时需要新协议版本。
- `runtimeId` 标识一个位置，`brokerInstanceId` 是每次启动新生成的 UUID。Broker 通过 `broker.json`、`hello`、`ping` 和 `info` 公布两种 ID 和 PID（info 的 PID 在 `health` 下）。建议在**每个**请求的顶层提供可选的 `brokerInstanceId`，包括 hello。Broker 在分派前核对，不匹配返回 `STALE_INSTANCE`。省略保护字段时以当前连接的 Broker 为目标。始终对照发现结果与 hello。官方客户端将连接锁定到发现的实例，并检查传入事件。
- 会话 UUID 在会话记录中为 `id`，在方法参数和回执中为 `session`，在视图及事件中为 `sessionId`。视图 UUID 为 `viewId`。显示名只便于查找。适配器通过 list 解析支持名称的参数，再发送精确 ID。forget 和 MCP close 始终要求 ID。
- `open.requestId` 是打开操作的业务标识，作用域包括会话、窗口或标签页类型、只读模式、有效接管策略及目标窗口。它会合并正在打开或已连接的相同视图，默认值为 `default`。Agent 每次独立创建或输入都要生成新的 `operationId` UUID。创建去重和输入回执的保留规则见[输入与创建](INPUT.zh-CN.md)。传输请求 ID 无法给输入去重。
- 查看器事件使用 `{event, runtimeId, brokerInstanceId, sessionId, viewId, sequence, ...}`。每条连接从序号 1 开始，按发送顺序递增。按视图和会话关联事件，包括连接期间到达的事件。`frame`、`control` 和 `exit` 分别携带 `frame`、`control` 及 `info`。`detach` 可携带诊断字段 `reason`。屏幕版本跟踪已解析输出和尺寸变化，控制代次跟踪交接，二者都不用于计数事件。重连后重新读取快照。
- 读取方可以在此连接上设置 `hello.params.lifecycleEvents: true`。每个 `lifecycle` 事件使用相同的信封和序号，另有 ISO 时间戳 `at` 及 `transition`。会话事件（`created`、`closing`、`close-failed`、`exited`、`lost`、`forgotten`）的视图 ID 为 null。视图事件（`attached`、`detached`、`view-failed`）要求会话和视图都可见。事件不含屏幕、输入、凭据或租约，仅实时发送。Broker 崩溃时可能没有最终事件。重连时检查健康状态和实例，用 `list` 重建当前清单。

## 方法与授权

直接 IPC 连接须在 hello 中提供 Broker 签发的 `principalId` 和对应的私有 `token`。[中继](REMOTE.zh-CN.md#中继协议与故障处理)使用分配给它的本地授权，外层中继 hello 必须省略这两个凭据字段。显示名、声明的角色和权限配置档都不能证明身份。所选角色默认为签发时的角色。委派调用方可请求自己的角色或降为 observer，操作员可选择任意角色。有效权限为授权与角色上限的交集。`hello.access` 和在线 `info.access` 包含有效的主体 ID、显示名、角色、权限及会话和视图范围。范围为 UUID 数组或 `"*"`。创建会话会将该 ID 加入创建者范围。自己拥有的视图在会话范围内同样可见。授予视图权限不会扩大可访问的会话范围。

| 方法 | 所需权限与行为 |
| --- | --- |
| ping, info, list | 需认证。ping 和 info 包括[健康状态与保留上限](BROKER.zh-CN.md)。计数、会话和视图均按范围过滤。list 包含视图所有者 ID。 |
| grant, rotate, revoke | 操作员 `manage`。签发或替换私有凭据文件，或移除授权。只返回公开元数据。 |
| snapshot, wait | 会话的 `read`。支持文本、[结构化网格](SCREEN.zh-CN.md)、缓存增量或等待字面文本。非零历史需要 `history` 并强制返回完整屏幕。等待默认 10 秒，最长 300 秒。 |
| output | 精确会话的 `history`。按 UTF-8 字节游标读取已启用的 PTY 输出。参见[采集与缺口](OUTPUT.zh-CN.md)。 |
| subscribe, unsubscribe | 会话的 `read`。先返回结构化快照，再按顺序发送[屏幕和控制事件](SCREEN.zh-CN.md)，直到取消、断开或忘记会话。 |
| logs | 会话的 `read` 和 `audit`，查看内容时间线还需 `history` 和 `recording`。参见[日志状态、分页、缺口和离线导出](AUDIT.zh-CN.md)。 |
| create | `create`。每个环境变量引用另需 `secret-use`，接收方、变量和绑定的创建 UUID 必须匹配。可选的 `captureOutput: true` 需要 `history`，与环境变量引用互斥。创建前 `attach: true` 另需 `open` 权限及目标标签页宿主的可见权限。 |
| secret, revoke-secret | 操作员 `secret`。通过可信输入通道登记，或使待用引用失效。 |
| secret-status | `read`、`secret-use` 或 `secret`。只返回状态，限接收方和本地 control 角色。 |
| acquire, renew, release | 会话的 `lease`。委派显示名来自授权。续租需要当前租约和代次。申请和续租均可指定 `ttlMs`。可选的 `acquire.includeSnapshot: true` 另需 `read`（`history > 0` 时另需 `history`），在取得租约后原子抓取最新快照；若前任写入不在途，同时满足 `SCREEN_REQUIRED`。 |
| input | `input` 和当前主体的有效租约。文本、单行命令或命名按键三选一。可指定代次、operationId、屏幕版本保护和一种观察模式。静默期必须短于超时。文本观察支持可选的 `settleQuietMs`（100–2000 ms）。 |
| operation-status | 会话的 `read`。按认证主体及对话查询一个输入 UUID 的回执。 |
| open | `open` 允许启动本地操作员窗口或标签页。旁观传 `readOnly: true`，默认为交互。打开标签页还需能看到宿主视图和所属会话。每个视图描述都含 `readOnly` 标记，保留的视图返回 true。见[原生查看器](VIEWER.zh-CN.md)。 |
| focus, close-view | 可见视图上的 `focus` 或 `close-view`。关闭其他主体的视图还要 `close-others`。即使视图由 Agent 打开，Agent 也不能分离持有人工控制权的视图。关闭视图保留 PTY。 |
| attach, view-ready, detach | 会话的 `attach`。建立手动查看器、确认渲染、释放本连接的视图。省略 viewerPid 时手动视图立即就绪。只有本地操作员可绑定待连接的桌面视图。只读视图的 attach 回执可含 `readOnly: true`。 |
| human-input, human-takeover, human-grant | 绑定视图的 `human-input`。默认实际输入即接管。禁用自动接管且 Agent 租约有效时，需要人先显式接管。 |
| human-private | 绑定人工视图的 `private-input`。进入或明确确认结束[私密输入](SECRETS.zh-CN.md)。 |
| resize | 已绑定交互视图的 `resize`。只有获准调整尺寸的交互查看器才参与主视图选举。 |
| close | 会话的 `close`。Agent 关闭运行中 PTY 需要确认及匹配的当前租约。本地操作员可以明确关闭。 |
| forget, stop | `forget` 限已退出或丢失的会话。`stop` 仅限操作员，要求 Broker 空闲。 |

角色权限上限、凭据生命周期和系统边界见[本地授权](ACCESS.zh-CN.md)。审计日志与私有诊断日志分开。查看 `health.audit` 了解启用的记录流、待写记录、淘汰、丢失和存储错误。

### 交互视图策略

交互式 `open` 或手动 `attach` 时，省略 `autoTakeover` 即使用配置的默认值。发送 `autoTakeover: false` 时，Agent 持有租约期间必须显式人工接管。open 或 attach 回复中的 `autoTakeover: false` 可确认该限制。启动的查看器继承待连接视图的策略。协议层不要发送 `true`。环境选项见[查看器指南](VIEWER.zh-CN.md#自动接管)。

### 创建时开窗及退出策略

`create.attach: true` 请求在 PTY 启动后打开一个可见视图。可选的 `attachOptions` 接收已有 open 参数 `tabOf`、`requestId`、`readOnly` 和 `autoTakeover: false`。创建前 Broker 检查打开权限和宿主范围。PTY 创建成功后，返回会话记录及已连接的 `view`（状态 `attached`），或者 `attachError: {code,message}`。开窗失败不会撤销已创建的 PTY。未请求开窗时无这两个字段。创建 `operationId` 同时对两项操作去重，即使后续关闭视图，仍返回原开窗回执。

`create.holdOnExit` 可设为 `never`（默认）、`onError` 或 `always`。符合策略时，`open` 也可以在自然退出或丢失后连接最终画面。Broker 独立于查看器登录角色强制执行只读交互权限，内容披露权限不会扩大。保留上限及私密会话行为见[退出后保留视图](VIEWER.zh-CN.md#退出后保留视图)。

包括最终画面刷新在内的开窗握手预算为 20 秒。第一方客户端对 open 使用 24 秒，对含开窗的 create 使用 36 秒，中继传输额外留 4 秒。客户端超时不能证明 PTY 启动失败。先查看清单，需重试时沿用同一创建 UUID。

## 协议 3 特性发现

`hello.capabilities` 包含 RPC 名和用点分隔的特性名。`info.capabilities.methods` 仍只列可调用的方法。在线 CLI 和 MCP 的发现结果在 `capabilities.features` 中列出特性名。用 `requireCapabilities` 声明必需行为。SSH 中继会同时检查自身和已连接 Broker 的能力。

| 特性 | 含义 |
| --- | --- |
| `input.handoff` | 有过前任控制者后需[先读再写](INPUT.zh-CN.md#谁可以输入)，包括 Agent 释放、过期或被撤销。 |
| `close-view.human` | Broker 拒绝 Agent 分离当前人工写入者的视图。 |
| `wait.fresh` | 观察输入及带基线的等待使用[新文本匹配](INPUT.zh-CN.md#等待文本)。 |
| `create.once` | 提供操作 UUID 时进行[创建去重](INPUT.zh-CN.md#每次创建只启动一个终端)。 |
| `create.autoAttach` | 上述创建时开窗字段和部分成功回执。 |
| `create.holdOnExit` | 上述可选的自然退出保留策略。 |
| `create.conversationId` | `create` 接收对话 UUID，检查操作重试时也比较该字段。 |
| `create.creationContext` | `create` 接收启动时明确提供的可选标签 `creationContext: {target?, remoteTask?}`。创建去重时也核对该字段。 |
| `grant.requireConversation` | 操作员可为[共享 Agent 授权](ACCESS.zh-CN.md#多个对话共用一份授权)指定 `requireConversation: true`。此类授权在 `access` 中携带该字段，客户端也需支持。 |
| `list.details` | `list({details:true})` 增加 `captureOutput` 和 `recoveryMs`。宽限期为零表示原所有者丢失时没有恢复保护。 |
| `list.creationContext` | `list({creationContext:true})` 为读取授权范围内的公开会话返回可选 `creationContext`。原有 list 与会话响应字段保持原口径。 |
| `logs.details` | `logs({details:true})` 在有记录时包含会话范围的对话标签。 |
| `acquire.conversationId`、`grant.managed` | 显式公布 0.3.0 已加入的对话绑定和托管授权。 |
| `acquire.includeSnapshot` | `acquire({includeSnapshot:true, history?})` 原子返回最新 `snapshot`（需要 `read`，非零 `history` 另需 `history`），并在无前任在途写入时标记该租约已读屏。 |
| `input.settleQuietMs` | `input` 的文本观察支持 `settleQuietMs`（100–2000 ms），匹配后继续等待短暂静默再返回最新快照，且保持 `reason: "matched"`。 仅在完整静默期结束时返回 `settled: true`。已匹配但到达总时限或 PTY 退出时为 `false`。 |

创建上下文记录创建者当时明确声明的标签。每个标签是最长 128 个 UTF-16 代码单元且包含非空白内容的公开字符串，禁止控制字符及格式控制字符。标签独立于启动参数。实际机器身份和远程任务需根据终端现场另行核实。私密会话、屏幕和审计响应中的创建上下文字段均省略。

CLI 和 MCP 在协商支持后请求详情。适配器会拒绝不受支持的租约申请、输入、带保护的等待、带操作 ID、开窗或退出策略的创建及 Agent 关闭视图。不要用重发写入来探测其他版本。

## 0.3.0 的变化

- 本地操作员调用 `grant` 时可设 `managed: true` 指定[持久授权策略](BINDINGS.zh-CN.md)，结果新增 `bindingFile`。新 Broker 按同一策略签发新身份。
- 已有租约时再次 `acquire` 会返回 `AGENT_CONTROL`，即使主体和显示名完全相同。涉及租约、快照、等待、输入、回执和关闭的操作应一致使用可选的[对话 UUID](INPUT.zh-CN.md#多个对话共用一个客户端)，仅在当前对话内保留。共用凭据仍表示共用授权。
- [操作员恢复命令](RECOVERY.zh-CN.md)沿用正常认证连接，连接全新的私有运行目录。未增加远程接管 RPC。

## 可选的实时增量

发送 `preferDelta: true` 前，在 `info.capabilities.observe` 中确认 `delta`。snapshot/subscribe 的基线为 `since`，wait 的基线为 `afterRevision`，输入观察的基线为写入时用于保护的 `expectRevision`。此选项只改变返回形式，不影响输入标识、租约检查或观察时机。没有可用的缓存基线时返回原来的完整结果。

增量结果要核对实例、精确会话 ID 和 baseRevision。先将旧行向上移动 `scrollUp` 行（默认零），再替换 `changes` 中指定的每一行，包括新露出的行。结构化订阅需要同时应用属性和文本。即使变化集为空，也要更新元数据和控制状态。基线存疑时丢弃并重新读取。未请求该选项的增量及审计录像沿用原格式。

## 错误处理

程序按错误码处理。消息供诊断使用，不能作为授权依据。

| 错误码 | 含义 |
| --- | --- |
| UNSUPPORTED_VERSION, CAPABILITY_UNAVAILABLE | 没有共同支持的版本，或缺少必需特性。 |
| AUTHENTICATION_FAILED, ALREADY_AUTHENTICATED, FORBIDDEN, RESTRICTED_PROFILE | 凭据缺失或无效、重复 hello、操作被拒或已知受限环境。 |
| UNSAFE_RUNTIME, INVALID_REGISTRATION, PRINCIPAL_NOT_FOUND | 私有路径或 IPC 检查失败、发现文件错误或委派身份不存在。 |
| INVALID_REQUEST, UNKNOWN_METHOD, INVALID_PARAMS | 信封、分派或 Schema 检查失败。业务检查还可能返回 INVALID_WAIT、INVALID_ENV、INVALID_SECRET_REF、UNKNOWN_KEY 等具体错误。 |
| SESSION_NOT_FOUND, VIEW_NOT_FOUND, NOT_ATTACHED, STALE_INSTANCE | 目标缺失、绑定错误或实例未经核实。 |
| CONVERSATION_REQUIRED | 此 Agent 授权要求当前对话的稳定 UUID，重新检查调用参数。 |
| HUMAN_CONTROL, AGENT_CONTROL, LEASE_REVOKED, SCREEN_CHANGED, SCREEN_REQUIRED | 控制者冲突、租约无效、屏幕过时或控制者变化后尚未重新读取。 |
| VIEW_NOT_READY | 在交互输入、改变控制权或调整尺寸前完成渲染握手。 |
| OPERATION_CONFLICT, OPERATION_LIMIT | 输入或创建 UUID 对应的请求发生变化，或所有记录槽位都在保留期内。没有发起新操作。 |
| PRIVATE_SESSION, PRIVATE_RESIDUE | 披露受限或不能确认已可安全恢复。保持私密。 |
| INVALID_SECRET_SCOPE, INVALID_SECRET_REF, SECRET_LIMIT | 授权无效、引用不可用或登记容量已满。 |
| SESSION_EXITED, SESSION_ACTIVE, SESSIONS_RUNNING, CONFIRM_REQUIRED | 不满足生命周期或确认条件。 |
| SESSION_CLOSING, SESSION_LOST | 正在关闭，或 PTY 所有者丢失且未确认进程退出。 |
| HELD_VIEW_LIMIT, ATTACH_TIMEOUT | 达到保留视图上限或开窗握手时限，分别核对视图和会话状态。 |
| SESSION_LIMIT, VIEW_LIMIT | 查看活动会话或该会话的活动视图。不会淘汰活动资源。 |
| SUBSCRIPTION_LIMIT, ALREADY_SUBSCRIBED, SUBSCRIPTION_NOT_FOUND | 一个连接最多观察八个不同会话 ID。只取消该连接自己的活动订阅。 |
| BROKER_RUNNING, BROKER_STOPPING, BROKER_START_FAILED, INVALID_LIMIT | 运行目录已被占用、正在关闭、启动失败或操作员容量设置无效。 |
| SPAWN_FAILED, PTY_WRITE_FAILED, PTY_RESIZE_FAILED, PTY_CLOSE_FAILED | 原生启动失败或指定操作无法确认。继续前检查会话。 |
| BROKER_UNAVAILABLE, DISCONNECTED, REQUEST_TIMEOUT, STATE_UNKNOWN | 本地连接不可用、发送失败、客户端超时或回复丢失、无效。先核对实际状态。 |

`reason: "timeout"` 是观察成功返回的结果。提交回执只确认提交。发送后客户端超时或断开时结果未知。不能推断远程任务已完成，也不能自动重复输入。

`info.capabilities.ptyBackend` 为 `conpty`、`unix` 或不受支持时的 null。丢失的 PTY 有 `status: "lost"`、空的退出结果和与 `exit` 字段相同的 `lost` 事件。等待原因为 `lost`，输入观察原因为 `session-lost`。使用 `list({status:"lost"})` 筛选。在忘记会话前保留最后可用的画面。见 [PTY 行为](PTY.zh-CN.md)。

## 最小本地示例

使用已核实的私有运行目录、本地端点和获准的 observer 凭据文件。此 Node.js 示例只用标准库，不申请查看器。假定 Broker 正在运行，且有可见会话。

```js
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

const permissionProfile = process.env.CODEX_PERMISSION_PROFILE;
if (permissionProfile !== undefined && !/^:?danger-full-access$/.test(permissionProfile)) {
  throw Error('Restricted profile');
}
const file = name => join(process.env.VTB_RUNTIME_DIR, name);
const { endpoint, protocol, runtimeId, brokerInstanceId, pid } = JSON.parse(await readFile(file('broker.json'), 'utf8'));
if (protocol !== 3 || !brokerInstanceId) throw Error('Upgrade required');
const { principalId, token } = JSON.parse(await readFile(process.env.VTB_CREDENTIAL_FILE, 'utf8'));
const socket = createConnection(endpoint);
const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
let id = 0;
async function call(method, params = {}) {
  socket.write(JSON.stringify({ id: ++id, method, params, brokerInstanceId }) + '\n');
  const reply = JSON.parse((await lines.next()).value);
  if (reply.id !== id || reply.error) throw Error(reply.error?.code || 'Invalid response');
  return reply.result;
}
try {
  const hello = await call('hello', { minProtocol: 3, maxProtocol: 3,
    principalId, token, permissionProfile, role: 'observer', requireCapabilities: ['list', 'snapshot'] });
  if (hello.protocol !== 3) throw Error('Unsupported version');
  if (hello.runtimeId !== runtimeId || hello.brokerInstanceId !== brokerInstanceId || hello.pid !== pid) throw Error('Stale instance');
  const [first] = await call('list');
  if (first) console.log((await call('snapshot', { session: first.id })).revision);
} finally {
  socket.end();
}
```

执行 `npm run test:protocol`，使用独立的协议客户端检查 Schema、格式错误的对端和运行合成程序的真实 PTY。
