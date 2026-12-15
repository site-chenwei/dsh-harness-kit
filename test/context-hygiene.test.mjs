import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CONTEXT_HYGIENE_MODES,
  CONTEXT_HYGIENE_SKILL_NAME,
  Config,
  DEFAULT_CONTEXT_HYGIENE_PROMPT,
  apply,
  applyContextGuard,
  auditSkills,
  checkContextHealth,
  checkContextHealthAsync,
  diffContextHealth,
  normalizeConfig,
  readSkillStats,
  recordSkillHit,
} from '../index.js'

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-hygiene-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-context-hygiene-'))
  try {
    return await fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
}

function createGuardHarness(options = {}) {
  const events = new Map()
  const registeredTools = []
  const registeredSkills = []
  const warnings = []
  const disposers = []
  let currentEnv = options.environment

  const ctx = {
    logger: {
      info: () => {},
      warn: msg => warnings.push(msg),
    },
    loader: {
      entries: () => [],
      async import(specifier) {
        if (options.llmModule && specifier === '@deepseek-ai/dsh-llm') return options.llmModule
        return undefined
      },
    },
    on(event, handler) {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(handler)
      return () => {
        events.set(event, (events.get(event) ?? []).filter(fn => fn !== handler))
      }
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    get(key) {
      if (key === 'workingDirectory') {
        return {
          environment: () => currentEnv,
          ensure: async () => options.cwd,
        }
      }
      if (key === 'skills') {
        return options.skillsService
      }
      if (key === 'subagents' && Object.hasOwn(options, 'subagents')) {
        return options.subagents
      }
      return undefined
    },
    tools: {
      register(def) {
        registeredTools.push(def)
        return () => {
          const idx = registeredTools.indexOf(def)
          if (idx !== -1) registeredTools.splice(idx, 1)
        }
      },
    },
    inject(deps, callback) {
      if (deps.includes('skills')) {
        callback({
          logger: ctx.logger,
          get: ctx.get,
          effect: ctx.effect,
          skills: options.skillsService ?? {
            register(skill) {
              registeredSkills.push(skill)
              return () => {
                const idx = registeredSkills.indexOf(skill)
                if (idx !== -1) registeredSkills.splice(idx, 1)
              }
            },
            list: async () => options.listedSkills ?? [],
          },
        })
        return
      }
      callback(ctx)
    },
  }

  async function runPreExecute(exec) {
    const handlers = [...(events.get('tools/pre-execute') ?? [])]
    let idx = 0
    const next = async () => {
      if (idx >= handlers.length) return { kind: 'allow' }
      const fn = handlers[idx++]
      return fn(exec, next)
    }
    return next()
  }

  async function runPostExecute(exec, result, baseDecision = { kind: 'accept' }) {
    const handlers = [...(events.get('tools/post-execute') ?? [])]
    let idx = 0
    const next = async () => {
      if (idx >= handlers.length) return baseDecision
      const fn = handlers[idx++]
      return fn(exec, result, next)
    }
    return next()
  }

  function emitToolsResult(exec, result) {
    for (const fn of events.get('tools/result') ?? []) fn(exec, result)
  }

  function emitSessionEvent(session, event) {
    for (const fn of events.get('session/event') ?? []) fn(session, event)
  }

  async function emitTurnStopping(payload) {
    for (const fn of events.get('agent/turn-stopping') ?? []) {
      await fn(payload)
    }
  }

  return {
    ctx,
    events,
    registeredTools,
    registeredSkills,
    warnings,
    disposers,
    setEnvironment(env) { currentEnv = env },
    runPreExecute,
    runPostExecute,
    emitToolsResult,
    emitSessionEvent,
    emitTurnStopping,
  }
}

test('Config schema validates and normalizes contextHygiene options', () => {
  const validate = Config['~standard'].validate
  assert.deepEqual(CONTEXT_HYGIENE_MODES, ['steer', 'off'])

  const defaults = normalizeConfig({})
  assert.equal(defaults.contextHygiene.mode, 'steer')
  assert.equal(defaults.contextHygiene.prompt, DEFAULT_CONTEXT_HYGIENE_PROMPT)
  assert.equal(defaults.contextHygiene.maxBytes, 12_800)
  assert.equal(defaults.contextHygiene.maxLines, 180)
  assert.deepEqual(defaults.contextHygiene.docFiles, ['AGENTS.md', 'README.md'])
  assert.equal(defaults.contextHygiene.skillTelemetry, true)
  assert.equal(defaults.contextHygiene.exposeAuditTool, true)
  assert.equal(defaults.contextHygiene.registerSkill, true)
  assert.equal(defaults.contextHygiene.statsPath, '')

  assert.ok(validate({ contextHygiene: { mode: 'steer', prompt: true } }).value)
  assert.equal(normalizeConfig({ contextHygiene: { prompt: false } }).contextHygiene.prompt, '')
  assert.equal(normalizeConfig({ contextHygiene: { prompt: '   ' } }).contextHygiene.prompt, '')
  assert.equal(normalizeConfig({ contextHygiene: { prompt: '  Custom hygiene.  ' } }).contextHygiene.prompt, 'Custom hygiene.')

  const valid = validate({
    contextHygiene: {
      mode: 'off',
      maxBytes: 10240,
      maxLines: 150,
      docFiles: ['AGENTS.md'],
      skillTelemetry: false,
      exposeAuditTool: false,
      registerSkill: false,
      statsPath: ' /tmp/stats.json ',
    },
  })
  assert.ok(valid.value)
  const normalized = normalizeConfig(valid.value)
  assert.equal(normalized.contextHygiene.mode, 'off')
  assert.equal(normalized.contextHygiene.maxBytes, 10240)
  assert.equal(normalized.contextHygiene.maxLines, 150)
  assert.deepEqual(normalized.contextHygiene.docFiles, ['AGENTS.md'])
  assert.equal(normalized.contextHygiene.skillTelemetry, false)
  assert.equal(normalized.contextHygiene.exposeAuditTool, false)
  assert.equal(normalized.contextHygiene.registerSkill, false)
  assert.equal(normalized.contextHygiene.statsPath, '/tmp/stats.json')

  assert.match(validate({ contextHygiene: 'bad' }).issues[0].message, /contextHygiene must be an object/)
  assert.match(validate({ contextHygiene: { unknown: 1 } }).issues[0].message, /unknown config key "contextHygiene\.unknown"/)
  assert.match(validate({ contextHygiene: { mode: 'block' } }).issues[0].message, /contextHygiene\.mode must be one of steer, off/)
  assert.match(validate({ contextHygiene: { mode: 'note' } }).issues[0].message, /contextHygiene\.mode must be one of steer, off/)
  assert.match(validate({ contextHygiene: { prompt: 123 } }).issues[0].message, /contextHygiene\.prompt must be a boolean or string/)
  assert.match(validate({ contextHygiene: { maxBytes: 0 } }).issues[0].message, /maxBytes must be at least 1/)
  assert.match(validate({ contextHygiene: { maxLines: 'ten' } }).issues[0].message, /maxLines must be a finite number/)
  assert.match(validate({ contextHygiene: { docFiles: [''] } }).issues[0].message, /non-empty strings/)
  assert.match(validate({ contextHygiene: { skillTelemetry: 'yes' } }).issues[0].message, /must be a boolean/)
  assert.match(validate({ contextHygiene: { statsPath: 123 } }).issues[0].message, /must be a string/)
})

test('checkContextHealth enforces byte/line limits on AGENTS.md only, not README.md', () => withTempDir((dir) => {
  const longReadme = Array.from({ length: 240 }, (_, i) => `Line ${i + 1}: documentation text.`).join('\n')
  writeFiles(dir, {
    'AGENTS.md': 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\n',
    'README.md': longReadme,
  })

  const ok = checkContextHealth(dir, { maxBytes: 200, maxLines: 10 })
  assert.equal(ok.ok, true)
  assert.equal(ok.errors.length, 0)
  assert.ok(ok.metrics['README.md'].lines === 240)

  writeFiles(dir, {
    'AGENTS.md': Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}: keep context clean and concise.`).join('\n'),
  })
  const over = checkContextHealth(dir, { maxBytes: 120, maxLines: 10 })
  assert.equal(over.ok, false)
  assert.deepEqual(over.errors.map(e => e.code).sort(), ['line-limit', 'size-limit'])
}))

test('checkContextHealth shorts out when no docFiles exist', () => withTempDir((dir) => {
  writeFiles(dir, { 'src/index.js': 'export const ok = true\n' })
  const res = checkContextHealth(dir)
  assert.equal(res.ok, true)
  assert.equal(res.skippedReason, 'no-doc-files')
  assert.deepEqual(res.checkedFiles, [])
}))

test('checkContextHealth catches dead links/paths while ignoring code blocks, comments, URLs, and slash prose', () => withTempDir((dir) => {
  writeFiles(dir, {
    'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test', check: 'node --check index.js' } }),
    'src/app.js': 'export const app = 1\n',
    'docs/guide.md': '# Guide\n',
    '.context-hygiene.json': JSON.stringify({ ignorePaths: ['ignored/generated.js'] }),
    'AGENTS.md': [
      '# Repo Map',
      '',
      'Valid link: [guide](docs/guide.md#intro) and valid path `src/app.js`.',
      'Broken link: [missing](docs/missing.md) and dead path `src/deleted.js`.',
      'Ignored path: `ignored/generated.js` and remote `https://example.com/a/b.js` and `@scope/pkg`.',
      'Slash prose: `read/write`, `block/note`, `feat/login`, `api/v1/users`, `--out/dir`, `<path/to/file.ts>`, `src/*.js`.',
      'Line anchor drift: see src/app.js:12-20 for details.',
      '2026-12-01: TunListener 已删除',
      '2026-12-02: LegacyGate 已移除',
      '2026-12-03: OldHook deprecated',
      '```js',
      '// example inside fenced code block should be ignored: `src/nope.js` [nope](docs/nope.md)',
      '```',
      '<!-- html comment ignored: `src/nope2.js` [nope2](docs/nope2.md) -->',
    ].join('\n'),
  })

  const res = checkContextHealth(dir)
  assert.equal(res.ok, false)
  assert.deepEqual(res.errors.map(e => ({ code: e.code, target: e.target, line: e.line })), [
    { code: 'dead-link', target: 'docs/missing.md', line: 4 },
    { code: 'dead-path', target: 'src/deleted.js', line: 4 },
  ])
  assert.ok(res.warnings.some(w => w.code === 'line-anchor' && w.target === 'src/app.js:12-20'))
  assert.ok(res.warnings.some(w => w.code === 'stale-tombstone'))
  assert.ok(res.warnings.some(w => w.code === 'unlisted-script'))
}))

