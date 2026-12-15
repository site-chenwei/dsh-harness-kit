/**
 * Lexical statement parser and anti-false-positive command guard for the shell
 * tools (`bash`, `pwsh`, and `win_bash`).
 *
 * Separates high-certainty file-tool bypasses (`block`) from grey-area/mixed
 * commands (`note`) and legitimate shell/pipeline idioms (`allow`).
 *
 * @module dsh-harness-kit/guard
 */

import path from 'node:path'

const VIEWER_PIPELINE_CMDS = new Set([
  'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'gawk',
  'wc', 'nl', 'sort', 'uniq', 'cut', 'tr', 'less', 'more', 'cat',
  'fold', 'fmt', 'column', 'tree', 'fd',
  'select-object', 'where-object', 'foreach-object', 'out-string',
  'get-content', 'gc', 'select-string', 'sls', 'get-childitem', 'gci', 'dir',
])

/** PowerShell file-viewing cmdlets and their common aliases. */
const POWERSHELL_VIEWER_TOOLS = new Map([
  ['get-content', 'read'],
  ['gc', 'read'],
  ['select-string', 'grep'],
  ['sls', 'grep'],
  ['get-childitem', 'glob'],
  ['gci', 'glob'],
  ['dir', 'glob'],
])

const TRIVIAL_CMDS = new Set([
  'echo', 'printf', 'cd', 'pwd', 'true', 'false', ':',
  'fi', 'done', 'esac', '}', ')',
])

const CONDITIONAL_PREFIXES = new Set(['if', 'elif', 'while', 'until', '!'])
const CONTROL_PREFIXES = new Set(['if', 'elif', 'while', 'until', 'then', 'do', 'else', '!'])

/** Commands that represent real shell work, not incidental inspection. */
const GENUINE_ACTION_CMDS = new Set([
  'npm', 'pnpm', 'yarn', 'bun', 'npx', 'corepack',
  'make', 'cmake', 'ninja', 'meson', 'bazel', 'gradle', 'mvn', 'ant', 'msbuild', 'dotnet',
  'cargo', 'rustc', 'go', 'javac', 'java', 'kotlinc', 'swift', 'xcodebuild',
  'pytest', 'vitest', 'jest', 'mocha', 'tsc', 'eslint', 'prettier', 'biome',
  'node', 'deno', 'python', 'python3', 'py', 'ruby', 'php', 'perl',
  'docker', 'docker-compose', 'podman', 'kubectl', 'terraform',
  'git', 'svn', 'hg', 'bash', 'sh', 'zsh', 'dash', 'fish',
])

/** Reader commands that should remain blocked when reached through `xargs`. */
const XARGS_READER_TARGETS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'nl', 'less', 'more',
])

/** `xargs` targets that are legitimate bulk actions rather than file viewing. */
const XARGS_ACTION_TARGETS = new Set(['wc', 'echo'])

