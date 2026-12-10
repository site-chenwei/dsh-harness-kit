# @chenwei116057/dsh-harness-kit

将系统提示词与预设覆写（原 `dsh-default-overrides` 能力）、Shell Schema 约束，以及跨平台的 Shell 文件查看守卫（原 `dsh-win-bash` 能力）合并为一个统一 DeepSeek Harness 插件。

> **使用前提**：本插件面向 DSH 完全权限模式（`danger-full-access`）设计并使用（Windows 的 `win_bash` 仅在该模式下可执行；受限沙箱模式不做兼容适配）。

## 默认行为（开箱即用）

零配置安装后默认开启以下行为（均可逐项关闭或覆盖）：

- `includeHarnessIdentity: false`：隐藏宿主身份开场白。
- `surfaceContext: false`：停用 `harness-dev-context`，并在宿主 `system-prompt/assemble` 事件中过滤 `harness:source` 与 `app:web-surface`。
- `patchShellSchemas: true`：当会话存在 `glob`/`grep`/`read`/`edit`/`write` 时，清理 `bash`/`pwsh`/`win_bash` 描述里的 `"ls"` 示例，并按当前 `guard.mode`（`block`/`note`）补充专用工具优先与拦截/提醒提示。
- `extraSystemPrompt`：在 `order: 200` 注入内置 `## Execution Discipline`（6 条短句：并行工具调用、专用工具优先、检索收敛、即决行动与模糊追问、定向验证与基线熔断、破坏性/对外操作确认）与 `## Coding Discipline (when editing code)`（4 条短句：最小改动与仅注 why/隐式约束、边界校验与内部信任、错误不吞、克制抽象）提示段。
- `alignCommand`：默认注册仅用户 `/align` 触发的运行时 Skill（`modelInvocable: false, userInvocable: true`，0 常驻 `<available_skills>` token，独立于 `contextHygiene`），允许先只读查阅代码/文档但禁止修改或开工，简述目标、底层根因、约束/假设/非目标、验收标准及 1–3 个不确定点后停下等待确认；可设为 `false` 关闭或传字符串覆写。
- `teamDelegation: false`：默认关闭；设为 `true` 时在宿主 `TEAM_POLICY` 之后（`order: 610`）注册动态 section，按 `agentTeams.isEnabled(agent)` 运行时门控并区分 Lead 与 Teammate（普通非 Team 会话 0 token 开销）；传字符串时仅覆盖 Lead 提示词（Teammate 不追加额外段落）。
- `contextHygiene`：默认 `mode: 'steer'`、`prompt: true`、`skillTelemetry: true`、`exposeAuditTool: true`、`registerSkill: true`（`mode: 'steer'` 且 `prompt` 非空时在 `order: 210` 动态注入 `## Context Hygiene` 系统提示段——自动跳过子代理/Teammate 以免越界改写 `write_scopes`，引导仅在改动使现有 `AGENTS.md`/项目 Skill 失效时精简同步；改写 `AGENTS.md`/`README.md` 后经 `tools/post-execute` 按会话基线差分注入 `additionalContexts` 即时提醒，以及在 `agent/turn-stopping`（跳过子代理/Teammate）按基线差分单轮最多拉回 1 次；`mode: 'off'` 时不注入该提示段并关闭体检钩子；默认被动记录 Skill 命中台账并注册只读 `context_hygiene_audit` 诊断工具，同时内置仅用户 `/context-hygiene` 显式触发的英文瘦身审计 Skill，后者 `modelInvocable: false` 不占 `<available_skills>` 预算；均可通过配置项按需关闭）。
- Shell 守卫：在 macOS/Linux 的宿主 `bash`、Windows 的 `pwsh` 以及 Windows 的 `win_bash` 上运行同一套词法守卫，默认 `mode: block`。
- `winBash`（仅 Windows `danger-full-access` 会话激活）：注册 `win_bash`（冲突回退 `bash`），执行前运行分层守卫，工具描述对齐内联脚本限制与日志重定向/`git commit -F - <<EOF` 例外，系统提示段动态感知 `ctx.jobs` 与 `enableRunInBackground`（仅在后台能力可用时展示 `run_in_background` 引导），并自动接入宿主 `ctx.jobs`（支持 `run_in_background: true` 与超时自动转后台 `promoteOnTimeout`，复用 `job_output`/`job_list`/`job_kill`）与 `ctx.shellEnv`（注入 `DSH_*`）。只要配置了有效 `bashPath` 或探测到可用 Git Bash，默认自动停用宿主与预设中的 `tool-pwsh`（无可用 Bash 时保留 `pwsh` 兜底）。

