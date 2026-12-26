# 秘密与私密交互

[English](SECRETS.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

使用匹配的协议 3 版本。使用前确认支持 `secret-status`、`revoke-secret` 和 `human-private` 操作。会话记录中的 `private` 表示限制披露。`control.private` 表示有人正在进行私密交互。

## 启动可信程序

将明文从可信本地来源通过管道传给 `vt-bridge secret --stdin`。该请求仅限操作员，接收一行非空文本，最多 8,192 个 UTF-8 字节，禁止 NUL 和行内换行，用途为 `create-env`。登记后返回一次性引用 UUID 和 UTC 过期时间。不要把引用、凭据和租约写入诊断信息、会话记录或源码库。切勿把明文放在命令行、普通终端输入或 MCP 工具参数中。

- `principalId` 默认为操作员。委派给其他主体时，接收方需有 `secret-use` 权限，引用必须绑定 `name`（精确的环境变量名）、`operationId`（创建 UUID）或两者。为自己登记且未绑定时，可在启动时选择一个变量。`ttlMs` 的范围为 1,000–300,000，默认 300,000。CLI 对应参数为 `--for PRINCIPAL_ID`、`--env-name NAME`、`--operation-id UUID` 和 `--ttl-ms MS`。
- 通过结构化 `create` 参数提交 `program`、`args` 和 `envRefs: { NAME: reference }`。有操作绑定时提供匹配的 `operationId` 来限制引用用途。Broker 公布 `create.once` 能力时，该 ID 还用于[创建去重](INPUT.zh-CN.md#每次创建只启动一个终端)。操作 UUID 大小写不影响匹配。保留一次性引用的原值。CLI 启动时可将引用的 JSON 映射通过管道传给 `vt-bridge new --env-refs-stdin`，同时指定其他启动参数。Windows 使用 `wsl: true`（CLI 为 `--wsl`）时，通过 `WSLENV` 中的 `/u` 转发选定的变量名。
- 所有引用都匹配后才会消耗。映射中重复使用同一引用会失败。Broker 在尝试启动的前一刻消耗引用，即使原生启动失败也不会退回。客户端超时或断开时，引用是否消耗和程序是否启动成功需分别查询。已受理的创建请求若使用同一操作 ID 和完全相同的参数重试，只要原会话仍被保留且主体仍有访问权限，就会使用原回执取回该会话。启动失败或结果不明时，先查会话清单和引用状态，再决定是否发起新操作。
- 本地操作员的 `revoke-secret {ref}` 使未使用的引用失效。轮换或撤销接收方凭据时，其待用引用也会失效。接收方或本地 control 连接可调用 `secret-status {ref}` 查询 `available`、`revoked`、`expired`、`consumed` 或 `unknown` 及 `expiresAt`。CLI 可用管道将引用传给 `vt-bridge secret-status --stdin` 或 `vt-bridge revoke-secret --stdin`，MCP 的 `terminal_secret_status` 可查询已获准的引用状态。使用、过期或撤销时，Broker 会释放对明文值的引用，非活动状态保留五分钟。每个 Broker 最多保留 4,096 条，以 UUID 摘要索引。重启后记录丢失。JavaScript 和操作系统无法保证物理内存被擦除。

[要求对话 ID 的授权](ACCESS.zh-CN.md#多个对话共用一份授权)还需在 `create` 中提供 `conversationId`，重试时也要保持不变。它与一次性引用和创建操作 ID 各有用途。使用 `envRefs` 启动时必须关闭 `captureOutput`。[输出采集](OUTPUT.zh-CN.md)和[辅助输入](CLIENTS.zh-CN.md#命令回执与引导应答)用于公开会话。秘密引用会话也会禁用屏幕录像和 [Windows PTY 恢复](RECOVERY.zh-CN.md)。

子进程和 Windows 辅助进程继承由 [userEnvironment](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/main/bridge/src/secrets.js) 筛选的登录及 shell 环境，包括 PATH、主目录和配置目录、Windows 系统目录、区域设置、临时目录、XDG 路径、所选 VTB 运行目录和权限限制。凭据文件选择器、无关 API 密钥、远程连接选项和录像设置不会传入。可信操作员可在 Broker 启动时用 `VTB_INHERIT_ENV` 补充以逗号分隔的非敏感变量名，不能借此添加 VTB 或 Codex 设置。引用解析出的值仅写入目标程序的环境。

通过引用启动的会话，整个生命周期内只有接收主体和本地 control 角色可以访问屏幕。接收者即便通过降低权限的连接访问，仍保留该主体身份。屏幕录像一直关闭。程序可能打印自己的环境，获准读取的客户端，包括使用接收者身份的客户端，都可能看见。只运行可信程序。同一用户或特权进程可从桥接器外检查子进程状态。上述控制无法阻止其他程序、系统检查或其他录像工具造成披露。

## 已运行的 shell、SSH 或 TUI

1. 核实实际程序和不回显的输入提示。选择有 `private-input` 权限的可信本地人工视图。按 Ctrl+] 再按 p（底层 RPC 为 `human-private {viewId, active: true}`）。若已关闭自动接管且 Agent 持有租约，先按 Ctrl+] 再按 t 取得控制权。等到出现 `PRIVATE YOU`，确认当前写入视图的 `control.private` 为 true。
2. 在此视图手动输入秘密。查看器为每条私密 `human-input` 标记 `private: true`。Broker 拒绝模式不匹配的输入和其他视图的输入。程序负责自己的回显方式。查看器转发人工输入，不额外发送换行或改变回显设置。程序沿用原有环境。
3. 在可信程序处理完秘密并清空可见屏幕和回滚历史前，保持私密。按 Ctrl+] 再按大写 P（RPC 为 `human-private {viewId, active: false}`），显式请求恢复共享。Broker 等待待处理的输入和输出结束，要求最后一次私密输入后已有新程序输出，普通和备用缓冲区及历史都为空，当前处于普通屏幕。否则返回 `PRIVATE_RESIDUE` 并继续限制披露。应用屏幕的清理由操作员和程序负责。应用之后仍可能打印敏感状态。有疑问就保持私密。
4. 结束私密模式后，人仍持有控制权。明确交接按正常[输入规则](INPUT.zh-CN.md)操作。意外断开后会话仍为私密。同一名获准的用户或本地 control 操作员可以通过新的交互连接恢复。只读查看器保持只读。

人工私密交互期间只有当前私密视图能收到画面。公开读取、历史、观察、录像和其他连接都会被阻止。切换状态时，尚未完成的读取会失效，进入和退出私密模式都会清除屏幕缓存及已启用的 PTY 输出环形缓冲区。此前已保存的输出、审计分段和命令日志文件仍在磁盘上。若控制权切换时获准的命令采集已经提交，其文件可能继续增长。适配器会在原写入者的返回回执中隐藏输出预览和文件引用。使用方在交付时必须重新检查 `session.canDisclose(context, viewId?)`。录像调用不指定接收方的 `session.canDisclose()`。通过同步的 `privacy` 事件清除过时内容和界面元数据，在获准后以完整画面恢复。创建上下文仅用于非秘密的公开标签，按需返回上下文的会话清单省略所有私密会话的标签。元数据事件不含输入正文或引用。

引导应答遇到私密或未知提示时会停止。[SIT 会话](SIT.zh-CN.md)通过 SSH、BMC SOL 或串口程序访问设备时，也需在输入秘密前核实外部程序的回显行为，按同一人工私密交接流程操作。

在源码 `bridge/` 目录下执行 `npm run test:secrets`，运行合成测试，包括真实的不回显 PTY 和刻意输出秘密的测试程序。
