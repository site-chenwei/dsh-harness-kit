/**
 * Lexical statement parser and anti-false-positive command guard for `win_bash`.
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
  'fold', 'fmt', 'column',
])

const TRIVIAL_CMDS = new Set([
  'echo', 'printf', 'cd', 'true', 'false', ':',
  'fi', 'done', 'esac', '}', ')',
])

const CONDITIONAL_PREFIXES = new Set(['if', 'elif', 'while', 'until', '!'])
const CONTROL_PREFIXES = new Set(['if', 'elif', 'while', 'until', 'then', 'do', 'else', '!'])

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
    const wrapperMatch = /^(?:command|env)(?:\s+|$)/.exec(text)
    if (wrapperMatch !== null) {
      text = text.slice(wrapperMatch[0].length).trimStart()
      continue
    }
    break
  }

  return { segment: text, isConditionalPrefix }
}

/**
 * Extract the normalized executable name (basename, without path) from a
 * pipeline stage.
 */
function extractCommandName(stage) {
  const { segment } = stripCommandPrefixes(stage)
  if (segment === '') return ''
  const tokenMatch = /^(?:"([^"\s]+)"|'([^'\s]+)'|([^\s;|&><()]+))/.exec(segment)
  if (tokenMatch === null) return ''
  const token = tokenMatch[1] ?? tokenMatch[2] ?? tokenMatch[3] ?? ''
  return path.posix.basename(token.replaceAll('\\', '/')).toLowerCase()
}

/**
 * Parse a bash command string into top-level statements while respecting
 * quotes, backslash escapes, heredoc bodies, `#` line comments, and `|`
 * pipeline stages.
 * @param command - raw bash command string.
 * @returns array of `{ head, tailCommands, connectorAfter }`.
 */
