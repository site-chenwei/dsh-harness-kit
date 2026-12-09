# Agent Note: 统一收敛默认提示词边界、子代理门控与上下文体检差分

Status: implemented

## Problem

对 `dsh-harness-kit` 全部默认额外提示词与关联钩子进行系统审查后，暴露出三类跨模块交互与一致性缺陷：

1. **Team/子代理与上下文体检规则冲突**：`dsh-harness-kit:context-hygiene` 以静态字符串注入且 `agent/turn-stopping` 未识别子代理角色，导致 Team 模式下按互斥 `write_scopes` 派工的 Teammate 也会被引导或拉回修改根 `AGENTS.md` / 项目 Skill；同时 `tools/post-execute` 编辑 `docFiles` 时直接输出全量错误而非基线差分，在存量超标仓库改一行路径就会暴露 `size-limit` 等历史欠债。
2. **提示词文本与工具运行态 / 输出脱节**：
   - `win-bash-guidance` 在 `enableRunInBackground: false` 或未挂载 `ctx.jobs` 时仍引导使用 `run_in_background: true`，且 `MSYS_NO_PATHCONV` 示例错误使用了无斜杠参数的 `docker -v`，`descriptionFor()` 也缺少 `patchShellToolSchemas` 哨兵跳过后漏掉的内联脚本限制与日志重定向/`git commit -F - <<EOF` 例外；
   - `CONTEXT_HYGIENE_SKILL_CONTENT` 残留中文与未列出的「按 6 条法则」「目标 6–12 KB」虚构下限、直接 `read` 目录、假定 `package.json` 存在，且要求汇报的 `lastUsed` 在 `formatAuditReport()` 中并未输出；`formatHealthNotice()` 对模型输出祈使句 `run /context-hygiene`（但该 Skill 设为 `modelInvocable: false`，模型无法自调）。
3. **默认系统提示词边界与配置正交性不足**：
   - `DEFAULT_EXTRA_SYSTEM_PROMPT` 第 5 条将验证与破坏性/对外操作红线挤在同一长句中，「只验变更目标」未涵盖直接受影响的调用方/检查，基线故障熔断缺少 `confirmed` 限定，第 2/3 条也存在漏写 `writing`、shell 允许面过窄及 `spill files` 缺少截断前提的问题；
   - `DEFAULT_CONTEXT_HYGIENE_PROMPT` 的 `documented in ...` 修饰存在歧义（易诱发在无文档仓库新建 `AGENTS.md`），且无法在保留 `steer` 体检钩子的同时单独关闭或覆写；`DEFAULT_TEAM_TEAMMATE_PROMPT` 仍沿用 `## Team Delegation` 标题。

## Decision

围绕「运行时真实能力对齐、子代理作用域隔离、存量基线差分防误扰与提示词正交收敛」落地如下改动：

- **拆分并补全默认系统提示词且开放 `contextHygiene.prompt`（[lib/config.js](../../../../lib/config.js)）**：
  - 将 `DEFAULT_EXTRA_SYSTEM_PROMPT` 拆为 6 条独立短句，分离破坏性/对外操作确认红线，补齐 `writing`、专用工具无法替代的合法 shell 动作、截断 spill file 前置条件、变更范围及直接受影响调用方/检查的定向验证，以及 `confirmed` 基线故障熔断；
  - 将 `DEFAULT_CONTEXT_HYGIENE_PROMPT` 收敛为仅针对既有 `AGENTS.md` 与项目 Skill 失效条目的精简更新，明确禁止新建文档或为常规局部修复改文档；新增 `contextHygiene.prompt`（`boolean | string`，默认 `true`），支持保留 `steer` 钩子的同时关闭或覆写该段；
  - `DEFAULT_TEAM_DELEGATION_PROMPT` 限定不重复 `active` 委派流，`DEFAULT_TEAM_TEAMMATE_PROMPT` 标题改为 `## Teammate Scope`。
- **导出共享子代理判断并隔离 `Context Hygiene`（[lib/overrides.js](../../../../lib/overrides.js)、[lib/context-guard.js](../../../../lib/context-guard.js)）**：
  - 将原内部 `isTeammateAgent` 重构并导出为 `isSubagentAgent(spCtx, agent)`（`agent === undefined` 返回 `false`，`SubagentError(UNAUTHORIZED)` fail-closed 返回 `null`）；
  - `dsh-harness-kit:context-hygiene` 仅在 `mode === 'steer' && prompt !== ''` 时注册，并将 `text` 改为按 `{ agent }` 求值，对已识别或 fail-closed 的子代理返回空串；`agent/turn-stopping` 入口跳过 `isSubagentAgent(ctx, agent) !== false` 的子代理，由根代理/Lead 统一维护上下文文档。
- **`win_bash` 引导与描述对齐运行态（[lib/win-bash.js](../../../../lib/win-bash.js)）**：
  - `dsh-harness-kit:win-bash-guidance` 的 `text` 改为实时检测 `enableRunInBackground !== false && ctx.get?.('jobs') !== undefined`，无后台能力时隐藏 `run_in_background: true` 并调整双 Shell 分工文案；示例修正为 `docker run -v /host:/container`，`descriptionFor()` 补齐内联脚本与重定向/commit heredoc 说明并保持 `patchShellToolSchemas` 防重哨兵不变。
