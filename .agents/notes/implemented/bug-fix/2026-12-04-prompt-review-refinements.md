# Agent Note: 收敛内置提示词边界并清理 Shell Schema 误伤与重复

Status: implemented

## Problem

对内置额外提示词与工具 Schema 注入进行系统审查后，暴露出四类问题：

1. **Shell Schema 补丁字面误伤且跨平台串味**：[overrides.js](../../../../lib/overrides.js) 的 `patchShellToolSchemas` 在后缀中罗列近 20 个跨平台命令并禁用 `compound ;/&&/|/echo one-liners`，字面否定 `npm run check && npm test`、`git log | grep fix` 等合法串联；`strictly for ... git state/history (status/diff/log/commit)` 排除了 `branch`/`switch`/`stash`/`rebase` 等常规 git 操作；向 macOS/Linux 的 `bash` 注入了 `Get-Content`/`Select-String`/`Get-ChildItem`，向 `pwsh` 注入了 `fd`/`rg`/`sed`/`awk`；同时仍保留已由启动期冲突检查淘汰的 `LEGACY_WIN_BASH_HINT` 死分支。
2. **「专用工具优先」规则多处叠灌**：同一边界（含日志重定向与 `git commit -F - <<EOF`）在 `DEFAULT_EXTRA_SYSTEM_PROMPT`、`patchShellToolSchemas`、`win_bash` 描述及 `guidance()` 中重复出现，浪费每轮上下文。
3. **`Execution Discipline` 与 `Team Delegation` 边界缺护栏**：[config.js](../../../../lib/config.js) 的 `DEFAULT_EXTRA_SYSTEM_PROMPT` 第 4、5 条缺少「需求边界模糊先简短问清（显式对比方案除外）」「存量基线/环境故障即停汇报」以及「已显式授权或子代理委派范围内的操作免重复确认」；`DEFAULT_TEAM_DELEGATION_PROMPT` 对只读调研/审查任务也无条件要求填 `write_scopes`；`DEFAULT_TEAM_TEAMMATE_PROMPT` 假设所有子代理都有共享任务 ID 且未给受阻不上报完成的出口。
4. **`win_bash` 引导段生命周期与分工不完整**：[win-bash.js](../../../../lib/win-bash.js) 两个 `systemPrompt.section` 缺少 `retirement` 撤回文案与 `getSectionOrder('TOOL_BASH')` 非数值回退；`guidance()` 重复工具描述中的禁令，却未写明与宿主 `pwsh` 的分工，且插件设计面向完全权限模式（`danger-full-access`），此前未在 [README.md](../../../../README.md) 显式标注前提。

## Decision

在保留运行时词法守卫（`lib/guard.js`）与 `win_bash` 沙箱门控（`refuseUnlessFullAccess`）不变的前提下，对提示词与文档做如下收敛（接续 [2026-12-01-shell-guard-review-fixes.md](./2026-12-01-shell-guard-review-fixes.md) 与 [2026-12-02-team-delegation-runtime-gating.md](../feature/2026-12-02-team-delegation-runtime-gating.md)）：

