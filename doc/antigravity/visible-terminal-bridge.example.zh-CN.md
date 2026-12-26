# Antigravity 规则示例

[English](visible-terminal-bridge.example.md) · **简体中文** · [Antigravity 接入](README.zh-CN.md)

希望交互式 SSH 和硬件控制台优先使用 VTB 时，可把下面这段话复制到规则文件中。

> 在测试机上执行获授权的交互式 SSH、串口或 BMC SOL 操作时，默认使用 `visible-terminal-bridge` Skill。复用对应的托管会话，测试前核实机器或控制台目标，检查当前任务。人接管时停止输入，遵守客户端权限、测试范围和取证要求。
