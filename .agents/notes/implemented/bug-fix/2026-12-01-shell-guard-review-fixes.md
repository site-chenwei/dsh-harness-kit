# Agent Note: 按安全审查加固 Shell 守卫与插件生命周期

Status: implemented

## Problem

2026-12-01 的外部审查发现，`dsh-harness-kit` 的三个目标中只有「禁止 shell 代替专用工具」有运行时拦截，且拦截只挂在 Windows 的 `win_bash` 上。macOS/Linux 的宿主 `bash` 与 Windows 的 `pwsh` 完全没有运行时约束；同时守卫把任意未知命令都当作「正经操作」，只要命令里混入一条 `pwd` 或 `echo`，所有硬拦截就降级为提醒。审查还给出了一批可直接绕过的写法，以及提示词、配置校验、卸载恢复、包名与检查脚本等工程缺口。

第二轮复审进一步指出：上一轮把会话工具查询写成 `ctx.tools.getAll(agent)`，而实机 DSH 0.2.3-alpha.2 只有 `tools.definitions(scope, toolSet)`，会导致所有 shell 工具在 `pre-execute` 抛 `TypeError`；命令替换预扫描仍会误读注释和 heredoc 正文；PowerShell cmdlet 与 `fd -x/-X` 没有管道/动作参数豁免；`systemPrompt.assemble` 的 sections 过滤在真实宿主无效；`tools/post-execute` 的 `accept` 同时带 `value` 和 `content` 会崩溃，`pendingNotes` 用 `Map<callId>` 会泄漏；另有 `env -i`、`command -p`、`bash -l -c`、`pwsh -Command`、`< file`、词内引号、`git --no-optional-locks` 等绕过。

第三轮复审进一步指出：`command -v`/`command -V` 被误当成执行包装器硬拦；npm 账号 scope 与 `@site-chenwei` 不一致，发版会 404/403；`shellCommandArgument` 的前置选项匹配会吞掉 `-c`/`-Command`，以及引号路径中含空格时被截断；HMR 新旧 fiber 重叠时 `guardMode` 闭包不刷新，且新旧 `guard` 字段混写会整块丢弃。

## Decision

