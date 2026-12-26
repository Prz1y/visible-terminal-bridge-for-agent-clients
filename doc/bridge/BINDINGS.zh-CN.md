# 本地客户端的托管绑定

[English](BINDINGS.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

本地 CLI 或 stdio MCP 客户端需要在 Broker 重启后继续沿用操作员批准的权限时，可以使用托管授权。普通授权仅在签发它的实例内有效。托管授权不会安装服务或在登录时启动 Broker。只要沿用同一私有运行目录，每次成功启动时都会重签，包括崩溃后重启。

## 为客户端登记一次

在本地操作员终端选择目标私有运行目录，用 `info` 核实运行目录、Broker 实例和操作员角色。若 Broker 离线，照常使用本地 `start` 或 `start --foreground` 启动。CLI 与 Broker 要来自同一份安装。

下例在 PowerShell 中授权一个 Agent 读取一个会话。替换示例中的目录和 UUID，按该客户端实际获准的权限和范围填写。

```powershell
$env:VTB_RUNTIME_DIR = 'D:\private\example-runtime'
$session = 'c546974c-f031-4aa3-8df1-342fa3386f1c'
vt-bridge info
vt-bridge grant --managed --name local-reader --role agent --allow read --session $session
```

返回值含 `bindingFile` 绝对路径和当前 `principalId`。各客户端要分别登记。即使显示名相同，重复执行也会建立一份独立授权。托管授权必须显式指定 `--allow`。按需重复 `--allow`、`--session` 和 `--view`。省略范围时默认为空。只有确实要开放所有会话或视图时才使用 `--all-sessions` 或 `--all-views`。新会话沿用旧名称不会继承旧 UUID 的权限。

在 0.4.0 中，为具备 `lease` 或 `create` 权限的共享 Agent 加上 [`--require-conversation`](ACCESS.zh-CN.md#多个对话共用一份授权)，可要求每个对话提交自己的 UUID。托管重签保留该要求。

## 使用绑定

在**对应客户端的配置**中设置以下变量。保留它现有的 `VTB_AUTO_TAKEOVER` 偏好和 MCP 写入模式。

```dotenv
VTB_RUNTIME_DIR=D:\private\example-runtime
VTB_CREDENTIAL_FILE=D:\private\example-runtime\binding-<returned-uuid>.json
```

把示例路径换成返回的 `bindingFile` 原值。从单实例配置迁移时，先决定是否允许跨实例重签。指定 `VTB_BROKER_INSTANCE_ID` 会强制锁定实例，其他实例返回 `STALE_INSTANCE`。若要自动续用，仅通过运行目录和绑定路径选择实例，去掉静态锁定。首次变更环境后重新加载一次常驻适配器。用 `info` 或 `terminal_info` 检查委派身份和范围。用 `revoke` 撤销被替代的单实例授权，并停用每次启动都重新签发的脚本。

CLI 和 MCP 适配器新建连接时先解析绑定，再认证并锁定实例。MCP 在多次调用之间复用活动连接。Broker 在发布注册信息前签发新主体及凭据。连接中断时不会重放请求。先检查结果不明的操作，再决定是否输入。绑定不会恢复租约、私密引用、先前的屏幕读取或运行期间动态取得的会话访问范围。委派客户端不能启动离线的 Broker。托管绑定仅供本地客户端使用，SSH 中继会拒绝绑定文件。

## 轮换与撤销

先从客户端 `info` 结果取得**当前** `access.principalId`，再在本地操作员终端使用它。Broker 每次重启后此 ID 都会改变。

- `vt-bridge rotate PRINCIPAL_ID` 断开使用旧凭据的连接并替换密钥。绑定和原有范围继续生效。
- `vt-bridge revoke PRINCIPAL_ID` 先移除持久策略，再使当前主体失效。以后启动时不再重签。若要恢复授权，签发新托管授权并显式配置新的绑定路径。

将运行目录放在能跨所需重启保留的私有存储上。保留名 `binding-<uuid>.json` 的文件包含授权策略和实例标识，不含持有者密钥。按操作员状态文件保护它们。恢复旧运行目录备份可能同时恢复过时策略。策略格式错误或权限不安全会阻止启动。先检查私有运行目录并纠正操作员配置，再重新启动。托管授权和普通授权都无法隔离同一系统用户下互不信任的程序。