const NODE_FILE_IO_RE = /\b(?:readFile|readFileSync|writeFile|writeFileSync|readdir|readdirSync|globSync|createReadStream|createWriteStream|openSync)\b/
const PYTHON_FILE_IO_RE = /\bopen\s*\(|\.(?:read_text|read_bytes|write_text|write_bytes|glob|rglob|iterdir)\s*\(|\bos\.(?:listdir|walk)\s*\(|\bglob\.glob\s*\(/

/**
 * Strip leading subshell braces, control keywords (`if`/`then`/`!`), `VAR=val`
 * assignments, and `command`/`env` wrappers.
 */
function stripCommandPrefixes(raw) {
  let text = raw.replace(/^[({\s]+/, '').trimStart()
  let isConditionalPrefix = false

  while (text !== '') {
    const kwMatch = /^([A-Za-z_!]+)(?:\s+|$)/.exec(text)
    if (kwMatch !== null && CONTROL_PREFIXES.has(kwMatch[1])) {
      if (CONDITIONAL_PREFIXES.has(kwMatch[1])) isConditionalPrefix = true
      text = text.slice(kwMatch[0].length).trimStart()
      continue
    }
    const envAssignMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:\\.|[^"])*"|'(?:[^']*)'|\S*)\s+/.exec(text)
    if (envAssignMatch !== null) {
      text = text.slice(envAssignMatch[0].length).trimStart()
      continue
    }
    if (/^env(?:\s+|$)/.test(text)) {
      text = stripOptionWords(text.slice(3), new Set(['-u', '--unset', '-C', '--chdir', '-S']))
      continue
    }
    if (/^command(?:\s+|$)/.test(text)) {
      const rest = text.slice(7).trimStart()
      if (/^-[vV](?:\s|$)/.test(rest)) break
      if (rest === '' || /^(?:-p|--)(?:\s|$)/.test(rest)) {
        text = stripOptionWords(rest)
        continue
      }
      text = rest
      continue
    }
    if (/^exec(?:\s+|$)/.test(text)) {
      text = stripOptionWords(text.slice(4), new Set(['-a']))
      continue
    }
    if (/^nohup(?:\s+|$)/.test(text)) {
      text = text.slice(5).trimStart()
      continue
    }
    if (/^\d*<\s*\S/.test(text) && !/^\d*<</.test(text)) {
      const redirectMatch = /^\d*<\s*(?:"[^"]*"|'[^']*'|\S+)\s+/.exec(text)
      if (redirectMatch !== null) {
        text = text.slice(redirectMatch[0].length).trimStart()
        continue
      }
    }
    if (/^timeout\s+/.test(text)) {
      const strippedTimeout = stripTimeoutPrefix(text)
      if (strippedTimeout !== undefined) {
        text = strippedTimeout
        continue
      }
    }
    if (/^nice(?:\s+|$)/.test(text)) {
      text = stripOptionWords(text.slice(4), new Set(['-n', '--adjustment']))
      continue
    }
    if (/^stdbuf(?:\s+|$)/.test(text)) {
      const stdbufMatch = /^(?:-[ioe]\s*\S+\s*)*/.exec(text.slice(6).trimStart())
      text = text.slice(6).trimStart().slice(stdbufMatch[0].length).trimStart()
      continue
    }
    break
  }

  return { segment: text, isConditionalPrefix }
}

/**
 * Strip option words (and selected option values) from the front of a wrapper
 * command such as `env`, `command`, or `exec`.
 */
function stripOptionWords(text, valueOptions = new Set()) {
  let rest = text.trimStart()
  while (rest !== '') {
    const withValue = /^(--?[A-Za-z][A-Za-z-]*)(?:=|\s+)(\S+)/.exec(rest)
    if (withValue !== null && valueOptions.has(withValue[1])) {
      rest = rest.slice(withValue[0].length).trimStart()
      continue
    }
    const option = /^(?:--?[A-Za-z][A-Za-z-]*(?:=\S+)?|--)\s*/.exec(rest)
    if (option !== null) {
      rest = rest.slice(option[0].length).trimStart()
      continue
    }
    break
  }
  return rest
}

/**
 * Remove `timeout [OPTIONS] DURATION` from the front of a command.
 */
function stripTimeoutPrefix(text) {
  let rest = text.replace(/^timeout\s+/, '')
  while (true) {
    const optionWithValue = /^(?:-k|--kill-after|-s|--signal)(?:=|\s+)\S+\s+/.exec(rest)
    if (optionWithValue !== null) {
      rest = rest.slice(optionWithValue[0].length)
      continue
    }
    const option = /^--?[A-Za-z][A-Za-z-]*(?:=\S+)?\s+/.exec(rest)
    if (option !== null) {
      rest = rest.slice(option[0].length)
      continue
    }
    break
  }
  const duration = /^\d+(?:\.\d+)?[smhd]?\s+/.exec(rest)
  return duration === null ? undefined : rest.slice(duration[0].length).trimStart()
}

function normalizeCommandToken(token) {
  return path.posix.basename(token.replaceAll('\\', '/').replace(/["']/g, '')).toLowerCase().replace(/\.exe$/, '')
}

function readCommandToken(segment) {
  if (segment === '') return { name: '', rest: '' }
  const tokenMatch = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&><()]+))/.exec(segment)
  if (tokenMatch === null) return { name: '', rest: '' }
  const token = tokenMatch[1] ?? tokenMatch[2] ?? tokenMatch[3] ?? ''
  return {
    name: normalizeCommandToken(token),
    rest: segment.slice(tokenMatch[0].length).trimStart(),
  }
}

/**
 * Extract the normalized executable name (basename, without path) from a
 * pipeline stage.
 */
function extractCommandName(stage) {
  const { segment } = stripCommandPrefixes(stage)
  return readCommandToken(segment).name
}

/**
 * Parse a bash command string into top-level statements while respecting
 * quotes, backslash escapes, heredoc bodies, `#` line comments, and `|`
 * pipeline stages.
 * @param command - raw bash command string.
 * @returns array of `{ head, tailCommands, tailStages, connectorAfter }`.
 */
export function parseStatements(command) {
  const statements = []
  let stages = ['']
  let quote = ''
  let pendingHeredocs = []
  let skippingHeredoc = false

  const flush = (connectorAfter) => {
    const head = stages[0].trim()
    const tailStages = stages.slice(1).map(stage => stage.trim()).filter(Boolean)
    const tailCommands = tailStages.map(extractCommandName).filter(Boolean)
    if (head !== '' || tailCommands.length > 0) {
      statements.push({ head, tailCommands, tailStages, connectorAfter })
    }
    stages = ['']
  }

  const append = (ch) => {
    stages[stages.length - 1] += ch
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]

    if (skippingHeredoc) {
      const nl = command.indexOf('\n', i)
      const end = nl === -1 ? command.length : nl
      const line = command.slice(i, end).replace(/\r$/, '').trim()
      if (line === pendingHeredocs[0]) {
        pendingHeredocs.shift()
        if (pendingHeredocs.length === 0) skippingHeredoc = false
      }
      if (nl === -1) break
      i = nl
      continue
    }

    if (quote === "'") {
      if (ch === "'") quote = ''
      append(ch)
      continue
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length) {
        append(ch + command[i + 1])
        i++
        continue
      }
      if (ch === '"') quote = ''
      append(ch)
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      append(ch + command[i + 1])
      i++
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
      append(ch)
      continue
    }

    if (ch === '#') {
      const prev = i === 0 ? '' : command[i - 1]
      if (i === 0 || /[\s;|&(]/.test(prev)) {
        const nl = command.indexOf('\n', i)
        if (nl === -1) break
        i = nl - 1
        continue
      }
    }

    if (ch === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      const rest = command.slice(i)
      const match = /^<<-?\s*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z_][A-Za-z0-9_-]*))/.exec(rest)
      if (match !== null) {
        pendingHeredocs.push(match[1] ?? match[2] ?? match[3])
        append(match[0])
        i += match[0].length - 1
        continue
      }
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && command[i + 1] === '\n') i++
      flush('\n')
      if (pendingHeredocs.length > 0) skippingHeredoc = true
      continue
    }

    if (ch === ';') {
      flush(';')
      continue
    }

    if (ch === '&' && command[i + 1] === '&') {
      flush('&&')
      i++
      continue
    }

    if (ch === '&') {
      const prev = i === 0 ? '' : command[i - 1]
      const next = command[i + 1] ?? ''
      if (prev === '>' || prev === '<' || next === '>') {
        append(ch)
        continue
      }
      flush('&')
      continue
    }

    if (ch === '|' && command[i + 1] === '|') {
      flush('||')
      i++
      continue
    }

    if (ch === '|') {
      stages.push('')
      continue
    }

    append(ch)
  }

  flush('')
  return statements
}

