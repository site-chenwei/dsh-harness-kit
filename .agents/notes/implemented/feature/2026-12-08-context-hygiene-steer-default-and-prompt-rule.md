# Agent Note: 收敛 contextHygiene 为默认 steer 模式并补齐系统提示词维护规则

Status: implemented

## Problem

在 [2026-12-07-context-hygiene-and-skill-audit.md](./2026-12-07-context-hygiene-and-skill-audit.md) 落地后，实际排查暴露出两处与日常维护目标脱节的问题：

1. **纯静态 Hook 无法覆盖“改代码后不同步文档/Skill”的语义漂移**：`note` 模式下只有当模型主动编辑 `docFiles`（`AGENTS.md` / `README.md`）时才触发检查；`steer` 模式虽然能在回合末捕获因删改文件导致的新增死链/死路径，但仍无法识别“新增模块、变更架构边界、修改验证命令或改变项目内 Skill 工作流”这类语义过时，也未对 `.agents/skills/` 提示维护责任。
2. **`note` 模式与 `steer` 模式并存造成冗余配置面**：`steer` 本身已包含 `note` 的 `tools/post-execute` 即时提醒，并通过 `(agent, cwd)` 会话基线差分与单轮最多 1 次 `agent.steer()` 避免被存量历史欠债反复打断，保留独立 `note` 模式作为默认档位反而让新装会话丢失删改文件时的死链兜底。

## Decision

围绕“精简提示词引导语义维护 + 静态 Hook 兜底防死链防膨胀”的组合，更新以下三处实现与文档：

1. **将窄触发维护规则拆为受 `contextHygiene.mode` 门控的独立系统提示段（[config.js](../../../../lib/config.js)、[overrides.js](../../../../lib/overrides.js)）**：
   - 保持 `DEFAULT_EXTRA_SYSTEM_PROMPT`（`## Execution Discipline`）为既有 5 条短句不变，另导出 `DEFAULT_CONTEXT_HYGIENE_PROMPT`（`## Context Hygiene`），限定仅当代码改动影响仓库布局、架构不变量、验证命令或 `AGENTS.md` / 项目 Skill 已记录的工作流时，精简更新受影响条目；常规局部修复不得顺手修改文档或 Skill。
   - 在 `overrides.js` 中将该段注册为独立的 `dsh-harness-kit:context-hygiene` section（`order: 210`），仅当 `settings.contextHygiene.mode === 'steer'` 时注入（与 `extraSystemPrompt` 解耦，`mode: 'off'` 时完全不注入）。
2. **移除 `contextHygiene` 的 `note` 模式并将 `steer` 设为唯一开启默认（[config.js](../../../../lib/config.js)、[context-guard.js](../../../../lib/context-guard.js)、[README.md](../../../../README.md)）**：
   - `CONTEXT_HYGIENE_MODES` 收窄为 `['steer', 'off']`，`normalizeConfig` 默认 `contextHygiene.mode` 为 `'steer'`；Schema 校验直接拒绝 `'note'`，不保留旧配置值兼容回退（Shell 守卫 `GUARD_MODES` 的 `'note'` 保持不变）。
   - `applyContextGuard` 将 `tools/post-execute` 即时提醒条件收口为 `settings.mode === 'steer'`，在 `steer` 模式下同时保持 `tools/post-execute` 即时 `additionalContexts` 提示与 `agent/turn-stopping` 基线差分单轮拉回；`mode: 'off'` 关闭全部体检 Hook。
3. **默认开启 `skillTelemetry` 与 `exposeAuditTool`（[config.js](../../../../lib/config.js)、[context-hygiene.js](../../../../lib/context-hygiene.js)、[README.md](../../../../README.md)）**：
   - `normalizeConfig` 中 `contextHygiene.skillTelemetry` 与 `contextHygiene.exposeAuditTool` 默认值均由 `false` 改为 `true`，开箱即在本地收集去路径明文的 Skill 命中台账，并注册只读 `context_hygiene_audit` 诊断工具（两项仍可通过显式设为 `false` 关闭）。

## Alternatives considered

### 1. 保持 0 常驻提示词，改由 Hook 扩展扫描 `.agents/skills/*/SKILL.md` 并提示语义自查

