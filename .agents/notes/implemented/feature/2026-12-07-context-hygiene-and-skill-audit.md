# Agent Note: 为 dsh-harness-kit 引入上下文保鲜门禁与 Skill 审计子系统（context-hygiene）

Status: implemented

## Problem

在多仓库长期使用 AI 编码助手的过程中，仅靠人工维护 `AGENTS.md` 与 `SKILL.md` 会不可避免地出现上下文腐化。以 `DNSHelper` 仓库的实测审计（2026-12-07）为例，暴露出四类典型问题：

1. **常驻文档膨胀并触发宿主静默截断**：根 `AGENTS.md` 膨胀至 `27,831` 字节，导致部分宿主在注入规则时直接截断末尾 `3,887` 字节（验证命令表后半段与项目事实基准全部丢失），同时文中混入相互冲突的历史描述（如已删除的 `TunListener`、RDB 留痕键、已下线的用户协议线上链接以及易腐的硬编码行号）。
2. **散文约束与真实 CI/门禁脱节**：多个已明确写进散文的架构约束缺乏仓库级静态门禁，且散文与代码矛盾时模型极易采信过期散文。
3. **本地 Skills 规模失控且缺乏使用率观测**：`DNSHelper` 挂载了 10 个本地 Skill（约 `1.76 MB`），每次会话都消耗常驻描述预算，却没有工具观测哪些 Skill 真正被触发、哪些长期沦为僵尸依赖。
4. **一次性大扫除无法治本**：人工清理虽然将 `DNSHelper` 的 `AGENTS.md` 压减至 `12,110` 字节（提交 `acb44c57`），但缺少自动化机制后老项目仍会沉积过时散文，而存量老仓库直接开启强硬拉回又会在日常改码时反复打断模型。

结合外部实证研究与本机 DSH `0.2.3-alpha.4` 源码核实结果：
- **ETH Zurich（arXiv:2602.11988）**：长常驻上下文文件平均增加约 `~20%` 推理成本；
- **Vercel（2026-01）**：纯按需 Skill 有 `56%` 概率不被模型主动调用，高危短红线不能只藏在 Skill 背后；
- **Sulat 对 poteto（`/no-prose`）复现反例**：盲目按总分裁剪会误删「仅存在于散文、代码找不到」的关键业务规则（从 `30/30` 跌至 `4/30`）；
- **DSH `0.2.3-alpha.4` 原生能力**：`@deepseek-ai/dsh-tools` 提供 `tools/post-execute`（支持 `additionalContexts?: UserMessage[]`）与 `tools/result`（`@mode emit`）；`@deepseek-ai/dsh-agent` 提供 `agent/turn-stopping`（`@mode serial`，支持 `agent.steer()`）；`@deepseek-ai/dsh-skill` 提供 `ctx.skills.register()`（支持 `modelInvocable: false, userInvocable: true`）与 `ctx.skills.list()`；`@deepseek-ai/dsh-tool-skill` 通过 `skill` 工具与 `session/event`（`source.kind === 'skill-invocation'`）两条通道触发 Skill。

## Decision

在 [@chenwei116057/dsh-harness-kit](../../../../package.json) 内新增零外部依赖的正交子系统 `context-hygiene`（[lib/context-hygiene.js](../../../../lib/context-hygiene.js)、[lib/context-guard.js](../../../../lib/context-guard.js) 与 [lib/config.js](../../../../lib/config.js)），完全依托 DSH 原生 Hook 与运行时 Skill 机制落地，对 [lib/shell-guard.js](../../../../lib/shell-guard.js) 与 [lib/win-bash.js](../../../../lib/win-bash.js) 保持零代码侵入：

