import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireValue } from './errors.js';

const runner = fileURLToPath(new URL('./capture-windows-runner.js', import.meta.url));
const psHelper = fileURLToPath(new URL('./capture-windows.ps1', import.meta.url));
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
  // Submit the checked command once, visibly. Dot-source the installed script
  // in a temporary child scope to retain the caller's script scope without
  // introducing persistent helper definitions or changing execution policy.
  return `& { . ${psQuote(psHelper)} { ${line} } ${psQuote(directory)} ${psQuote(marker)} ${psQuote(process.execPath)} }`;
}

// cmd.exe's /u makes its built-in commands produce UTF-16LE on redirected
// handles. External executables keep their own encoding (UTF-8 text).
const cmdBuiltins = new Set('assoc cd chdir copy date del dir echo erase exit ftype md mkdir move rd rem rename ren rmdir set time type ver verify vol'.split(' '));
const cmdUnsupported = new Set('call for if goto shift start pushd popd setlocal endlocal doskey prompt title path color pause'.split(' '));
function cmdCommand(line, directory, marker) {
  // Percent expansion can introduce quotes and operators before CMD parses the
  // command, even inside quoted arguments. It is unsafe to validate beforehand.
  if (/%[^%]*%/u.test(line)) invalid('Use ordinary CMD input for percent expansion.');
  let quoted = false;
  for (const char of line) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && /[&|<>^()]/u.test(char)) invalid('Use one foreground CMD command without a pipeline, group or redirection.');
  }
  if (quoted) invalid('Close the CMD argument quotes.');
  const first = /^ *(?:@ *)*(?:"([^"]+)"|([^ @][^ ]*))(.*)$/u.exec(line);
  const name = (first?.[1] ?? first?.[2] ?? '').toLowerCase();
  const rest = first?.[3]?.trim() ?? '';
  const bare = first?.[2] !== undefined;
  // CMD also recognizes attached built-in arguments (e.g. cd.. or echo:text).
  // Some spellings may resolve an external executable instead. Use explicit
  // spacing for built-ins and a quoted or qualified path for such executables.
  const attached = bare && /^([a-z]+)[.,;=+:/\\\[\]]/u.exec(name)?.[1];
  if (attached && (cmdBuiltins.has(attached) || cmdUnsupported.has(attached)) && name !== 'echo.') {
    invalid('Separate CMD built-in names from their arguments or use a qualified executable path.');
  }
  if (!name || /[%!]/u.test(name) || bare && (
      cmdUnsupported.has(name) ||
      /^(?:cd|chdir|verify)$/u.test(name) && rest ||
      /^(?:date|time)$/u.test(name) && !/^\/t$/iu.test(rest) ||
      name === 'set' && /[=\/]/u.test(rest) || name === 'exit' && !/^\/b -?\d+$/iu.test(rest))) {
    invalid('Use ordinary CMD input for shell state changes and compound commands.');
  }
  if ([process.execPath, runner, directory].some(value => /["%!\r\n]/u.test(value))) invalid('The local capture path cannot be quoted safely in CMD.');
  const data = payload({ line, unicode: bare && (cmdBuiltins.has(name) || name === 'echo.') });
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
