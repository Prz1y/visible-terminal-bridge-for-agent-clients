using namespace System.Management.Automation.Language

param(
    [scriptblock]$_vtbBody,
    [string]$_vtbDir,
    [string]$_vtbMarker,
    [string]$_vtbNode
)

if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'VTB capture requires FullLanguage' }
if ($_vtbMarker -notmatch '^[a-f0-9]{20}$' -or ![IO.File]::Exists([IO.Path]::Combine($_vtbDir, 'ready'))) {
    throw 'VTB capture storage unavailable'
}

# The adapter checks the input before submission. Check the actual PowerShell
# parse as well, including interpolated expressions inside quoted arguments.
function Assert-VtbCaptureScalar($_vtbElement) {
    if ($_vtbElement -is [CommandParameterAst]) {
        if ($_vtbElement.Argument) { Assert-VtbCaptureScalar $_vtbElement.Argument }
    } elseif ($_vtbElement -is [ExpandableStringExpressionAst]) {
        foreach ($_vtbNested in $_vtbElement.NestedExpressions) {
            if ($_vtbNested -isnot [VariableExpressionAst]) { throw 'VTB capture does not support subexpressions' }
            Assert-VtbCaptureScalar $_vtbNested
        }
    } elseif ($_vtbElement -is [VariableExpressionAst]) {
        if ($_vtbElement.Splatted -or $_vtbElement.VariablePath.UserPath -match '^(?:(?:global|local|script|private):)?_vtb') {
            throw 'VTB capture requires ordinary scalar variables'
        }
    } elseif ($_vtbElement -isnot [ConstantExpressionAst]) {
        throw 'VTB capture requires scalar arguments'
    }
}

$_vtbProblem = $null
$_vtbApp = $null
try {
    $_vtbAst = $_vtbBody.Ast
    # CleanBlock was added in PowerShell 7.3. Query it without assuming that
    # the property exists on Windows PowerShell, including under StrictMode.
    $_vtbClean = $_vtbAst.PSObject.Properties['CleanBlock']
    if ($_vtbAst.ParamBlock -or $_vtbAst.DynamicParamBlock -or $_vtbAst.BeginBlock -or $_vtbAst.ProcessBlock -or
        ($_vtbClean -and $_vtbClean.Value) -or $_vtbAst.EndBlock.Traps -or $_vtbAst.EndBlock.Statements.Count -ne 1) {
        throw 'VTB capture requires one command invocation'
    }
    $_vtbPipeline = $_vtbAst.EndBlock.Statements[0]
    if ($_vtbPipeline -isnot [PipelineAst] -or $_vtbPipeline.PipelineElements.Count -ne 1) {
        throw 'VTB capture requires one command invocation'
    }
    $_vtbCall = $_vtbPipeline.PipelineElements[0]
    if ($_vtbCall -isnot [CommandAst] -or $_vtbCall.Redirections.Count -or $_vtbCall.InvocationOperator -eq 'Dot') {
        throw 'VTB capture requires one command invocation'
    }
    $_vtbElements = $_vtbCall.CommandElements
    foreach ($_vtbElement in $_vtbElements) { Assert-VtbCaptureScalar $_vtbElement }
    $_vtbNameAst = $_vtbElements[0]
    if ($_vtbNameAst -is [StringConstantExpressionAst]) {
        $_vtbName = $_vtbNameAst.Value
    } elseif ($_vtbCall.InvocationOperator -eq 'Ampersand' -and $_vtbNameAst -is [ExpandableStringExpressionAst]) {
        # Interpolation here has already been restricted to variable references.
        $_vtbName = . ([scriptblock]::Create($_vtbNameAst.Extent.Text))
    } else { throw 'VTB capture requires a literal command name' }
    if (!$_vtbName -or $_vtbName -match '[?*\[\]]') { throw 'VTB capture requires a literal command name' }
    $_vtbCmd = Microsoft.PowerShell.Core\Get-Command -Name $_vtbName -ErrorAction Stop
    if ($_vtbCmd.CommandType -eq 'Alias') { $_vtbCmd = $_vtbCmd.ResolvedCommand }

    $_vtbSource = $_vtbCall.Extent.Text
    $_vtbNameEnd = $_vtbNameAst.Extent.EndOffset - $_vtbCall.Extent.StartOffset
    $_vtbArgumentText = $_vtbSource.Substring($_vtbNameEnd)
    if ($_vtbCmd.CommandType -eq 'Application') {
        if ($_vtbCmd.Path -notmatch '\.(exe|com)$' -or $PWD.Provider.Name -ne 'FileSystem') {
            throw 'VTB capture requires a Windows executable and filesystem location'
        }

        # PowerShell can split a contiguous native argument (e.g. -x:value)
        # into multiple tokens, or treat a bare argument as a number. Preserve
        # the checked argument spelling and evaluate only quoted strings or
        # variables. This keeps native argv separate from cmdlet binding.
        $_vtbTokens = $null
        $_vtbParseErrors = $null
        $null = [Parser]::ParseInput($_vtbSource, [ref]$_vtbTokens, [ref]$_vtbParseErrors)
        if ($_vtbParseErrors) { throw 'VTB capture could not parse native arguments' }
        $_vtbStart = -1
        $_vtbEnd = -1
        $_vtbWords = @(foreach ($_vtbToken in $_vtbTokens) {
            if ($_vtbToken.Kind -eq 'EndOfInput' -or $_vtbToken.Extent.StartOffset -lt $_vtbNameEnd) { continue }
            if ($_vtbToken.Extent.StartOffset -ne $_vtbEnd) {
                if ($_vtbStart -ge 0) { $_vtbSource.Substring($_vtbStart, $_vtbEnd - $_vtbStart) }
                $_vtbStart = $_vtbToken.Extent.StartOffset
            }
            $_vtbEnd = $_vtbToken.Extent.EndOffset
        }
        if ($_vtbStart -ge 0) { $_vtbSource.Substring($_vtbStart, $_vtbEnd - $_vtbStart) })
        $_vtbValues = @(foreach ($_vtbWord in $_vtbWords) {
            $_vtbArg = $_vtbWord
            if ($_vtbWord -match '^["''$]') {
                # The unary comma keeps an array intact for explicit rejection.
                $_vtbArg = . ([scriptblock]::Create(',(' + $_vtbWord + ')'))
            }
            if ($_vtbArg -is [array]) { throw 'VTB capture requires scalar native arguments' }
            [string]$_vtbArg
        })
        $_vtbJson = Microsoft.PowerShell.Utility\ConvertTo-Json -Compress -InputObject @{file=$_vtbCmd.Path; args=$_vtbValues}
        $_vtbApp = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_vtbJson))
    } elseif ($_vtbCmd.CommandType -eq 'Cmdlet') {
        # Execute the resolved cmdlet exactly once, using PowerShell binding
        # for its checked arguments. Sample $? in the same script block.
        $_vtbInvocation = [scriptblock]::Create('& $_vtbCmd ' + $_vtbArgumentText + '; $_vtbState.ok=$?')
    } else { throw 'VTB capture supports cmdlets and native executables' }
} catch { $_vtbProblem = $_ }

