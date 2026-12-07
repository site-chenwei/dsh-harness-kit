# Agent Note: 为 dsh-harness-kit 引入上下文保鲜门禁与 Skill 审计子系统（context-hygiene）

Status: proposed

## Problem

在多仓库长期使用 AI 编码助手的过程中，仅靠人工维护 `AGENTS.md` 与 `SKILL.md` 会不可避免地出现上下文腐化。以 `DNSHelper` 仓库的实测审计（2026-12-07）为例，暴露出四类典型问题：

1. **常驻文档膨胀并触发宿主静默截断**：根 `AGENTS.md` 膨胀至 `27,831` 字节，导致部分宿主在注入规则时直接截断末尾 `3,887` 字节（验证命令表后半段与项目事实基准全部丢失），同时文中混入相互冲突的历史描述（如已删除的 `TunListener`、RDB 留痕键、已下线的用户协议线上链接以及易腐的硬编码行号）。
2. **散文约束与真实 CI/门禁脱节**：多个已明确写进散文的架构约束（如 UI 禁导 `ConfigStore`、`services/` 禁导 `extension/`、25 个已物理删除符号防复活）缺乏仓库级静态门禁；部分已有的 C++ 单测与 Schema 检查也未全部接入 CI workflow，文案红线脚本仍停留在 warn-only 且词表滞后。
3. **本地 Skills 规模失控且缺乏使用率观测**：`DNSHelper` 通过 `.git/info/exclude` 挂载了 10 个本地 Skill（磁盘约 `1.76 MB`），每次会话都消耗常驻描述预算，但没有任何工具统计哪些 Skill 真正被触发、哪些长期沦为僵尸依赖。
4. **一次性大扫除无法治本**：人工清理虽然将 `DNSHelper` 的 `AGENTS.md` 压减至 `12,110` 字节并补齐门禁（提交 `acb44c57`），但若缺少自动化检查机制，新项目或数月后的老项目仍会重新沉积过时散文。

结合外部实证研究与工程实践（详见 `DNSHelper` 仓库 `reports/agents-md-management-comparison-2026-12-07.md` 及 Matt Pocock `writing-for-agents` 实查），方案必须同时满足以下约束与反例教训：

- **ETH Zurich（arXiv:2602.11988）**：长常驻上下文文件平均增加约 `~20%` 推理成本，且由 LLM 自动生成的概述文件对任务成功率并无正向提升甚至略降。
- **Vercel（2026-01）**：纯靠按需 Skill 触发参考知识时，有 `56%` 的测试运行根本不会主动调用 Skill——必须遵守的高危短红线不能只藏在指针或 Skill 背后。
- **Sulat 对 poteto（`/no-prose`）提示词的复现反例**：按总分门槛做盲测消融，会误删「仅存在于散文、代码里找不到」的关键业务规则（测试中从 `30/30` 跌至 `4/30`）；同时，陈旧散文一旦与代码矛盾，模型有 `7/15` 概率优先采信错散文而写错代码。
- **OpenAI Harness Engineering / HumanLayer / Matt Pocock**：根 `AGENTS.md` 应是短小精准的地图/目录，保鲜必须依靠机械检查而非让模型“每次会话结束后自觉改文档”（散文催更只会诱发流水账膨胀）。

**纯 DSH 落地约束与宿主核实事实（决定架构形态）**：

