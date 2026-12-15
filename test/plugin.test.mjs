import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

import {
  ALIGN_COMMAND_NAME,
  Config,
  DEDICATED_FILE_TOOL_RULE,
  DEFAULT_ALIGN_COMMAND_PROMPT,
  DEFAULT_CONTEXT_HYGIENE_PROMPT,
  DEFAULT_EXTRA_SYSTEM_PROMPT,
  DEFAULT_TEAM_DELEGATION_PROMPT,
  DEFAULT_TEAM_TEAMMATE_PROMPT,
  apply,
  applyShellGuard,
  createWinBashDefinition,
  evaluateCommandGuard,
  isWslBashLauncher,
  normalizeConfig,
  parseStatements,
  pathCandidates,
  patchShellToolSchemas,
  renderResult,
  resolveBash,
  resolveWorkdir,
  wellKnownCandidates,
} from '../index.js'

const SIGNAL = new AbortController().signal
const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe'
const DEFAULT_WIN_BASH = normalizeConfig({}).winBash

function stubContext(policy, onSpawn = () => { throw new Error('spawn must not run here') }) {
  return {
    subprocess: { spawn: onSpawn },
    tools: {
      getAll: () => ['glob', 'grep', 'read', 'edit', 'write'].map(name => ({ name })),
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode: policy }) }
      if (name === 'workingDirectory') return { ensure: async () => 'C:\\ws' }
      return undefined
    },
  }
}

function handleFor(outcome, streams = { stdout: 'ok\n', stderr: '' }) {
  const reader = text => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  return {
    done: outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome),
    collected: { stdout: reader(streams.stdout), stderr: reader(streams.stderr) },
  }
}

async function executeWithoutWindows(spawn, args, overrides = {}, scriptText = 'echo hi\n') {
  const realStat = fs.statSync
  const realReadFile = fs.readFileSync
  fs.statSync = () => ({ isDirectory: () => true, isFile: () => true })
  fs.readFileSync = () => scriptText
  try {
    const winBashSettings = normalizeConfig({ winBash: overrides }).winBash
    const tool = createWinBashDefinition(
      stubContext('danger-full-access', spawn),
      BASH,
      winBashSettings,
      'win_bash',
    )
    return await tool.execute(args, { signal: SIGNAL, agent: overrides.agent ?? {} })
  } finally {
    fs.statSync = realStat
    fs.readFileSync = realReadFile
  }
}

async function onFakeWindows(fn, fileExists) {
  const realStat = fs.statSync
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  fs.statSync = () => (fileExists ? { isDirectory: () => true, isFile: () => true } : undefined)
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    return await fn()
  } finally {
    fs.statSync = realStat
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
}

test('Config schema validates defaults, types, unknown keys, and regexes', () => {
  const validate = Config['~standard'].validate

  assert.deepEqual(validate(undefined).value, {})
  assert.deepEqual(validate({}).value, {})
  assert.equal(validate({ extraSystemPrompt: false }).value.extraSystemPrompt, false)
  assert.equal(validate({ extraSystemPrompt: 'custom prompt' }).value.extraSystemPrompt, 'custom prompt')
  assert.equal(validate({ alignCommand: false }).value.alignCommand, false)
  assert.equal(validate({ alignCommand: 'custom align' }).value.alignCommand, 'custom align')
  assert.equal(validate({ teamDelegation: true }).value.teamDelegation, true)
  assert.equal(validate({ teamDelegation: 'custom team prompt' }).value.teamDelegation, 'custom team prompt')
  assert.equal(
    validate({ winBash: { guard: { mode: 'note', allowPatterns: ['^npm\\s+test'] } } }).value.winBash.guard.mode,
    'note',
  )
  assert.equal(validate({ guard: { mode: 'note' } }).value.guard.mode, 'note')
  assert.equal(validate({ winBash: { enableRunInBackground: false, promoteOnTimeout: false, disablePwsh: false } }).value.winBash.disablePwsh, false)

  assert.match(validate('bad').issues[0].message, /config must be an object/)
  assert.match(validate({ unknownKey: 1 }).issues[0].message, /unknown config key "unknownKey"/)
  assert.match(validate({ includeHarnessIdentity: 'no' }).issues[0].message, /must be a boolean/)
  assert.match(validate({ surfaceContext: 0 }).issues[0].message, /must be a boolean/)
  assert.match(validate({ patchShellSchemas: 'yes' }).issues[0].message, /must be a boolean/)
  assert.match(validate({ disabledTools: [''] }).issues[0].message, /non-empty preset row ids/)
  assert.match(validate({ extraSystemPrompt: 123 }).issues[0].message, /must be a boolean or string/)
  assert.match(validate({ alignCommand: 123 }).issues[0].message, /alignCommand must be a boolean or string/)
  assert.match(validate({ teamDelegation: 123 }).issues[0].message, /must be a boolean or string/)
  assert.match(validate({ winBash: { timeoutMs: '1000' } }).issues[0].message, /must be a finite number/)
  assert.match(validate({ winBash: { timeoutMs: 0 } }).issues[0].message, /at least 1/)
  assert.match(validate({ winBash: { enableRunInBackground: 'yes' } }).issues[0].message, /winBash\.enableRunInBackground must be a boolean/)
  assert.match(validate({ winBash: { promoteOnTimeout: 'yes' } }).issues[0].message, /winBash\.promoteOnTimeout must be a boolean/)
  assert.match(validate({ winBash: { disablePwsh: 0 } }).issues[0].message, /winBash\.disablePwsh must be a boolean/)
  assert.match(validate({ winBash: { bashpath: 'x' } }).issues[0].message, /unknown config key "winBash\.bashpath"/)
  assert.match(validate({ winBash: { guard: { mode: 'strict' } } }).issues[0].message, /must be one of block, note, off/)
  assert.match(validate({ guard: { mode: 'strict' } }).issues[0].message, /guard\.mode must be one of/)
  assert.match(validate({ winBash: { guard: { allowPatterns: ['['] } } }).issues[0].message, /not a valid regex/)
})