test('checkContextHealth checkGitStatus prunes non-structural edits and runs on structural changes', () => withTempDir((dir) => {
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nSee `src/missing.js`.\n',
    'src/app.js': 'export const x = 1\n',
  })
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })

  // Ordinary edit to existing source file skips full scan.
  writeFiles(dir, { 'src/app.js': 'export const x = 2\n' })
  const skipped = checkContextHealth(dir, { checkGitStatus: true })
  assert.equal(skipped.skippedReason, 'no-structural-changes')
  assert.equal(skipped.errors.length, 0)

  // Adding an untracked file is structural -> runs full check and sees AGENTS.md dead path.
  writeFiles(dir, { 'src/added.js': 'export const y = 3\n' })
  const scanned = checkContextHealth(dir, { checkGitStatus: true })
  assert.equal(scanned.skippedReason, undefined)
  assert.equal(scanned.ok, false)
  assert.equal(scanned.errors[0].code, 'dead-path')
}))

test('checkContextHealth counts text lines without a trailing newline and only budgets root AGENTS.md', () => withTempDir((dir) => {
  writeFiles(dir, {
    'AGENTS.md': 'Line 1\nLine 2\n',
    'docs/AGENTS.md': 'Nested docs may exceed\n'.repeat(20),
    'README.md': 'one line\n',
  })
  const res = checkContextHealth(dir, { maxLines: 2, docFiles: ['AGENTS.md', 'docs/AGENTS.md', 'README.md'] })
  assert.equal(res.metrics['AGENTS.md'].lines, 2)
  assert.equal(res.metrics['README.md'].lines, 1)
  assert.equal(res.errors.some(error => error.file === 'docs/AGENTS.md' && error.code === 'line-limit'), false)
}))

