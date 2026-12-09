# Agent Note: 内置零常驻开销的用户斜杠命令 `/align`

Status: implemented

## Problem

面对需求模糊、高返工成本的任务时，模型在默认 `Execution Discipline`（清晰即直行）下容易带着隐含假设直接改代码；而把「动手前先复述目标、问题、约束、成功标准与不确定点」放进常驻系统提示词又会拖慢日常明确小任务，依赖模型按 `description` 自动匹配触发的普通 Skill 也容易在最模糊的场景漏触发且白占 `<available_skills>` 上下文。

## Decision

在 `dsh-harness-kit` 中内置默认开启、仅用户手动 `/align` 触发的运行时 Skill，并在插件层抽象共享注册入口：

- **新增默认 `/align` 命令与 `alignCommand` 配置（[lib/config.js](../../../../lib/config.js)、[index.js](../../../../index.js)）**：
  - 导出 `ALIGN_COMMAND_NAME = 'align'` 与 `DEFAULT_ALIGN_COMMAND_PROMPT`：允许先做只读代码/文档调研，严格禁止本轮编辑文件、执行变更命令或直接开工，要求用用户语言简洁覆盖五点（目标、底层根因、约束/假设/非目标、验收标准、1–3 个不确定或最可能理解偏的点）后停下等待确认，不留「无歧义就直接做」逃生条款。
  - 新增顶层配置 `alignCommand`（`boolean | string`，默认 `true`），接入 `Config['~standard']` 校验并在 `normalizeConfig()` 中按与 `extraSystemPrompt` 一致的规则归一化。
- **抽取共享 `registerRuntimeSkill` 并在 `applyOverrides` 注册（[lib/overrides.js](../../../../lib/overrides.js)、[lib/context-guard.js](../../../../lib/context-guard.js)）**：
  - 将原 `lib/context-guard.js` 内部 `registerRuntimeSkill` 上提并导出为 `registerRuntimeSkill(ctx, registration)`（继续使用 `ctx.inject(['skills'], ...)` 与 `skillCtx.effect` 自动挂载和卸载，无 `skills` 服务时不阻塞启动）。
  - 在 `applyOverrides` 释放 `dshHarnessKitReady` 之后，当 `settings.alignCommand !== ''` 时注册 `/align`（`source: 'runtime'`、`provider: 'dsh-harness-kit'`、`invocation: { modelInvocable: false, userInvocable: true }`），与 `contextHygiene` 开关完全解耦；`lib/context-guard.js` 改为复用同一 `registerRuntimeSkill` 注册 `/context-hygiene`。

## Alternatives considered

### 1. 将 `/align` 归属在 `contextHygiene` 下或放进 `DEFAULT_EXTRA_SYSTEM_PROMPT`

- **最强理由**：少一个顶层配置键，不需要新增 Skill 注册流程。
- **否定原因**：`/align` 服务于任意任务的需求对齐而非仓库文档保鲜，挂在 `contextHygiene` 下会让关闭 `contextHygiene` 的用户连带丢失 `/align`；放进常驻 `extraSystemPrompt` 则会污染简单明确任务的每轮上下文并造成无谓停顿。

### 2. 允许模型自动触发（`modelInvocable: true`）或在正文末尾附带「无歧义时直接执行」

- **最强理由**：用户不用手敲 `/align`，且信息充分时能省一次往返确认。
- **否定原因**：`modelInvocable: true` 既增加每轮 `<available_skills>` 常驻描述开销，又无法可靠识别何时需要对齐；而手动 `/align` 的核心价值就是强制刹车把隐藏假设摊在桌面上，保留「自行判定直接执行」后门会导致过度自信的模型跳过确认。

## Consequences

- **收益**：
  - 开箱即用提供 `/align`，平时对 `<available_skills>` 与系统提示词保持 0 常驻 token 开销，也不会计入 `auditSkills()` 僵尸候选；
  - 支持在 DSH 只读先查代码后再停下对齐，且可通过 `alignCommand: false` 或自定义字符串独立关闭或覆写；
  - 消除了 `/align` 与 `/context-hygiene` 在 `lib/overrides.js` / `lib/context-guard.js` 间的运行时 Skill 注册重复逻辑。
- **代价与限制**：
  - 新增顶层配置键 `alignCommand` 与公开导出 `ALIGN_COMMAND_NAME`、`DEFAULT_ALIGN_COMMAND_PROMPT`、`registerRuntimeSkill`；
  - `/align` 注册依赖宿主挂载 `@deepseek-ai/dsh-skill`（`ctx.skills.register`）与 `modelInvocable: false` 解析；若在 DSH 宿主外其他客户端使用仍需各端文本片段。

## Verification

- `npm run check`：全仓 JS/MJS 语法检查通过。
- `npm test`：38/38 单元测试通过，覆盖 `alignCommand` Schema 校验与归一化、默认 `/align` 注册与生命周期卸载、`alignCommand: false`/自定义字符串覆盖、独立于 `contextHygiene` 注册、`auditSkills()` 零常驻描述预算与非僵尸排除，以及全部已有回归用例。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）通过。

## Related notes

- [为 dsh-harness-kit 引入上下文保鲜门禁与 Skill 审计子系统（context-hygiene）](./2026-12-07-context-hygiene-and-skill-audit.md)：沿用其中确立的 `modelInvocable: false, userInvocable: true` 零常驻运行时 Skill 模式。
- [统一收敛默认提示词边界、子代理门控与上下文体检差分](../bug-fix/2026-12-09-prompt-and-context-hygiene-refinements.md)：共用本次同步调整后的默认 `Execution Discipline` 与 `lib/overrides.js` 接线结构。