export function parseStatements(command) {
  const statements = []
  let stages = ['']
  let quote = ''
  let pendingHeredocs = []
  let skippingHeredoc = false

  const flush = (connectorAfter) => {
    const head = stages[0].trim()
    const tailCommands = stages.slice(1).map(extractCommandName).filter(Boolean)
    if (head !== '' || tailCommands.length > 0) {
      statements.push({ head, tailCommands, connectorAfter })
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
      if (i === 0 || /[\s;|&({]/.test(prev)) {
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

function feedsConsumerCli(tailCommands) {
  return tailCommands.length > 0 && tailCommands.some(cmd => !VIEWER_PIPELINE_CMDS.has(cmd))
}

function isHelpOrVersion(segment) {
  return /(?:^|\s)(?:--help|-h|--version|-V)(?:\s|$)/.test(segment)
}

function classifyStatement(stmt) {
  const { segment, isConditionalPrefix } = stripCommandPrefixes(stmt.head)
  if (segment === '') return { kind: 'trivial' }

  const headTokenMatch = /^([^\s;|&><()]+)/.exec(segment)
  const headToken = headTokenMatch ? path.posix.basename(headTokenMatch[1].replaceAll('\\', '/')).toLowerCase() : ''

  if (TRIVIAL_CMDS.has(headToken)) return { kind: 'trivial' }
  if (isHelpOrVersion(segment)) return { kind: 'action' }

  // grep / egrep / fgrep / rg / git grep
  const grepMatch = /^(grep|egrep|fgrep|rg)(?:\s|$)/.exec(segment)
  const isGitGrep = /^git(?:\s+(?:-[Cc]\s+\S+|--no-pager))*\s+grep(?:\s|$)/.test(segment)
  if (grepMatch !== null || isGitGrep) {
    const isQuiet = /(?:^|\s)(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?:\s|$)/.test(segment)
    const inCondition = isConditionalPrefix || stmt.connectorAfter === '&&' || stmt.connectorAfter === '||'
    if (isQuiet && inCondition) return { kind: 'action' }
    return {
      kind: 'match',
      severity: 'block',
      cmd: isGitGrep ? 'git grep' : grepMatch[1],
      tools: ['grep'],
    }
  }

  // cat
  if (/^cat(?:\s|$)/.test(segment)) {
    const hasHeredoc = hasUnquotedToken(segment, '<<')
    const hasRedirect = hasUnquotedToken(segment, '>')
    if (hasHeredoc && !hasRedirect) return { kind: 'action' }
    if (hasHeredoc && hasRedirect) {
      return { kind: 'match', severity: 'note', cmd: 'cat', tools: ['write'] }
    }
    if (hasRedirect) return { kind: 'action' }
    if (feedsConsumerCli(stmt.tailCommands)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'cat', tools: ['read'] }
  }

  // head / tail
  const sliceMatch = /^(head|tail)(?:\s|$)/.exec(segment)
  if (sliceMatch !== null) {
    const isByteSlice = /(?:^|\s)(?:-[A-Za-z]*c[A-Za-z]*|--bytes(?:=|\s))(?:\s|\d|$)/.test(segment)
    if (isByteSlice || feedsConsumerCli(stmt.tailCommands)) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: sliceMatch[1], tools: ['read'] }
  }

  // sed
  if (/^sed(?:\s|$)/.test(segment)) {
    const isInPlace = /(?:^|\s)(?:-[A-Za-z]*i[A-Za-z]*|--in-place)(?:\s|$|=)/.test(segment)
    const isQuietFlag = /(?:^|\s)(?:-n|--quiet|--silent)(?:\s|$)/.test(segment)
    const isLinePrintScript = /(?:^|\s)['"]?(?:\d+|\$)(?:,(?:\d+|\$))?p['"]?(?:\s|$)/.test(segment)
    if (!isInPlace && isQuietFlag && isLinePrintScript && !feedsConsumerCli(stmt.tailCommands)) {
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
  if (/^find(?:\s|$)/.test(segment)) {
    const hasActionFlag = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:\s|$)/.test(segment)
    if (hasActionFlag || stmt.tailCommands.includes('xargs')) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'find', tools: ['glob'] }
  }

  // git ls-files
  if (/^git(?:\s+(?:-[Cc]\s+\S+|--no-pager))*\s+ls-files(?:\s|$)/.test(segment)) {
    if (stmt.tailCommands.includes('xargs')) return { kind: 'action' }
    return { kind: 'match', severity: 'block', cmd: 'git ls-files', tools: ['glob'] }
  }

  // ls
  if (/^ls(?:\s|$)/.test(segment)) {
    const hasLongFormat = /(?:^|\s)(?:--full-time|-[A-Za-z]*l[A-Za-z]*)(?:\s|$)/.test(segment)
    if (hasLongFormat) {
      return { kind: 'match', severity: 'note', cmd: 'ls -l', tools: ['glob'] }
    }
    return { kind: 'match', severity: 'block', cmd: 'ls', tools: ['glob'] }
  }

  // awk
  if (/^awk(?:\s|$)/.test(segment)) {
    return { kind: 'match', severity: 'note', cmd: 'awk', tools: ['read'] }
  }

  // node -e / python -c inline file I/O
  if (/^node(?:\.exe)?\s+(?:.*?\s)?(?:-[ep]|--eval|--print)(?:\s|$)/i.test(segment) && NODE_FILE_IO_RE.test(segment)) {
    return { kind: 'match', severity: 'note', cmd: 'node -e', tools: ['read', 'write', 'glob'] }
  }
  if (/^(?:python3?|py)(?:\.exe)?\s+(?:.*?\s)?-c(?:\s|$)/i.test(segment) && PYTHON_FILE_IO_RE.test(segment)) {
    return { kind: 'match', severity: 'note', cmd: 'python -c', tools: ['read', 'write', 'glob'] }
  }

  return { kind: 'action' }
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
  let hasGenuineAction = false

  for (const stmt of parseStatements(command)) {
    const result = classifyStatement(stmt)
    if (result.kind === 'trivial') continue
    if (result.kind === 'action') {
      hasGenuineAction = true
      continue
    }

    const filteredTools = availableTools === null
      ? result.tools
      : result.tools.filter(tool => availableTools.has(tool))
    if (filteredTools.length === 0) continue

    const entry = { cmd: result.cmd, tools: filteredTools }
    if (result.severity === 'block') blockMatches.push(entry)
    else noteMatches.push(entry)
  }

  if (blockMatches.length === 0 && noteMatches.length === 0) {
    return { action: 'allow' }
  }

  if (mode === 'block' && blockMatches.length > 0 && !hasGenuineAction) {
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

function detectLeadingCd(command) {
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
 * @param resolvePath - Windows path resolver `(raw, cwd, field) => string`.
 * @returns note text, or `undefined`.
 */
export function leadingCdNote(command, cwd, toolName, resolvePath) {
  const target = detectLeadingCd(command)
  if (target === undefined || target.startsWith('~') || /[$`]/.test(target)) return undefined

  let resolvedTarget
  try {
    resolvedTarget = resolvePath(target, cwd, 'workdir')
  } catch {
    resolvedTarget = undefined
  }

  const norm = p => p.replace(/[\\/]+$/, '').toLowerCase()
  if (resolvedTarget !== undefined && norm(resolvedTarget) === norm(cwd)) {
    return `redundant "cd ${target}" — ${toolName} already runs in ${cwd}; do not prefix future commands with cd.`
  }
  if (/(?:&&|;|\r?\n)\s*cd(?:\s|$)/.test(command)) return undefined
  return `avoid leading "cd ${target}" — ${toolName} starts in ${cwd}; pass workdir instead of prefixing command with cd.`
}