## 安装

```sh
dsh plugin --profile desktop add @chenwei116057/dsh-harness-kit
```

或挂载本地开发目录：

```sh
dsh plugin --profile desktop add link:/path/to/dsh-harness-kit
```

安装前先移除旧的 `dsh-win-bash` / `dsh-default-overrides`；插件启动时会检测到旧插件并直接报错，避免两个 shell 工具和两套提示词同时生效。

## 配置

在 profile 的 `cordis.patch.yml` 中修改 `id: dsh-harness-kit` 对应条目：

```yaml
- id: dsh-harness-kit
  config:
    includeHarnessIdentity: false
    surfaceContext: false
    patchShellSchemas: true
    disabledTools: []
    extraSystemPrompt: true
    alignCommand: true
    teamDelegation: false
    guard:
      mode: block
      allowPatterns: []
    contextHygiene:
      mode: steer
      prompt: true
      maxBytes: 12800
      maxLines: 180
      docFiles: ['AGENTS.md', 'README.md']
      skillTelemetry: true
      exposeAuditTool: true
      registerSkill: true
      statsPath: ''
    winBash:
      enabled: true
      bashPath: ''
      timeoutMs: 120000
      extraGuidance: ''
      enableRunInBackground: true
      promoteOnTimeout: true
      disablePwsh: true
```

