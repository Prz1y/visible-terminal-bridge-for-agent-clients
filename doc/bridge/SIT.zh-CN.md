# SIT 现场的 SSH 与串口调试

[English](SIT.md) · **简体中文** · [终端操作指南](README.zh-CN.md) · [会话管理器](README.zh-CN.md#会话管理器)

做服务器系统集成测试（SIT）时，建议给同一台测试机开两个会话。一个通过 SSH 跑系统侧测试，另一个看板卡 UART 或 BMC 的串口重定向（SOL）。主机重启时，即使 SSH 断开，只要串口链路和相关设备仍在工作、重定向配置正确，你就能继续观察固件输出。

每个会话都有独立的程序、屏幕、控制权和可选日志。**想让两个人看同一条连接，就开两个视图。想让 SSH 和串口同时工作，就建两个会话。**

| 要做的事 | 共享终端里的程序 | 先核对什么 |
| --- | --- | --- |
| 在操作系统里跑命令和测试脚本 | OpenSSH 客户端 | 主机密钥、机器身份、当前有没有其他任务 |
| 板卡上电、固件开发调试、串口收发测试 | pySerial miniterm 等命令行串口工具 | 转接器、端口、串口参数及板卡接线 |
| 从管理口观察开机、POST 或 BIOS 输出 | ipmitool 等 SOL 客户端 | BMC 对应的主机、串口重定向配置、SOL 是否有人占用 |

串口或网络客户端负责连接、认证和设备参数，VTB 共享它所在的终端。只有图形界面、没有终端接口的控制台无法用这种方式接入。

## 准备操作窗口

沿用[首页演示](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/main/doc/README.zh-CN.md#在-windows-11-上试一次)中最初的 PowerShell，先不要执行收尾命令。保留 `$cli` 和 `$env:VTB_RUNTIME_DIR`。下文各节可以单独使用。没有测试机或板卡时，可以先做[串口回环练习](#没有板卡也能试的回环练习)。

在**最初的 PowerShell** 里管理 VTB 会话，在**共享终端**里操作 SSH、串口工具和 SOL。新建会话后，先确认 Agent 的授权覆盖该会话。[按会话分配权限](ACCESS.zh-CN.md)

## 通过 SSH 连接测试机

在最初的 PowerShell 里给测试机建一个会话。Windows 上加 `--attach` 会同时请求打开窗口。

```powershell
$dut = node $cli new --name dut-ssh --target dut-lab --remote-task "OS checks" --attach --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($dut.attachError) { $dut.attachError }
```

如果 Shell 已启动但开窗失败，在交互终端执行 `node $cli attach $dut.id` 即可进入同一会话。按 `D` 看到的目标和任务是创建时填的标签，每次连接后仍要核对实际主机。

在共享终端里执行下列命令，换成已授权的账号和主机。

```sh
ssh -tt tester@dut.example.org
```

[OpenSSH 的 `-tt` 参数](https://man.openbsd.org/ssh.1#t)用于请求交互式终端。核对主机密钥，登录后再用测试计划里的机器信息确认目标。遇到密码提示时，使用[私密输入](SECRETS.zh-CN.md)。这种连接方式只需本机运行 VTB。若 PTY 由远端的 VTB Broker 持有，参阅[SSH 中继](REMOTE.zh-CN.md)。

需要给旁观者另开一个 Windows Terminal 窗口时，回到最初的 PowerShell 执行下面这行。

```powershell
node $cli open $dut.id --read-only
```

旁观者无法输入或改变共享终端尺寸。关闭旁观窗口后，SSH 仍会继续运行。如果 SSH 本身断开，先查远端进程或结果文件，再决定是否重跑。

## 串口控制台

在连接转接器的电脑上使用已有的命令行串口工具。以下示例使用 Python 和 [pySerial 的 miniterm](https://pyserial.readthedocs.io/en/latest/tools.html#module-serial.tools.miniterm)。pySerial 是单独安装的可选工具。

### 没有板卡也能试的回环练习

在最初的 PowerShell 执行这段命令。[`loop://`](https://pyserial.readthedocs.io/en/latest/url_handlers.html#loop) 会把发出去的数据送回同一个进程，全程不打开物理串口。

```powershell
$python = python -c "import sys, serial.tools.miniterm; print(sys.executable)"
if ($LASTEXITCODE -or -not $python) { throw 'Use a Python environment with pySerial installed' }
$loop = node $cli new --name uart-loop --no-attach --capture-output --program $python -- -m serial.tools.miniterm loop:// 115200 | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not start miniterm' }
node $cli attach $loop.id
```

1. miniterm 显示 `Quit: Ctrl+]` 后，输入 `VTB_LOOP_OK` 并回车，确认屏幕上收到这段文字。
2. **按两次 `Ctrl+]`，中间松开。** 第一次是 VTB 的快捷键前缀，第二次才会把一个 `Ctrl+]` 传给 miniterm 让它退出。如果停留在最终画面，按 `q` 返回。只按 `Ctrl+] d` 会离开视图，串口程序仍在运行。
3. 回到最初的 PowerShell，把输出导出到新文件。回执中的 `status` 应为 `exited`，`exitCode` 应为 `0`，最后一行应输出 `True`。

```powershell
$file = Join-Path $env:VTB_RUNTIME_DIR "loop-$($loop.id).vt"
node $cli output $loop.id --save $file
Select-String -LiteralPath $file -Pattern 'VTB_LOOP_OK' -SimpleMatch -Quiet
```

这一步验证了终端、串口客户端、软件回环和日志导出。物理链路还需要实际转接器、线缆和目标板才能验证。

### 连接板卡

在接有转接器的主机上新开一个共享 Shell，先按设备信息核对端口。

```powershell
python -m serial.tools.list_ports -v
```

核对接线、波特率、数据位、校验位、停止位和流控。[打开串口时，系统或驱动可能改变 RTS 或 DTR 电平](https://pyserial.readthedocs.io/en/latest/pyserial_api.html#serial.Serial.open)，部分板卡可能因此复位，请先确认电路设计。下面假设端口为 `COM5`、波特率为 115200、8N1、无流控。按实物配置替换参数，Linux 端口名可能是 `/dev/ttyUSB0`。

```powershell
python -m serial.tools.miniterm COM5 115200
```

一个物理端口只开一个串口客户端，其他人通过 VTB 视图旁观。启动阶段先看输出，随便按一个键就可能打断自动引导。要真正释放端口，退出串口程序并确认回到 Shell。

## BMC 串口重定向（SOL）

在装有 [ipmitool](https://github.com/ipmitool/ipmitool/blob/master/doc/ipmitool.1.in)、能够访问管理网络的主机上，另开一个**未启用输出采集**的共享 Shell。核对 BMC 和测试机的对应关系、固件及 SOL 支持情况，确认串口重定向已开启、当前会话空闲。替换为现场获准使用的 BMC 和账号。

```sh
ipmitool -I lanplus -H bmc.example.org -U operator -a sol activate
```

`-a` 会提示输入密码。按 `Ctrl+] p`，等底栏显示 `PRIVATE` 并确认程序关闭了回显，再输入密码。确认屏幕和历史里没有敏感内容后才恢复共享。如果看到 `PRIVATE_RESIDUE`，继续保持私密状态。[私密模式和限制](SECRETS.zh-CN.md)

使用 ipmitool 默认转义键时，行首的 `~?` 显示帮助，`~.` 结束 SOL。外层如果还有 SSH，它也可能先截获同一组按键。只想暂时离开时，用 `Ctrl+] d` 分离 VTB 视图即可。不要为了凑到行首，在固件提示下多按一次回车。

## 保存开机日志

对于**不含敏感信息**的控制台，新建会话时启用输出缓冲，再在最初的 PowerShell 中启动采集。等本机出现目标文件，再去共享窗口运行控制台程序。这个例子单独建立会话，与上面需要输密码的 SOL 示例分开使用。

```powershell
$console = node $cli new --name boot-log --attach --capture-output --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the session list before retrying' }
if ($console.attachError) { throw "Session $($console.id) is running. Open its view before collecting." }
$path = Join-Path $env:LOCALAPPDATA "VTB\boot-$($console.id).vt"
node $cli output $console.id --save $path --follow
```

先退出控制台程序，再退出承载它的 PowerShell，导出就会结束。单独在采集窗口按 Ctrl+C 只会停止导出，文件可能不完整。归档前核对导出回执、退出状态、预期的起止标记，以及是否出现 `OUTPUT_GAP`。

- 缓冲区保存最近 16 MiB 的 PTY 合并输出，其中可能有控制码和回显。需要核对 UART 原始字节或时序时，另存设备源日志或串口抓取记录。
- [单条命令回执](CLIENTS.zh-CN.md#命令回执与引导应答)适用于受支持的前台 Shell 命令。固件菜单和 SOL 用读屏与[持续日志](OUTPUT.zh-CN.md)判断。硬件是否通过测试还要看用例要求。
- 在空白提示符下按 `Ctrl+] g` 交还。看到没输完的内容时，先确认再继续。遇到可能改变硬件状态的选择，请保持引导应答关闭。

移除会话记录或停止 Broker 前，把需要的证据保存到运行目录之外。执行 `node $cli list --status active`，核对会话 ID 后再结束剩余的测试 Shell。[管理窗口和会话](README.zh-CN.md#管理窗口和会话)