test('checkContextHealthAsync matches the synchronous git-status preflight', () => withTempDirAsync(async (dir) => {
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nSee `src/missing.js`.\n',
    'src/app.js': 'export const x = 1\n',
  })
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })

  writeFiles(dir, { 'src/app.js': 'export const x = 2\n' })
  const skipped = await checkContextHealthAsync(dir, { checkGitStatus: true })
  assert.equal(skipped.skippedReason, 'no-structural-changes')

  writeFiles(dir, { 'src/added.js': 'export const y = 3\n' })
  const scanned = await checkContextHealthAsync(dir, { checkGitStatus: true })
  assert.equal(scanned.skippedReason, undefined)
  assert.equal(scanned.errors[0].code, 'dead-path')
}))

test('diffContextHealth suppresses pre-existing legacy debt while catching new regressions', () => {
  const baseline = {
    ok: false,
    errors: [
      { code: 'size-limit', file: 'AGENTS.md', line: 1, actual: 15000, limit: 12800, message: 'too big' },
      { code: 'dead-path', file: 'AGENTS.md', line: 10, target: 'src/legacy.js', message: 'missing' },
    ],
    warnings: [
      { code: 'line-anchor', file: 'AGENTS.md', line: 4, target: 'src/app.js:12', message: 'anchor' },
      { code: 'stale-tombstone', file: 'AGENTS.md', line: 1, message: '3 tombstones' },
    ],
  }

  const unchanged = diffContextHealth(baseline, {
    ok: false,
    errors: [
      { code: 'size-limit', file: 'AGENTS.md', line: 1, actual: 14800, limit: 12800, message: 'still big' },
      { code: 'dead-path', file: 'AGENTS.md', line: 12, target: 'src/legacy.js', message: 'missing' },
    ],
    warnings: [
      { code: 'line-anchor', file: 'AGENTS.md', line: 8, target: 'src/app.js:12', message: 'anchor' },
      { code: 'stale-tombstone', file: 'AGENTS.md', line: 1, message: '4 tombstones' },
    ],
  })
  assert.equal(unchanged.hasNewErrors, false)
  assert.equal(unchanged.preExistingErrors.length, 2)
  assert.equal(unchanged.newWarnings.length, 0)
  assert.equal(unchanged.preExistingWarnings.length, 2)

  const worsened = diffContextHealth(baseline, {
    ok: false,
    errors: [
      { code: 'size-limit', file: 'AGENTS.md', line: 1, actual: 15400, limit: 12800, message: 'grew' },
      { code: 'dead-path', file: 'AGENTS.md', line: 12, target: 'src/legacy.js', message: 'missing' },
      { code: 'dead-link', file: 'AGENTS.md', line: 20, target: 'docs/new-bad.md', message: 'broken' },
    ],
    warnings: [
      { code: 'line-anchor', file: 'AGENTS.md', line: 8, target: 'src/app.js:12', message: 'anchor' },
      { code: 'line-anchor', file: 'AGENTS.md', line: 22, target: 'src/app.js:99', message: 'new anchor' },
      { code: 'unlisted-script', file: 'AGENTS.md', line: 1, message: 'missing script' },
    ],
  })
  assert.equal(worsened.hasNewErrors, true)
  assert.deepEqual(worsened.newErrors.map(e => e.code), ['size-limit', 'dead-link'])
  assert.equal(worsened.preExistingErrors.length, 1)
  assert.deepEqual(worsened.newWarnings.map(w => w.code), ['line-anchor', 'unlisted-script'])
  assert.equal(worsened.preExistingWarnings.length, 1)
})

