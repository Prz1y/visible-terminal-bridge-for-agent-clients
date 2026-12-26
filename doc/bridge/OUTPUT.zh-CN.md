# 保存终端输出和命令结果

[English](OUTPUT.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

## 选择保存方式

| 想知道什么 | 用什么 | 能得到什么 |
| --- | --- | --- |
| 操作者现在看见什么 | `read` 或 `terminal_snapshot` | 当前屏幕或相对上次的变化。中途重绘的内容可能已经消失。 |
| 一条命令返回了什么 | [`line --capture` 或 `terminal_input.capture`](CLIENTS.zh-CN.md#命令回执与引导应答) | 在支持的 Shell 中取得两路预览、本地日志和命令状态。 |
| POST 或压力测试时滚过去了什么 | `new --capture-output` 和 `output --save … --follow` | VTB 收到的 PTY 合并输出，包含控制序列。[开机日志示例](SIT.zh-CN.md#保存开机日志) |
| 当时谁在控制 | [审计和录制](AUDIT.zh-CN.md) | 启用后记录事件元数据，也可以选择录制屏幕。 |

单条命令采集和会话输出导出可以独立使用。收到 `capture: "separate"` 时，先看命令的 `state` 和 `exitCode` 或 `succeeded`，再看 `logsComplete`。即使日志完整，预览也只返回每路末尾最多 2 KiB。允许返回的 `logs` 字段指向本地目录，其中有 `stdout` 和 `stderr`。停用运行目录前，请将所需证据归档。`capture: "merged"` 表示两路内容已经合流，无法事后拆回原来的两路。

若要连续保存不含敏感信息的诊断输出，先在 Broker 能力中确认有 `output` 方法，创建会话时指定 `new --capture-output` 或 `terminal_create({captureOutput:true})`。已有会话无法补回此前的文字。开启和读取采集都需要正常授权以及相应范围的 `history` 权限。

启用后，每个 PTY 从 Broker 收到的第一个字节起，最多在内存保留最近 16 MiB（16,777,216 字节）的 UTF-8 输出。此缓冲区独立于 1,000 行屏幕历史、解析器背压和协议帧大小。各读取方有独立偏移量。PTY 退出后，只要会话记录还在就能继续读取。忘记会话、记录被淘汰或 Broker 关闭时，缓冲区随之清除。

## 分页读取

```sh
vt-bridge --compact output SESSION_UUID --limit 0
vt-bridge --compact output SESSION_UUID --after 0 --limit 4096
```

只读 MCP 调用为 `terminal_output({session,after,limit})`。使用精确 UUID 并锁定 Broker 实例。`after` 是下一个未读字节的偏移量，初值为零。`limit` 默认 4096 字节，可取 4–262144，设为零只读元数据。分页会避开 UTF-8 字符内部，但可能在行中间结束。先拼接文本，再分行或解析控制序列。所有内容均按不可信数据处理。

- `first` 与 `end` 表示可用区间 `[first,end)`。本页文本覆盖 `[start,next)`。下次把 `next` 原样作为 `after`。
- `gap:true` 表示请求的起点已不可用，不能再认定采集完整。过旧的游标会从 `first` 继续。超出末尾或落在字符内部的游标会返回 `INVALID_CURSOR`。
- `more:false` 仅表示读取方当时已追上输出。另行检查 PTY 状态和退出结果。PTY 结果无法证明远程任务的结果。

## 连续保存到本地

在获准的 shell 中启动工作负载前，先启动采集器。指定私有目录中的新文件，将文件留在本地，避免整份放入模型上下文。

```sh
vt-bridge output SESSION_UUID --save /path/to/new-capture.vt --follow
```

CLI 以独占新建方式打开本地文件，跟随同一 Broker，直到 PTY 退出或丢失，然后输出简短回执。PTY 丢失时，`--follow` 会保留已写入的前段，在 stdout 输出带 `status: "lost"` 的回执，在 stderr 报告 `SESSION_LOST` 并以非零状态退出。认定日志完整前要同时检查回执和进程退出状态。

省略 `--follow` 时，只保存到第一页报告的 `end`。续传时指定 `--after` 并换用新文件。在采集器自己的控制台按 Ctrl+C 可停止导出，PTY 继续运行。中断时可能留下部分文件。若从交互式 Shell 启动串口工具或 SSH，退出客户端后 Shell 通常仍在运行，采集器会继续跟随这个会话。读取过慢仍会落后。`OUTPUT_GAP` 会停止导出，防止拼接不连续的数据。可在本地解析序号、条数、异常和相关上下文。

缓冲区在屏幕解析之前接收 PTY 输出，其中可能有终端转义序列和程序回显。不要执行或直接渲染未经检查的采集内容。Windows ConPTY 和远程终端可能在 VTB 收到数据前改变字节或换行符。需要逐字节还原原始传输内容时，同时保留源端证据。

采集不读取键盘。敏感程序请关闭采集。环境变量引用与采集互斥。进入交互式私密模式时会清空缓冲区、暂停采集并使旧游标失效。已导出的内容无法撤回。Broker 不会将此缓冲区写入磁盘。显式本地导出和可选的[审计录像](AUDIT.zh-CN.md)分别管理。

## 导出 CRLF 文本副本

`--save` 默认原样写入捕获的 PTY 输出。对于按行记录的日志，发送方分两次写 CR 和 LF 时，Windows ConPTY 可能将其变成 CR CR LF。可以控制发送方时，一次写完整个换行符。如需统一本地文本副本的换行符，请使用以下命令。

```sh
vt-bridge output SESSION_UUID --save /path/to/new-log.txt --follow --line-endings crlf
```

此选项将 LF、CR LF 和 CR CR LF 统一为一个 CR LF，保留其他 CR、UTF-8 文本和终端转义序列。刻意产生的 CR CR LF 与 ConPTY 造成的重复无法区分，也会被转换。保留 PTY 证据用默认导出，需和发送方逐字节比较时保留源端日志。Broker 分页和 MCP 读取始终提供原始采集内容。

回执中的 `start`、`next` 和 `bytes` 都按 PTY 字节计算。转换后还会报告 `lineEndings: "crlf"` 和实际写入文件的 `writtenBytes`。续传用 `next` 作为 `--after`。同一次导出可以跨页转换，最多暂存末尾两个 CR，直到收到下一字节或导出结束。新文件各自独立，拆分导出时尽量在行边界处分段。