- **聚焦 DeepSeek Harness（本机与公司内网开发机）**：不考虑跨 Harness 复用，开插件即在所有目标仓库生效，免去项目级初始化与 Git Hook 维护成本。
- **零外部依赖与离线交付**：继续遵循 Node `>=22` ESM 与零第三方运行时依赖约束，支持通过 `npm pack` 生成单一 `.tgz` 离线包或 `dsh plugin add link:...` 在内网开发机开箱安装。
- **已核实 DSH `0.2.3-alpha.4` 原生 Hook 能力**：实查本机 `@deepseek-ai/dsh` 源码确认：`dsh-agent-instructions` 默认加载 `['AGENTS.md', 'CLAUDE.md']`（及 `*.local.md`）并按 `maxBytes` 截断每条指令链；`@deepseek-ai/dsh-tools` 提供 `tools/post-execute`（支持 `additionalContexts?: UserMessage[]`）与 `tools/result`（`@mode emit`）；`@deepseek-ai/dsh-agent` 提供串行轮次收尾钩子 `agent/turn-stopping`（`@mode serial`，支持 `agent.steer()`）；`@deepseek-ai/dsh-tool-skill` 通过 `skill` 工具调用与 `session/event`（`source.kind === 'skill-invocation'`）两条通道触发 Skill，且 `ctx.skills.list()` 直接返回已合并的 `SkillSummary[]`。
- **对既有守卫零侵入**：直接挂载进 [@chenwei116057/dsh-harness-kit](../../../../package.json) 的 Cordis 生命周期，无需再拦截 `git commit`，也无需修改 [lib/win-bash.js](../../../../lib/win-bash.js) 与 [lib/shell-guard.js](../../../../lib/shell-guard.js)。

## Proposal

在 `dsh-harness-kit` 内新增正交的上下文保鲜与 Skill 审计子系统（`context-hygiene`），围绕三层上下文模型提供自动化体检、轮次收尾与 Skill 观测能力：

1. **第一层（确定性门禁，零散文）**：可由类型系统、linter、结构门禁或测试验证的规则留在项目 CI 与脚本，不堆进 `AGENTS.md`。
2. **第二层（常驻根 `AGENTS.md`，目标 `6–12 KB`）**：仅保留模块代码导航表、门禁无法覆盖的架构不变量、不可约简的高危业务/合规直白红线，以及最小验证命令与项目事实基准；由插件守卫体积上限与路径/链接鲜活度。
3. **第三层（按需渐进披露与僵尸退场）**：决策历史与被否方案留在 `.agents/notes/` 与 `docs/`；低频工作流留在 Skill 中，依靠 DSH 被动观测识别长期未使用的僵尸 Skill。

彻底移除 `git commit` 命令行拦截（`tools/pre-execute` 解析 shell）以及 `bin/` CLI、Git `pre-commit`、`magpie` 跨端封装，完全基于已核实的 DSH `0.2.3-alpha.4` 三组原生 Hook 分两期落地：

- **一期：文档健康引擎 + 即时提示与轮次兜底（`lib/context-hygiene.js` + `lib/context-guard.js`）**：
  1. **改文档即时提示（`tools/post-execute`）**：当 `write` / `edit` / `apply_patch` 成功修改了 `docFiles`（如 `AGENTS.md`、`README.md`）时，立即在本地工作区运行 `checkContextHealth`；若发现超体积或死路径，通过 `PostToolDecision.additionalContexts` 注入 `form: 'notice'` 的 `UserMessage`（由容错加载的 `@deepseek-ai/dsh-llm` `createUserMessage` 构造），既兼容 `decision.value` 又不破坏工具 diff 渲染卡片。
  2. **轮次收尾兜底（`tools/result` + `agent/turn-stopping`）**：`tools/result`（`@mode emit`）轻量标记本轮是否成功执行过变更类工具（`write`/`edit`/`apply_patch`/`bash`/`pwsh`/`win_bash`，天然覆盖 `win_bash` 且零代码侵入）；`agent/turn-stopping`（`@mode serial`，载荷 `{ agent, turn, signal }`）仅在本轮发生过变更且未拉回过时运行一次 `checkContextHealth`——零问题无感放行，仅在 `mode === 'steer'` 且命中硬问题时调用 `agent.steer(...)` 拉回续跑 1 步（单轮严格上限 1 次，杜绝死循环）。
