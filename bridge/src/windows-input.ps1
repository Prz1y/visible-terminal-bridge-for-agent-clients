# Older Node releases enable raw keyboard events but omit VT mouse input.
# Use only the viewer's inherited standard input. No other console is opened.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VtbInputMode {
    [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr handle, out uint mode);
    [DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr handle, uint mode);
}
'@
$handle = [VtbInputMode]::GetStdHandle(-10)
[uint32]$mode = 0
if (![VtbInputMode]::GetConsoleMode($handle, [ref]$mode)) { exit 1 }
# ENABLE_VIRTUAL_TERMINAL_INPUT. Preserve all flags selected by setRawMode.
if (!(($mode -band 0x0200)) -and ![VtbInputMode]::SetConsoleMode($handle, ($mode -bor 0x0200))) { exit 1 }
