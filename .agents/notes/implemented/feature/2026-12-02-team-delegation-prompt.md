# Agent Note: 内置可开关的 Team Delegation 提示词

Status: implemented

## Problem

Team Delegation 规则此前以 `personaSuffix` 的形式跟随所有会话注入，原文包含决策门槛、共享任务拆分、Lead/teammate 边界与等待纪律五段。它只对启用 Team 模式的协作会话有意义，却让普通单干会话也承担固定提示词成本；要调整或关闭只能改预设，插件层没有独立开关，也没有随插件卸载自动失效的 retirement notice。

## Decision

在 `dsh-harness-kit` 中增加独立的内置提示词预设 `teamDelegation`：

- [lib/config.js](../../../../lib/config.js) 新增 `DEFAULT_TEAM_DELEGATION_PROMPT`，把原文收敛为一段引导加四条要点，保留「≥2 个独立工作流才拆分」「共享任务记录交付物、写入范围与依赖」「Lead 负责规划/集成/最终 diff 审查/验证」「小任务保持单干」「同一消息启动独立委派、阻塞才 `wait_agent`」这些可执行约束。
- `teamDelegation` 是顶层 `boolean | string` 配置，默认 `false`（规范化为空串）；`true` 使用内置模板，字符串覆盖，`false` 或空白串关闭。它与 `extraSystemPrompt` 相互独立，避免把 Team 规则塞进所有会话都默认开启的 Execution Discipline。
- [lib/overrides.js](../../../../lib/overrides.js) 在 `systemPrompt` 就绪后注册 `dsh-harness-kit:team-delegation` section，`order: 210`，排在 `dsh-harness-kit:extra-system-prompt`（200）之后；`interpolate: false`，并提供 section 专属 retirement notice，插件卸载或 section 销毁时明确撤回。
- [index.js](../../../../index.js) 导出 `DEFAULT_TEAM_DELEGATION_PROMPT`，便于使用方直接复用或测试。

## Alternatives considered

### 继续让用户维护 `personaSuffix`

不增加插件配置面，但所有会话继续承担成本，且无法在插件层单独关闭或替换；用户必须编辑 preset，难以随插件升级同步模板修订。因此不采用。

### 并入 `DEFAULT_EXTRA_SYSTEM_PROMPT`

少一个配置键，但会把 Team 协作规则和所有会话都需要的执行纪律绑定，无法独立开关，非 Team 会话仍要付固定 token；因此保留为两个独立 section。

### 注册为独立 Agent preset

可以让用户按会话切换，但需要复制完整 `standard` 预设矩阵，且为单个提示段引入第二套 preset 选择面，维护和升级成本高于收益；因此选择配置层的 `teamDelegation` 开关。

### 运行时检测 Team 模式后自动注入

`systemPrompt.section` 的 `text` 虽可按 `AssembleContext` 求值，但 `agentTeams.isEnabled()` 接收的是 `Agent` 而非 `session`，从 session 反查 agent 会耦合内部服务；而且插件不应假设 `agent-team` 一定已挂载。静态配置开关行为可预测，失败面更小。

## Consequences

- **收益**：默认关闭，普通会话不付 Team 提示词成本；启用后获得与插件生命周期一致的 section 注册、retirement 与 HMR 重建；自定义字符串可覆盖内置模板。
- **代价与限制**：提示词一旦启用仍是每请求固定成本；插件不能按 Team 模式自动切换，需要用户在 profile 中配置；若 `personaSuffix` 仍保留原文，启用本项会造成两套 Team 规则重复注入。
- **后续演进**：本文中的静态全局注入方式、`order: 210` 及初版模板正文已被 [2026-12-02-team-delegation-runtime-gating.md](./2026-12-02-team-delegation-runtime-gating.md) 取代；`teamDelegation` 配置键、默认关闭策略与独立 section 结构继续保留。

## Verification

- `npm run check` 通过（覆盖 `index.js`、`lib/config.js`、`lib/overrides.js` 与测试文件的 `node --check`）。
- `npm test` 通过 22/22，覆盖 `teamDelegation` 的 Schema 类型校验、默认关闭、`true`/字符串归一化、section 名称/顺序/文本，以及原有 prompt/win_bash/guard 回归。
- 使用 `write-notes-like-deepseek` 的目录树、格式与归档校验脚本验证本 Note。
