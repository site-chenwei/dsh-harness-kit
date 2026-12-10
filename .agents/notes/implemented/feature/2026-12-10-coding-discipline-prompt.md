# Agent Note: 在默认 extraSystemPrompt 中新增 Coding Discipline 编码底线

Status: implemented

## Problem

当前 `dsh-harness-kit` 的内置 `DEFAULT_EXTRA_SYSTEM_PROMPT`（见 [lib/config.js](../../../../lib/config.js)）仅约束工具路由、检索收敛、澄清确认与定向验证（`## Execution Discipline` 6 条），未覆盖改码阶段常见的高频工程缺陷：

1. **无全局个人规则的干净 DSH 环境缺少编码护栏**：在未挂载个人 `AGENTS.md` 或 `karpathy-guidelines` 的环境中，模型改码仍容易顺手扩改相邻代码、添加没有契约依据的防御性判空/降级/兼容垫片、捕获异常后吞错返回空值，或为单次调用提前造透传包装。
2. **已配个人全局 `AGENTS.md` 的环境存在中英双份叠灌**：原本工具与验证纪律已由 `DEFAULT_EXTRA_SYSTEM_PROMPT` 承接，但编码底线仍全部留在全局 `AGENTS.md` 中，无法统一收口为可随插件开关的通用底座规则。
3. **子代理/Teammate 需要轻量一致的改码约束**：`dsh-harness-kit:context-hygiene` 必须跳过子代理以免越界修改仓库文档，而改码质量底线需要同步覆盖根代理与执行代码的子代理。

## Decision

在 `DEFAULT_EXTRA_SYSTEM_PROMPT` 末尾追加独立子节 `## Coding Discipline (when editing code)`（共 4 条短句，见 [lib/config.js](../../../../lib/config.js)、[README.md](../../../../README.md) 与 [test/plugin.test.mjs](../../../../test/plugin.test.mjs)），不新增顶层配置键、也不修改 `Config['~standard']` 或 `lib/overrides.js` 接线：

- **Minimal diffs**：只改任务所需行，对齐周边风格与注释密度，严禁手改自动生成物，仅在存在隐式不变量或反直觉 `why` 时写注释。
- **Validate at boundaries, trust internals**：外部不可信输入仅在入口校验一次；按契约正常处理可空与多状态分支，跳过无依据的猜测性判空、降级、重试与旧格式垫片。
- **Never swallow errors**：`try/catch` 仅用于就地恢复、转换为约定错误或释放资源/恢复状态，其余向上传播。
- **Restrained abstraction**：仅在 ≥2 个调用点、封装复杂独立操作或框架要求时抽取 helper；避免透传包装、单实现接口，以及顺手改动无关存量防御代码。

同时保持个人强偏好（`karpathy-guidelines` 引用、可用性/稳定性优先级排序、个人文风细则）与提交/汇报流程留在外部个人配置或独立手动 Skill，不硬编码进插件底座。

## Alternatives considered

### 1. 拆为独立顶层配置键 `codingDiscipline` 与独立 `systemPrompt.section`

- **最强理由**：用户可在保留 `Execution Discipline` 的同时单独关闭或覆盖编码规则，配置正交性更高。
- **否定原因**：`lib/config.js` 已存在 10 个顶层配置键；为 4 条短句额外引入配置校验字段、归一化逻辑与单独的 section 装配会增加配置面与文档心智负担。并入 `DEFAULT_EXTRA_SYSTEM_PROMPT` 后，有特殊团队规范的仓库仍可通过 `extraSystemPrompt: false` 或字符串覆写替换整段。

### 2. 引入类似 `pstack` `/unslop` 的全面文风禁令与强删注释规则

- **最强理由**：能同时压制模型输出中的长破折号、模板化排版与冗余注释，更接近完整防 slop 体系。
- **否定原因**：`/unslop` 与 `comment-sicko` 依赖「改完后切视角审 `git diff`」的手动触发场景；将其作为每轮常驻系统提示词既增加所有非改码回合的 token 成本，又容易在日常编辑时误伤公共 API JSDoc 与团队既有风格。

### 3. 全部留在个人全局 `AGENTS.md`，插件源码不做改动

- **最强理由**：`dsh-harness-kit` 代码零改动、零常驻 token 增量。
- **否定原因**：无法在未挂载个人 `AGENTS.md` 的干净 DSH 会话或团队共享配置中开箱提供基本的改码护栏；将跨语言、低误伤的 4 条纯工程底线沉淀到插件底座后，使用本插件的 DSH 环境即可同步精简全局 `AGENTS.md` 第 2 节，消除重复维护。

## Consequences

- **收益**：
  - `DEFAULT_EXTRA_SYSTEM_PROMPT` 补齐「调工具 + 改代码 + 做验证」完整闭环，并天然覆盖子代理与 Teammate；
  - 装有本插件的 DSH 环境可将个人全局 `AGENTS.md` 的编码底线收口至插件，避免中英双份叠灌；
  - 保留 `extraSystemPrompt: false` / 自定义字符串与 `applyOverrides` 既有拓扑不变，零破坏性变更。
- **代价与限制**：
  - 默认 `extraSystemPrompt` 增加 1 个小节标题与 4 条短句（约 115 词）的常驻系统提示词 token 开销；
  - 已把 `extraSystemPrompt` 设为自定义字符串的存量配置不会自动继承该子节，需要手动同步或改回 `true`；
  - 仅依赖提示词约束，不引入运行时 AST/diff 拦截（如手改生成物与吞错仍需靠代码审查与单测兜底）。

## Verification

- `npm run check`：全仓 `node --check` 覆盖 `index.js`、`lib/*.js`、`test/*.mjs` 通过。
- `node --test test/plugin.test.mjs`：27/27 测试通过，覆盖 `DEFAULT_EXTRA_SYSTEM_PROMPT` 10 条短句总数与 `## Coding Discipline (when editing code)` 4 条正文匹配，以及既有配置与守卫回归用例。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts` 12 篇链接校验、`verify-agent-note-format.ts` 12 篇格式校验、`verify-archived-agent-notes.ts`）全部通过。

## Related notes

- [收敛内置提示词边界并清理 Shell Schema 误伤与重复](../bug-fix/2026-12-04-prompt-review-refinements.md)：确立 `DEFAULT_EXTRA_SYSTEM_PROMPT` 的默认纪律边界与去重准则。
- [统一收敛默认提示词边界、子代理门控与上下文体检差分](../bug-fix/2026-12-09-prompt-and-context-hygiene-refinements.md)：本次扩展前的上一轮默认提示词 6 条短句收敛基线。
