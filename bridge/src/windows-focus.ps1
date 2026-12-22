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
}
'@

function Write-FocusResult([string]$Reason) {
    @{ focused = $Reason -eq 'focused'; reason = $Reason } | ConvertTo-Json -Compress
}

$handle = [IntPtr]$WindowHandle
if (!$WindowHandle) {
    $handle = [Desktop]::FindWindow('CASCADIA_HOSTING_WINDOW_CLASS', $Title)
}
$owner = 0
[void][Desktop]::GetWindowThreadProcessId($handle, [ref]$owner)
if (!$owner -or ($WindowPid -and $owner -ne $WindowPid) -or ![Desktop]::IsWindowVisible($handle) -or
    (Get-Process -Id $owner).ProcessName -ne 'WindowsTerminal') {
    Write-FocusResult 'window-unavailable'
    return
}

$root = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
$condition = [System.Windows.Automation.PropertyCondition]::new(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::TabItem)
$tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
$target = $null
foreach ($tab in $tabs) {
    if (($TabId -and ($tab.GetRuntimeId() -join ',') -eq $TabId) -or
        (!$TabId -and $tab.Current.Name -eq $Title)) {
        $target = $tab
        break
    }
}
if (!$Focus) {
    $id = if ($target) { $target.GetRuntimeId() -join ',' }
    @{ hwnd = $handle.ToInt64(); pid = $owner; tabId = $id } | ConvertTo-Json -Compress
    return
}

# A foreground window alone says nothing about its active tab. Avoid indexes
# (users can reorder tabs) and never synthesize input to force foreground.
$selection = $null
if ($target) {
    try {
        $selection = $target.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern)
        if (!$selection.Current.IsSelected) { $selection.Select() }
    } catch {
        Write-FocusResult 'tab-selection-unsupported'
        return
    }
} elseif ($TabId -or [Desktop]::FindWindow('CASCADIA_HOSTING_WINDOW_CLASS', $Title) -ne $handle) {
    Write-FocusResult 'tab-selection-unsupported'
    return
}
if ([Desktop]::IsIconic($handle)) { [void][Desktop]::ShowWindowAsync($handle, 9) }
[void][Desktop]::SetForegroundWindow($handle)
Start-Sleep -Milliseconds 100
if (($selection -and !$selection.Current.IsSelected) -or
    (!$selection -and [Desktop]::FindWindow('CASCADIA_HOSTING_WINDOW_CLASS', $Title) -ne $handle)) {
    Write-FocusResult 'tab-selection-unsupported'
} elseif ([Desktop]::GetForegroundWindow() -ne $handle -or [Desktop]::IsIconic($handle)) {
    Write-FocusResult 'foreground-denied'
} else {
    Write-FocusResult 'focused'
}
