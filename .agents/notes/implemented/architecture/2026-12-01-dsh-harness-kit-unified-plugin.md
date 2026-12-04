# Agent Note: 合并提示词覆写与带守卫的 Windows Bash 为 dsh-harness-kit

Status: implemented

## Problem

`dsh-default-overrides` 与 `dsh-win-bash` 分拆维护存在三项摩擦：

1. **跨包暗契约**：`dsh-default-overrides` 必须在 `patchShellToolSchemas` 中硬编码匹配 `dsh-win-bash` 的旧描述片段与 `NEVER use this tool for file search` 句式，双边改动容易互相破坏或产生重复约束。
2. **提示词上下文冗余**：全局 `extraSystemPrompt`、`win_bash` 的 `DESCRIPTION` 与 `guidance()` 各自重复声明「禁止用 shell 替代专用文件工具」及并行调用纪律，三处叠灌浪费上下文预算。
3. **软提醒不足与硬拦截误伤风险**：`dsh-win-bash` 仅靠非阻塞 `[note: ...]` 提醒，模型在首轮仍会通过 `win_bash` 执行纯查看命令；但若像 `dsh-pwsh-guard` 那样直接全局正则硬拦，会误伤 `git log | grep fix`、`cat schema.sql | sqlite3`、`find ... -delete`、`grep -q ... && ...` 等合法 shell 惯用法。

## Decision

新建独立插件包 `@chenwei116057/dsh-harness-kit`（npm 上 `dsh-harness-kit` 已被 LaoLiang-agent 的 HarnessKit 0.3.6 占用；npm 账号 scope 为 `@chenwei116057`，GitHub 仓库仍在 `site-chenwei`），把两者的核心能力整合到一个插件内并收口配置：

1. **防循环依赖的接线顺序**（见 [index.js](../../../../index.js) 与 [cordis.patch.yml](../../../../cordis.patch.yml)）：
   - 顶层只声明 `inject = ['loader', 'agentPresets']`，绝对不在顶层注入 `systemPrompt`、`tools` 或 `subprocess`。
   - [applyOverrides](../../../../lib/overrides.js) 先注册 `internal/config` 钩子与 `system-prompt/assemble` 表层过滤监听器并 `ctx.provide('dshHarnessKitReady', true)`，再通过子级 `ctx.inject(['systemPrompt'], ...)` 挂载 shell Schema 包装器与额外提示段；跨平台 `applyShellGuard` 用独立 `ctx.inject(['tools'], ...)` 挂载，Windows `applyWinBash` 用 `ctx.inject(['tools', 'subprocess', 'systemPrompt'], ...)` 挂载。
   - 内部模块加载（`@deepseek-ai/dsh-agent-preset`、`@deepseek-ai/dsh-system-prompt` 等）采用容错导入，缺失时仅降级告警，不阻塞 `win_bash` 注册。
2. **开箱即用默认配置与内置提示模板**（见 [config.js](../../../../lib/config.js)）：
   - 默认 `includeHarnessIdentity: false`、`surfaceContext: false`、`patchShellSchemas: true`、`extraSystemPrompt: DEFAULT_EXTRA_SYSTEM_PROMPT`、`guard.mode: 'block'`、`winBash.enabled: true`；`winBash.guard` 保留为旧配置兼容别名。
   - `extraSystemPrompt` 接受 `boolean | string`，支持 `false`/空串关闭或字符串覆盖；全部字段由 Cordis `'~standard'` Schema 提前校验。`teamDelegation` 默认关闭（空串），设为 `true` 时在 `TEAM_POLICY` 之后（`order: 610`）追加受 `agentTeams.isEnabled` 动态门控并区分 Lead/Teammate 的 `dsh-harness-kit:team-delegation` section，详见 [Team Delegation 运行时门控与角色分流](../feature/2026-12-02-team-delegation-runtime-gating.md)（初版设计见 [内置可开关的 Team Delegation 提示词](../feature/2026-12-02-team-delegation-prompt.md)）。
