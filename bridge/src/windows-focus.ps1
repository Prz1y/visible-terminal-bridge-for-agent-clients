param(
    [string]$Title,
    [long]$WindowHandle,
    [int]$WindowPid,
    [string]$TabId,
    [switch]$Focus
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Desktop {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    public static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out int pid);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [StructLayout(LayoutKind.Sequential)]
    private struct FLASHWINFO {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags, uCount, dwTimeout;
    }
    [DllImport("user32.dll")]
    private static extern bool FlashWindowEx(ref FLASHWINFO info);
    public static void Notify(IntPtr handle) {
        var info = new FLASHWINFO {
            cbSize = (uint)Marshal.SizeOf(typeof(FLASHWINFO)), hwnd = handle,
            dwFlags = 2, uCount = 3, dwTimeout = 0 // FLASHW_TRAY, bounded
        };
        FlashWindowEx(ref info);
    }
}
'@

function Write-FocusResult([string]$Reason) {
    @{ focused = $Reason -eq 'focused'; reason = $Reason } | ConvertTo-Json -Compress
}

# Retry observations only. The caller also caps the entire process at 8 s.
function Wait-ForValue([scriptblock]$Read, [int]$TimeoutMs = 500, [int]$IntervalMs = 50) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $value = & $Read
        if ($value) { return $value }
        Start-Sleep -Milliseconds $IntervalMs
    } while ($timer.ElapsedMilliseconds -lt $TimeoutMs)
}

function Get-VisibleWindowPid([IntPtr]$Hwnd) {
    $processId = 0
    if ([Desktop]::IsWindowVisible($Hwnd)) {
        [void][Desktop]::GetWindowThreadProcessId($Hwnd, [ref]$processId)
    }
    return $processId
}

$initialForeground = [Desktop]::GetForegroundWindow()
$handle = [IntPtr]$WindowHandle
if (!$Focus -and !$WindowHandle -and $Title) {
    # Cold-starting Windows Terminal can take over 1 s before its window and title appear.
    # Returning immediately on first match keeps warm starts at 0 ms extra wait.
    $handle = Wait-ForValue {
        $candidate = [Desktop]::FindWindow('CASCADIA_HOSTING_WINDOW_CLASS', $Title)
        if ([Desktop]::IsWindowVisible($candidate)) { $candidate }
    } -TimeoutMs 3000 -IntervalMs 50
}
$owner = if ($handle) { Get-VisibleWindowPid $handle }
if (!$owner -or ($Focus -and !$WindowPid) -or ($WindowPid -and $owner -ne $WindowPid) -or
    (Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName -ne 'WindowsTerminal') {
    Write-FocusResult 'window-unavailable'
    return
}

$condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TabItem)
function Find-ViewTab {
    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
        $tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
        $match = $null
        foreach ($tab in $tabs) {
            if (($TabId -and ($tab.GetRuntimeId() -join ',') -eq $TabId) -or
                (!$TabId -and $tab.Current.Name -ceq $Title)) {
                if ($match) { return $null }
                $match = $tab
            }
        }
        return $match
    } catch [System.Windows.Automation.ElementNotAvailableException] {
        # WT can replace elements during layout. Read the tree again on the next poll.
        return $null
    }
}

if (!$Focus) {
    $id = if ($Title -or $TabId) {
        Wait-ForValue {
            $target = Find-ViewTab
            if ($target) { $target.GetRuntimeId() -join ',' }
        }
    }
    @{ hwnd = $handle.ToInt64(); pid = $owner; tabId = $id } | ConvertTo-Json -Compress
    return
}

# Never use the title, an index or just the active window to infer selection.
if (!$TabId) {
    Write-FocusResult 'tab-selection-unsupported'
    return
}
if ([Desktop]::IsIconic($handle)) {
    # SW_SHOWNOACTIVATE lets WT rebuild the tab strip before any activation.
    [void][Desktop]::ShowWindowAsync($handle, 4)
    if (!(Wait-ForValue { ![Desktop]::IsIconic($handle) }) -or (Get-VisibleWindowPid $handle) -ne $owner) {
        Write-FocusResult 'window-unavailable'
        return
    }
}

$pattern = [System.Windows.Automation.SelectionItemPattern]::Pattern
function Test-ViewSelection {
    # A cached selection pattern can survive a tab move. Verify membership
    # under the original HWND as well as the live selection state.
    $current = Find-ViewTab
    return $current -and $current.GetCurrentPattern($pattern).Current.IsSelected
}

try {
    $target = Wait-ForValue { Find-ViewTab }
    if (!$target) {
        Write-FocusResult 'tab-selection-unsupported'
        return
    }
    if ((Get-VisibleWindowPid $handle) -ne $owner) {
        Write-FocusResult 'window-unavailable'
        return
    }
    $selection = $target.GetCurrentPattern($pattern)
    if (!$selection.Current.IsSelected) {
        $selection.Select()
        if (!(Wait-ForValue { Test-ViewSelection })) {
            Write-FocusResult 'tab-selection-unsupported'
            return
        }
    }
    if ((Get-VisibleWindowPid $handle) -ne $owner) {
        Write-FocusResult 'window-unavailable'
        return
    }

    # Ask once, only if the foreground hasn't moved elsewhere during setup.
    $foreground = [Desktop]::GetForegroundWindow()
    if ($foreground -ne $handle -and $foreground -eq $initialForeground -and ![Desktop]::IsIconic($handle)) {
        [void][Desktop]::SetForegroundWindow($handle)
        [void](Wait-ForValue { [Desktop]::GetForegroundWindow() -eq $handle })
    }

    if (!(Test-ViewSelection)) {
        Write-FocusResult 'tab-selection-unsupported'
        return
    }
} catch {
    Write-FocusResult 'tab-selection-unsupported'
    return
}
if ((Get-VisibleWindowPid $handle) -ne $owner) {
    Write-FocusResult 'window-unavailable'
} elseif ([Desktop]::GetForegroundWindow() -ne $handle -or [Desktop]::IsIconic($handle)) {
    [Desktop]::Notify($handle)
    Write-FocusResult 'foreground-denied'
} else {
    Write-FocusResult 'focused'
}
