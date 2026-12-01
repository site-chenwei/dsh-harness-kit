# dsh-harness-kit

将系统提示词与预设覆写（原 `dsh-default-overrides` 能力）、Shell Schema 约束，以及 Windows 下的受守卫 Git Bash 工具（原 `dsh-win-bash` 能力）合并为一个统一 DeepSeek Harness 插件。

## 默认行为（开箱即用）

零配置安装后默认开启以下行为（均可逐项关闭或覆盖）：

- `includeHarnessIdentity: false`：隐藏宿主身份开场白。
- `surfaceContext: false`：停用 `harness-dev-context` 并在 `systemPrompt.assemble` 阶段过滤 `harness:source` 与 `app:web-surface`。
- `patchShellSchemas: true`：当会话存在 `glob`/`grep`/`read`/`edit`/`write` 时，清理 `bash`/`pwsh`/`win_bash` 描述里的 `"ls"` 示例并补充专用工具优先提示。
- `extraSystemPrompt`：在 `order: 200` 注入内置 `## Execution, Reasoning & Code Discipline` 提示段（涵盖并行工具调用、专用工具优先、检索收敛、即决行动、单点验证与熔断、极简编码纪律）。
- `winBash`（仅 Windows `danger-full-access` 会话激活）：注册 `win_bash`（冲突回退 `bash`），并在执行前运行分层守卫（默认 `mode: block`）。

## 安装

```sh
dsh plugin --profile desktop add dsh-harness-kit
```

或挂载本地开发目录：

```sh
dsh plugin --profile desktop add link:/path/to/dsh-harness-kit
```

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
    winBash:
      enabled: true
      bashPath: ''
      timeoutMs: 120000
      extraGuidance: ''
      guard:
        mode: block
        allowPatterns: []
```

| 配置项 | 类型 / 可选值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `includeHarnessIdentity` | `boolean` | `false` | 控制宿主 `system-prompt` 身份段 |
| `surfaceContext` | `boolean` | `false` | 控制 Web 表层提示段与 `DSH_WEB_URL` |
| `patchShellSchemas` | `boolean` | `true` | 是否在 `assemble` 阶段修补 shell 工具 Schema |
| `disabledTools` | `string[]` | `[]` | 禁用 `standard` 预设中指定的行 ID |
| `extraSystemPrompt` | `boolean \| string` | `true`（内置模板） | `true`/省略用内置模板；`false` 或空串关闭；字符串覆盖 |
| `winBash.enabled` | `boolean` | `true` | 仅 Windows 生效，关闭后不注册 `win_bash` |
| `winBash.bashPath` | `string` | 自动探测 | 显式指定 Git Bash 路径（拒绝 WSL 启动桩） |
| `winBash.timeoutMs` | `number` | `120000` | 默认超时毫秒，上限 `600000` |
| `winBash.extraGuidance` | `string` | `''` | 追加到 `win_bash` 提示段的额外说明 |
| `winBash.guard.mode` | `'block' \| 'note' \| 'off'` | `'block'` | `block` 硬拦高确定性查看命令；`note` 仅软提醒；`off` 关闭 |
| `winBash.guard.allowPatterns` | `string[]` | `[]` | 放行特殊命令的正则白名单 |

## `win_bash` 守卫规则与防误拦机制

守卫先通过词法扫描跳过单双引号、反斜杠转义、heredoc 正文与 `#` 注释，再识别每条顶层语句的管道头部与下游消费者：

| 级别 | 命中命令 | 放行例外（不误拦） |
| --- | --- | --- |
| **硬拦截 (`POLICY_BLOCKED`)** | `grep`/`egrep`/`fgrep`/`rg`/`git grep`、`cat`、`head`/`tail`、`sed -n '<行>p'`、`find`、`git ls-files`、`ls`（纯列举） | `git log \| grep fix` 等下游过滤、`grep -q ... && ...` / `if grep -q` 条件分支、`cat file \| <非查看型 CLI>`（如 `sqlite3`/`curl`）、`cat a b > c` 拼接、`cat <<EOF \| cmd`、`head -c`/`tail -c` 字节切片、`find -delete`/`-exec`/`\| xargs`、`git ls-files \| xargs`、`--help`/`--version` |
| **软提醒 (`[note: ...]`)** | `ls -l`（元信息查看）、`sed -i`/通用 `sed`、`awk`、`cat <<EOF > file`、含文件 I/O 的 `node -e`/`python -c`、与实质构建命令混排的查看命令（如 `npm run build && ls dist`）、开头冗余 `cd <dir> &&` | `script_path` 外部脚本不受限 |
| **会话感知门控** | — | 当 `systemPrompt.assemble` 记录到当前会话缺少某替代专用工具（例如无 `grep`）时，自动放行对应命令行，避免锁死会话 |

## Windows 实机验证清单

1. 全权限会话运行 `win_bash`：`command: 'uname -s; pwd'` 返回 MSYS 环境与工作区目录。
2. 守卫硬拦：`command: 'grep -rn foo src/'` 返回 `[POLICY_BLOCKED; effects: none; retry: after-input-change]` 且不启动子进程。
3. 防误拦放行：`git log | grep fix`、`cat schema.sql | sqlite3 app.db` 正常执行。
4. 混合命令降级：`npm run build && ls dist` 正常执行并在末尾附 `[note: avoid "ls" in win_bash ...]`。
5. 受限沙箱调用返回 `EXECUTOR_UNAVAILABLE`。