function hasUnquotedToken(segment, token) {
  let quote = ''
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    if (quote === "'") {
      if (ch === "'") quote = ''
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i++; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (ch === '\\') { i++; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (segment.startsWith(token, i)) return true
  }
  return false
}

function xargsTarget(stage) {
  const { segment } = stripCommandPrefixes(stage)
  const token = readCommandToken(segment)
  if (token.name !== 'xargs') return ''
  const words = token.rest.split(/\s+/).filter(Boolean)
  for (let i = 0; i < words.length; i++) {
    if (words[i] === '--') return normalizeCommandToken(words[i + 1] ?? '')
    if (words[i].startsWith('-')) {
      if (/^-[InPsLEd]$/.test(words[i])) i++
      continue
    }
    return normalizeCommandToken(words[i])
  }
  return ''
}

function feedsConsumerCli(stmt) {
  const tailStages = Array.isArray(stmt.tailStages) ? stmt.tailStages : []
  if (tailStages.length === 0) return false
  return tailStages.some(stage => {
    const command = extractCommandName(stage)
    if (command === 'xargs') {
      const target = xargsTarget(stage)
      if (target === '' || XARGS_ACTION_TARGETS.has(target)) return true
      return !XARGS_READER_TARGETS.has(target)
    }
    return !VIEWER_PIPELINE_CMDS.has(command)
  })
}

function isHelpOrVersion(headToken, segment) {
  if (/(?:^|\s)(?:--help|--version|-V)(?:\s|$)/.test(segment)) return true
  if (headToken === 'grep' || headToken === 'egrep' || headToken === 'fgrep') return false
  return /(?:^|\s)-h(?:\s|$)/.test(segment)
}

function isGitSubcommand(segment, subcommand) {
  const { name, rest } = readCommandToken(segment)
  if (name !== 'git') return false
  const globalOption = String.raw`(?:-[Cc]\s+\S+|--no-pager|--no-optional-locks|--git-dir=\S+|--work-tree=\S+)`
  return new RegExp(`^(?:${globalOption}\\s+)*${subcommand}(?:\\s|$)`).test(rest)
}

function classifyStatement(stmt) {
  const { segment, isConditionalPrefix } = stripCommandPrefixes(stmt.head)
  if (segment === '') return { kind: 'trivial' }

  const { name: headToken, rest } = readCommandToken(segment)
  if (headToken === '') return { kind: 'other' }
  if (TRIVIAL_CMDS.has(headToken)) return { kind: 'trivial' }
  if (isHelpOrVersion(headToken, segment)) return { kind: 'action' }

  const isGitGrep = isGitSubcommand(segment, 'grep')
  const grepMatch = ['grep', 'egrep', 'fgrep', 'rg'].includes(headToken)
  if (grepMatch || isGitGrep) {
    const isQuiet = /(?:^|\s)(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?:\s|$)/.test(segment)
    const inCondition = isConditionalPrefix || stmt.connectorAfter === '&&' || stmt.connectorAfter === '||'
    if (isQuiet && inCondition) return { kind: 'action' }
    return {
      kind: 'match',
      severity: 'block',
      cmd: isGitGrep ? 'git grep' : headToken,
      tools: ['grep'],
    }
  }

  // cat
  if (headToken === 'cat') {
    const hasHeredoc = hasUnquotedToken(segment, '<<')
    const hasRedirect = hasUnquotedToken(segment, '>')
    if (hasHeredoc && !hasRedirect) return { kind: 'action' }
    if (hasHeredoc && hasRedirect) {
      return { kind: 'match', severity: 'note', cmd: 'cat', tools: ['write'] }
    }
    if (hasRedirect) return { kind: 'action' }
    if (feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'cat', tools: ['read'] }
  }

  // head / tail
  if (headToken === 'head' || headToken === 'tail') {
    const isByteSlice = /(?:^|\s)(?:-[A-Za-z]*c[A-Za-z]*|--bytes(?:=|\s))(?:\s|\d|$)/.test(segment)
    if (isByteSlice || feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: headToken, tools: ['read'] }
  }

  // sed
  if (headToken === 'sed') {
    const isInPlace = /(?:^|\s)(?:-[A-Za-z]*i[A-Za-z]*|--in-place)(?:\s|$|=)/.test(segment)
    const isQuietFlag = /(?:^|\s)(?:-n|--quiet|--silent)(?:\s|$)/.test(segment)
    const isLinePrintScript = /(?:^|\s)['"]?(?:\d+|\$)(?:,(?:\d+|\$))?p['"]?(?:\s|$)/.test(segment)
    if (!isInPlace && isQuietFlag && isLinePrintScript && !feedsConsumerCli(stmt)) {
      return { kind: 'match', severity: 'block', cmd: 'sed -n', tools: ['read'] }
    }
    return {
      kind: 'match',
      severity: 'note',
      cmd: 'sed',
      tools: [isInPlace ? 'edit' : 'read'],
    }
  }

  // find
  if (headToken === 'find') {
    const hasActionFlag = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:\s|$)/.test(segment)
    if (hasActionFlag || feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'find', tools: ['glob'] }
  }

  // git ls-files
  if (isGitSubcommand(segment, 'ls-files')) {
    if (feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'git ls-files', tools: ['glob'] }
  }

  // ls
  if (headToken === 'ls') {
    return { kind: 'match', severity: 'block', cmd: 'ls', tools: ['glob'] }
  }

  // PowerShell file-viewing cmdlets
  if (POWERSHELL_VIEWER_TOOLS.has(headToken)) {
    if (feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: headToken, tools: [POWERSHELL_VIEWER_TOOLS.get(headToken)] }
  }

  // tree / fd
  if (headToken === 'tree') {
    return { kind: 'match', severity: 'block', cmd: headToken, tools: ['glob'] }
  }
  if (headToken === 'fd') {
    const hasExec = /(?:^|\s)(?:-x|--exec(?:-batch)?|-X)(?:\s|$)/.test(segment)
    if (hasExec || feedsConsumerCli(stmt)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'fd', tools: ['glob'] }
  }

  // nl / less / more
  if (headToken === 'nl' || headToken === 'less' || headToken === 'more') {
    return { kind: 'match', severity: 'block', cmd: headToken, tools: ['read'] }
  }

  // wc / awk
  if (headToken === 'wc' || headToken === 'awk') {
    return { kind: 'match', severity: 'note', cmd: headToken, tools: ['read'] }
  }

  // node -e / python -c inline file I/O
  if (headToken === 'node' && /(?:^|\s)(?:-[ep]|--eval|--print)(?:\s|$)/i.test(segment) && NODE_FILE_IO_RE.test(segment)) {
    return { kind: 'match', severity: 'note', cmd: 'node -e', tools: ['read', 'write', 'glob'] }
  }
  if ((headToken === 'python' || headToken === 'python3' || headToken === 'py') && /(?:^|\s)-c(?:\s|$)/.test(segment) && PYTHON_FILE_IO_RE.test(segment)) {
    return { kind: 'match', severity: 'note', cmd: 'python -c', tools: ['read', 'write', 'glob'] }
  }

  if (GENUINE_ACTION_CMDS.has(headToken)) return { kind: 'action' }
  if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$/i.test(headToken)) return { kind: 'action' }
  return { kind: 'other' }
}