- **二期：Skill 被动埋点与按需审计出口**：
  3. **Skill 被动埋点与目录盘点（`tools/result` + `session/event` + `ctx.skills.list`）**：复用 `tools/result`（`exec.name === 'skill' && !result.isError`）捕获模型自主调用，配合 `session/event`（`event.type === 'user/message' && event.data?.source?.kind === 'skill-invocation'`）捕获用户 `/<name>` 显式触发，将白名单字段增量写入 `~/.dsh/context-hygiene-stats.json`；目录盘点直接弱读 `ctx.get?.('skills')?.list({ cwd, scope: agent })`，按配置开关 `exposeAuditTool`（默认关闭）暴露只读审计工具消费统计结果与 `auditSkills`。

## Architecture and Module Design

### 1. 插件内模块拓扑与数据流

```text
@chenwei116057/dsh-harness-kit (Node >= 22, 零外部运行时依赖 ESM)
├── index.js                      # 保持顶层 inject = ['loader', 'agentPresets'] 不变，子级挂载 context-guard
├── cordis.patch.yml              # 保持既有注入契约
├── lib/
│   ├── config.js                 # 新增 contextHygiene 配置段、默认值归一化与 '~standard' Schema 校验
│   ├── context-hygiene.js        # 纯标准库核心引擎：checkContextHealth() + auditSkills()
│   ├── context-guard.js          # DSH 原生 Hook 接线层（tools/post-execute, tools/result, agent/turn-stopping, session/event）
│   ├── overrides.js              # 保持既有提示词覆写与 dshHarnessKitReady 机制
│   ├── shell-guard.js            # 零改动：既有词法 Shell 守卫保持完全独立
│   └── win-bash.js               # 零改动：win_bash 经 ctx.tools.register 注册，天然进入 tools/result
└── test/
    └── context-hygiene.test.mjs  # 正反例 fixture、additionalContexts、单轮 steer 防循环与 telemetry 测试
```

控制与数据流如下：

```mermaid
flowchart LR
  subgraph Hooks["DSH 原生 Hook (0.2.3-alpha.4)"]
    Post["tools/post-execute (write/edit/apply_patch 改 docFiles)"]
    Res["tools/result (变更标记 + exec.name === 'skill')"]
    Stop["agent/turn-stopping ({ agent, turn, signal })"]
    Sess["session/event (skill-invocation)"]
  end

  subgraph Guard["lib/context-guard.js"]
    Notice["PostToolDecision.additionalContexts (form: 'notice')"]
    Steer["agent.steer() (单轮最多 1 次)"]
    Telemetry["白名单统计写入"]
    AuditEntry["exposeAuditTool 只读审计出口 (默认关闭)"]
  end

  subgraph Core["lib/context-hygiene.js (零外部依赖)"]
    H["checkContextHealth(cwd, options)"]
    S["auditSkills(skills, stats, options)"]
    Stats["~/.dsh/context-hygiene-stats.json"]
  end

  SkillsSvc["ctx.skills.list({ cwd, scope })"]

  Post --> H
  H --> Notice
  Res -->|"标记 dirtyTurn"| Stop
  Stop --> H
  H -->|"mode === 'steer'"| Steer
  Res -->|"skill 工具命中"| Telemetry
  Sess -->|"/skill-name 命中"| Telemetry
  Telemetry --> Stats
  Stats --> S
  SkillsSvc --> S
  AuditEntry --> H
  AuditEntry --> S
```

### 2. 零依赖检查引擎（`lib/context-hygiene.js`）

仅使用 `node:fs`、`node:path`、`node:child_process`，确保内网离线与无 `node_modules` 场景下毫秒级执行（目标 `<50ms`），导出两个纯函数接口：

- `checkContextHealth(cwd, options)`：基于工作区当前磁盘文件执行健康度扫描，返回结构化诊断结果（硬门禁错误列表、非阻塞 warn 列表、跳检原因与耗时）。
- `auditSkills(skills, stats, options)`：二期能力，消费 `ctx.skills.list()` 返回的 `SkillSummary[]` 与 `~/.dsh/context-hygiene-stats.json` 台账，结合磁盘读取统计文件大小、`SKILL.md` 行数、`description` 长度并标出长期 `0` 命中的僵尸候选。

核心约束与防误报策略：