if ($_vtbApp) {
    & $_vtbNode ([IO.Path]::Combine($PSScriptRoot, 'capture-windows-runner.js')) $_vtbDir $_vtbMarker $_vtbApp
    return
}

# Render success objects on their own pipeline, then collect the remaining
# error stream. Warnings, progress and host messages still go to the host.
$_vtbState = @{ok=$false; complete=$true; hadError=$false}
$_vtbUtf = [Text.UTF8Encoding]::new($false)
$_vtbOut = $null
$_vtbErr = $null
try {
    $_vtbOut = [IO.StreamWriter]::new([IO.Path]::Combine($_vtbDir, 'stdout'), $false, $_vtbUtf)
    $_vtbErr = [IO.StreamWriter]::new([IO.Path]::Combine($_vtbDir, 'stderr'), $false, $_vtbUtf)
    $_vtbOut.AutoFlush = $_vtbErr.AutoFlush = $true
    $_vtbWriteErr = {
        param($_vtbRecord)
        $_vtbState.hadError = $true
        $_vtbMsg = [string]$_vtbRecord
        try { $_vtbErr.WriteLine($_vtbMsg) } catch { $_vtbState.complete = $false }
        $Host.UI.WriteErrorLine($_vtbMsg)
    }
    try {
        if ($_vtbProblem) { throw $_vtbProblem }
        & {
            & $_vtbInvocation | Microsoft.PowerShell.Utility\Out-String -Stream | Microsoft.PowerShell.Core\ForEach-Object {
                try { $_vtbOut.WriteLine($_) } catch { $_vtbState.complete = $false }
                $Host.UI.WriteLine([string]$_)
            }
        } 2>&1 | Microsoft.PowerShell.Core\ForEach-Object { & $_vtbWriteErr $_ }
    } catch { & $_vtbWriteErr $_ }
} finally {
    foreach ($_vtbWriter in @($_vtbOut, $_vtbErr)) {
        if ($_vtbWriter) { try { $_vtbWriter.Dispose() } catch { $_vtbState.complete = $false } }
    }
}
$_vtbStatus = Microsoft.PowerShell.Utility\ConvertTo-Json -Compress -InputObject @{
    exitCode=$null; succeeded=($_vtbState.ok -and !$_vtbState.hadError); complete=$_vtbState.complete
}
[IO.File]::WriteAllText([IO.Path]::Combine($_vtbDir, 'status.json'), $_vtbStatus, $_vtbUtf)
$Host.UI.WriteLine()
$Host.UI.WriteLine('VTB' + $_vtbMarker)