function extractCommandSubstitutions(command) {
  const found = []
  let quote = ''
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote === "'") {
      if (ch === "'") quote = ''
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = ''
        continue
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '`') {
      let end = i + 1
      while (end < command.length) {
        if (command[end] === '\\') {
          end += 2
          continue
        }
        if (command[end] === '`') break
        end++
      }
      if (end < command.length) {
        found.push(command.slice(i + 1, end))
        i = end
      }
      continue
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1
      let end = i + 2
      let innerQuote = ''
      while (end < command.length && depth > 0) {
        const current = command[end]
        if (innerQuote === "'") {
          if (current === "'") innerQuote = ''
          end++
          continue
        }
        if (current === '\\') {
          end += 2
          continue
        }
        if (innerQuote === '"') {
          if (current === '"') innerQuote = ''
          end++
          continue
        }
        if (current === "'" || current === '"') {
          innerQuote = current
          end++
          continue
        }
        if (current === '(') depth++
        else if (current === ')') depth--
        if (depth === 0) break
        end++
      }
      if (depth === 0) {
        found.push(command.slice(i + 2, end))
        i = end
      }
    }
  }
  return found
}

function shellCommandArgument(segment) {
  const { segment: text } = stripCommandPrefixes(segment)
  const { name, rest } = readCommandToken(text)
  if (!['bash', 'sh', 'zsh', 'dash', 'fish', 'pwsh', 'powershell'].includes(name)) return undefined
  const isPowerShell = name === 'pwsh' || name === 'powershell'

  let remaining = rest.trimStart()
  let commandText
  while (remaining !== '') {
    const flagMatch = /^(--?[A-Za-z][A-Za-z-]*)(?=\s|$)/.exec(remaining)
    if (flagMatch === null) break
    const flag = flagMatch[1]
    const afterFlag = remaining.slice(flagMatch[0].length).trimStart()
    if ((!isPowerShell && /^-[A-Za-z]*c[A-Za-z]*$/.test(flag)) || (isPowerShell && /^-(?:command|c)$/i.test(flag))) {
      commandText = afterFlag
      break
    }
    if (/^-(?:ExecutionPolicy|WorkingDirectory|InputFormat|OutputFormat|Version|ConfigurationName|WindowStyle)$/i.test(flag)) {
      const valueMatch = /^(?:"[^"]*"|'[^']*'|\S+)(?:\s+|$)/.exec(afterFlag)
      if (valueMatch === null) return undefined
      remaining = afterFlag.slice(valueMatch[0].length).trimStart()
      continue
    }
    remaining = afterFlag
  }
  if (commandText === undefined || commandText === '') return undefined
  let inner = commandText.trim()
  if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
    inner = inner.slice(1, -1)
  }
  return inner
}