- **项目级可选配置 `.context-hygiene.json`**：
  ```json
  {
    "maxBytes": 12800,
    "maxLines": 180,
    "docFiles": ["AGENTS.md", "README.md"],
    "ignorePaths": ["poc/dnslibs-ohos/.native-deps", "build/"],
    "checkLineAnchors": true,
    "protectedSections": ["合规红线"]
  }
  ```
- **体积与行数上限仅作用于 `AGENTS.md`**：`maxBytes`（默认 `12800`）与 `maxLines`（默认 `180`）仅约束常驻根 `AGENTS.md`，防止单文件重新膨胀至宿主截断阈值；`docFiles` 中的其余文档（如 `README.md`）仅做死路径与死链接检查，避免误拦正常的长篇项目说明。
- **工作区快速剪枝**：
  - 若目标工作区不存在任何已配置的 `docFiles`，直接短路放行；
  - `agent/turn-stopping` 触发兜底扫描时，先尝试执行轻量 `git status --porcelain`（非 git 仓库或失败则回退直检），仅当存在文件增删重命名、文档（`docFiles`）改动或关键脚本清单（`package.json`、`scripts/`）改动时才运行完整扫描，普通局部改码毫秒级放行。
- **检查项分级与防误报规则**：

| 级别 | 检查项 | 判定与防误报策略 | 处置方式 |
| --- | --- | --- | --- |
| **硬门禁**（触发提醒或 `steer`） | `AGENTS.md` 体积/行数上限 | 仅检查 `AGENTS.md`，默认 `<= 12800` 字节且 `<= 180` 行（可由插件配置或 `.context-hygiene.json` 覆盖） | 精准报告超限字节/行数，提示把历史背景/细则下沉至 `.agents/notes/` 或 `docs/` |
| **硬门禁**（触发提醒或 `steer`） | 死路径与死链接 | 先剥离围栏代码块与 HTML 注释，再校验 Markdown 相对链接及反引号内显式仓库路径（要求含 `/` 且匹配已知前缀或文件后缀，排除 URL、CLI 参数、`<占位符>` 与通配符 `*`） | 精准报告所在文件、行号与缺失路径，驱动模型同步地图 |
| **体检提示**（非阻塞 warn） | 硬编码行号锚点 | 检测 `Foo.ets:123` / `bar.ts:45-60` 等极易随编辑腐化的行号引用（受 `checkLineAnchors` 控制） | 建议改用符号名或文件级路径 |
| **体检提示**（非阻塞 warn） | 历史墓碑与未登记脚本 | 统计多处日期+「已删除/曾用」模式密度；对比 `package.json` `scripts` 与 `AGENTS.md` 验证命令覆盖缺口 | 提示清理过期墓碑或补齐关键验证入口 |
| **二期审计**（`auditSkills`） | Skill 开销与僵尸识别 | 基于 `ctx.skills.list()` 统计磁盘大小、`SKILL.md` 行数、`description` 长度；结合台账标出长期 `0` 命中候选 | 辅助人工定期停用/移除无效 Skill |

### 3. DSH 插件接入设计（`lib/config.js` + `lib/context-guard.js` + `index.js`）

严格延续 [2026-12-01-dsh-harness-kit-unified-plugin.md](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md) 确立的防循环依赖与降级原则：

- **接线顺序与弱依赖**：[index.js](../../../../index.js) 顶层保持 `inject = ['loader', 'agentPresets']` 不变；`context-guard` 通过独立子级 `ctx.inject(['tools'], ...)` 挂载，对 `workingDirectory`、`skills` 走 `ctx.get?.(...)` 弱读取，对 `@deepseek-ai/dsh-llm` 的 `createUserMessage` 走容错 `ctx.loader.import`（缺失时安全降级）。当 `contextHygiene.mode === 'off'` 且 `skillTelemetry === false` 时不注册任何监听器。
- **`lib/config.js` 新增 `contextHygiene` 配置段**（接入 Cordis `'~standard'` Schema 校验）：
  ```js
  contextHygiene: {
    mode: 'note',            // 'steer' | 'note' | 'off'（一期默认 note 灰度观察；steer 额外开启 agent/turn-stopping 拉回）
    maxBytes: 12800,         // 仅约束 AGENTS.md
    maxLines: 180,           // 仅约束 AGENTS.md
    docFiles: ['AGENTS.md', 'README.md'],
    skillTelemetry: false,   // Phase 2：监听 skill 工具与 /<name> 触发，写统计台账
    exposeAuditTool: false,  // Phase 2：按需注册只读审计工具（默认关闭以零常驻 schema 开销）
    statsPath: '',           // 默认 ~/.dsh/context-hygiene-stats.json
  }
  ```