| 配置项 | 类型 / 可选值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `includeHarnessIdentity` | `boolean` | `false` | 控制宿主 `system-prompt` 身份段 |
| `surfaceContext` | `boolean` | `false` | 控制 Web 表层提示段与 `DSH_WEB_URL` |
| `patchShellSchemas` | `boolean` | `true` | 是否在 `systemPrompt.assemble` 返回值中修补 shell 工具 Schema |
| `disabledTools` | `string[]` | `[]` | 禁用 `standard` 预设中指定的行 ID；未知 ID 会告警并跳过，不影响预设加载 |
| `extraSystemPrompt` | `boolean \| string` | `true`（内置模板） | `true`/省略用内置模板；`false` 或空串关闭；字符串覆盖 |
| `alignCommand` | `boolean \| string` | `true`（内置 `/align` 模板） | `true`/省略注册内置 `/align` 命令（`modelInvocable: false`，0 常驻 token）；`false` 或空串关闭；字符串覆盖 |
| `teamDelegation` | `boolean \| string` | `false` | `true` 启用内置 Lead/Teammate 模板（随 `agentTeams.isEnabled` 动态生效）；字符串仅覆盖 Lead 模板；`false`/空串关闭 |
| `guard.mode` | `'block' \| 'note' \| 'off'` | `'block'` | 跨平台守卫：对 `bash`/`pwsh` 与 `win_bash` 统一生效 |
| `guard.allowPatterns` | `string[]` | `[]` | 放行特殊命令的正则白名单 |
| `contextHygiene.mode` | `'steer' \| 'off'` | `'steer'` | `steer` 在根会话注入 `## Context Hygiene` 提示段并在编辑 `docFiles` 时按基线差分即时提醒，同时在根代理 `agent/turn-stopping` 单轮最多拉回 1 次；`off` 不注入提示段并关闭钩子 |
| `contextHygiene.prompt` | `boolean \| string` | `true`（内置模板） | `true`/省略用内置 `## Context Hygiene`（对子代理/Teammate 自动置空）；`false` 或空串关闭提示段而保留体检钩子；字符串覆盖 |
| `contextHygiene.maxBytes` / `maxLines` | `number` | `12800` / `180` | 仅约束根 `AGENTS.md` 体积与行数（`README.md` 仅查死链/死路径） |
| `contextHygiene.docFiles` | `string[]` | `['AGENTS.md', 'README.md']` | 参与上下文健康检查的文档列表 |
| `contextHygiene.skillTelemetry` | `boolean` | `true` | 被动统计 `skill` 工具与 `/<name>` 命中率至 `~/.dsh/context-hygiene-stats.json` |
| `contextHygiene.exposeAuditTool` | `boolean` | `true` | 默认注册只读 `context_hygiene_audit` 诊断工具（设为 `false` 可省去该工具 schema 的常驻 token 开销） |
| `contextHygiene.registerSkill` | `boolean` | `true` | 注册仅用户 `/context-hygiene` 触发的存量瘦身与 Skill 审计工作流（`modelInvocable: false`） |
| `contextHygiene.statsPath` | `string` | `~/.dsh/context-hygiene-stats.json` | Skill 命中统计台账文件路径 |
| `winBash.enabled` | `boolean` | `true` | 仅 Windows 生效，关闭后不注册 `win_bash` |
| `winBash.bashPath` | `string` | 自动探测 | 显式指定 Git Bash 路径（拒绝 WSL 启动桩） |
| `winBash.timeoutMs` | `number` | `120000` | 默认超时毫秒，上限 `600000`，必须 `>= 1` |
| `winBash.extraGuidance` | `string` | `''` | 追加到 `win_bash` 提示段的额外说明 |
| `winBash.enableRunInBackground` | `boolean` | `true` | 宿主挂载 `ctx.jobs` 时是否开放 `run_in_background` |
| `winBash.promoteOnTimeout` | `boolean` | `true` | 前台调用超时后是否自动转为后台作业而非直接杀树（依赖 `enableRunInBackground` 与 `ctx.jobs`） |
| `winBash.disablePwsh` | `boolean` | `true` | Windows 上存在可用 Bash 时，是否自动停用宿主与预设中的 `tool-pwsh`（无可用 Bash 时自动保留 `pwsh`） |
| `winBash.guard` | `{ mode, allowPatterns }` | — | 兼容旧配置的别名；顶层 `guard` 优先 |

`guard` 是跨平台配置；`winBash.guard` 仅作为旧配置兼容回退。`winBash.*` 仍只影响 Windows 侧 `win_bash` 与 `tool-pwsh` 自动替代。

`teamDelegation` 与 `extraSystemPrompt` 是两个独立 section：前者只在 `agentTeams.isEnabled(agent)` 为真时才动态渲染，Lead 获得委派决策与验收规范，Teammate 仅获得精简边界约束；非 Team 会话与未挂载 `agentTeams` 的环境返回空串（0 token 成本），因此可在 profile 中放心设置 `teamDelegation: true`。

## Shell 守卫规则与防误拦机制

守卫由 `lib/guard.js` 提供词法解析，并分两层接入：

- 宿主 `bash`/`pwsh`：注册 `tools/pre-execute`，在工具执行前返回 `deny`（`POLICY_BLOCKED`）；`note` 模式与冗余前导 `cd <dir> &&` 提醒（`leadingCdNote`）通过 `tools/post-execute` 在常规文本结果末尾追加 `[note: ...]`（若下游 `accept` 携带结构化 `value` 或已出错则跳过，避免破坏宿主结果校验）。
- `win_bash`：在 `runCall()` 内直接调用 `evaluateCommandGuard()`，对 `command` 与 `script_path` 读取到的脚本内容都进行扫描；命中时返回结构化 `POLICY_BLOCKED`，不启动子进程。