test('applyContextGuard injects additionalContexts on doc edits without mutating decision.value', () => withTempDirAsync(async (dir) => {
  writeFiles(dir, { 'AGENTS.md': '# Map\n\nBroken `src/ghost.js`.\n' })
  const agent = { session: { header: { cwd: dir } } }
  const harness = createGuardHarness({ cwd: dir })
  applyContextGuard(harness.ctx, normalizeConfig({}).contextHygiene)

  // Unrelated file edit should pass through untouched.
  const untouched = await harness.runPostExecute(
    { name: 'write', agent, arguments: { file_path: 'src/other.js' } },
    { isError: false },
    { kind: 'accept', value: { path: path.join(dir, 'src/other.js') } },
  )
  assert.equal(untouched.additionalContexts, undefined)

  // Editing AGENTS.md preserves decision.value and appends notice via additionalContexts.
  const structuredDecision = { kind: 'accept', value: { path: path.join(dir, 'AGENTS.md'), operation: 'update' } }
  const edited = await harness.runPostExecute(
    { name: 'edit', agent, arguments: { file_path: 'AGENTS.md' } },
    { isError: false },
    structuredDecision,
  )
  assert.deepEqual(edited.value, structuredDecision.value)
  assert.equal(edited.content, undefined)
  assert.equal(edited.additionalContexts.length, 1)
  assert.equal(edited.additionalContexts[0].source.form, 'notice')
  assert.match(edited.additionalContexts[0].content[0].text, /src\/ghost\.js/)

  // apply_patch touching AGENTS.md also triggers check.
  const patched = await harness.runPostExecute(
    {
      name: 'apply_patch',
      agent,
      arguments: { input: '*** Begin Patch\n*** Update File: AGENTS.md\n@@\n+x\n*** End Patch' },
    },
    { isError: false },
    { kind: 'accept' },
  )
  assert.equal(patched.additionalContexts.length, 1)

  // Non-local environment skips check safely.
  harness.setEnvironment({ id: 'remote-ssh' })
  const remote = await harness.runPostExecute(
    { name: 'write', agent, arguments: { file_path: 'AGENTS.md' } },
    { isError: false },
    { kind: 'accept' },
  )
  assert.equal(remote.additionalContexts, undefined)

  // With a captured baseline, post-execute ignores pre-existing debt and reports only newly introduced issues.
  harness.setEnvironment(undefined)
  const legacyBody = [
    '# Map',
    '',
    'Legacy `src/legacy-dead.js` at src/legacy-dead.js:12.',
    ...Array.from({ length: 5 }, (_, idx) => `Rule ${idx + 1}: keep things tidy and accurate.`),
  ].join('\n')
  writeFiles(dir, { 'AGENTS.md': legacyBody })
  const scopedAgent = { session: { header: { cwd: dir } } }
  const scopedHarness = createGuardHarness({ cwd: dir })
  applyContextGuard(scopedHarness.ctx, normalizeConfig({ contextHygiene: { maxBytes: 120, maxLines: 5 } }).contextHygiene)

  await scopedHarness.runPreExecute({ name: 'edit', agent: scopedAgent, arguments: { file_path: 'AGENTS.md' } })
  // Minor edit that slightly shrinks oversized doc without fixing legacy issues -> no notice.
  writeFiles(dir, { 'AGENTS.md': legacyBody.replace('accurate.', 'ok.') })
  const unchangedPost = await scopedHarness.runPostExecute(
    { name: 'edit', agent: scopedAgent, arguments: { file_path: 'AGENTS.md' } },
    { isError: false },
    { kind: 'accept' },
  )
  assert.equal(unchangedPost.additionalContexts, undefined)

  // Adding a new dead path triggers notice mentioning ONLY the new issue + skipped legacy note.
  writeFiles(dir, { 'AGENTS.md': `${legacyBody.replace('accurate.', 'ok.')}\nSee \`src/new-dead.js\`.` })
  const regressedPost = await scopedHarness.runPostExecute(
    { name: 'edit', agent: scopedAgent, arguments: { file_path: 'AGENTS.md' } },
    { isError: false },
    { kind: 'accept' },
  )
  assert.equal(regressedPost.additionalContexts.length, 1)
  const regressedText = regressedPost.additionalContexts[0].content[0].text
  assert.match(regressedText, /src\/new-dead\.js/)
  assert.doesNotMatch(regressedText, /src\/legacy-dead\.js/)
  assert.doesNotMatch(regressedText, /\brun \/context-hygiene\b/)
  assert.match(regressedText, /mention \/context-hygiene to the user/)
}))