- **已核实的 DSH `0.2.3-alpha.4` 接入契约与工作区边界**：
  - **非本地环境跳过**：若 `workingDirectory.environment(agent.session) !== undefined`（会话工具运行在远端/非本地环境），本地 `node:fs` 无法直接读取远端工作区，立即安全跳过健康度检查，避免误报。
  - **触发路径 1 — 编辑文档即时提示（`tools/post-execute`）**：当 `mode !== 'off'` 且 `exec.name` 为 `write`/`edit`/`apply_patch`、工具未报错并触及 `docFiles`（`apply_patch` 解析 `*** Update File:`/`*** Add File:`/`*** Move to:` 目标路径）时，调用 `await next()`；仅当 `decision.kind === 'accept'` 时运行 `checkContextHealth`，发现问题则用 `createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'dsh-harness-kit-context-hygiene', form: 'notice', summary } })` 附加到 `decision.additionalContexts`（不触碰 `decision.value` 或 `decision.content`，完全保留原生 diff 卡片）。
  - **触发路径 2 — 轮次收尾兜底（`tools/result` + `agent/turn-stopping`）**：
    - `tools/result`（`@mode emit`）记录 `WeakMap<Agent, { dirtyTurn, steeredTurn }>`：当 `exec.agent !== undefined && !result.isError` 且 `exec.name` 属于变更类工具（`write`、`edit`、`apply_patch`、`bash`、`pwsh`、`win_bash`）时，标记该 agent 当前存在未检变更；
    - `agent/turn-stopping`（`@mode serial`，接收 `{ agent, turn, signal }`）：仅当 `mode === 'steer'`、本轮标记过脏变更、且 `steeredTurn !== turn`（避免同轮重复拉回）时检查工作区（含 `signal.aborted` 防护与 `workingDirectory.ensure(agent, signal)` 解析）；若存在硬门禁问题，更新 `steeredTurn = turn` 并调用 `agent.steer(noticeMessage)` 驱动模型自修一轮，否则静默放行并清除脏标记。
  - **触发路径 3 — 二期 Skill 观测与只读审计（`tools/result` + `session/event` + `ctx.skills.list`）**：
    - `skillTelemetry === true` 时：在 `tools/result` 监听 `exec.name === 'skill' && !result.isError`（取 `result.value.name ?? exec.arguments.name`），并在 `session/event` 监听 `(session, event)` 中 `event.type === 'user/message' && event.data?.source?.kind === 'skill-invocation'`（取 `event.data.source.name`），异步串行增量写入 `~/.dsh/context-hygiene-stats.json`（仅白名单字段 `{ skillName, hitCount, lastUsedAt, repoCount }`，路径做不可逆摘要或仅计个数，**严禁记录 prompt 内容、源码片段或业务敏感路径**）。
    - `exposeAuditTool === true` 时：按需注册只读诊断工具，调用 `ctx.get?.('skills')?.list({ cwd, scope: exec.agent })` 与 `auditSkills()`/`checkContextHealth()` 返回精简审计报告。

## Alternatives considered