1. **跨平台接入 `tools/pre-execute`**：新增 `lib/shell-guard.js`，对宿主 `bash` 与 `pwsh` 注册 `tools/pre-execute` 监听器，命中高确定性文件查看命令时返回 `{ kind: 'deny', info: { name: 'POLICY_BLOCKED', code: 'POLICY_BLOCKED' } }`。`note` 模式改为注册 `tools/post-execute`，在工具结果末尾追加 `[note: ...]`。`win_bash` 保留原有的工具内守卫，因为只有它能读取 `script_path` 并返回结构化的 `POLICY_BLOCKED` 失败。
2. **收紧「正经操作」判定**：`GENUINE_ACTION_CMDS` 只保留构建、测试、包管理、语言运行时、容器与版本控制等实质动作；`pwd`、`echo`、`wc`、循环头等不再把同一条命令里的硬拦截降级。`ls` 是唯一例外：同一命令已出现实质动作时降为软提醒，以保留 `npm run build && ls dist` 这类看产物的习惯。
3. **补齐绕过面**：命令名统一做 `basename`、反斜杠转 `/`、去 `.exe` 后缀与小写归一；剥离 `timeout`/`nice`/`stdbuf`/`nohup`/`command`/`env` 前缀；解析 `$()` 与反引号，递归扫描 `bash -c`/`sh -c` 的内层命令；`xargs grep`/`xargs cat` 等读取型目标拦截，`xargs wc`/`xargs echo` 仍放行；`grep`/`egrep`/`fgrep` 的 `-h` 不再当作帮助参数；`${#x}` 不再触发注释跳过；单 `&` 后台分隔与 `2>&1` 重定向区分；`tree`/`fd`/`nl`/`less`/`more`/`ls -la` 纳入拦截。
4. **`win_bash` 扫描脚本文件**：`runCall()` 在解析并校验 `script_path` 后读取脚本内容并跑同一套 `evaluateCommandGuard()`，命中时返回带脚本路径的 `POLICY_BLOCKED`，且不启动子进程。
5. **提示词收窄为 5 条短句**：删除编码纪律、`ask_user_question` 工具名与 `NEVER`/全大写堆叠；保留并行调用、专用工具优先、检索收敛、即决行动、单点验证。编码规范交给宿主 `AGENTS.md`，避免与全局研发规范重复注入。
6. **配置与生命周期修正**：`normalizeConfig` 不再重复做 Schema 已完成的类型校验，只在默认/上限处做 `timeoutMs` 限幅并告警；`allowPatterns` 直接编译，非法正则由 Schema 拦截。`installAssembleHook` 返回可恢复的 disposer，按引用计数恢复原始 `systemPrompt.assemble`；`disabledTools` 的 250ms 定时器通过 `ctx.effect()` 释放；会话工具通过 `lib/tool-registry.js` 双版本获取，不再依赖 `assemble` 的 `context.agent`。
7. **迁移与发布工程**：启动时检测 `dsh-win-bash`/`dsh-default-overrides`，发现即报错；`npm run check` 改为逐文件 `node --check` 并用 `&&` 串联；`package.json` 补 `repository`/`homepage`/`bugs`。由于 `dsh-harness-kit` 已被 LaoLiang-agent 的 HarnessKit 0.3.6 占用，且 npm 账号 scope 为 `@chenwei116057`，包名改为 `@chenwei116057/dsh-harness-kit`。
8. **兼容真实宿主 API**：新增 `lib/tool-registry.js`，优先调用 `tools.definitions(scope, toolSet)`（alpha.2），否则回退 `tools.getAll(scope)`（alpha.3）；`guard.mode: 'off'` 时 `win_bash` 不查询工具集，避免关闭守卫仍因缺方法报错。
9. **命令替换只从语句阶段提取**：删除对原始 command 的 `extractCommandSubstitutions` 预扫描，改为在 `parseStatements` 剥离注释、heredoc 正文后，从 `stmt.head` 与 `stmt.tailStages` 提取 `$()`/反引号；注释与 heredoc 正文中的内容不再误拦。
10. **PowerShell 与 fd 的管道豁免**：`Get-Content`/`Get-ChildItem` 等查看型 cmdlet 走 `feedsConsumerCli(stmt)`，`Get-Content | sqlite3`、`Get-ChildItem | Remove-Item` 放行；`fd -x`/`-X`/`--exec*` 视为动作而非查看。
11. **表层过滤迁移到 `system-prompt/assemble` 事件**：不再事后修改 `assembly.sections`/`contexts`，避免真实宿主已生成 `renderedSections` 后过滤无效；`systemPrompt.assemble` 包装器只保留 shell Schema 修补。
12. **`tools/post-execute` 边界**：deny 的 `reason` 拼上 `nextAction`；`pendingNotes` 改为以 `exec` 对象为键的 `WeakMap`；下游返回含 `value` 的 `accept` 时不追加 `content`，`result.isError === true` 时不追加 note。
13. **补齐高频绕过**：支持 `env -i`、`command -p`、`exec`、`bash -l -c`、`pwsh -Command`、前置 `< file`、词内拼接引号 `gr"ep"`、`git --no-optional-locks`/`--git-dir`；`extractCommandSubstitutions` 只扫描剥离后的语句。
14. **配置与提示词收口**：`guard` 提升为顶层配置并保留 `winBash.guard` 兼容回退；`applyShellGuard` 独立 `ctx.inject(['tools'], ...)`；`patchShellToolSchemas` 在 `block` 模式给 `bash`/`pwsh` 补「blocked before execution」；`DEFAULT_EXTRA_SYSTEM_PROMPT` 补回检索收敛短句。
15. **放行命令存在性探测**：`command -v`/`command -V` 保留原句按查询处理，不剥离为后续命令；仅裸 `command`、`command -p` 或 `command --` 继续剥离并检查后续命令。
16. **修正 npm 发布 scope**：包名改为 `@chenwei116057/dsh-harness-kit`，与 `npm whoami` 的账号 scope 一致；GitHub 仓库地址仍保留 `site-chenwei`。
17. **修正 shell 选项与引号路径解析**：`shellCommandArgument` 不再用含 `-` 的宽字符类，POSIX 只匹配短选项簇中的 `c`，PowerShell 显式匹配 `-c`/`-Command` 并跳过 `-ExecutionPolicy <value>`；引号 token 允许空格，`"C:/Program Files/Git/usr/bin/grep.exe"` 可正确归一化。
18. **HMR 与配置合并**：`installAssembleHook` 在复用的 state 上每次刷新 `guardMode`；`normalizeConfig` 用展开合并 `winBash.guard` 与顶层 `guard`，避免新旧字段混写丢失。
19. **补齐非 Windows 宿主 `bash`/`pwsh` 与 `win_bash` 的守卫体验差异**：
    - `lib/tool-registry.js` 抽取 `visibleTools()` 同时返回可见工具定义数组，供 `shell-guard.js` 一次查询同时获取工具名集合与宿主工具 `parameters.properties`。
    - `lib/guard.js` 导出 `detectLeadingCd()` 并扩展 `leadingCdNote(command, cwd, toolName, resolvePath, options)` 支持 `caseInsensitive` 与 `workdirParam`（并修复 POSIX 根目录 `/` 末尾斜杠归一化）；`shell-guard.js` 仅在命中前导 `cd` 且未被 `block` 拒绝时按需解析 `workdir`/`cwd` 或 `workingDirectory`，在 `tools/post-execute` 输出 `[note: ...]`（若工具 schema 无 `workdir`/`cwd` 参数则仅报同目录 `redundant` 而不编造参数名）。
    - `lib/overrides.js` 的 `patchShellToolSchemas` 在 `guardMode === 'note'` 时补充与 `win_bash` 一致的 `Pure shell file-viewing commands are reported with a reminder.`。