- **统一 `/context-hygiene` 语言并闭环审计与差分提示（[lib/context-hygiene.js](../../../../lib/context-hygiene.js)、[lib/context-guard.js](../../../../lib/context-guard.js)）**：
  - `CONTEXT_HYGIENE_SKILL_CONTENT` 改为英文以与其余提示词及工具描述一致，移除「6 条法则」与 `6–12 KB` 下限，改用 `glob` + `read` 检查多种构建清单与 `.agents/skills/*/SKILL.md`，补入改前确认与改后复跑 `context_hygiene_audit` 闭环；
  - `formatAuditReport()` 输出 `lastUsed=${skill.lastUsedAt ?? 'never'}`，`context_hygiene_audit` 描述明确仅在审计或 `/context-hygiene` 时按需调用；
  - `diffContextHealth()` 新增 `newWarnings` / `preExistingWarnings` 差分，`tools/post-execute` 改用 `diffContextHealth(baseline, health)` 避免暴露存量债；`formatHealthNotice()` 将祈使句改为提示模型向用户提及 `/context-hygiene`（禁止自调），并在 `steer: true` 时附加仅修新增问题、不顺手重构存量欠债的边界提示。

## Alternatives considered

### 1. 在 `agent/turn-stopping` 中比对 `write_scopes` 后按需放行 Teammate

- **最强理由**：如果某个 Teammate 恰好被显式授权编辑 `AGENTS.md`，它也能在回合末收到 `steer` 兜底检查。
- **否定原因**：Teammate 本身就共享并修改同一仓库代码，仅凭文件增删很难在不耦合 `dsh-agent-team` 内部任务状态存储的前提下准确读取其动态 `write_scopes`；且子代理即使在自己范围内删改代码，修改根 `AGENTS.md` 也应由 Lead 在集成审查阶段统一协调。直接复用 `isSubagentAgent` 静默 Teammate 的 `## Context Hygiene` 与 `turn-stopping`（同时保留显式编辑 `docFiles` 时的 `tools/post-execute` 即时提示）边界更清晰、耦合更低。

### 2. 保留 `tools/post-execute` 上全量存量报错，依靠模型自行忽略历史超标

- **最强理由**：实现无需改动 `tools/post-execute`，也能趁编辑文档时提醒用户仓库早已超标。
- **否定原因**：存量超标仓库中模型按 `## Context Hygiene` 合法同步 1 行路径也会收到 `size-limit` 阻断感报错，极易诱发模型在未走 `/context-hygiene` 三桶分类与用户确认的情况下擅自裁剪旧规则。在捕获到会话基线时复用 `diffContextHealth()`，只在 `preExistingCount > 0` 时附带温和说明更安全。

### 3. 在 `applyWinBash` 中随 `ctx.inject(['jobs'])` 卸载重建 `win-bash-guidance` section

- **最强理由**：与 `ctx.tools.register` 的热插拔方式完全一致，不需要在 `text` 回调里查询服务。
- **否定原因**：`@deepseek-ai/dsh-system-prompt` 原生支持在 `systemPrompt.section` 中传入动态 `text: () => ...` 回调，在每次 `assemble()` 时求值一次 `ctx.get?.('jobs')` 比跨插件 `effect` 反复注销重注册 section 更简单、无竞态。

## Consequences

- **收益**：
  - 消除 Team 模式下子代理越界改动根上下文文档的风险，以及存量仓库改写文档时的虚假 `size-limit` 告警；
  - `win_bash` 提示段与 `run_in_background` 真实能力、MSYS 示例及工具描述彻底对齐；
  - `Execution Discipline`、`Context Hygiene`、`Team Delegation` 与 `/context-hygiene` 全部统一为英文且内部提示词与审计工具输出互相闭环，支持保留 `steer` 钩子的同时关闭或定制 `contextHygiene.prompt`。
- **代价与限制**：
  - `dsh-harness-kit:context-hygiene` 与 `dsh-harness-kit:win-bash-guidance` 的 `section.text` 由静态字符串改为动态函数，每次 `systemPrompt.assemble()` 增加一次极轻量的服务指针判断；
  - 新增 `contextHygiene.prompt` 配置项与 `diffContextHealth` 的 `newWarnings`/`preExistingWarnings` 返回字段（原有字段保持向后兼容）；
  - `tools/post-execute` 的基线过滤依赖同一 `(agent, cwd)` 上事先经过 `tools/pre-execute` 捕获基线；若测试或外部调用直接绕过 `pre-execute` 触发 `post-execute`，会回退展示全量检查结果。

## Verification

- `npm run check`：全仓 JS/MJS 语法检查通过。
- `npm test`：37/37 单元测试通过，覆盖 `contextHygiene.prompt` 配置校验与动态子代理门控、`diffContextHealth` 告警差分、`tools/post-execute` 基线差分、`agent/turn-stopping` 子代理跳过与 steer 话术、`formatAuditReport` `lastUsed` 渲染、`CONTEXT_HYGIENE_SKILL_CONTENT` 英文闭环、`win_bash` 动态 `jobs` 引导与示例修正，以及 `DEFAULT_EXTRA_SYSTEM_PROMPT` / `DEFAULT_TEAM_*` 更新。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）通过。

## Related notes

- [收敛内置提示词边界并清理 Shell Schema 误伤与重复](./2026-12-04-prompt-review-refinements.md)：延续并扩展其对 `Execution Discipline`、`Team Delegation` 与 `win_bash` 提示词的收敛规则。
- [收敛 contextHygiene 为默认 steer 模式并补齐系统提示词维护规则](../feature/2026-12-08-context-hygiene-steer-default-and-prompt-rule.md)：保留其 `steer | off` 二元模式，补充 `contextHygiene.prompt` 开关、子代理门控、英文 `/context-hygiene` 闭环及 `tools/post-execute` 基线差分。
- [为 win_bash 接入宿主 ctx.jobs 并在可用 Bash 就绪时停用 tool-pwsh](../feature/2026-12-04-win-bash-jobs-and-pwsh-replacement.md)：补齐 `win-bash-guidance` 随 `ctx.jobs` 与 `enableRunInBackground` 的动态同步。