### 1. 拆分为独立 DSH 插件（如 `dsh-context-hygiene`）而非集成进 `dsh-harness-kit`
- **最强理由**：模块职责物理隔离，插件可独立启停和发版，不影响既有用户对 `dsh-harness-kit` 的认知边界。
- **否决原因**：内网开发机与日常桌面端需要额外维护第二个插件、第二份 `cordis.patch.yml` 补丁条目及离线 `.tgz` 包。通过 `lib/context-hygiene.js` + `lib/context-guard.js` 与独立 `contextHygiene` 配置段（默认不影响 `shell-guard` 与 `overrides`，支持 `mode: 'off'`）即可在单插件内保持完全正交。

### 2. 在 `tools/pre-execute` 中拦截 `git commit` 命令
- **最强理由**：无需依赖 `agent/turn-stopping` 或 `@deepseek-ai/dsh-llm`，只在真正写入 git 历史前把关。
- **否决原因**：覆盖面太窄（不提交的改动漏检、用户手动提交漏检）；必须在 `bash`/`pwsh` 与 [lib/win-bash.js](../../../../lib/win-bash.js) 两处侵入式解析 shell 语句；更致命的是模型高频执行 `git add AGENTS.md && git commit -m ...` 或 `git commit -am ...` 时，在 `tools/pre-execute` 读取 `git diff --cached` 看到的是旧暂存区。既已核实 DSH `0.2.3-alpha.4` 原生支持 `tools/post-execute` `additionalContexts`、`tools/result` 与 `agent/turn-stopping`，原生 Hook 方案零 shell 解析、零暂存区竞态且完全不改 `lib/win-bash.js` 与 `lib/shell-guard.js`。

### 3. 保留跨 Harness 独立 CLI + Git `pre-commit` + `magpie` 封装
- **最强理由**：可同时覆盖 Antigravity、Claude Code、Codex 与本地人工终端。
- **否决原因**：当前目标明确聚焦纯 DSH 插件；保留独立 CLI、Git Hook 链式安装脚本与外部 `magpie` Skill 会引入多端同步与维护负担，偏离「装上 DSH 插件即全仓库生效」的极简路线。

### 4. 纯靠系统提示词或常驻 Skill 要求模型自觉维护文档
- **最强理由**：零代码实现成本，无需挂载运行时 Hook 或维护路径提取规则。
- **否决原因**：Vercel 实测显示按需 Skill 有 `56%` 概率根本不被触发；同时散文催更会诱导模型在常规修 bug 后也往 `AGENTS.md` 追加流水账，很快重演 `27 KB` 膨胀截断问题。

### 5. 无条件常驻注册审计工具（`context_hygiene_audit`）
- **最强理由**：模型或用户随时可直接调用工具查看 Skill 命中率与仓库上下文体检报告。
- **否决原因**：常驻 tool definition 每轮对话都会消耗工具表 token 预算，与「削减无效常驻上下文成本」相悖；改为默认关闭、通过 `contextHygiene.exposeAuditTool: true` 按需暴露更合理。

## Acceptance criteria

### 一期：零依赖健康引擎 + 即时提示与轮次兜底
- `lib/context-hygiene.js` 仅使用 Node 标准库（零第三方 `dependencies`），典型中等仓库下执行 `checkContextHealth` 耗时 `<100ms`。
- `node --test test/` 覆盖完整正反例与边界用例：
  - `AGENTS.md` 超字节（`>12800`）或超行数（`>180`）被检出，而长 `README.md` 不受体积/行数上限误伤；
  - 真实死路径、死 Markdown 相对链接被精准定位（文件、行号、缺失目标）；
  - 围栏代码块、HTML 注释、URL、CLI 参数、`<占位符>` 与通配符 `*` 不触发误报；
  - `tools/post-execute` 仅在 `write`/`edit`/`apply_patch` 触及 `docFiles` 且 `decision.kind === 'accept'` 时通过 `additionalContexts` 注入提示，不修改 `decision.value` 或 `decision.content`；
  - `tools/result` + `agent/turn-stopping` 在 `mode: 'steer'` 下仅在有脏变更时触发，且同一轮严格最多调用 `agent.steer()` 1 次；`mode: 'note'` 不触发 `steer`；`mode: 'off'` 且 `skillTelemetry: false` 不注册任何监听器；
  - `workingDirectory.environment(agent.session) !== undefined` 时安全跳过非本地环境；
  - [lib/shell-guard.js](../../../../lib/shell-guard.js)、[lib/win-bash.js](../../../../lib/win-bash.js) 与 [lib/overrides.js](../../../../lib/overrides.js) 既有测试 100% 零回归。
