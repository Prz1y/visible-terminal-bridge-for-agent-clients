param(
    [ValidateSet('Prepare','Check','SealPipe')]
    [string]$Mode,
    [string]$Directory,
    [string]$Credential,
    [string]$Binding,
    [string]$PipeName
)
$ErrorActionPreference = 'Stop'
# Time Windows PowerShell initialization separately on a cold machine.
# This marker only starts the check deadline. Success still requires exit 0.
if ($Mode -ne 'SealPipe') {
    [Console]::Out.WriteLine('VTB_SECURITY_READY')
    [Console]::Out.Flush()
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$user = $identity.User
$sid = [Security.Principal.SecurityIdentifier]
$network = [Security.Principal.SecurityIdentifier]::new('S-1-5-2')

function Assert-Owner($Security) {
    # Elevated tokens can default to the local Administrators group as owner.
    $owner = $Security.GetOwner($sid)
    if (!$owner.Equals($user) -and !$owner.Equals($identity.Owner)) { throw 'Unexpected owner' }
}

function Assert-Private($Security, $Pipe) {
    Assert-Owner $Security
    $full = $false
    $localOnly = $false
    foreach ($rule in $Security.GetAccessRules($true, $true, $sid)) {
        if ($rule.AccessControlType -eq 'Allow') {
            if (!$rule.IdentityReference.Equals($user)) { throw 'Foreign access' }
            if ($Pipe) { $full = $rule.PipeAccessRights -eq 'FullControl' }
            else { $full = $rule.FileSystemRights -eq 'FullControl' }
        } elseif ($Pipe -and $rule.IdentityReference.Equals($network) -and $rule.PipeAccessRights -eq 'FullControl') {
            $localOnly = $true
        }
    }
    if (!$full -or ($Pipe -and !$localOnly)) { throw 'Missing private access rules' }
}

function Test-PrivatePipe {
    $rights = [IO.Pipes.PipeAccessRights]::Read
    if ($Mode -eq 'SealPipe') { $rights = $rights -bor [IO.Pipes.PipeAccessRights]::ChangePermissions }
    $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $PipeName, $rights,
        [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification,
        [IO.HandleInheritability]::None)
    try {
        try { $pipe.Connect(1500) } catch [TimeoutException] { exit 2 }
        if ($Mode -eq 'SealPipe') {
            Assert-Owner $pipe.GetAccessControl()
            $acl = [IO.Pipes.PipeSecurity]::new()
            $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($network, 'FullControl', 'Deny'))
            $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($user, 'FullControl', 'Allow'))
            $pipe.SetAccessControl($acl)
        }
        Assert-Private $pipe.GetAccessControl() $true
    } finally { $pipe.Dispose() }
}

if ($Mode -eq 'SealPipe') { Test-PrivatePipe; return }

$dir = Get-Item -Force -LiteralPath $Directory
if (!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe directory' }
Assert-Owner $dir.GetAccessControl()
if ($Mode -eq 'Prepare' -and !$dir.GetFileSystemInfos().Length) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    $dir.SetAccessControl($acl)
}
$security = $dir.GetAccessControl()
Assert-Private $security $false
if (!$security.AreAccessRulesProtected) { throw 'Inherited directory access' }
$inherit = $security.GetAccessRules($true, $false, $sid) | Where-Object {
    $_.IdentityReference.Equals($user) -and $_.AccessControlType -eq 'Allow' -and
    ($_.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)
}
if (!$inherit) { throw 'Private file inheritance required' }
$files = @((Join-Path $Directory 'broker.json'), (Join-Path $Directory 'broker.log'), $Credential, $Binding)
if ($Mode -eq 'Prepare') {
    foreach ($entry in $dir.GetFileSystemInfos('binding-*.json')) {
        if ($entry.Name -match '^binding-[0-9a-f-]{36}\.json$') { $files += $entry.FullName }
    }
}
foreach ($file in $files) {
    if (!$file -or !(Test-Path -LiteralPath $file)) { continue }
    $item = Get-Item -Force -LiteralPath $file
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe file' }
    Assert-Private $item.GetAccessControl() $false
}
if ($Mode -eq 'Check') { Test-PrivatePipe }