1. **纯标准库健康引擎与项目级覆写**（[lib/context-hygiene.js](../../../../lib/context-hygiene.js)）：
   - 仅使用 `node:fs`、`node:path`、`node:os`、`node:crypto`、`node:child_process`，实现 `checkContextHealth(cwd, options)`。
   - **体积/行数上限仅作用于 `AGENTS.md`**：默认 `maxBytes: 12800`、`maxLines: 180` 仅约束根 `AGENTS.md`；`docFiles` 中的其余文档（如 `README.md`）仅做死路径与死链接检查，避免误拦正常长篇说明。
   - **防误报与快速剪枝**：剥离围栏代码块与 HTML 注释后提取相对链接和反引号仓内路径，结合已知后缀、顶层目录存在性与 `.context-hygiene.json` `ignorePaths` 过滤 URL、`@scope/pkg`、CLI 参数、`<占位符>` 与 `read/write` 等斜杠短语；`checkGitStatus: true` 通过 `git status --porcelain` 跳过无结构增删或文档/脚本变动的普通改码。
2. **三组 DSH 原生 Hook 闭环与存量基线差分**（[lib/context-guard.js](../../../../lib/context-guard.js)）：
   - **改文档即时提示（`tools/post-execute`）**：`mode !== 'off'` 时，当 `write`/`edit`/`apply_patch` 成功触及 `docFiles`，立即运行 `checkContextHealth` 并通过 `PostToolDecision.additionalContexts` 注入 `form: 'notice'` 提醒，不触碰 `decision.value` 或 `decision.content`。
   - **存量基线差分防骚扰 + 单轮最多拉回 1 次（`tools/pre-execute` + `tools/result` + `agent/turn-stopping`）**：`mode === 'steer'` 时，在首个变更工具（`write`/`edit`/`apply_patch`/`bash`/`pwsh`/`win_bash`）执行前按 `(agent, cwd)` 缓存一次基线快照；`tools/result` 标记脏轮次；`agent/turn-stopping` 先清脏标记再校验 `steeredTurn === turn`（防止脏标记泄漏到下一轮），调用 `diffContextHealth(baseline, current)` 仅对**本轮新增或继续膨胀**的问题触发一次 `agent.steer()`，存量历史欠债不打断日常业务开发。
   - **非本地环境跳过**：检测到 `exec.environment !== undefined` 或 `workingDirectory.environment(agent.session) !== undefined` 时跳过本地磁盘检查。
3. **内置 `userInvocable` 专项清理 Skill（`/context-hygiene`）**：
   - `registerSkill: true`（默认开启）时通过 `ctx.inject(['skills'], ...)` 注册 `context-hygiene` 运行时 Skill，配置 `invocation: { modelInvocable: false, userInvocable: true }`——日常对话不进入 `<available_skills>`（`0` 常驻 token 开销），在存量老项目输入 `/context-hygiene` 即按三桶分类（删废话 / 迁 CI / 保护纯散文业务红线）与 6 条精简法则执行专项重构并给出 Skill 清理建议。
4. **双通道 Skill 被动埋点与按需审计出口**：
   - `skillTelemetry: true` 时在 `tools/result`（`exec.name === 'skill'`）与 `session/event`（`event.data.source.kind === 'skill-invocation'`）串行增量写入白名单台账 `~/.dsh/context-hygiene-stats.json`（仓库路径经 `sha256` 截断为 16 位不可逆摘要，严禁记录原始路径、源码或 prompt）。
   - `exposeAuditTool` 默认 `false`（零常驻 schema 开销）；开启后注册只读 `context_hygiene_audit` 工具，消费 `ctx.skills.list()` 与 `auditSkills()` 输出体积与僵尸候选清单（`modelInvocable: false` 技能排除在僵尸之外）。

## Architecture and Module Design

### 1. 模块与数据流

```text
@chenwei116057/dsh-harness-kit (Node >= 22, 零外部运行时依赖 ESM)
├── index.js                      # 保持顶层 inject = ['loader', 'agentPresets']，子级挂载 applyContextGuard
├── lib/
│   ├── config.js                 # 新增 contextHygiene 配置段（默认值与 '~standard' Schema 校验）
│   ├── context-hygiene.js        # 纯标准库核心引擎：checkContextHealth / diffContextHealth / auditSkills / 台账读写
│   ├── context-guard.js          # DSH 原生 Hook 接线、/context-hygiene 注册、context_hygiene_audit 工具
│   ├── shell-guard.js            # 零改动
│   └── win-bash.js               # 零改动
└── test/
    └── context-hygiene.test.mjs  # 配置校验、引擎正反例、基线差分、Hook 与埋点审计测试
```