test('applyContextGuard post-execute skips subagent additionalContexts', () => withTempDirAsync(async (dir) => {
  writeFiles(dir, { 'AGENTS.md': '# Map\n\nSee `src/missing.js`.\n' })
  const child = { session: { header: { cwd: dir } } }
  const harness = createGuardHarness({
    cwd: dir,
    subagents: { namesOf: target => (target === child ? { self: 'worker', parent: 'lead' } : { self: 'lead', parent: undefined }) },
  })
  applyContextGuard(harness.ctx, normalizeConfig({ contextHygiene: { mode: 'steer' } }).contextHygiene)
  const result = await harness.runPostExecute(
    { name: 'edit', agent: child, arguments: { file_path: 'AGENTS.md' } },
    { isError: false },
    { kind: 'accept' },
  )
  assert.equal(result.additionalContexts, undefined)
}))

test('applyContextGuard steer mode uses baseline diff and steers at most once per turn', () => withTempDirAsync(async (dir) => {
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nLegacy dead `src/legacy.js`.\n',
    'src/live.js': 'export const ok = true\n',
  })
  const steered = []
  const agent = {
    session: { header: { cwd: dir } },
    steer: msg => steered.push(msg),
  }
  const harness = createGuardHarness({ cwd: dir })
  applyContextGuard(harness.ctx, normalizeConfig({ contextHygiene: { mode: 'steer' } }).contextHygiene)

  // Baseline captured before first mutating tool; pre-existing legacy error does NOT steer.
  await harness.runPreExecute({ name: 'win_bash', agent, arguments: { command: 'npm test' } })
  harness.emitToolsResult({ name: 'win_bash', agent }, { isError: false })
  await harness.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 0)

  // Introduce a new broken path in AGENTS.md during turn 1 -> steers once.
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nLegacy dead `src/legacy.js` and new dead `src/newly-missing.js`.\n',
  })
  harness.emitToolsResult({ name: 'edit', agent }, { isError: false })
  await harness.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /src\/newly-missing\.js/)
  assert.match(steered[0].content[0].text, /Fix only the newly introduced issue\(s\)/)
  assert.match(steered[0].content[0].text, /mention \/context-hygiene to the user/)
  assert.doesNotMatch(steered[0].content[0].text, /\brun \/context-hygiene\b/)

  // Re-entering turn-stopping on the same turn 1 must NOT steer a second time.
  harness.emitToolsResult({ name: 'edit', agent }, { isError: false })
  await harness.emitTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)

  // Read-only turn 2 must NOT inherit turn 1's dirty flag.
  await harness.emitTurnStopping({ agent, turn: 2, signal: new AbortController().signal })
  assert.equal(steered.length, 1)

  // Turn 2 with its own mutating tool: the turn-1 steer refreshed the baseline,
  // so the same unresolved issue must NOT steer again.
  harness.emitToolsResult({ name: 'edit', agent }, { isError: false })
  await harness.emitTurnStopping({ agent, turn: 2, signal: new AbortController().signal })
  assert.equal(steered.length, 1)

  // A genuinely new issue after the baseline refresh still steers.
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nLegacy dead `src/legacy.js` and new dead `src/newly-missing.js` and `src/second-missing.js`.\n',
  })
  harness.emitToolsResult({ name: 'edit', agent }, { isError: false })
  await harness.emitTurnStopping({ agent, turn: 2, signal: new AbortController().signal })
  assert.equal(steered.length, 2)

  // Subagents/teammates must NOT be steered out of their write_scopes during turn-stopping.
  const subSteered = []
  const subOriginAgent = { session: { header: { cwd: dir, origin: 'subagent' } }, steer: msg => subSteered.push(msg) }
  harness.emitToolsResult({ name: 'edit', agent: subOriginAgent }, { isError: false })
  await harness.emitTurnStopping({ agent: subOriginAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(subSteered.length, 0)

  const leadAgent = { session: { header: { cwd: dir, origin: 'user' } } }
  const teammateAgent = { session: { header: { cwd: dir, origin: 'user' } }, steer: msg => subSteered.push(msg) }
  const teamHarness = createGuardHarness({
    cwd: dir,
    subagents: {
      namesOf: target => (target === teammateAgent ? { self: 'worker', parent: 'lead' } : { self: 'lead', parent: undefined }),
    },
  })
  applyContextGuard(teamHarness.ctx, normalizeConfig({ contextHygiene: { mode: 'steer' } }).contextHygiene)
  teamHarness.emitToolsResult({ name: 'edit', agent: teammateAgent }, { isError: false })
  await teamHarness.emitTurnStopping({ agent: teammateAgent, turn: 1, signal: new AbortController().signal })
  assert.equal(subSteered.length, 0)
  assert.ok(leadAgent)

  // `off` mode does not register `agent/turn-stopping`, `tools/post-execute`, or `tools/pre-execute`.
  const offHarness = createGuardHarness({ cwd: dir })
  applyContextGuard(offHarness.ctx, normalizeConfig({ contextHygiene: { mode: 'off' } }).contextHygiene)
  assert.equal(offHarness.events.has('agent/turn-stopping'), false)
  assert.equal(offHarness.events.has('tools/post-execute'), false)
  assert.equal(offHarness.events.has('tools/pre-execute'), false)
}))

