# Agent Note: 为 win_bash 接入宿主 ctx.jobs 并在可用 Bash 就绪时停用 tool-pwsh

Status: implemented

## Problem

在固定完全权限模式（`danger-full-access`）并忽略 PowerShell 原生任务的前提下，`win_bash` 此前仍无法完全替代宿主 `pwsh`，根因集中在三处运行态能力缺口：

1. **缺少后台常驻与超时转后台**：[win-bash.js](../../../../lib/win-bash.js) 强制同步等待 `handle.done` 并在超时后直接 `abort()` 强杀整棵进程树，同时硬拒 `run_in_background`，而宿主 `dsh-tool-pwsh` 借助 `ctx.jobs`（`@deepseek-ai/dsh-jobs`）支持异步启动后台进程及超时自动转后台（`promoteOnTimeout`）。
2. **未接入宿主环境与 Python UTF-8 固定**：`win_bash` 仅传入静态 `SHELL_ENV`，缺少宿主 `ctx.shellEnv.collect(exec)` 发布的 `DSH_*` 会话变量，也未固定 Windows Python 的 `PYTHONUTF8`/`PYTHONIOENCODING`。
3. **双 Shell 工具并存浪费上下文**：即使本机已配置或探测到可用 Git Bash，宿主 `tool-pwsh` 与其 `TOOL_PWSH` 引导段仍继续暴露给模型，造成每轮多余 Schema/提示词开销与工具选择摇摆。

## Decision

在保留前置词法守卫与 `danger-full-access` 沙箱门控的前提下，为 `win_bash` 补齐宿主作业与环境能力，并在存在可用 Bash 时默认停用 `tool-pwsh`（接续 [2026-12-01-dsh-harness-kit-unified-plugin.md](../architecture/2026-12-01-dsh-harness-kit-unified-plugin.md) 与 [2026-12-04-prompt-review-refinements.md](../bug-fix/2026-12-04-prompt-review-refinements.md)）：

- **扩展配置开关**（[config.js](../../../../lib/config.js)）：在 `winBash` 下新增 `enableRunInBackground`、`promoteOnTimeout`、`disablePwsh`（默认均为 `true`，其中 `promoteOnTimeout` 随 `enableRunInBackground: false` 自动收口为 `false`），并接入 `Config['~standard']` 校验。
- **桥接宿主 `ctx.jobs`**（[win-bash-jobs.js](../../../../lib/win-bash-jobs.js)）：通过 `createProcessSources` 将 `ctx.subprocess.spawn` 的 `stdout`/`stderr` `readFrom` 暴露为 `JobOutputSource[]`，经 `startWinBashJob` 注册 `kind: 'bash'` 作业（`done` 永不 reject）；`waitForegroundJob` 在超时仍在运行且已 spawn 时调用消费式 `jobs.read` 推进游标并返回 `kind: 'promoted'`（使宿主 `job_output`/`job_kill` 无缝衔接），在超时前正常结束时调用 `jobs.remove` 清理瞬态记录。
- **严格前置守卫与热插拔 Schema**（[win-bash.js](../../../../lib/win-bash.js)）：所有参数检查、`refuseUnlessFullAccess`、`evaluateCommandGuard`（含 `script_path` 文件内容扫描）均在 `jobs.start` 之前执行；接入 `ctx.shellEnv.collect(exec)` 并在 `SHELL_ENV` 固定 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`；通过 `ctx.inject(['jobs'], ...)` 随 `jobs` 服务加载/卸载动态切换是否暴露 `run_in_background` 与 `generic`/`terminal` 卡片；当 `jobs.start` 抛出 `JOB_LIMIT_REACHED` 等拒绝时，后台调用返回 `EXECUTOR_UNAVAILABLE`，前台调用自动回退 deadline kill。
- **按可用 Bash 门控自动停用 `tool-pwsh`**（[index.js](../../../../index.js)、[overrides.js](../../../../lib/overrides.js)）：在 Windows 启动时先执行一次 `resolveBash(settings.winBash)`（结果复用于 `applyWinBash`）；仅当 `winBash.enabled`、`winBash.disablePwsh` 且存在有效 Bash 可执行文件时，在宿主层将 `id === 'tool-pwsh'` 条目置为 `disabled: true` 并在 `standard` 预设中静默禁用 `tool-pwsh`（预设不含该行时不产生未知行告警）；无可用 Bash 时保留 `pwsh` 作为兜底。

## Alternatives considered

### 在 `win_bash` 内部自建会话级后台进程表与专用查询/停止工具

不依赖宿主 `@deepseek-ai/dsh-jobs` 服务，可在没有 `tool-jobs` 的精简宿主运行后台命令。但会引入一套与宿主 `job_output`/`job_list`/`job_kill` 割裂的新工具面，增加模型记忆成本且无法复用桌面端作业面板与会话归档门控，因此选择直接对接宿主 `ctx.jobs`。

### 在 Windows 上无条件禁用 `tool-pwsh`

实现更简单，无需在 `index.js` 前置运行 `resolveBash()`。但当用户机器未安装 Git Bash 且未配置 `winBash.bashPath` 时，`win_bash` 自身不会注册，若同时关掉 `pwsh` 会导致会话完全丧失 Shell 工具；改为仅在 `resolveBash` 成功解析到有效 Bash 时停用 `tool-pwsh`，兼顾精简与兜底。

## Consequences

- **收益**：在标准 DSH Windows 完全权限会话中，`win_bash` 在前台、异步后台（`run_in_background`）、超时转后台（`promoteOnTimeout`）与 `DSH_*` 环境注入上与宿主 `pwsh` 对齐，且默认自动停用冗余的 `tool-pwsh`（Git Bash 缺失时自动回退保留 `pwsh`）。
- **代价与已知上限**：`run_in_background` 与 `promoteOnTimeout` 依赖宿主同时挂载 `ctx.jobs`（`@deepseek-ai/dsh-jobs-local`）及 `@deepseek-ai/dsh-tool-jobs`（未挂载时自动退化为纯前台超时杀树）；当前仅针对宿主内置的 `tool-pwsh` 行 ID 做自动禁用，第三方自定义 PowerShell 插件需通过 `disabledTools` 手动关闭；真实 Windows 桌面对 `ctx.jobs` 与 `tool-pwsh` 停用的端到端表现仍需在 Windows 实机复核。

## Verification

- `npm run check`：覆盖新增的 `lib/win-bash-jobs.js` 及全部源码/测试入口。
- `npm test`：新增 Mock `JobRegistry` 集成测试与 `disablePwsh` 门控测试，覆盖后台启动/游标读取/UI 卡片、后台模式下守卫前置拦截、`promoteOnTimeout` 升级与快命令清理、`JOB_LIMIT_REACHED` 回退、`shellEnv` 注入、`tool-pwsh` 在有/无可用 Bash 下的自动启停以及 `jobs` 动态挂载切换。
- `npm pack --dry-run`：确认发布包包含 `lib/win-bash-jobs.js`。
- 运行 `write-notes-like-deepseek` 校验脚本（`verify-agent-note-tree.ts`、`verify-agent-note-format.ts`、`verify-archived-agent-notes.ts`）通过。
