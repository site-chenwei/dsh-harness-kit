# Agent Note: 默认提示词审查修订：补全文档范围并统一文件工具规则

Status: implemented

## Problem

对 `dsh-harness-kit` 0.8.1 的默认提示词逐条审查后发现：

1. `DEFAULT_CONTEXT_HYGIENE_PROMPT` 只写 `AGENTS.md` 与 project skills，漏了 `contextHygiene.docFiles` 默认包含的 `README.md` 以及用户配置的其它文档；提示词与默认配置的范围不一致。
2. 同一句的 `never create new docs or edit them for routine local fixes` 指代不明，且把文档编辑限制在 `routine local fixes` 上，反而放过非 routine 的无关文档改动。
3. 文件工具规则在 `DEFAULT_EXTRA_SYSTEM_PROMPT`、`patchShellToolSchemas` 的 suffix 和 `win-bash` description 三处各自维护，措辞已漂移（`git` 与 `git operations`、`package/process management` 与 `package managers`、例外句只在部分位置出现）；`DEDICATED_FILE_TOOLS` 还漏了能写文件的 `apply_patch`。
4. block guard 提示写死 `blocked before execution.`，但 `guard.allowPatterns` 放行的命令不会 block，提示与真实行为自相矛盾。
5. `DEFAULT_EXTRA_SYSTEM_PROMPT` 还有几处措辞 nit：`Independent tool calls go out together in one turn`、`Narrow searches with path/include`、`comment only non-obvious invariants or why`、`extract helpers only for ≥2 call sites, clarifying ...`。

## Decision

- 在 [lib/config.js](../../../../lib/config.js) 新增并导出 `DEDICATED_FILE_TOOL_RULE` 作为唯一的文件工具规则句（含 `git operations, package/process management` 的列举和 log redirection 例外）；`DEFAULT_EXTRA_SYSTEM_PROMPT` 用 `- ${DEDICATED_FILE_TOOL_RULE}` 引用，`lib/overrides.js` 的 suffix 与 `lib/win-bash.js` 的 description 同样引用它，并把 `apply_patch` 加入两边工具名列表及 `DEDICATED_FILE_TOOLS`。
- `DEFAULT_CONTEXT_HYGIENE_PROMPT` 明确列出现有文档为 `AGENTS.md`、`README.md` 或配置的 `contextHygiene.docFiles`，并把结尾改为 `do not create new docs or edit unrelated docs`。
- `lib/overrides.js` 与 `lib/win-bash.js` 两处 block guard 文案统一追加 `unless allowed by guard.allowPatterns.`。
- 其余措辞 nit 一并修正：改为 `Send independent tool calls in the same assistant message`、`the search tools' path/include filters`、`the reasons behind non-obvious choices`、`when used at ≥2 call sites, when it clarifies ...`。
- 同步更新 [test/plugin.test.mjs](../../../../test/plugin.test.mjs) 的默认提示词与 description 断言。

## Alternatives considered

### 1. 只改 Context Hygiene 一句，文件工具三处各自单独改

- **最强理由**：改动最少，不新增导出常量。
- **否定原因**：三份文案已经证明会漂移，下一次改其中一句还会重演；共享一个 `DEDICATED_FILE_TOOL_RULE` 常量成本最低，也保住 `patchShellToolSchemas` 用来防重复追加的 `NEVER use this tool for file search` 字面。

### 2. 把整句做成拼接 dedicated list 的 builder

- **最强理由**：调用方不能传错工具名列表，结构化更彻底。
- **否定原因**：三处 surrounding 句法本来就不同（schema suffix 与 win-bash description），builder 会把简单文案耦合到格式；共享规则句已足够。

### 3. 不改 block guard 文案，只在 guard 文档里说明 allowPatterns

- **最强理由**：不动描述可避免影响已有文案断言。
- **否定原因**：模型看到的就是 description 里这句 "blocked"；被 allowPatterns 放行时仍读到它，行为提示自相矛盾。

## Consequences

- Context Hygiene 提示的文档范围与 `contextHygiene.docFiles` 默认值一致，README 不再落在提示盲区；删除文档的措辞边界也更清楚。
- 三条注入路径共用同一份文件工具规则，消除措辞漂移；`apply_patch` 也进入专用工具列表。
- 代价：默认 `DEFAULT_EXTRA_SYSTEM_PROMPT` 的文本有变化（仍为 10 条 `- ` 项），依赖旧精确文案的配置快照需更新；新增导出 `DEDICATED_FILE_TOOL_RULE`。

## Verification

- `npm run check`：全仓 `node --check` 通过。
- `npm test`：41/41 通过（更新默认提示词与 description 相关断言，并新增共享常量与 allowPatterns 文案断言）。
- 运行 `write-notes-like-deepseek` 的 tree/format/archived 校验脚本通过。