- `npm run check`、`npm test`、`npm pack --dry-run` 全部通过。

### 二期：Skill 被动埋点与只读审计出口
- 接入 `skillTelemetry`（覆盖 `tools/result` 的 `skill` 工具与 `session/event` 的 `skill-invocation` 双通道）与可选 `exposeAuditTool`（消费 `ctx.skills.list()` 与 `auditSkills()`）。
- 在本机/内网 DSH 环境通过 `npm pack` 离线包实测：① Skill 命中计数正常累计且台账不含任何敏感路径或对话内容；② 编辑 `AGENTS.md` 写入死路径时触发即时提醒；③ 删除代码文件未同步地图且开启 `mode: 'steer'` 时，轮次收尾仅拉回修复 1 次；正常会话零打扰。

### 三期：实证退场周期
- 积累 2–4 周真实使用数据后，通过审计工具识别并退场长期 `0` 命中的高体积 Skill，验证常驻上下文预算下降且核心任务质量无回退。

## Risks

1. **路径正则提取误报打扰工作流**：文档中反引号包裹的分支名、HTTP 路由（如 `/api/v1/users`）、命令片段可能被误判为仓库文件路径。
   - **缓解**：一期默认以 `contextHygiene.mode: 'note'` 灰度上线（仅编辑 `docFiles` 时附加非阻塞提醒，不自动 `steer` 拉回），且体积上限仅作用于 `AGENTS.md`；收集误报样本完善启发式过滤与 `.context-hygiene.json` `ignorePaths` 白名单后再按需启用 `mode: 'steer'`。
2. **`agent/turn-stopping` 触发死循环**：若模型连续无法修好文档，每轮结束都被 `agent.steer()` 拉回会空耗 token。
   - **缓解**：通过 `WeakMap<Agent, { dirtyTurn, steeredTurn }>` 严格锁定同一 `turn` 最多只 `steer` 1 次，且在 `steer` 续跑后若仍未消除则记录状态并放行收尾。
3. **非本地工具环境路径不可达**：当会话切换到远端或容器执行环境时，宿主进程内的 `node:fs` 看不到该环境的 checkout 文件，直接扫描会产生全量死路径误报。
   - **缓解**：检查前先读取 `workingDirectory.environment(agent.session)`，只要非 `undefined` 即跳过检查。
4. **跨版本 DSH 事件或内部模块缺失**：公司内网 DSH 若早于或晚于 `0.2.3-alpha.4`，可能缺少 `@deepseek-ai/dsh-llm` 导出、`agent/turn-stopping` 或 `ctx.skills`。
   - **缓解**：`workingDirectory` 与 `skills` 走 `ctx.get?.(...)` 弱读取，`@deepseek-ai/dsh-llm` 走容错 `ctx.loader.import` 并在缺失时降级告警，不阻塞插件其余能力启动。
5. **内网隐私边界**：统计台账若记录完整仓库路径或 prompt 文本，可能引入公司内网合规风险。
   - **缓解**：`~/.dsh/context-hygiene-stats.json` 字段强制白名单限制为 `{ skillName, hitCount, lastUsedAt, repoCount }`（路径仅做不可逆摘要或仅统计个数），全程零外部网络请求。

## Related notes

- [合并提示词覆写与带守卫的 Windows Bash 为 dsh-harness-kit](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md)：沿用其中确立的防循环依赖接线顺序与容错导入降级原则。
- [按安全审查加固 Shell 守卫与插件生命周期](../../implemented/bug-fix/2026-12-01-shell-guard-review-fixes.md)：沿用 `tools/post-execute` 不篡改 `decision.value` 的结构化边界约束。