词法扫描会跳过单双引号、反斜杠转义、heredoc 正文与 `#` 注释，并识别 `;`/`&`/`&&`/`||`/`|`/换行分隔的语句和管道下游消费者。已覆盖的绕过写法包括：命令路径与 `.exe` 后缀、`\grep`、`timeout`/`nice`/`stdbuf`/`nohup`/`env -i`/`command -p`/`exec` 前缀、`bash -l -c`/`pwsh -Command`、`$()` 与反引号、`xargs grep`、`grep -h`、`echo ${#x}; cat ...`、`gr"ep"` 词内引号、`< file` 前置输入重定向、`git --no-optional-locks`/`--git-dir` 全局参数、`tree`/`fd`/`nl`/`less`/`more`、`ls -la`、PowerShell `Get-Content`/`Select-String`/`Get-ChildItem` 及别名，以及 `script_path`。

| 级别 | 命中命令 | 放行例外（不误拦） |
| --- | --- | --- |
| **硬拦截 (`POLICY_BLOCKED`)** | `grep`/`egrep`/`fgrep`/`rg`/`git grep`、`cat`、`head`/`tail`、`sed -n '<行>p'`、`find`、`git ls-files`、`ls`、`tree`/`fd`、`nl`/`less`/`more`、PowerShell `Get-Content`/`Select-String`/`Get-ChildItem` 及别名 | `git log \| grep fix` 等下游过滤、`grep -q ... && ...` / `if grep -q` 条件分支、`cat file \| <非查看型 CLI>`（如 `sqlite3`/`curl`）、`Get-Content schema.sql \| sqlite3`、`Get-ChildItem dist \| Remove-Item`、`cat a b > c` 拼接、`cat <<EOF \| cmd`、`head -c`/`tail -c` 字节切片、`find -delete`/`-exec`/`\| xargs wc/echo`、`git ls-files \| xargs wc/echo`、`fd -x`/`fd -X`/`fd --exec-batch`、`--help`/`--version`；当复合命令已经出现构建/测试/包管理等实质动作时，`ls` 降级为软提醒 |
| **软提醒 (`[note: ...]`)** | `sed -i`/通用 `sed`、`awk`、`wc`、`cat <<EOF > file`、含文件 I/O 的 `node -e`/`python -c`、与实质构建命令混排的 `ls`（如 `npm run build && ls dist`）、开头冗余 `cd <dir> &&` | 管道消费者、`xargs wc`/`xargs echo`、`script_path` 脚本内的普通构建命令 |
| **会话感知门控** | — | 当会话缺少某替代专用工具（例如无 `grep`）时，自动放行对应命令行，避免锁死会话 |

守卫是静态词法层，无法覆盖 `eval`、shell alias、运行时拼接的命令名或编译后的程序；这类动态调用仍应靠提示词纪律约束。

## Windows 实机验证清单

1. 全权限会话运行 `win_bash`：`command: 'uname -s; pwd'` 返回 MSYS 环境与工作区目录，且默认仅暴露 `win_bash`（`pwsh` 已自动停用；无可用 Git Bash 时自动回退保留 `pwsh`）。
2. 后台常驻与超时转后台：`run_in_background: true` 启动常驻进程后立即返回 `jobId`，可通过 `job_output` / `job_kill` 查日志与停止；长耗时前台命令超过 `timeoutMs` 自动转入后台并携带当前输出。
3. 守卫硬拦：`command: 'grep -rn foo src/'`（无论前后台）返回 `[POLICY_BLOCKED; effects: none; retry: after-input-change]` 且不启动子进程。
4. `script_path` 硬拦：脚本内容含 `grep -rn foo src/` 时同样返回 `POLICY_BLOCKED`，消息带脚本路径。
5. 防误拦放行：`git log | grep fix`、`cat schema.sql | sqlite3 app.db` 正常执行。
6. 混合命令降级：`npm run build && ls dist` 正常执行并在末尾附 `[note: avoid "ls" in win_bash ...]`。

## macOS/Linux 实机验证清单

1. 在具备 `grep` 的会话调用宿主 `bash`：`command: 'grep -rn foo src/'` 应被 `tools/pre-execute` 拒绝，提示使用 `grep` 工具。
2. `command: 'git status'` 正常执行。
3. `mode: note` 下 `command: 'cat a.js'` 正常执行，结果末尾出现 `[note: ...]`。
4. `mode: off` 下不注册任何 Shell 守卫监听器。