```mermaid
flowchart LR
  subgraph Hooks["DSH 原生 Hook (0.2.3-alpha.4)"]
    Pre["tools/pre-execute (首次基线快照)"]
    Post["tools/post-execute (write/edit/apply_patch 改 docFiles)"]
    Res["tools/result (变更标记 + exec.name === 'skill')"]
    Stop["agent/turn-stopping ({ agent, turn, signal })"]
    Sess["session/event (skill-invocation)"]
  end

  subgraph Guard["lib/context-guard.js"]
    Notice["additionalContexts (form: 'notice')"]
    Steer["agent.steer() (每轮最多 1 次)"]
    Telemetry["串行白名单统计写入"]
    SkillReg["/context-hygiene (modelInvocable: false)"]
    AuditEntry["context_hygiene_audit (exposeAuditTool)"]
  end

  subgraph Core["lib/context-hygiene.js"]
    H["checkContextHealth()"]
    D["diffContextHealth()"]
    S["auditSkills()"]
    Stats["~/.dsh/context-hygiene-stats.json"]
  end

  Pre -->|"缓存 baseline"| D
  Post --> H
  H --> Notice
  Res -->|"dirty = true"| Stop
  Stop --> H
  H --> D
  D -->|"hasNewErrors"| Steer
  Res -->|"skill 工具命中"| Telemetry
  Sess -->|"/skill 命中"| Telemetry
  Telemetry --> Stats
  Stats --> S
  AuditEntry --> H
  AuditEntry --> S
```

### 2. 配置面（[lib/config.js](../../../../lib/config.js)）

| 字段 | 类型 / 可选值 | 默认 | 说明 |
| --- | --- | --- | --- |
| `contextHygiene.mode` | `'steer' \| 'note' \| 'off'` | `'note'` | `note` 仅在编辑 `docFiles` 时附加 `additionalContexts` 提醒；`steer` 额外启用 `agent/turn-stopping` 基线差分拉回 |
| `contextHygiene.maxBytes` / `maxLines` | `number >= 1` | `12800` / `180` | 仅作用于根 `AGENTS.md` |
| `contextHygiene.docFiles` | `string[]` | `['AGENTS.md', 'README.md']` | 参与体检的文档列表 |
| `contextHygiene.skillTelemetry` | `boolean` | `false` | 双通道被动写入 Skill 命中台账 |
| `contextHygiene.exposeAuditTool` | `boolean` | `false` | 按需暴露只读 `context_hygiene_audit` 工具 |
| `contextHygiene.registerSkill` | `boolean` | `true` | 注册仅用户 `/context-hygiene` 显式调用的清理工作流 |
| `contextHygiene.statsPath` | `string` | `''`（`~/.dsh/context-hygiene-stats.json`） | 台账路径覆写 |

## Alternatives considered

### 1. 拆分为独立 DSH 插件（如 `dsh-context-hygiene`）而非集成进 `dsh-harness-kit`
- **最强理由**：模块职责物理隔离，插件可独立启停和发版。
- **否决原因**：内网开发机与日常桌面端需要额外维护第二个插件、第二份 `cordis.patch.yml` 条目与离线 `.tgz` 包；在单插件内以独立 `lib/context-hygiene.js` + `lib/context-guard.js` 挂载且默认零侵入既有模块，运维成本更低。

### 2. 在 `tools/pre-execute` 中拦截 `git commit` 命令
- **最强理由**：无需依赖 `agent/turn-stopping` 或 `@deepseek-ai/dsh-llm`，只在写入 git 历史前把关。
- **否决原因**：覆盖面窄（不提交的改动与人工提交漏检），需侵入 `win-bash.js` 与 `shell-guard.js` 解析命令，且在 `git add && git commit` 场景读取 `git diff --cached` 存在暂存区时序竞态；DSH `0.2.3-alpha.4` 原生 `tools/post-execute` + `agent/turn-stopping` 方案无 shell 解析且零暂存区竞态。