- **瘦身并纠偏 `patchShellToolSchemas`**（[overrides.js](../../../../lib/overrides.js)）：删除 `LEGACY_WIN_BASH_HINT` 死分支；保留 `NEVER use this tool for file search` 防重哨兵，将后缀收窄为「禁止文件/内容查找及文件读写编辑（含文件 I/O 内联脚本），改用 `dedicatedList`；保留用于构建、测试、包管理、git 操作与进程管理（允许日志重定向与 `git commit -F - <<EOF`）」，移除误伤 `&&`/`|` 的句式与跨平台命令罗列。
- **补齐 `DEFAULT_EXTRA_SYSTEM_PROMPT` 与 `DEFAULT_TEAM_*` 护栏**（[config.js](../../../../lib/config.js)）：在 `Execution Discipline` 中去掉重复的命令示例，补上「范围或意图模糊先简短问清」「用户要求对比方案时不跳过对比」「命中存量基线/环境故障即停汇报」「当前请求或委派任务已明确授权的动作免重复确认」；`DEFAULT_TEAM_DELEGATION_PROMPT` 将 `write_scopes` 限定为 `when editing files`；`DEFAULT_TEAM_TEAMMATE_PROMPT` 限定 `when given a shared task id` 再认领，并在受阻时汇报而不强标完成。
- **去重 `win_bash` 提示并补齐 section 生命周期**（[win-bash.js](../../../../lib/win-bash.js)）：`descriptionFor` 与 `command` 参数描述去重前导 `cd` 与专用工具说明；`guidance()` 移除重复禁令，明确全权限会话中 `win_bash`（前台 POSIX 命令、构建、测试、git 与 bash 脚本）与 `pwsh`（后台长驻进程或 PowerShell 原生任务）的分工；`win-bash-guidance` 与 `win-bash-unavailable` 统一使用 `toolBashSectionOrder()`（`getSectionOrder?.('TOOL_BASH')` 回退 `1000`）并补全 `retirement` 与一致的标题反引号。
- **在 [README.md](../../../../README.md) 显式声明完全权限前提**：在正文开头写明插件面向 DSH `danger-full-access` 模式设计，受限沙箱模式不做提示词兼容适配。

## Alternatives considered

### 按会话缺失的专用工具子集动态拼装 Shell Schema 禁令

当只挂载部分工具（如仅有 `read` 而无 `grep`）时，仅针对存在的工具生成禁令，可避免提示词与词法守卫放行策略出现任何字面偏差。但本插件服务于标准 DSH 会话，宿主固定提供全套 `glob`/`grep`/`read`/`edit`/`write`；为不存在于目标环境的工具子集增加分支拼接与测试矩阵属于过度设计，且运行时守卫 `availableTools` 门控已足够兜底，因此不采用。

### 为非 `danger-full-access` 沙箱动态切换 `win-bash-guidance` 文案

在 `workspace-write` / `read-only` 会话下通过 `sandboxPolicy.resolve` 将引导段切换为「不要调用 `win_bash`，改用 `pwsh`」，可减少受限沙箱首轮试错。但插件本身定位在完全权限模式下运行，专门维护非完全权限的提示词分支与对应测试会引入无关复杂度，因此仅保留 `refuseUnlessFullAccess` 作为运行时保底，在 README 明确标注使用前提即可。

## Consequences

- **收益**：消除 Shell Schema 对 `&&` / `|` 与常规 `git` 子命令的字面误伤及跨平台命令串味；减少全局提示词、`win_bash` 描述与引导段之间的重复 token；补齐 `Execution Discipline` 在模糊澄清、基线故障熔断与已授权动作上的行为边界；`win_bash` 相关 section 具备完整的 `retirement` 撤回文本与 `TOOL_BASH` 顺序回退。
- **代价与已知上限**：明确假定用户运行在具备全套专用文件工具的 DSH `danger-full-access` 会话中；在受限沙箱模式下 `win_bash` 仍只在调用时返回 `EXECUTOR_UNAVAILABLE`，提示段不会主动切换为劝退文案；`patchShellToolSchemas` 与 `win_bash` 提示仍未做到跨平台按操作系统过滤单句，保留两者的通用性。
- **后续演进**：`win_bash` 接入 `ctx.jobs` 后对应的后台文案与默认停用 `tool-pwsh` 提示调整见 [2026-12-04-win-bash-jobs-and-pwsh-replacement.md](../feature/2026-12-04-win-bash-jobs-and-pwsh-replacement.md)；`Execution Discipline` 新增第 6 条 `AGENTS.md` 与项目 Skill 同步维护短句见 [2026-12-08-context-hygiene-steer-default-and-prompt-rule.md](../feature/2026-12-08-context-hygiene-steer-default-and-prompt-rule.md)。

## Verification

- `npm run check`：全量 JS/MJS 语法检查通过。
- `npm test`：全部单元测试通过，覆盖 `DEFAULT_EXTRA_SYSTEM_PROMPT` 三处新护栏、`DEFAULT_TEAM_*` 限定、`patchShellToolSchemas` 精简文案，以及 `win-bash-guidance` / `win-bash-unavailable` 的 `retirement` 与 `TOOL_BASH` 回退顺序。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）通过。
