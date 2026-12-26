# 运行与升级用户级 Broker

[English](BROKER.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

Broker 和客户端使用相互匹配的协议 3 版本。选择可信父目录下专属的私有 `VTB_RUNTIME_DIR`，或使用该账户的默认目录。Windows 默认为 `%LOCALAPPDATA%\VisibleTerminalBridge`（LOCALAPPDATA 不可用时位于用户主目录下），Unix 默认为 `$XDG_RUNTIME_DIR/visible-terminal-bridge-UID`（未设置 XDG_RUNTIME_DIR 时位于系统临时目录下）。实际解析出的路径见 `info.runtimeDirectory`。所有本地参与方应选同一运行目录。本地操作员环境保持 `VTB_CREDENTIAL_FILE` 和 `VTB_SSH_HOST` 未设置，为其他客户端[单独授权](ACCESS.zh-CN.md)。

## 启动与检查

在获准、可以保持打开的用户终端中运行已安装的 CLI。在源码 `bridge/` 目录或已安装的软件包根目录下，也可直接执行 `node src/cli.js`。

```sh
vt-bridge start --foreground
```

保持这个终端打开。命令会输出已认证的 ping 结果，Broker 在此处前台运行。同一用户另开一个终端，选择同一运行目录，检查实例身份和活动会话。

```sh
vt-bridge info
vt-bridge list --status active
```

将 `runtimeId`、`brokerInstanceId` 和 `health.pid` 与 ping 结果对照。`info` 还包括服务端版本、协议、平台、Node 和 CLI 路径、协商后的能力以及本地或 SSH 传输方式。有多个安装版本时，应核实实际提供服务的 CLI 路径。CLI 和 MCP 都可通过 `VTB_BROKER_INSTANCE_ID` 在多次调用间锁定同一实例，禁止自动切换。敏感操作前将它设为已核实的 UUID。使用精确会话 ID。名称只供本地查找，可以重复使用。

不带参数的 `start` 会复用健康的 Broker，否则尝试在后台启动。本地获准的创建会话和登记秘密操作也能启动 Broker。委派凭据没有此权限。客户端必须完成经过验证的握手。ping 成功只说明当时可用。客户端退出时，桌面作业或沙箱仍可能回收该进程。用独立终端再检查。若出现 `BROKER_START_FAILED`，检查私有 `broker.log`，经操作员批准后使用前台启动。无需系统服务、提权、改变沙箱或脱离作业对象。

| 观察结果 | 含义与处理 |
| --- | --- |
| `health.status=ready` | 实例在线且已通过认证。核对 `startedAt`、`launch`、容量限制和 `lostBrokerInstanceId`。 |
| `offline` | 没有发布的注册信息。发现结果显示本地适配器，实例 ID 为 null。 |
| `unavailable` | 注册信息存在。`OWNER_EXITED` 表示记录中的 PID 不存在。`ENDPOINT_UNREACHABLE` 表示仍无法确定所有者。`lastBrokerInstanceId` 只标识旧记录。 |
| `STALE_INSTANCE` | 发现结果、实例选择或请求中的保护条件与端点不符。用未锁定实例的操作员终端复查。 |
| `UNSUPPORTED_VERSION` | 当前客户端要求协议 3。先结束旧 Broker 的工作，再用对应旧版本 CLI 停止它，然后升级。 |
| `UNSAFE_RUNTIME` 或 `INVALID_REGISTRATION` | 暂停使用该目录，先核对所有权、文件类型、ACL 和运行实例。不要删除正在使用的文件。 |

Windows 会报告 PowerShell 验证失败的阶段。准备运行目录时，冷启动 Windows PowerShell 最多等待 30 秒。客户端连接时单独给 PowerShell 启动预留 10 秒。脚本在检查权限之前输出就绪行，之后准备步骤和客户端验证各限时 6 秒。管道权限锁定总时限为 6 秒。后台启动器先准备私有日志目录。创建 Broker 进程后，Windows 最多等 50 秒发布注册信息，包括 PowerShell 启动 30 秒、运行目录准备和管道权限锁定各 6 秒、常规 Broker 启动 8 秒。在此期间发起的连接仍使用各自的验证、连接和 hello 时限。Unix 发布等待为 8 秒。就绪信号不授予权限。任何超时或检查失败都会阻止启动或连接。

## 所有权与故障

同一运行目录只能由一个 Broker 发布。Windows 先独占命名管道并锁定权限，使崩溃清理按序进行。Unix 上失效的监听器可能留下套接字路径，因此先认领目录。私有 `broker.owner` 目录含一个 PID/UUID 标记，首次通过原子重命名就位。其他进程只有确认原 PID 已不存在，才可认领那个确切的旧标记。

若接管进程在清理期间崩溃，上一个记录可能保留在此次失败的标记下。下一个接管者先确认两个记录中的 PID 均不存在，再继续清理。PID 已被复用或无权访问时，自动接管会中止。回收时依据本地元数据检查身份和范围。Unix 套接字必须仅所有者可访问、与已记录的设备号及 inode 匹配，并且拒绝连接。Broker 验证自己绑定的套接字后立即记录这些标识。记录前发生中断时，套接字归属仍无法确认。已签发文件须与原主体 ID 一致。不会按磁盘中记录的 PID 结束进程，也不会恢复屏幕或命令。

每次启动都会创建新 UUID。重启的 Broker 在 `health.lostBrokerInstanceId` 报告被替代的实例，使用空会话表，拒绝锁定旧实例的请求。原会话、凭据、视图和租约都不能跨重启沿用。未加保护的旧会话 UUID 在新实例中不存在，或不在新授权范围内。仅客户端断开时，本地 PTY、子进程环境和运行程序仍由原 Broker 管理。回复丢失时操作结果未知。保留原操作 ID，检查[输入回执](INPUT.zh-CN.md#每个输入动作只提交一次)后再决定是否继续输入。创建会话时用[独立的创建操作 ID](INPUT.zh-CN.md#每次创建只启动一个终端)核对启动请求。

| 会话状态 | 证据与处理 |
| --- | --- |
| `running` | 原生启动返回了 PID。查看器可连接、分离或重连。程序仍可能立即失败。 |
| `closing` | 已显式请求关闭，或原生进程退出后正在排空最终输出。关闭调用最多等待五秒，此后仍未结束则返回 `pending: true`。重复关闭只等待已有请求。 |
| `exited` | 已观察到本地 PTY 退出。检查 `exit`、`exitedAt` 和最终画面。 |
| `lost` | PTY 所有权结束但没有退出证据。检查 `lostAt`。最后可用画面仍可读取，`exit` 为 null。 |

CLI 和 MCP 的关闭回执包含 `closeRequested: true`，表明这次调用方提出了关闭请求。仍需核对 `pending`、当前会话状态和原始原生 `exit`。原生关闭请求失败时，会话可能恢复为 `running`，并产生 `close-failed` 生命周期事件。

`createdAt` 和结束时间均为 UTC。记录描述 Broker 所在主机启动的程序。`sshConnection` 和 `remoteTask` 都保持 `unknown`。PTY 内运行 SSH 或 SOL 时，需另行核实实际远程目标和测试结果，参见 [SIT 指南](SIT.zh-CN.md)。

`list` 返回的 `createdBy` 记录经认证的创建者（恢复会话为 null）。显式请求 `list --creation-context` 或对应的 MCP 调用时，公开会话才会返回可选的 `creationContext` 标签。标签记录创建当时的声明，在 PTY 存续期间可能已经过时。

## 两种恢复选项

新 Broker 不会通过重放历史恢复 PTY。崩溃前启用了 [Windows 恢复](RECOVERY.zh-CN.md)时，存活的 ConPTY 辅助进程可以在自己的私有运行目录中提供原先仍在运行的子进程。仅本地操作员可以认领，其他主机不会获得此控制权。

[托管绑定](BINDINGS.zh-CN.md)则在原运行目录再次启动时重签已批准的凭据。原有的静态实例锁定仍会阻止切换端点。这两种选项都不会自动重启远程任务。

## 容量与升级

启动前在操作员环境中设置正整数上限。生效值见 `health.limits`。

| 变量 | 默认值 | 范围 |
| --- | ---: | --- |
| `VTB_MAX_SESSIONS` | 32 | 每个 Broker 正在启动、运行和关闭的 PTY 总数 |
| `VTB_RETAIN_SESSIONS` | 32 | 已退出和丢失的记录，先移除最早结束的记录 |
| `VTB_MAX_VIEWS` | 16 | 每个会话正在打开和已连接的视图总数 |
| `VTB_RETAIN_VIEWS` | 16 | 每个会话中失败和断开的视图数，以及自动保留的退出窗口总上限。最早符合条件的视图先移除 |

达到活动上限会拒绝新请求。保留上限不会终止活动 PTY。忘记或淘汰已结束会话会丢弃其屏幕和视图。及时保存证据。程序自然退出时，人工查看器可查看最后画面，直到分离或记录被移除。需要自动打开的 Windows Terminal 视图在退出后继续显示画面时，可在创建时设置 `--hold-on-exit onError` 或 `always`，默认为 `never`。显式关闭会结束该会话的所有视图。参见[视图保留规则](VIEWER.zh-CN.md)。

1. 通知参与者，核对实际服务端版本、协议和 CLI 绝对路径是否符合预期。独立测试运行目录需继续隔离。
2. 继续使用匹配的旧 CLI。等待活动工作退出，或逐项取得显式关闭授权。保留所需证据。
3. 使用旧 CLI 执行 `node "OLD_CLI_PATH" stop`。启动中、运行中和关闭中的会话都会阻止停机。使用匹配的旧客户端核实停止状态。协议 3 客户端会在认证前拒绝协议 2 的注册信息。
4. 在获准的用户终端启动新版本，检查协议 3 和新的实例标识，重新签发普通授权，核对托管绑定并更新实例锁定。用新安装路径重新启动常驻适配器。

在源码 `bridge/` 目录下执行 `npm run test:broker`，覆盖隔离的双客户端竞争、真实查看器、MCP 断开、记录保留、错误回复、强制 Broker 故障及中断后的认领恢复。Windows 测试还覆盖后台启动延迟，分别验证原生辅助进程丢失和 Broker 丢失。
