# Agent Note: Team Delegation 改为运行时门控并区分 Lead 与 Teammate

Status: implemented

## Problem

上一版 [2026-12-02-team-delegation-prompt.md](./2026-12-02-team-delegation-prompt.md) 采用静态字符串注册 `dsh-harness-kit:team-delegation` section（`order: 210`），在实际结合 DSH 宿主源码（`0.2.3-alpha.2`）审计后暴露出三类问题：

1. **普通会话与子代理继续白付 token**：静态注册下，只要 profile 开启 `teamDelegation: true`，未启用 Team 模式的单干会话也会每轮注入该段；且原笔记误判 `agentTeams.isEnabled()` 需要从 `session` 反查 `agent`——实际上 `dsh-agent-loop` 通过 `assembleContextFor(agent, signal)` 在每次 `systemPrompt.assemble()` 时直接传入 `{ agent, session, scope, signal }`，宿主 `dsh-tool-agent-team` 的 `team:policy` 正是以 `text: ({ agent }) => enabled(agent) ? TEAM_POLICY : ''` 动态求值。
2. **未区分 Lead 与 Teammate 且 section 顺序倒置**：全局同一份文本把 90% 的 Lead 编排规则下发给所有 teammate，同时 `order: 210` 排在宿主 `TEAM_POLICY (600)` 之前，导致模型在宿主声明任务板规则前先读到 `team_task_create`/`team_task_update`。
3. **提示词与宿主 `team:policy`、`tool:subagent` 存在冲突与冗余**：
   - `use wait_agent only when blocked` 直接违背 `tool:subagent`（仅剩等待时应结束本轮）与 `team:policy`（任务板变更不会结束 `wait_agent` 或唤醒 idle agent）；
   - 「同消息起全部命名 `subagent`，再 `reassign`」存在与自主 `claim` 的 CAS 竞态，且 `dsh-agent-team` 禁止 `reassign` 被 `blocked_by` 阻塞的任务（`TEAM_TASK_BLOCKED`）；
   - 「Team 模式可用时」与「otherwise delegate through `subagent`/`subagent_fork`」条件矛盾，且多处复读宿主已注入的机制说明、缺少并发配额约束。

## Decision

保留 `teamDelegation` 顶层配置面与独立 section（[2026-12-02-team-delegation-prompt.md](./2026-12-02-team-delegation-prompt.md) 中的配置键、独立 section 与默认关闭行为继续有效，静态注入、order `210` 与旧模板正文由本 Note 取代）：

- **运行时动态门控**：[lib/overrides.js](../../../../lib/overrides.js) 通过 `text: ({ agent } = {}) => ...` 在 `assemble()` 时按需从 `spCtx.get?.('agentTeams')` 读取 `isEnabled(agent)`；当 `agent === undefined`、`agentTeams` 未挂载、`isEnabled(agent)` 返回非 `true` 或抛出 `SubagentError`（`code === 'UNAUTHORIZED'`）时返回空串，确保非 Team 会话 0 token 开销（其他异常照常向上抛出）。
- **Lead / Teammate 角色分流**：在确认 Team 已启用后，优先通过 `spCtx.get?.('subagents')?.namesOf(agent)?.parent !== undefined` 区分角色（依次回退到 `rootOf(agent) !== agent` 与 `agent?.session?.header?.origin === 'subagent'`；若 `namesOf`/`rootOf` 抛出 `SubagentError(UNAUTHORIZED)` 则 fail-closed 返回空串）。
  - [lib/config.js](../../../../lib/config.js) 新增 `DEFAULT_TEAM_TEAMMATE_PROMPT`（并经 [index.js](../../../../index.js) 导出），`teamDelegation: true` 时 Lead 使用精简去冲突后的 `DEFAULT_TEAM_DELEGATION_PROMPT`（强调仅在 `>= 2` 独立工作流时拆分、受并发配额约束仅对 ready 任务派发、禁用 `wait_agent` 轮询），Teammate 仅收到一句专注边界（先认领后完成、不擅自套娃）。
  - 用户传入自定义字符串时仅覆盖 Lead 提示词，`teamTeammatePrompt` 保持空串，避免把面向 Lead 的自定义文案泄漏给 Teammate。
- **Section 顺序对齐**：将 `TEAM_DELEGATION_ORDER` 调整为 `610`，注册时优先取 `spCtx.systemPrompt.getSectionOrder?.('TEAM_POLICY') + 10`（不可用时回退 `610`），紧随宿主 `team:policy` 之后生效。

## Alternatives considered

### 继续使用静态全局注入，靠用户按 profile 手动切换

改动最小，但无法在同一 profile 内区分普通会话与 Team 会话，也无法隔离 Lead 与 Teammate 视角，违背按需付费初衷，因此否定。

### 在插件顶层或子级 `ctx.inject` 中硬声明 `agentTeams` 与 `subagents`

可省去运行时空值保护，但会把插件生命周期强绑定到 `agent-team` 与 `subagent` 插件的安装和启动顺序，在精简 profile 中会阻塞整个 `dsh-harness-kit`（包括 `extraSystemPrompt` 与 Shell 守卫）。改为通过 `spCtx.get?.(...)` 在求值期弱读取，兼顾零耦合与动态门控。

### 自定义字符串同时下发给 Teammate 或保留英文默认 Teammate 模板

若自定义字符串是 Lead 视角，下发给 Teammate 会造成角色混乱；若混用内置英文 Teammate 文本与用户的中文/自定义提示词也不一致，因此自定义字符串模式下 Teammate 固定返回空串。

## Consequences

- **收益**：profile 中常开 `teamDelegation: true` 时，非 Team 会话与未挂载 `agentTeams` 的环境保持 0 token 开销；Lead 与 Teammate 各得其所且不再与宿主 `team:policy`/`tool:subagent` 规则打架；section 在 `TEAM_POLICY` 之后顺序自然衔接。
- **代价与限制**：每次 `systemPrompt.assemble()` 会触发一次极轻量的 `agentTeams.isEnabled(agent)` 与 `subagents.namesOf(agent)` 查询；插件升级后依赖 `dsh-agent-team` 与 `dsh-subagent` 维持现有方法签名与 `SubagentError(UNAUTHORIZED)` 语义（已设回退链）；自定义字符串目前仅面向 Lead，不支持同时传入独立的 Teammate 自定义文本。
- **后续微调**：Lead 的 `write_scopes` 改文件限定与 Teammate 共享任务 ID/阻塞上报出口见 [2026-12-04-prompt-review-refinements.md](../bug-fix/2026-12-04-prompt-review-refinements.md)。

## Verification

- `npm run check` 通过。
- `npm test` 通过，新增并覆盖 `agent === undefined`、缺失 `agentTeams`、`isEnabled` 开关与异常分支、`namesOf`/`rootOf`/`origin` 三级角色识别、自定义字符串分流、`TEAM_POLICY` 顺序跟随与回退等场景。
- 使用 `write-notes-like-deepseek` 校验脚本确认目录树、格式与归档检查全部通过。