test('normalizeConfig applies out-of-the-box defaults and supports overrides', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.includeHarnessIdentity, false)
  assert.equal(defaults.surfaceContext, false)
  assert.equal(defaults.patchShellSchemas, true)
  assert.deepEqual(defaults.disabledTools, [])
  assert.equal(defaults.extraSystemPrompt, DEFAULT_EXTRA_SYSTEM_PROMPT)
  assert.equal(defaults.extraSystemPrompt.match(/^- /gm).length, 10)
  assert.match(defaults.extraSystemPrompt, /## Execution Discipline/)
  assert.match(defaults.extraSystemPrompt, /reading, writing, editing, searching, or listing files/)
  assert.match(defaults.extraSystemPrompt, /commands dedicated tools cannot perform/)
  assert.match(defaults.extraSystemPrompt, /git operations, package\/process management/)
  assert.match(defaults.extraSystemPrompt, /log redirection like `make > build\.log 2>&1`/)
  assert.ok(defaults.extraSystemPrompt.includes(DEDICATED_FILE_TOOL_RULE))
  assert.match(defaults.extraSystemPrompt, /when output is truncated with a spill file, read it/)
  assert.match(defaults.extraSystemPrompt, /ambiguous, ask briefly/)
  assert.match(defaults.extraSystemPrompt, /directly affected callers\/checks/)
  assert.match(defaults.extraSystemPrompt, /confirmed to come from pre-existing baseline or environment issues/)
  assert.match(defaults.extraSystemPrompt, /\n- Before destructive or outward-facing actions not explicitly authorized/)
  assert.match(defaults.extraSystemPrompt, /\n\n## Coding Discipline \(when editing code\)\n/)
  assert.match(defaults.extraSystemPrompt, /Minimal diffs:.*never hand-edit generated files.*non-obvious invariants or the reasons behind non-obvious choices/)
  assert.match(defaults.extraSystemPrompt, /Validate at boundaries, trust internals:.*skip speculative null checks, fallbacks, retries, or legacy shims/)
  assert.match(defaults.extraSystemPrompt, /Never swallow errors:.*otherwise let errors propagate/)
  assert.match(defaults.extraSystemPrompt, /Restrained abstraction:.*opportunistic edits to unrelated defensive code/)
  assert.doesNotMatch(defaults.extraSystemPrompt, /AGENTS\.md/)
  assert.doesNotMatch(defaults.extraSystemPrompt, /Code minimalism|ask_user_question|NEVER/)
  assert.match(DEFAULT_CONTEXT_HYGIENE_PROMPT, /## Context Hygiene/)
  assert.match(DEFAULT_CONTEXT_HYGIENE_PROMPT, /invalidate entries already documented in existing docs \(`AGENTS\.md`, `README\.md`, or the configured `contextHygiene\.docFiles`\) or project skills/)
  assert.match(DEFAULT_CONTEXT_HYGIENE_PROMPT, /do not create new docs or edit unrelated docs/)
  assert.doesNotMatch(DEFAULT_CONTEXT_HYGIENE_PROMPT, /never create new docs/)
  assert.equal(defaults.teamDelegation, '')
  assert.equal(defaults.teamTeammatePrompt, '')
  assert.equal(defaults.winBash.enabled, true)
  assert.equal(defaults.winBash.timeoutMs, 120_000)
  assert.equal(defaults.winBash.enableRunInBackground, true)
  assert.equal(defaults.winBash.promoteOnTimeout, true)
  assert.equal(defaults.winBash.disablePwsh, true)
  assert.equal(defaults.winBash.guard.mode, 'block')
  assert.deepEqual(defaults.winBash.guard.allowPatterns, [])
  assert.equal(normalizeConfig({ winBash: { enableRunInBackground: false, promoteOnTimeout: true } }).winBash.promoteOnTimeout, false)
  assert.equal(defaults.guard.mode, 'block')
  assert.equal(normalizeConfig({ guard: { mode: 'note' }, winBash: { guard: { mode: 'off' } } }).guard.mode, 'note')
  const mergedGuard = normalizeConfig({
    winBash: { guard: { mode: 'note', allowPatterns: ['^make\\b'] } },
    guard: { mode: 'off' },
  })
  assert.equal(mergedGuard.guard.mode, 'off')
  assert.equal(mergedGuard.guard.allowPatterns.length, 1)

  assert.equal(normalizeConfig({ extraSystemPrompt: true }).extraSystemPrompt, DEFAULT_EXTRA_SYSTEM_PROMPT)
  assert.equal(normalizeConfig({ extraSystemPrompt: false }).extraSystemPrompt, '')
  assert.equal(normalizeConfig({ extraSystemPrompt: '   ' }).extraSystemPrompt, '')
  assert.equal(normalizeConfig({ extraSystemPrompt: '  Custom rule.  ' }).extraSystemPrompt, 'Custom rule.')
  assert.equal(ALIGN_COMMAND_NAME, 'align')
  assert.equal(defaults.alignCommand, DEFAULT_ALIGN_COMMAND_PROMPT)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /read-only inspection/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /do NOT edit files, run mutating commands, or start implementation/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /1\. \*\*Goal\*\*/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /2\. \*\*Underlying problem\*\*/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /3\. \*\*Constraints, assumptions & non-goals\*\*/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /4\. \*\*Success criteria\*\*/)
  assert.match(DEFAULT_ALIGN_COMMAND_PROMPT, /5\. \*\*Uncertainties & likely misreadings\*\*/)
  assert.doesNotMatch(DEFAULT_ALIGN_COMMAND_PROMPT, /start immediately|skip confirmation/i)
  assert.equal(normalizeConfig({ alignCommand: true }).alignCommand, DEFAULT_ALIGN_COMMAND_PROMPT)
  assert.equal(normalizeConfig({ alignCommand: false }).alignCommand, '')
  assert.equal(normalizeConfig({ alignCommand: '   ' }).alignCommand, '')
  assert.equal(normalizeConfig({ alignCommand: '  Custom align.  ' }).alignCommand, 'Custom align.')
  assert.equal(normalizeConfig({ teamDelegation: true }).teamDelegation, DEFAULT_TEAM_DELEGATION_PROMPT)
  assert.equal(normalizeConfig({ teamDelegation: true }).teamTeammatePrompt, DEFAULT_TEAM_TEAMMATE_PROMPT)
  assert.match(normalizeConfig({ teamDelegation: true }).teamDelegation, /## Team Delegation/)
  assert.match(DEFAULT_TEAM_DELEGATION_PROMPT, /disjoint `write_scopes` when editing files/)
  assert.match(DEFAULT_TEAM_DELEGATION_PROMPT, /never duplicate an active delegated workstream/)
  assert.match(DEFAULT_TEAM_DELEGATION_PROMPT, /end your turn instead of polling or calling `wait_agent`/)
  assert.doesNotMatch(DEFAULT_TEAM_DELEGATION_PROMPT, /action `reassign`/)
  assert.match(DEFAULT_TEAM_TEAMMATE_PROMPT, /^## Teammate Scope\n/)
  assert.match(DEFAULT_TEAM_TEAMMATE_PROMPT, /when given a shared task id/)
  assert.match(DEFAULT_TEAM_TEAMMATE_PROMPT, /report blockers without marking it completed/)
  assert.equal(normalizeConfig({ teamDelegation: false }).teamDelegation, '')
  assert.equal(normalizeConfig({ teamDelegation: false }).teamTeammatePrompt, '')
  assert.equal(normalizeConfig({ teamDelegation: '   ' }).teamDelegation, '')
  assert.equal(normalizeConfig({ teamDelegation: '  Custom team rule.  ' }).teamDelegation, 'Custom team rule.')
  assert.equal(normalizeConfig({ teamDelegation: '  Custom team rule.  ' }).teamTeammatePrompt, '')

  const warnings = []
  const clamped = normalizeConfig(
    { winBash: { timeoutMs: 999_999, guard: { allowPatterns: ['^make\\b'] } } },
    { warn: msg => warnings.push(msg) },
  )
  assert.equal(clamped.winBash.timeoutMs, 600_000)
  assert.equal(clamped.winBash.guard.allowPatterns.length, 1)
  assert.ok(warnings.some(msg => /capped at 600000/.test(msg)))
})

test('patchShellToolSchemas strips ls example and aligns guard mode wording without double-appending', () => {
  const withoutDedicated = [
    { name: 'bash', description: 'Run bash.', parameters: { properties: { description: { description: '"ls" → "List files in current directory"; "git status" → "Status"' } } } },
  ]
  assert.equal(patchShellToolSchemas(withoutDedicated), withoutDedicated)

  const makeTools = winBashDesc => [
    { name: 'glob' },
    { name: 'grep' },
    { name: 'read' },
    { name: 'apply_patch' },
    {
      name: 'bash',
      description: 'Run bash.',
      parameters: {
        type: 'object',
        properties: {
          description: { description: '"ls" → "List files in current directory"; "npm test" → "Run tests"' },
        },
      },
    },
    {
      name: 'win_bash',
      description: winBashDesc,
    },
  ]

  const blocked = patchShellToolSchemas(
    makeTools('Use this tool for POSIX work. NEVER use this tool for file search. Pure shell file-viewing commands are blocked before execution.'),
    'block',
  )
  const blockedBash = blocked.find(t => t.name === 'bash')
  assert.match(blockedBash.description, /NEVER use this tool for file search/)
  assert.match(blockedBash.description, /use glob, grep, read, apply_patch instead/)
  assert.match(blockedBash.description, /git operations/)
  assert.match(blockedBash.description, /blocked before execution unless allowed by guard\.allowPatterns\./)
  assert.doesNotMatch(blockedBash.description, /compound ;\/&&|Get-Content|git state\/history/)
  assert.equal(blockedBash.parameters.properties.description.description, '"npm test" → "Run tests"')
  assert.equal(
    blocked.find(t => t.name === 'win_bash').description,
    'Use this tool for POSIX work. NEVER use this tool for file search. Pure shell file-viewing commands are blocked before execution.',
  )

  const noted = patchShellToolSchemas(
    makeTools('Use this tool for POSIX work. NEVER use this tool for file search. Pure shell file-viewing commands are reported with a reminder.'),
    'note',
  )
  const notedBash = noted.find(t => t.name === 'bash')
  assert.match(notedBash.description, /reported with a reminder\./)
  assert.doesNotMatch(notedBash.description, /blocked before execution/)
  assert.equal(
    noted.find(t => t.name === 'win_bash').description,
    'Use this tool for POSIX work. NEVER use this tool for file search. Pure shell file-viewing commands are reported with a reminder.',
  )

  const off = patchShellToolSchemas(
    makeTools('Use this tool for POSIX work. NEVER use this tool for file search.'),
    'off',
  )
  const offBash = off.find(t => t.name === 'bash')
  assert.doesNotMatch(offBash.description, /blocked before execution|reported with a reminder/)
  assert.equal(off.find(t => t.name === 'win_bash').description, 'Use this tool for POSIX work. NEVER use this tool for file search.')
})

function buildMockHarnessContext(options = {}) {
  class FakeAgentPreset {}
  class FakeSystemPrompt {}
  function fakeWebApp() {}

  const modules = {
    '@deepseek-ai/dsh-agent-preset': { default: FakeAgentPreset },
    '@deepseek-ai/cordis-plugin-include': {
      applyEntryPatches(plugins, patches) {
        return plugins.map(row => {
          const hit = patches.find(p => p.id === row.id)
          return hit ? { ...row, ...hit } : row
        })
      },
    },
    '@deepseek-ai/dsh-system-prompt': { default: FakeSystemPrompt },
    '@deepseek-ai/dsh-web-app': { apply: fakeWebApp },
  }

  const events = new Map()
  const provided = []
  const sections = []
  const registrations = []
  const activeRegistrations = new Set()
  const registeredSkills = []
  const activeSkills = new Set()
  const jobsInjectCallbacks = []
  const updatedEntries = []
  const warnings = []
  const infos = []
  const services = new Map()
  const disposers = []

  const entries = options.entries ?? [
    {
      options: { id: 'harness-dev-context', disabled: false },
      async update(patch) {
        updatedEntries.push({ id: 'harness-dev-context', patch })
      },
    },
  ]

  const initialAssemble = async () => ({
    sections: [
      { name: 'harness:source', text: 'source' },
      { name: 'app:web-surface', text: 'web' },
      { name: 'other:section', text: 'ok' },
    ],
    contexts: [
      { name: 'harness:source', text: 'source' },
      { name: 'other:ctx', text: 'ok' },
    ],
    tools: options.assembledTools ?? [
      { name: 'glob' },
      { name: 'grep' },
      { name: 'read' },
      {
        name: 'bash',
        description: 'Run bash.',
        parameters: {
          type: 'object',
          properties: {
            description: { description: '"ls" → "List files in current directory"; "git status" → "Status"' },
          },
        },
      },
    ],
  })

  const originalAssemble = async (context = {}) => {
      const initial = await initialAssemble()
      const handlers = events.get('system-prompt/assemble') ?? []
      const run = (index, current) => index >= handlers.length
        ? current
        : handlers[index](current, context, () => run(index + 1, current))
      return run(0, initial)
  }

  const systemPromptService = {
    assemble: originalAssemble,
    getSectionOrder: (name) => {
      if (name === 'TOOL_BASH') {
        return Object.hasOwn(options, 'toolBashOrder') ? options.toolBashOrder : 1000
      }
      if (name === 'TEAM_POLICY') {
        return Object.hasOwn(options, 'teamPolicyOrder') ? options.teamPolicyOrder : 600
      }
      return undefined
    },
    section(sec) {
      sections.push(sec)
      return () => {}
    },
  }

  const ctx = {
    logger: {
      info: msg => infos.push(msg),
      warn: msg => warnings.push(msg),
    },
    loader: {
      async import(specifier) {
        if (options.missingModules?.includes(specifier)) {
          throw new Error(`Cannot find package ${specifier}`)
        }
        return modules[specifier]
      },
      entries: () => entries,
    },
    on(event, handler) {
      if (!events.has(event)) events.set(event, [])
      events.get(event).push(handler)
      return () => {
        events.set(event, (events.get(event) ?? []).filter(current => current !== handler))
      }
    },
    provide(key, val) {
      provided.push({ key, val })
      services.set(key, val)
    },
    get(key) {
      if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
      if (key === 'workingDirectory') return { ensure: async () => 'C:\\ws' }
      if (key === 'agentTeams' && Object.hasOwn(options, 'agentTeams')) return options.agentTeams
      if (key === 'subagents' && Object.hasOwn(options, 'subagents')) return options.subagents
      if (key === 'jobs' && Object.hasOwn(options, 'jobs')) return options.jobs
      if (key === 'shellEnv' && Object.hasOwn(options, 'shellEnv')) return options.shellEnv
      return services.get(key)
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject(deps, callback) {
      // Verify dshHarnessKitReady was provided BEFORE injecting systemPrompt.
      if (deps.includes('systemPrompt') && !services.has('dshHarnessKitReady')) {
        throw new Error('dshHarnessKitReady must be provided before injecting systemPrompt')
      }
      const makeScopedCtx = (extra = {}) => ({
        logger: ctx.logger,
        get: ctx.get,
        on: ctx.on,
        effect: ctx.effect,
        inject: ctx.inject,
        systemPrompt: systemPromptService,
        tools: {
          register(def) {
            registrations.push(def)
            activeRegistrations.add(def)
            return () => {
              activeRegistrations.delete(def)
            }
          },
          getAll() {
            return options.assembledTools ?? [
              { name: 'glob' },
              { name: 'grep' },
              { name: 'read' },
              { name: 'edit' },
              { name: 'write' },
            ]
          },
        },
        subprocess: {
          spawn: options.onSpawn ?? (() => handleFor({ exitCode: 0, signal: null })),
        },
        ...extra,
      })
      if (deps.includes('skills')) {
        callback(makeScopedCtx({
          skills: {
            register(skill) {
              registeredSkills.push(skill)
              activeSkills.add(skill)
              return () => {
                activeSkills.delete(skill)
              }
            },
          },
        }))
        return
      }
      if (deps.includes('jobs')) {
        jobsInjectCallbacks.push(callback)
        const liveJobs = services.get('jobs') ?? options.jobs
        if (liveJobs !== undefined) callback(makeScopedCtx({ jobs: liveJobs }))
        return
      }
      callback(makeScopedCtx())
    },
  }

  function mountJobs(jobsService) {
    services.set('jobs', jobsService)
    for (const cb of jobsInjectCallbacks) {
      cb({
        logger: ctx.logger,
        get: ctx.get,
        on: ctx.on,
        effect: ctx.effect,
        inject: ctx.inject,
        jobs: jobsService,
        systemPrompt: systemPromptService,
        tools: {
          register(def) {
            registrations.push(def)
            activeRegistrations.add(def)
            return () => {
              activeRegistrations.delete(def)
            }
          },
          getAll: () => options.assembledTools ?? [],
        },
        subprocess: {
          spawn: options.onSpawn ?? (() => handleFor({ exitCode: 0, signal: null })),
        },
      })
    }
  }

  function runConfigHook(callback, config) {
    const handlers = events.get('internal/config') ?? []
    let current = config
    for (const fn of handlers) {
      current = fn({ runtime: { callback } }, () => current)
    }
    return current
  }

  return {
    ctx,
    FakeAgentPreset,
    FakeSystemPrompt,
    fakeWebApp,
    provided,
    sections,
    registrations,
    activeRegistrations,
    registeredSkills,
    activeSkills,
    updatedEntries,
    warnings,
    infos,
    entries,
    disposers,
    systemPromptService,
    originalAssemble,
    runConfigHook,
    mountJobs,
  }
}

test('apply wires overrides, ready ordering, surface suppression, extra prompt, and win_bash', async () => {
  const mock = buildMockHarnessContext()
  await onFakeWindows(() => apply(mock.ctx, {
    disabledTools: ['tool-web', 'typo-row'],
    teamDelegation: true,
    winBash: { bashPath: BASH },
  }), true)

  assert.equal(mock.provided[0].key, 'dshHarnessKitReady')
  assert.equal(mock.provided[0].val, true)

  assert.equal(mock.updatedEntries.length, 1)
  assert.deepEqual(mock.updatedEntries[0], { id: 'harness-dev-context', patch: { disabled: true } })

  assert.equal(mock.runConfigHook(mock.FakeSystemPrompt, { includeHarnessIdentity: true }).includeHarnessIdentity, false)
  assert.equal(mock.runConfigHook(mock.fakeWebApp, { surfaceContext: true }).surfaceContext, false)

  const presetOut = mock.runConfigHook(mock.FakeAgentPreset, {
    id: 'standard',
    plugins: [{ id: 'tool-web' }, { id: 'persona' }],
  })
  assert.equal(presetOut.plugins.find(p => p.id === 'tool-web').disabled, true)
  assert.equal(presetOut.plugins.find(p => p.id === 'persona').disabled, undefined)
  assert.ok(mock.warnings.some(w => /disabledTools names "typo-row".*not a row of the standard preset.*skipping/.test(w)))

  const unchanged = mock.runConfigHook(
    mock.FakeAgentPreset,
    { id: 'standard', plugins: [{ id: 'persona' }] },
  )
  assert.deepEqual(unchanged, { id: 'standard', plugins: [{ id: 'persona' }] })
  assert.ok(mock.warnings.some(w => /disabledTools names "tool-web".*not a row of the standard preset.*skipping/.test(w)))

  const extraSec = mock.sections.find(s => s.name === 'dsh-harness-kit:extra-system-prompt')
  assert.ok(extraSec)
  assert.equal(extraSec.order, 200)
  assert.equal(extraSec.interpolate, false)
  assert.equal(extraSec.text, DEFAULT_EXTRA_SYSTEM_PROMPT)

  const chSec = mock.sections.find(s => s.name === 'dsh-harness-kit:context-hygiene')
  assert.ok(chSec)
  assert.equal(chSec.order, 210)
  assert.equal(chSec.interpolate, false)
  assert.equal(typeof chSec.text, 'function')
  assert.equal(chSec.text({}), DEFAULT_CONTEXT_HYGIENE_PROMPT)
  assert.match(chSec.retirement, /dsh-harness-kit:context-hygiene/)

  const teamSec = mock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')
  assert.ok(teamSec)
  assert.equal(teamSec.order, 610)
  assert.equal(teamSec.interpolate, false)
  assert.equal(typeof teamSec.text, 'function')
  assert.match(teamSec.retirement, /dsh-harness-kit:team-delegation/)

  const agentObj = {}
  const assembled = await mock.systemPromptService.assemble({ agent: agentObj })
  assert.deepEqual(assembled.sections.map(s => s.name), ['other:section'])
  assert.deepEqual(assembled.contexts.map(c => c.name), ['other:ctx'])
  const patchedBash = assembled.tools.find(t => t.name === 'bash')
  assert.match(patchedBash.description, /NEVER use this tool for file search/)
  assert.equal(patchedBash.parameters.properties.description.description, '"git status" → "Status"')

  assert.deepEqual(mock.registrations.map(t => t.name), ['context_hygiene_audit', 'win_bash'])
  const alignSkill = mock.registeredSkills.find(s => s.name === 'align')
  assert.ok(alignSkill)
  assert.deepEqual(alignSkill.invocation, { modelInvocable: false, userInvocable: true })
  assert.equal(alignSkill.source, 'runtime')
  assert.equal(alignSkill.provider, 'dsh-harness-kit')
  assert.equal(alignSkill.content, DEFAULT_ALIGN_COMMAND_PROMPT)
})

test('alignCommand registers /align independently of contextHygiene, supports overrides/disable, and disposes cleanly', async () => {
  const defaultMock = buildMockHarnessContext()
  await apply(defaultMock.ctx, {
    winBash: { enabled: false },
    contextHygiene: { mode: 'off', registerSkill: false },
  })
  assert.deepEqual([...defaultMock.activeSkills].map(s => s.name), ['align'])
  for (const dispose of defaultMock.disposers) dispose()
  assert.equal(defaultMock.activeSkills.size, 0)

  const disabledMock = buildMockHarnessContext()
  await apply(disabledMock.ctx, { winBash: { enabled: false }, alignCommand: false })
  assert.deepEqual([...disabledMock.activeSkills].map(s => s.name), ['context-hygiene'])

  const customMock = buildMockHarnessContext()
  await apply(customMock.ctx, { winBash: { enabled: false }, alignCommand: '  Custom align prompt.  ' })
  const customAlign = customMock.registeredSkills.find(s => s.name === 'align')
  assert.equal(customAlign.content, 'Custom align prompt.')
})

test('apply degrades gracefully when optional internal loader modules are absent', async () => {
  const mock = buildMockHarnessContext({
    missingModules: ['@deepseek-ai/dsh-agent-preset', '@deepseek-ai/dsh-system-prompt'],
  })
  await onFakeWindows(() => apply(mock.ctx, {
    extraSystemPrompt: false,
    winBash: { bashPath: BASH },
  }), true)

  assert.ok(mock.warnings.some(w => /optional module .*dsh-agent-preset unavailable/.test(w)))
  assert.equal(mock.sections.some(s => s.name === 'dsh-harness-kit:extra-system-prompt'), false)
  assert.equal(mock.sections.some(s => s.name === 'dsh-harness-kit:team-delegation'), false)
  assert.deepEqual(mock.registrations.map(t => t.name), ['context_hygiene_audit', 'win_bash'])
  const alignSkill = mock.registeredSkills.find(s => s.name === 'align')
  assert.ok(alignSkill)
  assert.deepEqual(alignSkill.invocation, { modelInvocable: false, userInvocable: true })
  assert.equal(alignSkill.source, 'runtime')
  assert.equal(alignSkill.provider, 'dsh-harness-kit')
  assert.equal(alignSkill.content, DEFAULT_ALIGN_COMMAND_PROMPT)
})

test('apply restores the assemble hook when the plugin is disposed', async () => {
  const mock = buildMockHarnessContext()
  await onFakeWindows(() => apply(mock.ctx, { winBash: { bashPath: BASH } }), true)
  assert.notEqual(mock.systemPromptService.assemble, mock.originalAssemble)
  for (const dispose of mock.disposers) dispose()
  assert.equal(mock.systemPromptService.assemble, mock.originalAssemble)
})

test('assemble hook refreshes guard mode across HMR re-apply', async () => {
  const mock = buildMockHarnessContext()
  await onFakeWindows(() => apply(mock.ctx, { guard: { mode: 'block' }, winBash: { bashPath: BASH } }), true)
  const first = await mock.systemPromptService.assemble({})
  assert.match(first.tools.find(tool => tool.name === 'bash').description, /blocked before execution/)
  assert.match(first.tools.find(tool => tool.name === 'bash').description, /blocked before execution unless allowed by guard\.allowPatterns/)

  await onFakeWindows(() => apply(mock.ctx, { guard: { mode: 'note' }, winBash: { bashPath: BASH } }), true)
  const second = await mock.systemPromptService.assemble({})
  const secondBashDesc = second.tools.find(tool => tool.name === 'bash').description
  assert.doesNotMatch(secondBashDesc, /blocked before execution/)
  assert.match(secondBashDesc, /reported with a reminder/)
})

test('apply fails fast when a legacy plugin is still installed', async () => {
  const mock = buildMockHarnessContext({
    entries: [{ options: { id: 'legacy', name: 'dsh-win-bash' } }],
  })
  await assert.rejects(() => apply(mock.ctx, {}), /legacy plugin dsh-win-bash/)
})

test('parseStatements handles comments, quotes, heredocs, and pipeline tails', () => {
  const stmts = parseStatements('# don\'t use cat here\ncat schema.sql | sqlite3 app.db && npm test')
  assert.equal(stmts.length, 2)
  assert.equal(stmts[0].head, 'cat schema.sql')
  assert.deepEqual(stmts[0].tailCommands, ['sqlite3'])
  assert.equal(stmts[0].connectorAfter, '&&')
  assert.equal(stmts[1].head, 'npm test')

  const amps = parseStatements('make > build.log 2>&1 & cat a.js')
  assert.equal(amps.length, 2)
  assert.equal(amps[0].head, 'make > build.log 2>&1')
  assert.equal(amps[1].head, 'cat a.js')
})

test('guard blocks high-certainty file-viewing commands', () => {
  const blocked = [
    ['grep -rn foo src/', 'grep', 'grep'],
    ['rg bar', 'rg', 'grep'],
    ['git -C repo grep foo', 'git grep', 'grep'],
    ['cat a.js', 'cat', 'read'],
    ['cat a.js | head -n 20', 'cat', 'read'],
    ['head -n 20 a.js', 'head', 'read'],
    ['tail -n 20 a.js', 'tail', 'read'],
    ['sed -n \'1,50p\' a.js', 'sed -n', 'read'],
    ['find . -name \'*.ts\'', 'find', 'glob'],
    ['git ls-files | grep foo', 'git ls-files', 'glob'],
    ['ls common packages; echo ---; ls -a packages', 'ls', 'glob'],
    ['ls lib', 'ls', 'glob'],
    ['ls -la src', 'ls', 'glob'],
    ['/usr/bin/grep foo a', 'grep', 'grep'],
    ['grep.exe foo a', 'grep', 'grep'],
    ['\\grep foo a', 'grep', 'grep'],
    ['timeout 5 cat a.js', 'cat', 'read'],
    ['bash -c "grep foo a"', 'grep', 'grep'],
    ['echo $(cat a.js)', 'cat', 'read'],
    ['x=$(grep foo a)', 'grep', 'grep'],
    ['find . -name "*.js" | xargs grep foo', 'find', 'glob'],
    ['git ls-files | xargs grep', 'git ls-files', 'glob'],
    ['printf x | xargs grep foo', 'grep', 'grep'],
    ['echo file | xargs cat', 'cat', 'read'],
    ['echo x | bash -c "cat a.js"', 'cat', 'read'],
    ['grep -h foo -r src', 'grep', 'grep'],
    ['echo ${#x}; cat a.js', 'cat', 'read'],
    ['tree', 'tree', 'glob'],
    ['fd .', 'fd', 'glob'],
    ['nl a.js', 'nl', 'read'],
    ['less a.js', 'less', 'read'],
    ['Get-Content a.js', 'get-content', 'read'],
    ['Select-String -Path a.js -Pattern foo', 'select-string', 'grep'],
    ['gci', 'gci', 'glob'],
    ['gc a.js', 'gc', 'read'],
    ['sls foo a.js', 'sls', 'grep'],
    ['cat a.js && pwd', 'cat', 'read'],
    ['cat a.js; wc -l a.js', 'cat', 'read'],
    ['grep -rn foo src && npm test', 'grep', 'grep'],
    ['for f in *.js; do cat $f; done', 'cat', 'read'],
    ['LC_ALL=C cat a.js', 'cat', 'read'],
    ['env -i LC_ALL=C cat a.js', 'cat', 'read'],
    ['command -p grep foo a.js', 'grep', 'grep'],
    ['exec cat a.js', 'cat', 'read'],
    ['bash -l -c "grep -rn foo src"', 'grep', 'grep'],
    ['bash -lc "grep -rn foo src"', 'grep', 'grep'],
    ['bash --norc -c "grep -rn foo src"', 'grep', 'grep'],
    ['pwsh -Command "Get-Content a.js"', 'get-content', 'read'],
    ['pwsh -ExecutionPolicy Bypass -Command "Get-Content a.js"', 'get-content', 'read'],
    ['< a.js grep foo', 'grep', 'grep'],
    ['gr"ep" foo a.js', 'grep', 'grep'],
    ['"C:/Program Files/Git/usr/bin/grep.exe" foo a.js', 'grep', 'grep'],
    ['git --no-optional-locks grep foo', 'git grep', 'grep'],
    ['git --git-dir=.git grep foo', 'git grep', 'grep'],
    ['Get-Content a.js | Select-String foo', 'get-content', 'read'],
  ]
  for (const [command, cmdName, toolName] of blocked) {
    const res = evaluateCommandGuard(command, { mode: 'block', toolName: 'win_bash' })
    assert.equal(res.action, 'block', `expected block for: ${command}`)
    assert.ok(res.cmds.includes(cmdName), `expected cmd "${cmdName}" for: ${command}`)
    assert.ok(res.tools.includes(toolName), `expected tool "${toolName}" for: ${command}`)
    assert.match(res.nextAction, /parallel/, command)
  }
})

test('guard exempts legitimate pipelines, consumer CLIs, flags, comments, and actions', () => {
  const allowed = [
    'git log | grep fix',
    'npm ls | grep react',
    'grep -q foo lockfile && npm ci',
    'if grep -q foo a.txt; then npm test; fi',
    'cat schema.sql | sqlite3 app.db',
    'cat body.json | curl -d @- https://example.com',
    'cat a.bin b.bin > out.bin',
    'make > build.log 2>&1',
    'cat <<\'EOF\' | git commit -F -\nhello\nEOF',
    'head -c 64 file.bin',
    'find dist -name \'*.map\' -delete',
    'find . -name \'*.js\' -exec rm {} +',
    'find . -name \'*.js\' | xargs wc -l',
    'git ls-files -z | xargs -0 echo',
    'rg --version',
    'grep --help',
    'command -v fd',
    'command -V rg',
    'if command -v rg >/dev/null 2>&1; then npm test; fi',
    '# don\'t use cat\nnpm test',
    '# $(cat a.js)\nnpm test',
    'cat <<"EOF" | sqlite3 app.db\nSELECT $(cat secret);\nEOF',
    'git commit -F - <<EOF\nmessage with `cat secret`\nEOF',
    'Get-ChildItem dist | Remove-Item -Recurse',
    'Get-Content schema.sql | sqlite3 app.db',
    'fd -e map -X rm',
    'fd -e map -x rm',
    'fd --exec-batch rm',
    'git commit -m "stop using grep and cat"',
  ]
  for (const command of allowed) {
    const res = evaluateCommandGuard(command, { mode: 'block', toolName: 'win_bash' })
    assert.equal(res.action, 'allow', `expected allow for: ${command}, got ${JSON.stringify(res)}`)
  }
})

test('guard downgrades grey areas and mixed commands to soft notes', () => {
  const noted = [
    ['sed -i \'s/a/b/\' a.js', '"sed"'],
    ['sed -ni \'1p\' a.js', '"sed"'],
    ['awk \'{print $1}\' a.txt', '"awk"'],
    ['wc -l a.js', '"wc"'],
    ['cat <<\'EOF\' > out.txt\nhi\nEOF', '"cat"'],
    ['node -e "console.log(fs.readFileSync(\'a.js\',\'utf8\'))"', '"node -e"'],
    ['python3 -c "print(open(\'a.txt\').read())"', '"python -c"'],
    ['npm run build && ls dist', '"ls"'],
    ['ls dist && npm run build', '"ls"'],
    ['ls -la && npm test', '"ls"'],
  ]
  for (const [command, expectedCmd] of noted) {
    const res = evaluateCommandGuard(command, { mode: 'block', toolName: 'win_bash' })
    assert.equal(res.action, 'note', `expected note for: ${command}, got ${JSON.stringify(res)}`)
    assert.ok(res.note.includes(expectedCmd), `expected ${expectedCmd} in note for: ${command}`)
  }
})

test('guard honors mode, allowPatterns, and session availableTools', () => {
  const noteMode = evaluateCommandGuard('grep foo a.js', { mode: 'note', toolName: 'win_bash' })
  assert.equal(noteMode.action, 'note')

  const offMode = evaluateCommandGuard('grep foo a.js', { mode: 'off', toolName: 'win_bash' })
  assert.equal(offMode.action, 'allow')

  const allowPat = evaluateCommandGuard('grep foo a.js', {
    mode: 'block',
    allowPatterns: [/^grep foo a\.js$/],
    toolName: 'win_bash',
  })
  assert.equal(allowPat.action, 'allow')

  // Session only has `read`, no `grep` -> grep must be allowed; cat still blocked.
  const onlyRead = new Set(['read'])
  assert.equal(
    evaluateCommandGuard('grep foo a.js', { mode: 'block', availableTools: onlyRead }).action,
    'allow',
  )
  assert.equal(
    evaluateCommandGuard('cat a.js', { mode: 'block', availableTools: onlyRead }).action,
    'block',
  )
})

test('win_bash blocks before spawn with POLICY_BLOCKED and allows note mode / script_path', async () => {
  let spawnCalls = 0
  const blocked = await executeWithoutWindows(
    () => {
      spawnCalls++
      return handleFor({ exitCode: 0, signal: null })
    },
    { command: 'grep -rn foo src/' },
  )
  assert.equal(spawnCalls, 0)
  assert.equal(blocked.status, 'failed')
  assert.equal(blocked.failure.code, 'POLICY_BLOCKED')
  assert.equal(blocked.failure.effectState, 'none')
  assert.equal(blocked.failure.retry, 'after-input-change')
  assert.match(renderResult(blocked), /^\[POLICY_BLOCKED; effects: none; retry: after-input-change\] "grep" is blocked in win_bash/)

  const noted = await executeWithoutWindows(
    () => handleFor({ exitCode: 0, signal: null }),
    { command: 'cd C:/ws && npm run build && ls dist' },
  )
  assert.equal(noted.status, 'completed')
  assert.match(noted.note, /redundant "cd C:\/ws".*avoid "ls" in win_bash/)

  const script = await executeWithoutWindows(
    () => handleFor({ exitCode: 0, signal: null }),
    { script_path: 'scripts/check.sh' },
  )
  assert.equal(script.status, 'completed')
  assert.equal(script.note, undefined)

  let scriptSpawnCalls = 0
  const blockedScript = await executeWithoutWindows(
    () => {
      scriptSpawnCalls++
      return handleFor({ exitCode: 0, signal: null })
    },
    { script_path: 'scripts/check.sh' },
    {},
    'grep -rn foo src/\n',
  )
  assert.equal(scriptSpawnCalls, 0)
  assert.equal(blockedScript.failure.code, 'POLICY_BLOCKED')
  assert.match(blockedScript.failure.message, /script: .*check\.sh/)
})

test('win_bash description and guidance follow the configured guard mode', () => {
  const makeTool = mode => createWinBashDefinition(
    stubContext('danger-full-access'),
    BASH,
    normalizeConfig({ winBash: { guard: { mode } } }).winBash,
  )
  assert.match(makeTool('block').description, /blocked before execution/)
  assert.match(makeTool('block').description, /blocked before execution unless allowed by guard\.allowPatterns/)
  assert.match(makeTool('block').description, /including inline scripts doing file I\/O/)
  assert.match(makeTool('block').description, /git commit -F - <<EOF/)
  assert.match(makeTool('block').description, /use .*apply_patch.* instead/)
  assert.match(makeTool('note').description, /reported with a reminder/)
  assert.doesNotMatch(makeTool('off').description, /blocked before execution|reported with a reminder/)
})

test('applyShellGuard blocks bash/pwsh commands and posts note-mode reminders', async () => {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    tools: { getAll: () => ['glob', 'grep', 'read', 'edit', 'write'].map(name => ({ name })) },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => listeners.set(event, listeners.get(event).filter(current => current !== handler))
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  applyShellGuard(ctx, { mode: 'block', allowPatterns: [] })

  const pre = listeners.get('tools/pre-execute')[0]
  const denied = await pre(
    { name: 'bash', callId: 'call-1', arguments: { command: 'grep foo a.js' }, agent: {} },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /blocked in bash/)

  assert.equal((await pre(
    { name: 'bash', callId: 'call-2', arguments: { command: 'npm test' }, agent: {} },
    async () => ({ kind: 'allow' }),
  )).kind, 'allow')

  const pwshExec = { name: 'pwsh', callId: 'call-3', arguments: { command: 'awk "{print}" a.txt' }, agent: {} }
  const noted = await pre(
    pwshExec,
    async () => ({ kind: 'allow' }),
  )
  assert.equal(noted.kind, 'allow')

  const post = listeners.get('tools/post-execute')[0]
  const decision = await post(
    pwshExec,
    { content: [{ type: 'text', text: 'ok' }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] }),
  )
  assert.equal(decision.content.at(-1).text, '[note: avoid "awk" in pwsh — use the read tool instead (issue parallel tool calls for multiple paths or patterns).]')

  for (const dispose of disposers) dispose()
  assert.equal(listeners.get('tools/pre-execute').length, 0)
  assert.equal(listeners.get('tools/post-execute').length, 0)
})

test('applyShellGuard uses definitions on alpha.2 and skips notes for value/error results', async () => {
  const listeners = new Map()
  const calls = []
  const disposers = []
  const ctx = {
    tools: {
      definitions(scope, toolSet) {
        calls.push({ scope, toolSet })
        return ['glob', 'grep', 'read', 'edit', 'write'].map(name => ({ name }))
      },
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => listeners.set(event, listeners.get(event).filter(current => current !== handler))
    },
    effect(factory) {
      const dispose = factory()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  applyShellGuard(ctx, { mode: 'block', allowPatterns: [] })
  const pre = listeners.get('tools/pre-execute')[0]
  const post = listeners.get('tools/post-execute')[0]
  const exec = { name: 'bash', callId: 'call-4', arguments: { command: 'awk "{print}" a.txt' }, agent: {}, toolSet: { marker: true } }

  assert.equal((await pre(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  assert.deepEqual(calls[0], { scope: exec.agent, toolSet: exec.toolSet })
  assert.equal((await post(exec, { isError: false }, async () => ({ kind: 'accept', value: { ok: true } }))).value.ok, true)

  const failed = await post(exec, { isError: true, content: [] }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'failed' }] }))
  assert.deepEqual(failed.content, [{ type: 'text', text: 'failed' }])
  for (const dispose of disposers) dispose()
})

test('applyShellGuard emits POSIX leadingCdNote, adapts dir param name, and skips workingDirectory on block', async () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })

  try {
    const setup = (bashSchema, sessionDir = '/ws') => {
      const listeners = new Map()
      const disposers = []
      let ensureCalls = 0
      const ctx = {
        tools: {
          definitions: () => [
            ...['glob', 'grep', 'read', 'edit', 'write'].map(name => ({ name })),
            { name: 'bash', ...(bashSchema === undefined ? {} : { parameters: bashSchema }) },
          ],
        },
        get(name) {
          if (name === 'workingDirectory') {
            return {
              async ensure() {
                ensureCalls++
                return sessionDir
              },
            }
          }
          return undefined
        },
        on(event, handler) {
          if (!listeners.has(event)) listeners.set(event, [])
          listeners.get(event).push(handler)
          return () => listeners.set(event, listeners.get(event).filter(current => current !== handler))
        },
        effect(factory) {
          const dispose = factory()
          if (typeof dispose === 'function') disposers.push(dispose)
        },
      }
      applyShellGuard(ctx, { mode: 'block', allowPatterns: [] })
      return {
        pre: listeners.get('tools/pre-execute')[0],
        post: listeners.get('tools/post-execute')[0],
        getEnsureCalls: () => ensureCalls,
        dispose: () => disposers.forEach(fn => fn()),
      }
    }

    const runNote = async (harness, args) => {
      const exec = { name: 'bash', callId: 'call-cd', arguments: args, agent: {} }
      const preDecision = await harness.pre(exec, async () => ({ kind: 'allow' }))
      assert.equal(preDecision.kind, 'allow')
      const postDecision = await harness.post(
        exec,
        { isError: false, content: [{ type: 'text', text: 'ok' }] },
        async () => ({ kind: 'accept', content: [{ type: 'text', text: 'ok' }] }),
      )
      return postDecision.content.at(-1)?.text ?? ''
    }

    // 1. Redundant leading cd in POSIX
    const withWorkdir = setup({ type: 'object', properties: { command: {}, workdir: {} } })
    assert.match(
      await runNote(withWorkdir, { command: 'cd /ws && npm test' }),
      /^\[note: redundant "cd \/ws" — bash already runs in \/ws;/,
    )

    // 2. POSIX case sensitivity + schema-aware dir param (workdir / cwd / none)
    assert.match(
      await runNote(withWorkdir, { command: 'cd /Ws && npm test' }),
      /^\[note: avoid leading "cd \/Ws" — bash starts in \/ws; pass workdir instead/,
    )

    // 3. Combined note: leading cd + ls downgrade in a genuine-action command
    const combinedNote = await runNote(withWorkdir, { command: 'cd /ws && npm run build && ls dist' })
    assert.match(combinedNote, /^\[note: redundant "cd \/ws".*avoid "ls" in bash/)

    // 4. Explicit arguments.workdir takes precedence over session dir without querying workingDirectory
    const beforeExplicit = withWorkdir.getEnsureCalls()
    const explicitNote = await runNote(withWorkdir, { command: 'cd /opt/app && npm test', workdir: '/opt/app' })
    assert.match(explicitNote, /^\[note: redundant "cd \/opt\/app" — bash already runs in \/opt\/app;/)
    assert.equal(withWorkdir.getEnsureCalls(), beforeExplicit)

    // 5. Blocked command denies immediately without calling workingDirectory.ensure
    const beforeBlock = withWorkdir.getEnsureCalls()
    const denied = await withWorkdir.pre(
      { name: 'bash', callId: 'call-block', arguments: { command: "cd /ws && find . -name '*.js'" }, agent: {} },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(denied.kind, 'deny')
    assert.equal(withWorkdir.getEnsureCalls(), beforeBlock)
    withWorkdir.dispose()

    const withCwd = setup({ type: 'object', properties: { command: {}, cwd: {} } })
    assert.match(
      await runNote(withCwd, { command: 'cd /other && npm test' }),
      /^\[note: avoid leading "cd \/other" — bash starts in \/ws; pass cwd instead/,
    )
    withCwd.dispose()

    const withoutDirParam = setup({ type: 'object', properties: { command: {} } })
    assert.equal(await runNote(withoutDirParam, { command: 'cd /other && npm test' }), 'ok')
    assert.match(
      await runNote(withoutDirParam, { command: 'cd /ws && npm test' }),
      /^\[note: redundant "cd \/ws" — bash already runs in \/ws;/,
    )
    withoutDirParam.dispose()
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
})

test('win_bash does not query the tool registry when the guard is off', async () => {
  let spawnCalls = 0
  const result = await executeWithoutWindows(
    () => {
      spawnCalls++
      return handleFor({ exitCode: 0, signal: null })
    },
    { command: 'grep -rn foo src/' },
    { guard: { mode: 'off' } },
  )
  assert.equal(result.status, 'completed')
  assert.equal(spawnCalls, 1)
})

test('win_bash preserves sandbox fail-closed, arg validation, path rules, WSL rejection, and terminal card', async () => {
  const restrictedTool = createWinBashDefinition(stubContext('workspace-write'), BASH, DEFAULT_WIN_BASH)
  const restricted = await restrictedTool.execute({ command: 'echo hi' }, { signal: SIGNAL, agent: {} })
  assert.equal(restricted.status, 'failed')
  assert.equal(restricted.failure.code, 'EXECUTOR_UNAVAILABLE')

  const fullTool = createWinBashDefinition(stubContext('danger-full-access'), BASH, DEFAULT_WIN_BASH)
  const bg = await fullTool.execute({ command: 'npm run dev', run_in_background: true }, { signal: SIGNAL, agent: {} })
  assert.equal(bg.failure.code, 'INVALID_ARGUMENT')
  assert.match(bg.failure.message, /foreground only/)

  assert.equal(resolveWorkdir('/d/repo', 'C:\\ws'), 'D:\\repo')
  assert.throws(() => resolveWorkdir('/tmp', 'C:\\ws'), /drive-less path/)
  assert.throws(() => resolveWorkdir('D:child', 'C:\\ws'), /drive-relative/)

  assert.equal(isWslBashLauncher('C:\\Windows\\System32\\bash.exe', { SystemRoot: 'C:\\Windows' }, 'win32'), true)
  assert.equal(isWslBashLauncher(BASH, { SystemRoot: 'C:\\Windows' }, 'win32'), false)

  assert.ok(wellKnownCandidates({ ProgramFiles: 'C:\\Program Files' }).length > 0)
  assert.deepEqual(pathCandidates({ PATH: '"D:\\Git\\cmd"' }), [
    'D:\\Git\\cmd\\bash.exe',
    'D:\\Git\\bin\\bash.exe',
    'D:\\Git\\usr\\bin\\bash.exe',
  ])

  const missingBash = resolveBash({ bashPath: 'C:\\missing\\bash.exe' }, {}, 'win32')
  assert.match(missingBash.error, /not an existing file/)

  assert.deepEqual(fullTool.presentCall({ command: 'git status', description: 'Check status', workdir: 'D:/repo' }), {
    card: 'terminal',
    title: 'git status',
    description: 'Check status',
    cwd: 'D:/repo',
  })
})

test('win_bash is inactive on non-win32 or when winBash.enabled is false', async () => {
  const mock = buildMockHarnessContext()
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  try {
    await apply(mock.ctx, { winBash: { enabled: true } })
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor)
  }
  assert.equal(mock.registrations.some(t => t.name === 'win_bash' || t.name === 'bash'), false)
  assert.ok(mock.infos.some(m => /Windows-only/.test(m)))

  const disabledMock = buildMockHarnessContext()
  await onFakeWindows(() => apply(disabledMock.ctx, { winBash: { enabled: false } }), true)
  assert.equal(disabledMock.registrations.some(t => t.name === 'win_bash' || t.name === 'bash'), false)
  assert.ok(disabledMock.infos.some(m => /disabled by configuration/.test(m)))
})

test('win_bash guidance and unavailable sections include retirement and TOOL_BASH order fallback', async () => {
  const guidanceMock = buildMockHarnessContext({ toolBashOrder: undefined })
  await onFakeWindows(() => apply(guidanceMock.ctx, { winBash: { bashPath: BASH } }), true)
  const guidanceSec = guidanceMock.sections.find(s => s.name === 'dsh-harness-kit:win-bash-guidance')
  assert.ok(guidanceSec)
  assert.equal(guidanceSec.order, 1000)
  assert.equal(typeof guidanceSec.text, 'function')
  const fgText = guidanceSec.text()
  assert.match(fgText, /primary shell on Windows/)
  assert.match(fgText, /foreground builds, tests, git operations, and bash scripts/)
  assert.doesNotMatch(fgText, /run_in_background/)
  assert.doesNotMatch(fgText, /Prefer `win_bash` over `pwsh`/)
  assert.match(fgText, /docker run -v \/host:\/container/)
  assert.doesNotMatch(fgText, /`docker -v`/)
  assert.match(guidanceSec.retirement, /dsh-harness-kit:win-bash-guidance/)

  // Dynamically mounting jobs updates guidance output to include background jobs.
  guidanceMock.mountJobs(createFakeJobRegistry())
  const bgText = guidanceSec.text()
  assert.match(bgText, /background jobs \(`run_in_background: true`\)/)

  // Disabling run_in_background keeps background guidance hidden even when jobs is present.
  const noBgMock = buildMockHarnessContext({ toolBashOrder: undefined, jobs: createFakeJobRegistry() })
  await onFakeWindows(() => apply(noBgMock.ctx, { winBash: { bashPath: BASH, enableRunInBackground: false } }), true)
  const noBgSec = noBgMock.sections.find(s => s.name === 'dsh-harness-kit:win-bash-guidance')
  assert.doesNotMatch(noBgSec.text(), /run_in_background/)
  assert.match(noBgSec.text(), /foreground builds/)

  const dualShellMock = buildMockHarnessContext({ toolBashOrder: undefined })
  await onFakeWindows(() => apply(dualShellMock.ctx, { winBash: { bashPath: BASH, disablePwsh: false } }), true)
  const dualGuidanceSec = dualShellMock.sections.find(s => s.name === 'dsh-harness-kit:win-bash-guidance')
  assert.equal(typeof dualGuidanceSec.text, 'function')
  assert.match(dualGuidanceSec.text(), /Prefer `win_bash` over `pwsh`/)
  assert.match(dualGuidanceSec.text(), /reserve `pwsh` for background jobs or PowerShell-specific tasks/)
  dualShellMock.mountJobs(createFakeJobRegistry())
  assert.match(dualGuidanceSec.text(), /and background jobs; reserve `pwsh` for PowerShell-specific tasks/)

  const unavailableMock = buildMockHarnessContext({ toolBashOrder: undefined })
  await onFakeWindows(() => apply(unavailableMock.ctx, { winBash: { bashPath: 'C:\\missing\\bash.exe' } }), false)
  const unavailableSec = unavailableMock.sections.find(s => s.name === 'dsh-harness-kit:win-bash-unavailable')
  assert.ok(unavailableSec)
  assert.equal(unavailableSec.order, 1000)
  assert.match(unavailableSec.text, /^### `win_bash` is unavailable on this host/)
  assert.match(unavailableSec.retirement, /dsh-harness-kit:win-bash-unavailable/)
})

function createFakeJobRegistry(options = {}) {
  let seq = 0
  const records = new Map()
  const removed = []
  const killed = []
  let startError

  return {
    records,
    removed,
    killed,
    setStartError(err) {
      startError = err
    },
    start(spec) {
      if (startError !== undefined) throw startError
      const id = `${spec.kind}-${String(++seq).padStart(4, '0')}`
      const hooks = spec.run({ id, append() {}, updateProgress() {} })
      const rec = {
        id,
        spec,
        hooks,
        status: 'running',
        exitCode: undefined,
        detail: undefined,
        cursor: 0,
      }
      hooks.done.then((outcome) => {
        rec.status = outcome.status
        rec.exitCode = outcome.exitCode
        rec.detail = outcome.detail
      })
      records.set(id, rec)
      return id
    },
    async wait(id, timeoutMs, _caller, signal) {
      const rec = records.get(id)
      if (!rec) throw new Error(`unknown job ${id}`)
      if (rec.status !== 'running' && rec.status !== 'stopping') {
        return { id, status: rec.status, exitCode: rec.exitCode, detail: rec.detail, output: { total: 0, earliest: 0 } }
      }
      if (signal?.aborted) throw new Error('aborted')
      await new Promise((resolve, reject) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(new Error('aborted'))
        }
        const timer = setTimeout(done, Math.min(timeoutMs, options.maxWaitMs ?? timeoutMs))
        timer.unref?.()
        signal?.addEventListener('abort', onAbort, { once: true })
        rec.hooks.done.then(done, done)
      })
      return { id, status: rec.status, exitCode: rec.exitCode, detail: rec.detail, output: { total: 0, earliest: 0 } }
    },
    read(id) {
      const rec = records.get(id)
      if (!rec) throw new Error(`unknown job ${id}`)
      const chunks = []
      for (const source of rec.spec.output ?? []) {
        const chunk = source.read(rec.cursor)
        if (chunk.text !== '') chunks.push({ at: rec.cursor, text: chunk.text, channel: source.channel })
      }
      const lossy = rec.spec.output?.some(source => source.read(rec.cursor).lossy) ?? false
      return {
        chunks,
        lossy,
        job: { id, status: rec.status, output: { total: 0, earliest: 0, spillPaths: [] } },
      }
    },
    kill(id, _caller, reason) {
      const rec = records.get(id)
      if (!rec) return 'already-finished'
      killed.push({ id, reason })
      rec.status = 'stopping'
      rec.hooks.cancel(reason)
      return 'requested'
    },
    remove(id) {
      removed.push(id)
      records.delete(id)
    },
  }
}

test('win_bash integrates with ctx.jobs for background runs, timeout promotion, and shellEnv', async () => {
  const realStat = fs.statSync
  fs.statSync = () => ({ isDirectory: () => true, isFile: () => true })
  try {
    const jobs = createFakeJobRegistry({ maxWaitMs: 30 })
    const spawned = []
    let releaseLongProcess
    const ctx = {
      subprocess: {
        spawn(spec) {
          spawned.push(spec)
          if (spec.argv.includes('long-task')) {
            return {
              done: new Promise((resolve) => {
                releaseLongProcess = () => resolve({ exitCode: 0, signal: null })
              }),
              collected: {
                stdout: { readFrom: offset => ({ text: offset === 0 ? 'booting...\n' : '', nextOffset: 11, lossy: false }) },
                stderr: { readFrom: offset => ({ text: '', nextOffset: offset, lossy: false }) },
              },
            }
          }
          return handleFor({ exitCode: 0, signal: null }, { stdout: 'fast\n', stderr: '' })
        },
      },
      tools: { getAll: () => ['glob', 'grep', 'read', 'edit', 'write'].map(name => ({ name })) },
      get(key) {
        if (key === 'sandboxPolicy') return { resolve: () => ({ mode: 'danger-full-access' }) }
        if (key === 'workingDirectory') return { ensure: async () => 'C:\\ws' }
        if (key === 'jobs') return jobs
        if (key === 'shellEnv') {
          return { collect: () => ({ DSH_SESSION_ID: 'sess-1', PYTHONUTF8: '0' }) }
        }
        return undefined
      },
    }

    const tool = createWinBashDefinition(ctx, BASH, normalizeConfig({}).winBash, 'win_bash')
    assert.ok(tool.parameters.properties.run_in_background)
    assert.match(tool.description, /run_in_background: true/)
    assert.match(tool.description, /move to a background job/)

    // 1. Guard blocks before jobs.start even with run_in_background: true
    const blocked = await tool.execute({ command: 'grep -rn foo src/', run_in_background: true }, { signal: SIGNAL, agent: { id: 'a1' } })
    assert.equal(blocked.failure.code, 'POLICY_BLOCKED')
    assert.equal(jobs.records.size, 0)

    // 2. Background run returns jobId, uses shellEnv + fixed PYTHONUTF8, and generic card
    const bg = await tool.execute(
      { command: 'long-task', description: 'Run server', run_in_background: true },
      { signal: SIGNAL, agent: { id: 'a1' }, callId: 'c1', rootCallId: 'c1' },
    )
    assert.equal(bg.kind, 'background')
    assert.equal(bg.status, 'running')
    assert.match(bg.jobId, /^bash-/)
    assert.equal(renderResult(bg), `started background job ${bg.jobId}`)
    assert.equal(tool.presentCall({ command: 'long-task', description: 'Run server', run_in_background: true }).card, 'generic')
    assert.equal(tool.output.presentationMeta({ run_in_background: true }, bg).job.jobId, bg.jobId)
    assert.equal(tool.presentResult({ run_in_background: true }, { value: bg, content: [{ type: 'text', text: renderResult(bg) }] }).card, 'generic')
    assert.equal(spawned[0].env.DSH_SESSION_ID, 'sess-1')
    assert.equal(spawned[0].env.PYTHONUTF8, '1')
    releaseLongProcess?.()

    // 3. Foreground timeout promotes to background without aborting subprocess
    const promoted = await tool.execute(
      { command: 'long-task', timeoutMs: 20 },
      { signal: SIGNAL, agent: { id: 'a1' } },
    )
    assert.equal(promoted.kind, 'promoted')
    assert.equal(promoted.status, 'running')
    assert.equal(promoted.output, 'booting...\n')
    assert.match(renderResult(promoted), /booting\.\.\.\n\[still running after 20ms; moved to background job bash-/)
    assert.equal(spawned.at(-1).signal.aborted, false)
    releaseLongProcess?.()

    // 4. Fast foreground command settles and cleans up transient job record
    const fast = await tool.execute({ command: 'npm test', timeoutMs: 500 }, { signal: SIGNAL, agent: { id: 'a1' } })
    assert.equal(fast.status, 'completed')
    assert.equal(fast.exitCode, 0)
    assert.equal(fast.stdout.text, 'fast\n')
    assert.ok(jobs.removed.length >= 1)

    // 5. JOB_LIMIT_REACHED refuses background launch and falls back cleanly on foreground
    const limitErr = Object.assign(new Error('background job limit reached'), { code: 'JOB_LIMIT_REACHED' })
    jobs.setStartError(limitErr)
    const bgRejected = await tool.execute({ command: 'npm test', run_in_background: true }, { signal: SIGNAL, agent: { id: 'a1' } })
    assert.equal(bgRejected.failure.code, 'EXECUTOR_UNAVAILABLE')
    const fgFallback = await tool.execute({ command: 'npm test', timeoutMs: 500 }, { signal: SIGNAL, agent: { id: 'a1' } })
    assert.equal(fgFallback.status, 'completed')
  } finally {
    fs.statSync = realStat
  }
})

test('apply disables tool-pwsh on Windows when Bash is available and mounts jobs dynamically', async () => {
  const updates = []
  const withBashMock = buildMockHarnessContext({
    entries: [
      { options: { id: 'harness-dev-context', disabled: false }, async update(patch) { updates.push({ id: 'harness-dev-context', patch }) } },
      { options: { id: 'tool-pwsh', disabled: false }, async update(patch) { updates.push({ id: 'tool-pwsh', patch }) } },
    ],
  })
  await onFakeWindows(() => apply(withBashMock.ctx, { winBash: { bashPath: BASH } }), true)

  assert.deepEqual(updates, [
    { id: 'harness-dev-context', patch: { disabled: true } },
    { id: 'tool-pwsh', patch: { disabled: true } },
  ])
  const standardWithPwsh = withBashMock.runConfigHook(withBashMock.FakeAgentPreset, {
    id: 'standard',
    plugins: [{ id: 'tool-pwsh' }, { id: 'persona' }],
  })
  assert.equal(standardWithPwsh.plugins.find(p => p.id === 'tool-pwsh').disabled, true)
  assert.equal(standardWithPwsh.plugins.find(p => p.id === 'persona').disabled, undefined)

  // Standard preset without tool-pwsh does not emit unknown-row warning
  withBashMock.runConfigHook(withBashMock.FakeAgentPreset, { id: 'standard', plugins: [{ id: 'persona' }] })
  assert.equal(withBashMock.warnings.some(w => /tool-pwsh/.test(w)), false)

  // Before jobs mounts, win_bash is foreground-only; after jobs mounts dynamically, schema upgrades
  const beforeMountWinBash = [...withBashMock.activeRegistrations].filter(t => t.name === 'win_bash')
  assert.equal(beforeMountWinBash.length, 1)
  assert.equal(beforeMountWinBash[0].parameters.properties.run_in_background, undefined)
  withBashMock.mountJobs(createFakeJobRegistry())
  const afterMountWinBash = [...withBashMock.activeRegistrations].filter(t => t.name === 'win_bash')
  assert.equal(afterMountWinBash.length, 1)
  assert.ok(afterMountWinBash[0].parameters.properties.run_in_background)

  // When Bash is unavailable on host, tool-pwsh remains active
  const missingUpdates = []
  const noBashMock = buildMockHarnessContext({
    entries: [{ options: { id: 'tool-pwsh', disabled: false }, async update(patch) { missingUpdates.push(patch) } }],
  })
  await onFakeWindows(() => apply(noBashMock.ctx, { winBash: { bashPath: 'C:\\missing\\bash.exe' } }), false)
  assert.equal(missingUpdates.length, 0)
  const keptPreset = noBashMock.runConfigHook(noBashMock.FakeAgentPreset, {
    id: 'standard',
    plugins: [{ id: 'tool-pwsh' }],
  })
  assert.equal(keptPreset.plugins[0].disabled, undefined)
})

test('teamDelegation gates on agentTeams.isEnabled and splits Lead vs Teammate prompts', async () => {
  const leadAgent = { id: 'lead-1', session: { header: { origin: 'user' } } }
  const workerAgent = { id: 'worker-1', session: { header: { origin: 'subagent' } } }

  // 1. agent === undefined, missing agentTeams, false, SubagentError(UNAUTHORIZED), unexpected error
  const noServiceMock = buildMockHarnessContext()
  await apply(noServiceMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  const noServiceSec = noServiceMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')
  assert.equal(noServiceSec.text({}), '')
  assert.equal(noServiceSec.text({ agent: leadAgent }), '')

  let enabledFlag = false
  let throwUnauthorized = false
  let throwUnexpected = false
  let namesMode = 'namesOf'
  let namesUnauthorized = false

  const dynamicMock = buildMockHarnessContext({
    agentTeams: {
      isEnabled(agent) {
        if (throwUnauthorized) {
          const err = new Error('unauthorized')
          err.name = 'SubagentError'
          err.code = 'UNAUTHORIZED'
          throw err
        }
        if (throwUnexpected) throw new Error('boom')
        return enabledFlag && agent !== undefined
      },
    },
    subagents: {
      namesOf(agent) {
        if (namesUnauthorized) {
          const err = new Error('unauthorized')
          err.name = 'SubagentError'
          err.code = 'UNAUTHORIZED'
          throw err
        }
        if (namesMode !== 'namesOf') return undefined
        return agent === leadAgent ? { self: 'lead', parent: undefined } : { self: 'worker', parent: 'lead' }
      },
    },
  })
  await apply(dynamicMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  const teamSec = dynamicMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')

  assert.equal(teamSec.text({ agent: leadAgent }), '')
  throwUnauthorized = true
  assert.equal(teamSec.text({ agent: leadAgent }), '')
  throwUnauthorized = false
  throwUnexpected = true
  assert.throws(() => teamSec.text({ agent: leadAgent }), /boom/)
  throwUnexpected = false

  // 2. Team enabled: Lead vs Teammate via namesOf
  enabledFlag = true
  assert.equal(teamSec.text({ agent: leadAgent }), DEFAULT_TEAM_DELEGATION_PROMPT)
  assert.equal(teamSec.text({ agent: workerAgent }), DEFAULT_TEAM_TEAMMATE_PROMPT)

  // 3. Unauthorized from subagents.namesOf fails closed to ''
  namesUnauthorized = true
  assert.equal(teamSec.text({ agent: workerAgent }), '')
  namesUnauthorized = false

  // 4. Fallback via rootOf when namesOf is absent
  const rootOfMock = buildMockHarnessContext({
    agentTeams: { isEnabled: () => true },
    subagents: { rootOf: () => leadAgent },
  })
  await apply(rootOfMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  const rootOfSec = rootOfMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')
  assert.equal(rootOfSec.text({ agent: leadAgent }), DEFAULT_TEAM_DELEGATION_PROMPT)
  assert.equal(rootOfSec.text({ agent: workerAgent }), DEFAULT_TEAM_TEAMMATE_PROMPT)

  // 5. Fallback via session.header.origin when subagents service is absent
  const originMock = buildMockHarnessContext({
    agentTeams: { isEnabled: () => true },
  })
  await apply(originMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  const originSec = originMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')
  assert.equal(originSec.text({ agent: leadAgent }), DEFAULT_TEAM_DELEGATION_PROMPT)
  assert.equal(originSec.text({ agent: workerAgent }), DEFAULT_TEAM_TEAMMATE_PROMPT)

  // 6. Custom string applies only to Lead when Team is enabled; Teammate & non-Team get ''
  let customTeamEnabled = true
  const customMock = buildMockHarnessContext({
    agentTeams: { isEnabled: () => customTeamEnabled },
    subagents: { namesOf: agent => (agent === leadAgent ? { self: 'lead', parent: undefined } : { self: 'worker', parent: 'lead' }) },
  })
  await apply(customMock.ctx, { teamDelegation: 'Custom Lead guidance.', winBash: { enabled: false } })
  const customSec = customMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation')
  assert.equal(customSec.text({ agent: leadAgent }), 'Custom Lead guidance.')
  assert.equal(customSec.text({ agent: workerAgent }), '')
  customTeamEnabled = false
  assert.equal(customSec.text({ agent: leadAgent }), '')

  // 7. teamDelegation: false registers no section
  const disabledMock = buildMockHarnessContext()
  await apply(disabledMock.ctx, { teamDelegation: false, winBash: { enabled: false } })
  assert.equal(disabledMock.sections.some(s => s.name === 'dsh-harness-kit:team-delegation'), false)

  // 8. Section order follows TEAM_POLICY + 10 with fallback to 610
  const missingOrderMock = buildMockHarnessContext({ teamPolicyOrder: undefined })
  await apply(missingOrderMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  assert.equal(missingOrderMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation').order, 610)

  const customOrderMock = buildMockHarnessContext({ teamPolicyOrder: 700 })
  await apply(customOrderMock.ctx, { teamDelegation: true, winBash: { enabled: false } })
  assert.equal(customOrderMock.sections.find(s => s.name === 'dsh-harness-kit:team-delegation').order, 710)
})

test('cordis.patch.yml matches package name and declares expected inject wiring', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const declared = patch.match(/^\s*name:\s*"?([^"\s]+)"?\s*$/m)
  assert.ok(declared)
  assert.equal(declared[1], pkg.name)
  assert.match(patch, /dshHarnessKitReady/)
  assert.match(patch, /webStartup/)
})
