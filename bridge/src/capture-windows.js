import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireValue } from './errors.js';

const runner = fileURLToPath(new URL('./capture-windows-runner.js', import.meta.url));
const psQuote = value => "'" + value.replaceAll("'", "''") + "'";
const invalid = message => requireValue(false, 'CAPTURE_UNAVAILABLE', message);
const payload = value => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

// Only one command invocation, with ordinary bare words, scalar variables or
// quoted arguments. Never splice an unchecked statement into the PS wrapper.
function psTokens(line) {
  const tokens = [];
  let i = 0;
  if (/[\u2018-\u201f]/u.test(line)) invalid('Use ordinary straight quotes for PowerShell capture.');
  if (/\$\{?(?:(?:global|local|script|private):)?_vtb/iu.test(line)) invalid('Use ordinary input for variables with the VTB wrapper prefix.');
  while (i < line.length) {
    if (line[i] === ' ') { i++; continue; }
    const start = i;
    const quote = line[i];
    if (quote === "'" || quote === '"') {
      i++;
      let closed = false;
      while (i < line.length) {
        if (quote === '"' && line[i] === '`') { i += 2; continue; }
        if (quote === '"' && line.slice(i, i + 2) === '$(') invalid('Subexpressions require ordinary PowerShell input.');
        if (line[i++] !== quote) continue;
        if (line[i] === quote) { i++; continue; }
        closed = true;
        break;
      }
      if (!closed || i < line.length && line[i] !== ' ') invalid('Use separate, closed quoted PowerShell arguments.');
    } else {
      while (i < line.length && line[i] !== ' ') i++;
      const token = line.slice(start, i);
      if (token === '--%' || (token !== '&' && !/^\$[\w]+(?::[\w]+)?$/u.test(token) &&
          !/^[\p{L}\p{N}_.:/\\+=*?%~-]+$/u.test(token))) {
        invalid('PowerShell capture accepts a single cmdlet or executable invocation with separate scalar arguments.');
      }
    }
    tokens.push(line.slice(start, i));
  }
  return tokens;
}

function powerShellCommand(line, directory, marker) {
  const words = psTokens(line);
  const callOperator = words[0] === '&';
  if (callOperator) words.shift();
  const command = words.shift() ?? '';
  const quoted = /^["']/u.test(command);
  if (!(callOperator && quoted) && (!/^[\p{L}\p{N}_.:/\\-]+$/u.test(command) || command === '.')) {
    invalid('Use a command name or & followed by a quoted executable path.');
  }
  if (!command || command.startsWith('-') || !quoted && /[?*\[\]]/u.test(command) || words.includes('&')) {
    invalid('Use one literal PowerShell command name and scalar arguments.');
  }
  const args = words.map(word => /^["'$]/u.test(word) ? word : psQuote(word));
  const invocation = words.join(' ');
  // No .ps1 files or policy overrides. The inline command uses the existing
  // PowerShell runspace. Success objects are formatted on their own pipeline
  // before the enclosing block merges the *remaining* error stream.
  return [
    '& {',
    'if ($ExecutionContext.SessionState.LanguageMode -ne \'FullLanguage\') { throw \'VTB capture requires FullLanguage\' };',
    `$_vtbDir=${psQuote(directory)}; $_vtbMarker=${psQuote(marker)};`,
    "if (![IO.File]::Exists([IO.Path]::Combine($_vtbDir,'ready'))) { throw 'VTB capture storage unavailable' };",
    '$_vtbProblem=$null; $_vtbApp=$null;',
    'try {',
    `$_vtbName=${quoted ? command : psQuote(command)};`,
    "if (!$_vtbName -or $_vtbName -match '[?*\\[\\]]') { throw 'VTB capture requires a literal command name' };",
    '$_vtbCmd=Microsoft.PowerShell.Core\\Get-Command -Name $_vtbName -ErrorAction Stop;',
    "if ($_vtbCmd.CommandType -eq 'Alias') { $_vtbCmd=$_vtbCmd.ResolvedCommand };",
    "if ($_vtbCmd.CommandType -eq 'Application') {",
    "if ($_vtbCmd.Path -notmatch '\\.(exe|com)$' -or $PWD.Provider.Name -ne 'FileSystem') { throw 'VTB capture requires a Windows executable and filesystem location' };",
    `$_vtbArgs=@(${args.map(arg => `,(${arg})`).join(';')});`,
    '$_vtbValues=@(foreach ($_vtbArg in $_vtbArgs) { if ($_vtbArg -is [array]) { throw \'VTB capture requires scalar native arguments\' }; [string]$_vtbArg });',
    '$_vtbJson=Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress -InputObject @{file=$_vtbCmd.Path;args=$_vtbValues};',
    '$_vtbApp=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($_vtbJson));',
    "} elseif ($_vtbCmd.CommandType -ne 'Cmdlet') { throw 'VTB capture supports cmdlets and native executables' }",
    '} catch { $_vtbProblem=$_ };',
    `if ($_vtbApp) { & ${psQuote(process.execPath)} ${psQuote(runner)} $_vtbDir $_vtbMarker $_vtbApp; return };`,
    '$_vtbState=@{ok=$false;complete=$true;hadError=$false}; $_vtbUtf=[Text.UTF8Encoding]::new($false); $_vtbOut=$null; $_vtbErr=$null;',
    'try {',
    "$_vtbOut=[IO.StreamWriter]::new([IO.Path]::Combine($_vtbDir,'stdout'),$false,$_vtbUtf); $_vtbErr=[IO.StreamWriter]::new([IO.Path]::Combine($_vtbDir,'stderr'),$false,$_vtbUtf); $_vtbOut.AutoFlush=$_vtbErr.AutoFlush=$true;",
    '$_vtbWriteErr={ param($_vtbRecord) $_vtbState.hadError=$true; $_vtbMsg=[string]$_vtbRecord; try { $_vtbErr.WriteLine($_vtbMsg) } catch { $_vtbState.complete=$false }; $Host.UI.WriteErrorLine($_vtbMsg) };',
    'try {',
    'if ($_vtbProblem) { throw $_vtbProblem };',
    '& {',
    `& { & $_vtbCmd ${invocation}; $_vtbState.ok=$? } | Microsoft.PowerShell.Utility\\Out-String -Stream | Microsoft.PowerShell.Core\\ForEach-Object {`,
    'try { $_vtbOut.WriteLine($_) } catch { $_vtbState.complete=$false }; $Host.UI.WriteLine([string]$_)',
    '}',
    '} 2>&1 | Microsoft.PowerShell.Core\\ForEach-Object { & $_vtbWriteErr $_ }',
    '} catch { & $_vtbWriteErr $_ }',
    '} finally {',
    'foreach ($_vtbWriter in @($_vtbOut,$_vtbErr)) { if ($_vtbWriter) { try { $_vtbWriter.Dispose() } catch { $_vtbState.complete=$false } } }',
    '};',
    '$_vtbStatus=Microsoft.PowerShell.Utility\\ConvertTo-Json -Compress -InputObject @{exitCode=$null;succeeded=($_vtbState.ok -and !$_vtbState.hadError);complete=$_vtbState.complete};',
    "[IO.File]::WriteAllText([IO.Path]::Combine($_vtbDir,'status.json'),$_vtbStatus,$_vtbUtf);",
    "$Host.UI.WriteLine(); $Host.UI.WriteLine('VTB'+$_vtbMarker)",
    '}',
  ].join(' ');
}

// cmd.exe's /u makes its built-in commands produce UTF-16LE on redirected
// handles. External executables keep their own encoding (UTF-8 text).
const cmdBuiltins = new Set('assoc cd chdir copy date del dir echo erase exit ftype md mkdir move rd rem rename ren rmdir set time type ver verify vol'.split(' '));
function cmdCommand(line, directory, marker) {
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && /[&|<>^()]/u.test(char)) invalid('Use one foreground CMD command without a pipeline, group or redirection.');
  }
  if (quoted) invalid('Close the CMD argument quotes.');
  const first = /^\s*(?:"([^"]+)"|([^ ]+))(.*)$/u.exec(line);
  const name = (first?.[1] ?? first?.[2] ?? '').toLowerCase();
  const rest = first?.[3]?.trim() ?? '';
  if (!name || /[%!]/u.test(name) ||
      /^(?:call|for|if|goto|shift|start|pushd|popd|setlocal|endlocal|doskey|prompt|title|path|color|pause)$/iu.test(name) ||
      /^(?:cd|chdir|date|time|verify)$/u.test(name) && rest ||
      name === 'set' && /[=\/]/u.test(rest) || name === 'exit' && !/^\/b -?\d+$/iu.test(rest)) {
    invalid('Use ordinary CMD input for shell state changes and compound commands.');
  }
  if ([process.execPath, runner, directory].some(value => /["%!\r\n]/u.test(value))) invalid('The local capture path cannot be quoted safely in CMD.');
  const data = payload({ line, unicode: cmdBuiltins.has(name) });
  return `"${process.execPath}" "${runner}" "${directory}" ${marker} ${data}`;
}

export async function windowsCommand(capture, line, directory, marker) {
  requireValue(process.platform === 'win32', 'CAPTURE_UNAVAILABLE', 'Windows capture requires a local Windows shell.');
  requireValue(capture === 'powershell' || capture === 'cmd', 'CAPTURE_UNAVAILABLE', 'Choose PowerShell or CMD capture.');
  requireValue(typeof line === 'string' && line.trim() && !/[\x00-\x1f\x7f-\x9f]/u.test(line),
    'INVALID_INPUT', 'Use one nonempty foreground command.');
  const command = capture === 'powershell' ? powerShellCommand(line, directory, marker) : cmdCommand(line, directory, marker);
  requireValue(Buffer.byteLength(command) <= 4096, 'INVALID_INPUT', 'Use a shorter foreground Windows command.');
  return command;
}