3. **分层防误拦守卫（作用于 `bash`/`pwsh`/`win_bash`）**（见 [guard.js](../../../../lib/guard.js)、[shell-guard.js](../../../../lib/shell-guard.js) 与 [win-bash.js](../../../../lib/win-bash.js)）：
   - 词法扫描器 `parseStatements` 完整跳过单双引号、转义、heredoc 正文与 `#` 行注释（避免注释内撇号反转引号状态），并保留每条顶层语句的管道下游命令名列表。
   - **高确定性纯查看**（`grep`/`egrep`/`fgrep`/`rg`/`git grep`、`cat`、`head`/`tail`、`sed -n '<行>p'`、`find`、`git ls-files`、`ls`/`ls -la`、`tree`/`fd`、`nl`/`less`/`more`）在无例外命中时返回结构化 `POLICY_BLOCKED`（`effectState: 'none'`、`retry: 'after-input-change'`），在校验工作目录和 spawn 前直接拒绝；宿主 `bash`/`pwsh` 通过 `tools/pre-execute` 返回 `deny`。
   - **内置精确豁免**：放行 `--help`/`--version`；放行条件式 `grep -q ... &&`/`if grep -q`；放行 `cat` 拼接重定向与 `cat`/`head`/`tail` 管道喂给非查看型消费者 CLI（如 `sqlite3`/`curl`）；放行 `head -c`/`tail -c`；放行 `find -delete`/`-exec`；放行 `| xargs wc`/`| xargs echo` 等非读取型批量动作。
   - **灰区与混合命令降级**：`sed -i`/通用 `sed`、`awk`、`wc`、`cat <<EOF > file`、含文件 I/O 的 `node -e`/`python -c`，以及夹杂实质构建动作的 `ls`（如 `npm run build && ls dist`）自动降级为非阻塞 `[note: ...]` 提醒；`script_path` 会在 `win_bash` 内读取并扫描脚本内容。
   - **会话工具感知与逃生舱**：通过 `lib/tool-registry.js` 兼容 DSH 0.2.3-alpha.2 的 `tools.definitions(scope, toolSet)` 与 alpha.3 的 `tools.getAll(scope)`，获取当前会话实际挂载的专用工具集，缺少对应工具时不触发拦截；提供顶层 `guard.mode`（`block`/`note`/`off`）与 `guard.allowPatterns` 白名单。跨平台守卫的决策细节见 [shell-guard-review-fixes](../bug-fix/2026-12-01-shell-guard-review-fixes.md)。

## Alternatives considered

### 继续分拆维护两个插件，通过 `dsh-pwsh-guard` 全局拦截 `win_bash`

可复用现成第三方守卫，无需自建词法扫描器。但 `dsh-pwsh-guard` 对 `|` 管道下游一视同仁，会把 `git log | grep fix` 拦死，且无法消除 `dsh-default-overrides` 与 `dsh-win-bash` 之间的提示词重复和跨包字符串耦合，最终仍需额外配置白名单与同步两套发版节奏。

### 守卫命中后全部硬拦截（包括 `node -e`/`python -c`/`ls -l`/混合命令）

实现更简单且拦截率更高。但 `ls -l` 查权限体积、`node -e` 做脚本级数据处理、`npm run build && ls dist` 看构建产物等场景没有无损替代工具，全部硬拦会导致合法开发流频繁中断，因此将灰区与混合命令收敛到软提醒。

## Consequences

- **收益**：消除跨包字符串契约与三处重复提示词；零配置即可获得完整纪律约束与防误拦硬守卫；两份既有源码仓库保持独立不受影响。
- **代价与限制**：插件开始依赖 `@deepseek-ai/dsh-agent-preset` 等内部包（尽管做了容错降级）；词法守卫仍基于静态表层语法，无法覆盖 `eval`、shell alias 或运行时拼接的命令名；真实 Windows + DSH 会话渲染与 spawn 路径仍需实机复验。
- **后续演进**：`win_bash` 接入宿主 `ctx.jobs`/`ctx.shellEnv` 及在可用 Bash 就绪时默认停用 `tool-pwsh` 的方案见 [2026-12-04-win-bash-jobs-and-pwsh-replacement.md](../feature/2026-12-04-win-bash-jobs-and-pwsh-replacement.md)。

## Verification

- 运行 `npm run check`（`node --check` 覆盖全部 JS/MJS 入口）。
- 运行 `npm test`（`node --test test/`），覆盖配置 Schema、默认值与覆盖、`overrides` 钩子与容错降级、`parseStatements` 与 `evaluateCommandGuard` 正反例、跨平台 `applyShellGuard` 监听器、会话工具感知以及 `win_bash` 阻断/降级/脚本扫描路径。
- 运行 `npm pack --dry-run` 核对发布包体不含 `test/` 与 `.agents/`。
- 使用 `write-notes-like-deepseek` 校验脚本确认笔记目录树、格式与归档检查全部通过。