test('applyContextGuard off mode registers nothing when telemetry/audit/skill are disabled', () => {
  const harness = createGuardHarness({ cwd: process.cwd() })
  applyContextGuard(harness.ctx, normalizeConfig({
    contextHygiene: { mode: 'off', skillTelemetry: false, exposeAuditTool: false, registerSkill: false },
  }).contextHygiene)
  assert.equal(harness.events.size, 0)
  assert.equal(harness.registeredTools.length, 0)
  assert.equal(harness.registeredSkills.length, 0)
})

test('skill telemetry records privacy-safe hits from both channels and auditSkills identifies zombies', () => withTempDirAsync(async (dir) => {
  const statsPath = path.join(dir, 'telemetry', 'stats.json')
  writeFiles(dir, {
    'AGENTS.md': '# Map\n\nHealthy map.\n',
    '.agents/skills/used-skill/SKILL.md': '---\nname: used-skill\ndescription: Frequently used helper.\n---\n# Used\n',
    '.agents/skills/zombie-skill/SKILL.md': '---\nname: zombie-skill\ndescription: Never invoked heavy skill.\n---\n# Zombie\nline 2\n',
    '.agents/skills/zombie-skill/reference.txt': 'x'.repeat(2048),
  })

  const agent = { session: { header: { cwd: dir } } }
  const harness = createGuardHarness({
    cwd: dir,
    listedSkills: [
      {
        name: 'used-skill',
        path: path.join(dir, '.agents/skills/used-skill/SKILL.md'),
        description: 'Frequently used helper.',
        source: 'project-agents',
        provider: 'filesystem',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: 'zombie-skill',
        path: path.join(dir, '.agents/skills/zombie-skill/SKILL.md'),
        description: 'Never invoked heavy skill.',
        source: 'project-agents',
        provider: 'filesystem',
        invocation: { modelInvocable: true, userInvocable: true },
      },
      {
        name: CONTEXT_HYGIENE_SKILL_NAME,
        description: 'User-invoked audit workflow',
        source: 'runtime',
        provider: 'dsh-harness-kit',
        invocation: { modelInvocable: false, userInvocable: true },
      },
      {
        name: 'align',
        description: 'User-invoked align workflow',
        source: 'runtime',
        provider: 'dsh-harness-kit',
        invocation: { modelInvocable: false, userInvocable: true },
      },
    ],
  })

  const settings = normalizeConfig({
    contextHygiene: {
      statsPath,
    },
  }).contextHygiene

  applyContextGuard(harness.ctx, settings)

  // Verify user-only runtime skill registration & English workflow instructions.
  assert.equal(harness.registeredSkills.length, 1)
  assert.equal(harness.registeredSkills[0].name, 'context-hygiene')
  assert.deepEqual(harness.registeredSkills[0].invocation, { modelInvocable: false, userInvocable: true })
  const skillText = harness.registeredSkills[0].content
  assert.match(skillText, /<= 12,800/)
  assert.match(skillText, /`glob`/)
  assert.match(skillText, /`lastUsed`/)
  assert.match(skillText, /never delete or edit any global or shared Skill source file without explicit user confirmation/)
  assert.doesNotMatch(skillText, /6–12 KB|6 条法则|[\u4e00-\u9fff]/)

  // Channel 1: `skill` tool execution via tools/result.
  harness.emitToolsResult({ name: 'skill', agent, arguments: { name: 'used-skill' } }, {
    isError: false,
    value: { name: 'used-skill', provider: 'filesystem', content: '...' },
  })
  // Channel 2: user `/used-skill` invocation via session/event.
  harness.emitSessionEvent(agent.session, {
    type: 'user/message',
    data: { source: { kind: 'skill-invocation', name: 'used-skill', form: 'instructions' } },
  })

  // Flush serial stats queue and run optional audit tool.
  await new Promise(resolve => setTimeout(resolve, 40))
  const rawStatsText = fs.readFileSync(statsPath, 'utf8')
  assert.equal(rawStatsText.includes(dir), false, 'raw workspace path must never be persisted')
  const stats = readSkillStats(statsPath)
  assert.equal(stats.skills['used-skill'].hitCount, 2)
  assert.equal(stats.skills['used-skill'].repoHashes.length, 1)
  assert.deepEqual(stats.skills['used-skill'].sources, { 'skill-tool': 1, 'skill-invocation': 1 })
  assert.equal(typeof stats.skills['used-skill'].firstUsedAt, 'string')

  const auditTool = harness.registeredTools.find(t => t.name === 'context_hygiene_audit')
  assert.ok(auditTool)
  assert.match(auditTool.description, /Call only when auditing docs\/skills or running \/context-hygiene/)
  assert.match(auditTool.description, /not after routine edits/)
  const auditOutput = await auditTool.execute({}, { agent, signal: new AbortController().signal })
  assert.deepEqual(auditOutput.skillAudit.zombieCandidates, ['zombie-skill'])
  assert.equal(
    auditOutput.skillAudit.totalResidentDescriptionChars,
    'Frequently used helper.'.length + 'Never invoked heavy skill.'.length,
  )
  assert.match(auditOutput.summary, /zombie-skill.*hits=0, lastUsed=never.*\[zombie-candidate\]/)
  assert.match(auditOutput.summary, /used-skill.*hits=2, lastUsed=\d{4}-\d{2}-\d{2}T/)
  const rendered = auditTool.output.render({}, auditOutput)
  assert.match(rendered[0].text, /## Context Hygiene Audit/)

  // Standalone recordSkillHit + auditSkills sanity check.
  recordSkillHit(statsPath, { skillName: 'used-skill', cwd: dir })
  const standaloneAudit = auditSkills(undefined, readSkillStats(statsPath), { cwd: dir })
  assert.equal(standaloneAudit.totalSkills, 2)
  assert.deepEqual(standaloneAudit.zombieCandidates, ['zombie-skill'])
}))

test('apply wires contextHygiene safely alongside existing plugin capabilities', async () => {
  async function runApply(config, extraServices = {}) {
    const registeredSkills = []
    const registeredTools = []
    const sections = []
    const events = new Map()
    const mockCtx = {
      logger: { info: () => {}, warn: () => {} },
      loader: {
        entries: () => [],
        async import() { return undefined },
      },
      on(event, handler) {
        if (!events.has(event)) events.set(event, [])
        events.get(event).push(handler)
        return () => {}
      },
      provide() {},
      get(key) {
        return extraServices[key]
      },
      effect(factory) { factory() },
      inject(deps, cb) {
        if (deps.includes('skills')) {
          cb({
            logger: mockCtx.logger,
            get: mockCtx.get,
            effect: mockCtx.effect,
            skills: {
              register(skill) {
                registeredSkills.push(skill)
                return () => {}
              },
            },
          })
          return
        }
        cb({
          ...mockCtx,
          systemPrompt: {
            section: sec => sections.push(sec),
            getSectionOrder: () => 600,
            assemble: async () => ({ tools: [] }),
          },
          tools: {
            register: (def) => {
              registeredTools.push(def)
              return () => {}
            },
            getAll: () => [],
          },
          subprocess: { spawn: () => ({}) },
        })
      },
    }

    await apply(mockCtx, config)
    return { registeredSkills, registeredTools, sections, events }
  }

  const defaultRes = await runApply({ winBash: { enabled: false } })
  assert.deepEqual(defaultRes.registeredSkills.map(s => s.name).sort(), ['align', 'context-hygiene'])
  assert.equal(defaultRes.registeredTools.some(t => t.name === 'context_hygiene_audit'), true)
  const chSec = defaultRes.sections.find(s => s.name === 'dsh-harness-kit:context-hygiene')
  assert.ok(chSec)
  assert.equal(chSec.order, 210)
  assert.equal(typeof chSec.text, 'function')
  assert.equal(chSec.text({}), DEFAULT_CONTEXT_HYGIENE_PROMPT)
  assert.equal(chSec.text({ agent: { session: { header: { origin: 'user' } } } }), DEFAULT_CONTEXT_HYGIENE_PROMPT)
  assert.equal(chSec.text({ agent: { session: { header: { origin: 'subagent' } } } }), '')
  assert.equal(defaultRes.sections.some(s => s.name === 'dsh-harness-kit:extra-system-prompt'), true)
  assert.ok(defaultRes.events.has('tools/post-execute'))
  assert.ok(defaultRes.events.has('agent/turn-stopping'))
  assert.ok(defaultRes.events.has('session/event'))

  // Subagent via subagents.namesOf and fail-closed UNAUTHORIZED are gated out of Context Hygiene prompt.
  const leadAgent = { id: 'lead' }
  const teammateAgent = { id: 'worker' }
  const gatedRes = await runApply(
    { winBash: { enabled: false }, contextHygiene: { mode: 'steer', prompt: '  Custom hygiene prompt.  ' } },
    {
      subagents: {
        namesOf(target) {
          if (target === teammateAgent) return { self: 'worker', parent: 'lead' }
          if (target?.id === 'unauthorized') {
            const err = new Error('unauthorized')
            err.name = 'SubagentError'
            err.code = 'UNAUTHORIZED'
            throw err
          }
          return { self: 'lead', parent: undefined }
        },
      },
    },
  )
  const gatedSec = gatedRes.sections.find(s => s.name === 'dsh-harness-kit:context-hygiene')
  assert.equal(gatedSec.text({}), 'Custom hygiene prompt.')
  assert.equal(gatedSec.text({ agent: leadAgent }), 'Custom hygiene prompt.')
  assert.equal(gatedSec.text({ agent: teammateAgent }), '')
  assert.equal(gatedSec.text({ agent: { id: 'unauthorized' } }), '')

  // contextHygiene.prompt: false omits the system prompt section while keeping steer hooks active.
  const noPromptRes = await runApply({ winBash: { enabled: false }, contextHygiene: { mode: 'steer', prompt: false } })
  assert.equal(noPromptRes.sections.some(s => s.name === 'dsh-harness-kit:context-hygiene'), false)
  assert.ok(noPromptRes.events.has('tools/post-execute'))
  assert.ok(noPromptRes.events.has('agent/turn-stopping'))

  const noAlignRes = await runApply({ winBash: { enabled: false }, alignCommand: false })
  assert.deepEqual(noAlignRes.registeredSkills.map(s => s.name), ['context-hygiene'])

  const offRes = await runApply({ winBash: { enabled: false }, contextHygiene: { mode: 'off' } })
  assert.equal(offRes.sections.some(s => s.name === 'dsh-harness-kit:context-hygiene'), false)
  assert.equal(offRes.sections.some(s => s.name === 'dsh-harness-kit:extra-system-prompt'), true)

  const noExtraRes = await runApply({ winBash: { enabled: false }, extraSystemPrompt: false })
  assert.equal(noExtraRes.sections.some(s => s.name === 'dsh-harness-kit:extra-system-prompt'), false)
  const noExtraChSec = noExtraRes.sections.find(s => s.name === 'dsh-harness-kit:context-hygiene')
  assert.ok(noExtraChSec)
  assert.equal(noExtraChSec.text({}), DEFAULT_CONTEXT_HYGIENE_PROMPT)
})