function collectScanCommands(command) {
  const commands = [command]
  const visit = (text, depth) => {
    if (depth > 8) return
    for (const stmt of parseStatements(text)) {
      for (const segment of [stmt.head, ...(stmt.tailStages ?? [])]) {
        for (const inner of extractCommandSubstitutions(segment)) {
          commands.push(inner)
          visit(inner, depth + 1)
        }
        const inner = shellCommandArgument(segment)
        if (inner !== undefined && inner !== '') {
          commands.push(inner)
          visit(inner, depth + 1)
        }
      }
    }
  }
  visit(command, 0)
  return commands
}

/**
 * Evaluate a `win_bash` command string against the layered anti-false-positive
 * guard rules.
 * @param command - raw bash command string.
 * @param options - guard mode, allowPatterns, toolName, and session availableTools.
 * @returns `{ action: 'allow' }`, `{ action: 'note', note }`, or `{ action: 'block', ... }`.
 */
export function evaluateCommandGuard(command, options = {}) {
  const mode = options.mode ?? 'block'
  if (mode === 'off') return { action: 'allow' }

  const allowPatterns = options.allowPatterns ?? []
  for (const re of allowPatterns) {
    if (re.test(command)) return { action: 'allow' }
  }

  const toolName = options.toolName ?? 'win_bash'
  const availableTools = options.availableTools instanceof Set ? options.availableTools : null

  const blockMatches = []
  const noteMatches = []

  for (const scanCommand of collectScanCommands(command)) {
    const statements = parseStatements(scanCommand)
    const results = statements.map(stmt => classifyStatement(stmt))
    const hasGenuineAction = results.some(result => result.kind === 'action')
    for (let i = 0; i < statements.length; i += 1) {
      const stmt = statements[i]
      const result = results[i]

      if (result.kind === 'match' || result.kind === 'note') {
        const filteredTools = availableTools === null
          ? result.tools
          : result.tools.filter(tool => availableTools.has(tool))
        if (filteredTools.length > 0) {
          const entry = { cmd: result.cmd, tools: filteredTools }
          if (result.severity === 'block' && !(result.cmd === 'ls' && hasGenuineAction)) blockMatches.push(entry)
          else noteMatches.push(entry)
        }
      }

      for (const stage of stmt.tailStages ?? []) {
        const target = xargsTarget(stage)
        if (!XARGS_READER_TARGETS.has(target)) continue
        const reader = classifyStatement({ head: target, tailCommands: [], tailStages: [], connectorAfter: '' })
        if (reader.kind !== 'match' || reader.severity !== 'block') continue
        const readerTools = availableTools === null
          ? reader.tools
          : reader.tools.filter(tool => availableTools.has(tool))
        if (readerTools.length > 0) blockMatches.push({ cmd: reader.cmd, tools: readerTools })
      }
    }
  }

  if (blockMatches.length === 0 && noteMatches.length === 0) {
    return { action: 'allow' }
  }

  if (mode === 'block' && blockMatches.length > 0) {
    const cmds = [...new Set(blockMatches.map(m => m.cmd))]
    const tools = [...new Set(blockMatches.flatMap(m => m.tools))]
    const cmdList = cmds.map(cmd => `"${cmd}"`).join(', ')
    const toolList = tools.join('/')
    const noun = tools.length === 1 ? 'tool' : 'tools'
    return {
      action: 'block',
      cmds,
      tools,
      message: `${cmdList} is blocked in ${toolName}; use the dedicated ${toolList} ${noun} instead.`,
      nextAction: `Call ${toolList} directly (issue parallel ${toolList} calls in one turn for multiple paths or patterns).`,
    }
  }

  const allMatches = [...blockMatches, ...noteMatches]
  const cmds = [...new Set(allMatches.map(m => m.cmd))]
  const tools = [...new Set(allMatches.flatMap(m => m.tools))]
  const cmdList = cmds.map(cmd => `"${cmd}"`).join(', ')
  const toolList = tools.join('/')
  const noun = tools.length === 1 ? 'tool' : 'tools'
  return {
    action: 'note',
    note: `avoid ${cmdList} in ${toolName} — use the ${toolList} ${noun} instead (issue parallel tool calls for multiple paths or patterns).`,
  }
}