## Alternatives considered

### 继续只靠提示词约束宿主 `bash`/`pwsh`

不需要新增事件监听器，也不会影响非 Windows 的现有 shell 习惯。但审查实测 macOS/Linux 的 `bash` 完全没有拦截，而模型最常用的恰恰是宿主 shell；仅靠提示词无法阻止 `grep -rn` 这类高频绕过，因此否掉。

### 把所有灰区命令也硬拦

能最大化拦截率，但会误伤 `sed -i` 编辑、`awk` 数据处理、`node -e` 脚本级操作、`cat <<EOF > file` 写文件等合法开发流。保留 `note` 级别并只在 `block` 模式硬拦高确定性纯查看命令，是误伤与约束力的折中。

### 保留旧的长提示词，仅追加跨平台守卫

实现更省事，但旧提示词约 600 token 且与全局 `AGENTS.md` 的研发规范几乎逐条重复；同时「执行前拦截」是写死的，`guard.mode: off` 时会变成假话。改为按模式生成说明并收窄提示词，减少每轮上下文负担。

### 把 `winBash` 改名并扩到全平台（或去掉 `decision.value` 防护）

将 `winBash` 改名为全平台 `guarded_bash` 会在 macOS/Linux 上引入与宿主 `bash` 功能重叠的第二个 shell 工具，且受限于 `danger-full-access` 与纯前台约束；仅改配置名仍只在 Windows 注册则会导致非 Windows 配置字段静默失效。跨平台拦截由 `tools/pre-execute` 挂载在宿主原生 `bash`/`pwsh` 上即可覆盖，无需另起工具。

`tools/post-execute` 仍保留 `if (Object.hasOwn(decision, 'value')) return decision`：DSH 宿主中 `accept` 同时携带 `value` 与 `content` 会崩溃，向未知结构化 `value` 注入字段也可能破坏 schema 校验；常规宿主 `bash`/`pwsh` 的 `next()` 返回不含 `value` 的 `{ kind: 'accept' }`，`[note: ...]` 可正常追加。

## Consequences

- **收益**：macOS/Linux 与 Windows 的 `bash`/`pwsh` 都有运行时拦截；守卫不再因一条 `pwd`/`echo` 降级；审查列出的路径、后缀、前缀、命令替换、`xargs`、`-h`、`${#x}`、脚本文件等绕过面都有回归用例；插件卸载后 `systemPrompt.assemble` 能恢复，定时器会清理；两代 DSH 的工具发现 API 都兼容。
- **代价与限制**：跨平台守卫依赖 DSH 的 `tools/pre-execute` 事件；词法守卫仍无法覆盖 `eval`、shell alias、运行时拼接的命令名或编译后的程序；`script_path` 只由 `win_bash` 读取扫描，宿主 `bash` 直接执行脚本文件仍靠提示词约束。Windows `win_bash` 的真实 Git Bash spawn 与终端渲染仍需实机复验。
- **兼容性**：顶层 `guard` 同时控制 `bash`/`pwsh`/`win_bash`，`winBash.guard` 保留兼容回退；不需要守卫的宿主可设 `mode: off`。旧包与新包不能同时安装。
- **后续演进**：`patchShellToolSchemas` 后缀瘦身与 `DEFAULT_EXTRA_SYSTEM_PROMPT` 边界护栏由 [2026-12-04-prompt-review-refinements.md](./2026-12-04-prompt-review-refinements.md) 接续收敛。

## Verification

- `npm test`：22/22 通过，覆盖配置 Schema（含顶层 `guard` 与新旧字段合并）、默认值、`system-prompt/assemble` 表层过滤、`assemble` HMR 模式刷新与卸载恢复、旧插件冲突、两代工具发现 API、守卫绕过矩阵（含 `command -v` 与引号路径）、`win_bash` 脚本扫描与 `guard.mode: off`、`patchShellToolSchemas` 三种模式文案、`applyShellGuard` 的 pre/post 监听器、POSIX `leadingCdNote`（大小写敏感、`workdir`/`cwd`/无目录参数适配、显式 `workdir`、拦截时不查 `workingDirectory`）与卸载。
- `npm run check`：逐文件 `node --check` 通过（`index.js`、`lib/*.js`、`test/plugin.test.mjs`）。
- `npm pack --dry-run`：核对发布包体只含 `index.js`、`lib/`、`cordis.patch.yml`、`icon.svg`、`README.md`、`LICENSE`。
- 运行 `write-notes-like-deepseek` 的目录树/格式/归档校验脚本。