### 3. 保留跨 Harness 独立 CLI + Git `pre-commit` + `magpie` 封装
- **最强理由**：可同时覆盖 Antigravity、Claude Code、Codex 与本地人工终端。
- **否决原因**：明确收窄为仅落地 DSH 插件；移除独立 CLI、Git Hook 脚本与外部 `magpie` Skill，实现装上 DSH 插件即全仓库生效。

### 4. `steer` 模式不做基线差分，直接检查全量存量错误
- **最强理由**：实现更简单，可以倒逼模型顺手把历史坏账一起修掉。
- **否决原因**：存量老仓库 `AGENTS.md` 若历史超标（如 `27 KB`），普通修 bug 也会每轮被 `agent.steer()` 强行拉回并污染业务提交，同时缺乏三桶审计流程极易误删纯散文业务红线；拆分「基线差分防回潮 + 用户 `/context-hygiene` 专项大扫除」更安全。

### 5. 无条件常驻注册审计工具与自动触发型 Skill
- **最强理由**：模型随时可自行调用审计工具和清理指南。
- **否决原因**：常驻 tool definition 与 `modelInvocable: true` 的 Skill 描述每轮都消耗系统提示词预算，违背削减常驻上下文成本的初衷；改为 `exposeAuditTool: false` 默认关闭 + `modelInvocable: false` 用户显式 `/context-hygiene`。

## Consequences

- **收益**：
  - 零外部依赖，开箱即在本地与公司内网 DSH 生效，对 `lib/shell-guard.js`、`lib/win-bash.js` 与 `lib/overrides.js` 零侵入；
  - 日常 `mode: 'note'` + `modelInvocable: false` + `exposeAuditTool: false` 下对正常会话 `0` 常驻 token 负担、零打扰；
  - 存量项目既不会被历史欠债反复 `steer` 骚扰，又能随时通过 `/context-hygiene` 执行三桶瘦身与僵尸 Skill 评估。
- **代价与限制**：
  - 依赖目标版本 DSH 维持 `tools/post-execute`（`additionalContexts`）、`tools/result`、`agent/turn-stopping`、`session/event`（`skill-invocation`）及 `ctx.skills` 签名（已全部做存在性检查与容错降级）；
  - 目前仅在单测模拟宿主上下文上验证，真实 DSH CLI/桌面端会话中的 `agent/turn-stopping`、`additionalContexts` 渲染与 `/context-hygiene` 触发仍需安装插件后实机复验，且需积累 2–4 周真实命中数据再做僵尸 Skill 退场。

## Verification

- `npm run check`：全仓 `node --check` 覆盖 `index.js`、`lib/*.js`、`test/*.mjs` 通过。
- `npm test`：37/37 用例通过（包含 [test/context-hygiene.test.mjs](../../../../test/context-hygiene.test.mjs) 新增的 11 组用例与 [test/plugin.test.mjs](../../../../test/plugin.test.mjs) 全部 26 组既有回归用例）。
- `npm pack --dry-run`：确认发布包体包含 `lib/context-hygiene.js` 与 `lib/context-guard.js`，排除 `test/` 与 `.agents/`。
- 运行 `write-notes-like-deepseek` 校验脚本确认目录树、格式、相对链接与归档检查全部通过。

## Related notes

- [收敛 contextHygiene 为默认 steer 模式并补齐系统提示词维护规则](./2026-12-08-context-hygiene-steer-default-and-prompt-rule.md)：部分取代本笔记中 `mode: 'note'` 默认值、保留 `note` 模式、`skillTelemetry`/`exposeAuditTool` 默认 `false` 以及不向常驻系统提示词增加维护规则的设定。
- [合并提示词覆写与带守卫的 Windows Bash 为 dsh-harness-kit](../architecture/2026-12-01-dsh-harness-kit-unified-plugin.md)：沿用其中确立的防循环依赖接线顺序与容错导入降级原则。
- [按安全审查加固 Shell 守卫与插件生命周期](../bug-fix/2026-12-01-shell-guard-review-fixes.md)：沿用 `tools/post-execute` 不篡改 `decision.value` 的结构化边界约束。