- **最强理由**：完全不增加常驻系统提示词 token 开销，对没有文档或无需改文档的简单会话保持零常驻负担。
- **否定原因**：静态检查无法判断新增模块、参数语义变化或工作流调整是否让既有文档或 Skill 过时；而转向在 `tools/pre-execute` / `agent/turn-stopping` 注入泛化“请自查文档”的提示不仅更容易在普通改码轮次造成干扰，实现与边界控制也不如 1 条限定触发条件的系统提示词短句直接清晰。

### 2. 保留 `note` 作为默认档位或隐式兼容别名（将 `note` 自动映射为 `steer`）

- **最强理由**：升级 `cordis.patch.yml` 中已显式写明 `contextHygiene.mode: note` 的既有配置时不报校验错误。
- **否定原因**：`steer` 已通过首次基线快照与单轮上限抑制历史债务骚扰，是 `note` 的严格超集；且包含 `contextHygiene` 的 `0.3.0` 版本刚发布，在配置校验阶段直接暴露 `steer | off` 二元模型比维护无效兼容别名更干净、无歧义。

## Consequences

- **收益**：
  - 闭环覆盖语义维护（`## Context Hygiene` 提示段覆盖 `AGENTS.md` 与项目 Skill）与结构护栏（`steer` 模式在回合末拦截新增死链与体积膨胀），且提示段随 `contextHygiene.mode` 开关同步启停、不与 `extraSystemPrompt` 强绑定；
  - `contextHygiene.mode` 收敛为 `steer` / `off` 两态且开箱即用默认开启 `steer`，降低理解与配置复杂度；
  - Skill 命中台账与只读审计工具开箱即用，无需额外修改 profile 配置即可积累命中率并随时自检僵尸 Skill。
- **代价与限制**：
  - `contextHygiene.mode === 'steer'` 时新增独立 `## Context Hygiene` 提示段（约 35 tokens 的常驻开销）；设为 `contextHygiene.mode: 'off'` 时该提示段完全不注入（且不受 `extraSystemPrompt` 开关影响）；
  - 默认启用 `exposeAuditTool: true` 会让 `context_hygiene_audit` 工具 schema 常驻会话工具列表并消耗少量常驻 token，默认启用 `skillTelemetry: true` 会在命中 Skill 时被动写入 `~/.dsh/context-hygiene-stats.json`（均可通过显式设为 `false` 关闭）；
  - 属于对 `contextHygiene.mode: 'note'` 的破坏性配置收窄：若已有 profile 显式配置了 `mode: note`，需改为 `steer`、移除该行或改为 `off`；
  - 默认启用 `steer` 后，包含 `bash`/`pwsh`/`win_bash` 等变更白名单工具调用的轮次在回合末会执行一次 `git status --porcelain` 快速剪枝检查（仅在工作区存在新增/删除/重命名或文档/脚本变更时继续扫描文档）。

## Verification

- `npm run check`：全仓 JS/MJS 语法检查通过。
- `node --test test/context-hygiene.test.mjs test/plugin.test.mjs`：37/37 用例通过（覆盖 `DEFAULT_CONTEXT_HYGIENE_PROMPT` 独立 section 与 `contextHygiene.mode` 门控、`DEFAULT_EXTRA_SYSTEM_PROMPT` 维持 5 条、`CONTEXT_HYGIENE_MODES` 收窄为 `['steer', 'off']`、`note` 校验拒绝、默认 `steer` + `skillTelemetry: true` + `exposeAuditTool: true` 接线与 `off` 全不注入/不注册）。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）通过。

## Related notes

- [为 dsh-harness-kit 引入上下文保鲜门禁与 Skill 审计子系统（context-hygiene）](./2026-12-07-context-hygiene-and-skill-audit.md)：本笔记部分取代其中默认 `mode: 'note'`、保留 `note` 模式及 `0` 常驻提示词规则的设定。
- [收敛内置提示词边界并清理 Shell Schema 误伤与重复](../bug-fix/2026-12-04-prompt-review-refinements.md)：保持其确立的 `Execution Discipline` 正交结构，将上下文维护规则拆入独立 `dsh-harness-kit:context-hygiene` section。
- [统一收敛默认提示词边界、子代理门控与上下文体检差分](../bug-fix/2026-12-09-prompt-and-context-hygiene-refinements.md)：新增 `contextHygiene.prompt` 配置与子代理/Teammate 门控，并将 `tools/post-execute` 接入基线差分、统一 `/context-hygiene` 为英文闭环。