export function detectLeadingCd(command) {
  const match = /^\s*cd(?:\s+--)?\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|\r\n]+))\s*(?:&&|;|\r?\n)\s*\S/.exec(command)
  if (match === null) return undefined
  const target = (match[1] ?? match[2] ?? match[3] ?? '').trim()
  if (target === '' || target === '-') return undefined
  return target
}

/**
 * Build a non-blocking soft reminder when a command starts with `cd <dir> &&`.
 * @param command - raw bash command string.
 * @param cwd - resolved execution directory.
 * @param toolName - registered tool name.
 * @param resolvePath - path resolver `(raw, cwd, field) => string`.
 * @param options - `{ caseInsensitive = true, workdirParam = 'workdir' }`.
 * @returns note text, or `undefined`.
 */
export function leadingCdNote(command, cwd, toolName, resolvePath, options = {}) {
  const target = detectLeadingCd(command)
  if (target === undefined || target.startsWith('~') || /[$`]/.test(target)) return undefined

  const caseInsensitive = options.caseInsensitive ?? true
  const workdirParam = options.workdirParam === undefined ? 'workdir' : options.workdirParam

  let resolvedTarget
  try {
    resolvedTarget = resolvePath(target, cwd, 'workdir')
  } catch {
    resolvedTarget = undefined
  }

  const norm = (p) => {
    const trimmed = p.length > 1 ? p.replace(/[\\/]+$/, '') : p
    const normalized = trimmed === '' ? '/' : trimmed
    return caseInsensitive ? normalized.toLowerCase() : normalized
  }
  if (resolvedTarget !== undefined && norm(resolvedTarget) === norm(cwd)) {
    return `redundant "cd ${target}" — ${toolName} already runs in ${cwd}; do not prefix future commands with cd.`
  }
  if (/(?:&&|;|\r?\n)\s*cd(?:\s|$)/.test(command)) return undefined
  if (workdirParam === null || workdirParam === '') return undefined
  return `avoid leading "cd ${target}" — ${toolName} starts in ${cwd}; pass ${workdirParam} instead of prefixing command with cd.`
}
