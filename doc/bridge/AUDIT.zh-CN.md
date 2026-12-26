# 审计日志与离线回放

[English](AUDIT.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

## 操作员配置

审计和录像默认都关闭，可以独立启用。由本地操作员在启动时设置 **Broker** 的环境变量。运行中的 Broker 仍按启动时的设置工作。需要同时记录画面和输入决策时，应启用两项记录。等运行目录空闲且可以安全重启时再更改启动配置。

| 变量 | 作用 |
| --- | --- |
| `VTB_AUDIT=1` | 记录经过认证的会话访问、生命周期、控制权、私密状态和输入决策。 |
| `VTB_RECORDING=1` | 记录结构化可见屏幕的完整帧和增量、控制变化、私密切换及生命周期。 |
| `VTB_AUDIT_BYTES` | 单个分段的字节上限，默认 4194304。 |
| `VTB_AUDIT_FILES` | 已封存分段和当前分段共保留的数量，默认 4。 |

分段大小和文件数量都必须为正整数。默认配额约为 16 MiB，由同一运行目录下的所有会话共用。长时间测试应在轮换淘汰前导出。

多个对话共用凭据时，带对话 UUID 的调用在决策记录中会有 `conversationTag`。Broker 使用当前实例的内存密钥，结合会话和主体 ID 生成不透明标签，日志不记录对话 UUID。标签只在此范围内区分按约定协作的对话。要独立授权和撤销，请使用不同凭据。在线 CLI 和 MCP 读取会协商 `logs.details`。直接使用协议的客户端需请求 `details: true` 才能拿到标签。旧请求仍收到原有字段。

从 `ping.health.audit` 或在线 `info.health.audit` 查看 `metadata`、`recording`、`pending`、`dropped`、`evicted` 和 `error`。`pending` 表示待完成的记录数。PTY 不等日志写入。单个异步写入器最多容纳 512 条未完成记录和 8 MiB 数据。队列溢出或单条过大都会增加丢弃计数，使录像基线失效。存储出错后，本实例的写入器停止，设置 `AUDIT_WRITE_FAILED` 并报告缺口。普通追加只确认操作系统写入，不保证断电后仍可恢复。崩溃可能造成最后一行不完整，按缺口处理并保留之前的完整行。

Broker 在[私有运行目录](ACCESS.zh-CN.md)中独占新建 `audit-<brokerInstanceId>-<sequence>.jsonl`，Windows 继承目录权限，Unix 使用 0600。客户端不能指定路径。达到大小上限或一小时后首次追加时轮换。创建新分段时，此专用命名范围内的旧分段也占用文件配额，包括以前实例留下的分段。正常停止会排空待写队列并保留日志。当前实例只索引自己写入成功且仍保留的记录。旧文件供本地操作员离线查看。

## 授权与导出

按会话读取 `logs` 需要 `read` 和 `audit`。查看内容还需显式授予 `history` 和 `recording`。可用 observer 或 agent 角色。每个会话和视图仍受有效授权限制。私密交互限制披露时拒绝读取录像，获准的读取方仍可查询元数据。忘记会话会把它从显式会话授权中移除，因此请先导出。本地操作员仍可通过准确 UUID 读取同一实例中保留的记录。

调用 `logs({session, after: 0, limit: 50, recording: true})` 获取含已启用元数据的录像时间线。省略 `recording` 只取元数据。若只启用了录像，元数据查询会返回空页，录像仍可包含控制权和生命周期记录。CLI 的 `logs SESSION_UUID` 和 MCP 的 `terminal_logs` 用于读取审计元数据，CLI 的 `logs SESSION_UUID --recording` 和 MCP 的 `terminal_replay` 用于读取录像。响应为 `{status, entries, next, more, gap}`。未启用的记录流返回空页和当前状态。`limit` 范围是 1–100。页面会在触及协议帧上限前截断。翻页时保持会话、实例和记录流不变，将 `next` 作为 `after`。

若还有待写记录，可能先读到空页。会话结束后先检查 `pending`，再做最终导出。`gap` 保守地提示可能因淘汰、丢弃或游标超前而丢失数据，也可能受其他会话的丢失影响。要确认具体会话是否缺失，检查录像时间线的序列链。

导出时使用精确的会话 UUID。执行 `vt-bridge logs SESSION_UUID --recording --jsonl` 时，stdout 每行包含一个 JSON 对象，stderr 包含带 `status`、`next`、`more` 和 `gap` 的分页回执。单独保留回执，通过 `--after` 请求后续页面，按序号将记录追加到受保护位置的 UTF-8 JSONL 文件。不要把整个运行目录中的日志文件交给委派读取方，其中可能含其他会话及超出权限的内容。导出只包含所选记录流允许看到的内容，包括按视图 ID 过滤后的结果。没有可任意读取文件或诊断日志的 RPC。

## 事件与隐私规则

`success.logs` 的 JSON Schema 定义版本 1 的记录。`sequence` 排列当前实例内的所有日志。`previous` 链接同一会话的相邻记录，包含仅查询元数据时跳过的屏幕记录。两者都与传输事件序号分开。每条记录含 UTC 时间、运行目录、实例、会话和控制代次。

- `connection` 将首次获准访问会话的操作与认证连接及后续断开关联。一个连接可访问多个会话。忘记会话时该访问关系结束。只读清单和日志不会登记会话连接。
- `lifecycle` 记录实际状态转换、已知操作方、可选的视图、原因和确认退出信息。`lost` 没有确认退出信息。
- `control` 跟踪所有者、主体、视图、断开和过期状态。`decision` 记录仲裁器的动作、结果、原因和操作 ID。区分 queued、sent、submitted、cancelled、rejected、duplicate 和 unknown。这些决策记录 VTB 的输入仲裁和提交状态。命令执行结果需通过独立命令回执或应用程序的证据判定。
- `privacy` 标记暂停与恢复。使用环境变量秘密的会话从暂停状态开始。交互式私密期间会停止记录画面，直到披露策略允许重新提供干净的全屏。程序仍可能在之后输出敏感值。之前生成的日志分段和已保存的副本继续留在磁盘上，直至正常淘汰或操作员清理。只为可信程序和获准的数据启用内容录像。
- `screen` 记录[结构化可见屏幕](SCREEN.zh-CN.md)及尺寸。渲染时可以合并多次写入。每个分段中每个会话的首帧是完整帧。元数据不含输入、参数、环境、操作载荷、凭据、租约值、秘密引用或屏幕内容。

以下提交决策来自使用合成后端的 `node test/audit.js`。测试会对照磁盘中的 JSONL 检查导出的时间线。

```json
{"version":1,"sequence":8,"previous":7,"at":"2026-12-23T01:41:31.881Z","runtimeId":"aaaaaaaaaaaaaaaaaaaaaaaa","brokerInstanceId":"c8a124a8-a286-4748-bb21-e0b477e3fab1","sessionId":"5c3cfbd6-850b-459d-95fe-eee943ad3c60","generation":1,"event":"decision","action":"input","principalId":"07e4a964-ace1-4570-8487-191f9591b9f2","viewId":null,"operationId":"765ecabe-2ac2-4b54-a755-6c064b3e2a41","reason":null,"outcome":"submitted"}
```

## 离线回放

在已安装的软件包根目录或源码 `bridge/` 目录下，使用单一会话、单一实例的有序 UTF-8 JSONL 导出文件。若操作员持有包含多个会话的分段，增加 `--session SESSION_UUID` 选择一个会话。直接将文件重定向到回放程序，以保留编码。

```sh
node src/replay.js < recording.jsonl
```

在 PowerShell 下可使用以下原生输入重定向。

```powershell
cmd.exe /d /c "node src/replay.js < recording.jsonl"
```

回放程序输出 JSONL，包含 `paused`、`gap` 和每个可用屏幕事件重建的完整画面。缺少基线时会清空模型，等下一张完整屏幕。进入私密模式立即清空。实例混杂、记录乱序、格式错误或已知暂停期间出现内容时停止回放。程序不会连接 IPC、创建 PTY、执行输入、转发终端命令或恢复远程任务。

整理 [SIT 测试记录](SIT.zh-CN.md)时，保留会话 UUID、实例、审计回执和相关[输出日志](OUTPUT.zh-CN.md)。录像可能合并多次可见屏幕更新。命令双流日志或源端日志文件可用于取得命令输出，硬件测试结论以实测结果为依据。

在源码 `bridge/` 目录下执行 `npm run test:audit`，验证存储、隐私、授权和屏幕重建，包括真实 PTY 中的合成负载和独立的离线回放进程。
