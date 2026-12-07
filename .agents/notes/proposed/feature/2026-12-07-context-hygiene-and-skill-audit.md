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

**纯 DSH 落地约束（决定架构形态）**：

- **聚焦 DeepSeek Harness（本机与公司内网开发机）**：不考虑跨 Harness 复用，开插件即在所有目标仓库生效，免去项目级初始化与 Git Hook 维护成本。
- **零外部依赖与离线交付**：继续遵循 Node `>=22` ESM 与零第三方运行时依赖约束，支持通过 `npm pack` 生成单一 `.tgz` 离线包或 `dsh plugin add link:...` 在内网开发机开箱安装。
- **直接复用既有基座**：[@chenwei116057/dsh-harness-kit](../../../../package.json) 已有 Cordis 插件骨架（[index.js](../../../../index.js)）、词法语句解析器（[lib/guard.js](../../../../lib/guard.js)）、跨平台工具守卫钩子（[lib/shell-guard.js](../../../../lib/shell-guard.js)）与 Windows `win_bash` 执行链路，可无冲突承载新的正交守卫子系统。

## Proposal

在 `dsh-harness-kit` 内新增正交的上下文保鲜与 Skill 审计子系统（`context-hygiene`），围绕三层上下文模型提供自动体检与硬门禁能力：

1. **第一层（确定性门禁，零散文）**：可由类型系统、linter、结构门禁或测试验证的规则留在项目 CI 与脚本，不堆进 `AGENTS.md`。
2. **第二层（常驻根 `AGENTS.md`，目标 `6–12 KB`）**：仅保留模块代码导航表、门禁无法覆盖的架构不变量、不可约简的高危业务/合规直白红线，以及最小验证命令与项目事实基准；由插件守卫体积上限与路径/链接鲜活度。
3. **第三层（按需渐进披露与僵尸退场）**：决策历史与被否方案留在 `.agents/notes/` 与 `docs/`；低频工作流留在 Skill 中，依靠 DSH 被动观测识别长期未使用的僵尸 Skill。

范围收敛为**纯 DSH 插件**后，砍掉跨端独立 CLI（`bin/context-hygiene.mjs`）、Git `pre-commit` 钩子与 `setup-git-hook.sh`，也不再配套跨端 `magpie` Skill 与全局规则，改为分两期在本插件内落地：

- **一期（基于已验证的 `tools/pre-execute` / `tools/post-execute` 与 `win_bash` 落地）**：
  - 新增纯标准库核心引擎 `lib/context-hygiene.js`、DSH 接线层 `lib/context-guard.js` 及 [lib/config.js](../../../../lib/config.js) 中的 `contextHygiene` 配置段（默认 `mode: 'note'` 灰度观察）。
  - 在 `bash`/`pwsh` 与 `win_bash` 检测到 `git commit` 语句时，**直接基于工作区当前磁盘文件**执行健康度检查，彻底规避在 `tools/pre-execute` 读取 `git diff --cached` 时因 `git add ... && git commit` 或 `git commit -am` 产生的暂存区时序竞态。
- **二期（核实目标版本 DSH 宿主事件与工具响应签名后实施）**：
  - 接入 `skillTelemetry`（将白名单字段增量写入 `~/.dsh/context-hygiene-stats.json`）与 `turnEndCheck`（轮次结束守门，单轮最多拉回 1 次以防死循环）。
  - 提供按配置开关暴露的只读审计出口（`exposeAuditTool`，默认关闭以免常驻占用每轮 tool schema token），供随时查看 Skill 命中统计与仓库上下文体检摘要。
  - 核实宿主 `write`/`edit` 工具在 `tools/post-execute` 是否携带结构化 `decision.value` 冲突后，再评估是否对文档编辑即时追加体检提示。

## Architecture and Module Design

### 1. 插件内模块拓扑与数据流

```text
@chenwei116057/dsh-harness-kit (Node >= 22, 零外部运行时依赖 ESM)
├── index.js                      # 保持顶层 inject = ['loader', 'agentPresets'] 不变，子级挂载 context-guard
├── cordis.patch.yml              # 保持既有注入契约
├── lib/
│   ├── config.js                 # 新增 contextHygiene 配置段、默认值归一化与 '~standard' Schema 校验
│   ├── context-hygiene.js        # 纯标准库核心引擎：checkContextHealth() + auditSkills()
│   ├── context-guard.js          # DSH Cordis 接线层：git commit 守门 + Phase 2 轮次/Skill 观测
│   ├── guard.js                  # 复用 parseStatements() 识别复合语句中的 git commit
│   ├── overrides.js              # 保持既有提示词覆写与 dshHarnessKitReady 机制
│   ├── shell-guard.js            # 既有词法 Shell 守卫（与 context-guard 互不阻塞、独立开关）
│   └── win-bash.js               # win_bash 执行链路接入 context-guard
└── test/
    └── context-hygiene.test.mjs  # 正反例 fixture 测试、配置校验、竞态与 decision.value 防护测试
```

控制与数据流如下：

```mermaid
flowchart LR
  subgraph Host["DSH 工具与事件流"]
    Shell["bash / pwsh (tools/pre-execute + post-execute)"]
    WinBash["win_bash (runCall)"]
    SkillEvt["Phase 2: SkillProvider 激活事件"]
    TurnEvt["Phase 2: 轮次结束事件"]
  end

  subgraph Guard["lib/context-guard.js"]
    CommitGate["git commit 语句识别 + 工作区剪枝"]
    NoteHook["POLICY_BLOCKED / post-execute note"]
    Telemetry["白名单统计写入"]
    AuditEntry["exposeAuditTool 只读审计出口 (默认关闭)"]
  end

  subgraph Core["lib/context-hygiene.js (零外部依赖)"]
    H["checkContextHealth(cwd, options)"]
    S["auditSkills(cwd, options)"]
    Stats["~/.dsh/context-hygiene-stats.json"]
  end

  Shell --> CommitGate
  WinBash --> CommitGate
  CommitGate --> H
  H --> NoteHook
  TurnEvt --> H
  SkillEvt --> Telemetry
  Telemetry --> Stats
  Stats --> S
  AuditEntry --> H
  AuditEntry --> S
```

### 2. 零依赖检查引擎（`lib/context-hygiene.js`）

仅使用 `node:fs`、`node:path`、`node:child_process`，确保内网离线与无 `node_modules` 场景下毫秒级执行（目标 `<50ms`），导出两个纯函数接口：

- `checkContextHealth(cwd, options)`：基于工作区当前磁盘文件执行健康度扫描，返回结构化诊断结果（硬门禁错误列表、非阻塞 warn 列表、跳检原因与耗时）。
- `auditSkills(cwd, options)`：二期能力，扫描仓内 `.agents/skills/` 与全局 Skill 目录体积、`SKILL.md` 行数、`description` 长度，并结合 `~/.dsh/context-hygiene-stats.json` 标记长期 0 命中的僵尸候选。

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
  - 检测 `git commit` 触发时，先尝试执行轻量 `git status --porcelain`（若非 git 仓库或命令失败则回退直接检查），仅当存在文件增删重命名、文档（`docFiles`）改动或关键脚本清单（`package.json`、`scripts/`）改动时才运行完整扫描，普通局部改码毫秒级放行。
- **检查项分级与防误报规则**：

| 级别 | 检查项 | 判定与防误报策略 | 处置方式 |
| --- | --- | --- | --- |
| **硬门禁**（`mode: 'block'` 阻断） | `AGENTS.md` 体积/行数上限 | 仅检查 `AGENTS.md`，默认 `<= 12800` 字节且 `<= 180` 行（可由插件配置或 `.context-hygiene.json` 覆盖） | 阻断提交或给出超限位置，提示把历史背景/细则下沉至 `.agents/notes/` 或 `docs/` |
| **硬门禁**（`mode: 'block'` 阻断） | 死路径与死链接 | 先剥离围栏代码块与 HTML 注释，再校验 Markdown 相对链接及反引号内显式仓库路径（要求含 `/` 且匹配已知前缀或文件后缀，排除 URL、CLI 参数、`<占位符>` 与通配符 `*`） | 精准报告所在文件、行号与缺失路径，驱动模型同步地图 |
| **体检提示**（非阻塞 warn） | 硬编码行号锚点 | 检测 `Foo.ets:123` / `bar.ts:45-60` 等极易随编辑腐化的行号引用（受 `checkLineAnchors` 控制） | 建议改用符号名或文件级路径 |
| **体检提示**（非阻塞 warn） | 历史墓碑与未登记脚本 | 统计多处日期+「已删除/曾用」模式密度；对比 `package.json` `scripts` 与 `AGENTS.md` 验证命令覆盖缺口 | 提示清理过期墓碑或补齐关键验证入口 |
| **二期审计**（`auditSkills`） | Skill 开销与僵尸识别 | 扫描项目 `.agents/skills/` 与全局 Skill 目录，统计磁盘大小、`SKILL.md` 行数、`description` 长度；若存在台账则按命中率与最近使用时间标出僵尸候选 | 辅助人工定期停用/移除长期 `0` 命中 Skill |

### 3. DSH 插件接入设计（`lib/config.js` + `lib/context-guard.js` + `index.js`）

严格延续 [2026-12-01-dsh-harness-kit-unified-plugin.md](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md) 确立的防循环依赖与降级原则：

- **接线顺序不破坏现有契约**：[index.js](../../../../index.js) 顶层保持 `inject = ['loader', 'agentPresets']` 不变，绝对不把 `tools` 或新服务提升到顶层依赖，确保 `dshHarnessKitReady` 与 `system-prompt` 永不死锁；`context-guard` 通过独立子级 `ctx.inject(['tools'], ...)` 挂载，并在 `win_bash` 执行链路复用同一检查函数。`contextHygiene.mode === 'off'` 时不注册任何监听器。
- **`lib/config.js` 新增 `contextHygiene` 配置段**（与 `guard` 一致的扁平风格，并接入 Cordis `'~standard'` Schema 校验）：
  ```js
  contextHygiene: {
    mode: 'note',            // 'block' | 'note' | 'off'（一期默认 note 灰度观察，稳定后可切 block）
    maxBytes: 12800,         // 仅约束 AGENTS.md
    maxLines: 180,           // 仅约束 AGENTS.md
    docFiles: ['AGENTS.md', 'README.md'],
    checkOnGitCommit: true,  // 在 tools/pre-execute 与 win_bash 中针对 git commit 触发工作区检查
    turnEndCheck: false,     // Phase 2：对齐宿主轮次结束事件后开启
    skillTelemetry: false,   // Phase 2：对齐宿主 SkillProvider 事件后开启被动命中统计
    exposeAuditTool: false,  // Phase 2：是否按需注册只读审计工具（默认关闭以零常驻 schema 开销）
    statsPath: '',           // 默认 ~/.dsh/context-hygiene-stats.json
  }
  ```
- **触发路径 A（一期，基于已验证的 `tools/pre-execute` / `tools/post-execute` 与 `win_bash` 落地）**：
  - 复用 [lib/guard.js](../../../../lib/guard.js) 的 `parseStatements` 解析命令行，识别包含 `git commit` 的语句（覆盖 `git add AGENTS.md && git commit`、`git commit -am` 等复合/简写提交；显式尊重 `mode === 'off'` 或 `checkOnGitCommit === false`）。
  - 解析工作区目录（复用 [lib/shell-guard.js](../../../../lib/shell-guard.js) 的 `workdir`/`cwd`/`workingDirectory` 解析策略），直接基于工作区磁盘文件调用 `checkContextHealth`。
  - 未通过硬门禁时：
    - `mode === 'block'`：在执行前返回与 [lib/shell-guard.js](../../../../lib/shell-guard.js) 同构的 `POLICY_BLOCKED` 拒绝信号，列出精准的文件、行号、缺失路径或超限字节数，迫使模型在当轮修好文档后重新提交；
    - `mode === 'note'`：在 `tools/post-execute`（使用 `WeakMap` 绑定 `exec`，并保留 `result.isError === true` 与 `Object.hasOwn(decision, 'value')` 跳过防护）或 `win_bash` 输出末尾追加 `[note: context-hygiene ...]`。
- **触发路径 B（二期，须先核实目标版本 DSH 宿主源码后实施）**：
  - **被动 Skill 命中率埋点（`skillTelemetry`）**：监听 DSH `SkillProvider` 激活事件，仅增量更新本机 `~/.dsh/context-hygiene-stats.json` 中的白名单字段 `{ skillName, hitCount, lastUsedAt, repoCount }`（对仓库路径做不可逆 hash 或仅计个数，**严禁记录 prompt 内容、代码片段或业务敏感路径**）。
  - **轮次结束守门（`turnEndCheck`）**：核实宿主轮次结束钩子与单轮续跑 API 后，仅在本轮发生过文件写删改时静默执行一次 `checkContextHealth`，零问题无感放行，有死路径则拉回修复且每轮最多触发 1 次。
  - **只读审计出口与编辑即时提醒**：仅在 `exposeAuditTool: true` 时注册只读审计工具消费 `auditSkills()` 与统计台账；若实查目标版本 DSH 的 `write`/`edit` 工具在 `tools/post-execute` 中不返回带结构化 `decision.value` 的响应（参见 [2026-12-01-shell-guard-review-fixes.md](../../implemented/bug-fix/2026-12-01-shell-guard-review-fixes.md#L56)），再评估在文档编辑后即时附加体检提示。

## Alternatives considered

### 1. 拆分为独立 DSH 插件（如 `dsh-context-hygiene`）而非集成进 `dsh-harness-kit`
- **最强理由**：模块职责物理隔离，插件可独立启停和发版，不影响既有用户对 `dsh-harness-kit` 的认知边界。
- **否决原因**：内网开发机与日常桌面端需要额外维护第二个插件、第二份 `cordis.patch.yml` 补丁条目及离线 `.tgz` 包，且无法直接零成本复用 `dsh-harness-kit` 现成的 `lib/guard.js` 词法解析、`resolveShellCwd` 与 `win_bash` 守卫管线。通过 `lib/context-hygiene.js` + `lib/context-guard.js` 与独立 `contextHygiene` 配置段（支持 `mode: 'off'`）即可在单插件内保持完全正交。

### 2. 保留跨 Harness 独立 CLI + Git `pre-commit` + `magpie` 封装
- **最强理由**：一次开发可同时服务 Antigravity、Claude Code、Codex 与人工终端，且 Git `pre-commit` 原生运行在暂存完成之后。
- **否决原因**：当前需求已明确聚焦纯 DSH 插件、不考虑跨 Harness 复用；保留独立 CLI、Git Hook 链式安装脚本与外部 `magpie` Skill 会引入多仓同步、Hook 维护与权限/路径探测复杂度，偏离「装上插件即全仓库生效」的极简维护目标。

### 3. 在 `tools/pre-execute` 中基于 `git diff --cached`（`--staged-only`）拦截 `git commit`
- **最强理由**：只校验即将进入本次提交的暂存变更，不受工作区未暂存半成品文件干扰。
- **否决原因**：DSH 模型高频使用 `git add AGENTS.md && git commit -m "..."` 或 `git commit -am "..."` 一气呵成提交；在 `tools/pre-execute`（整条 shell 命令尚未启动之前）读取 `git diff --cached`，看到的是 `git add` 之前的旧暂存区，必然导致已修复文档仍被误拦或新删路径漏检。改为直接检查工作区当前磁盘文件可消除该竞态。

### 4. 纯靠系统提示词或常驻 Skill 要求模型自觉维护文档
- **最强理由**：零代码实现成本，无需解析命令行或维护路径提取正则。
- **否决原因**：Vercel 实测显示按需 Skill 有 `56%` 概率根本不被触发；同时散文催更会诱导模型在常规修 bug 后也往 `AGENTS.md` 追加流水账，很快重演 `27 KB` 膨胀截断问题。

### 5. 无条件常驻注册审计工具（`context_hygiene_audit`）
- **最强理由**：模型或用户随时可直接调用工具查看 Skill 命中率与仓库上下文体检报告，不需要额外开启开关。
- **否决原因**：常驻 tool definition 每轮对话都会消耗系统提示词/工具表 token 预算，与本方案「削减无效常驻上下文成本」的初衷相悖；改为默认关闭、通过 `contextHygiene.exposeAuditTool: true` 按需暴露更合理。

## Acceptance criteria

### 一期：零依赖检查引擎 + `git commit` 工作区守门
- `lib/context-hygiene.js` 仅使用 Node 标准库（零第三方 `dependencies`），在典型中等仓库下执行 `checkContextHealth` 耗时 `<100ms`。
- `node --test test/` 覆盖完整正反例与边界用例：
  - `AGENTS.md` 超字节（`>12800`）或超行数（`>180`）被拦截，而长 `README.md` 不受体积/行数上限误伤；
  - 真实死路径、死 Markdown 相对链接被精准定位（文件、行号、缺失目标）；
  - 围栏代码块、HTML 注释、URL、CLI 参数、`<占位符>` 与通配符 `*` 不触发误报；
  - `git add AGENTS.md && git commit -m ...` 与 `git commit -am ...` 场景按工作区当前磁盘状态校验，不存在旧暂存区竞态；
  - `git status --porcelain` 无文档/结构增删改动时快速放行；
  - `tools/post-execute` 遇 `result.isError === true` 或 `Object.hasOwn(decision, 'value')` 时安全跳过，不篡改结构化结果；
  - `contextHygiene.mode: 'off'` 时不注册监听器，且不破坏既有 `lib/overrides.js`、`lib/shell-guard.js` 与 `win_bash` 行为。
- `npm run check`、`npm test`、`npm pack --dry-run` 全部通过。

### 二期：DSH 原生增强（核实宿主源码后实施）
- 在目标版本 DSH 宿主源码中确认 `SkillProvider` 激活事件、轮次结束事件与 `write`/`edit` 的 `tools/post-execute` 响应契约。
- 接入 `skillTelemetry`（白名单字段写 `~/.dsh/context-hygiene-stats.json`）、`turnEndCheck`（带单轮最多 1 次防死循环标记）与按配置开关暴露的 `exposeAuditTool`。
- 在本机/内网 DSH 环境通过 `npm pack` 离线包实测：Skill 命中计数正常累计且不含任何敏感路径或对话内容，轮次结束死路径拉回不超过 1 次且正常会话零打扰。

### 三期：实证退场周期
- 积累 2–4 周真实使用数据后，通过审计统计识别并退场长期 `0` 命中的高体积 Skill，验证常驻上下文预算下降且核心任务质量无回退。

## Risks

1. **路径正则提取误报打断正常提交**：文档中反引号包裹的分支名、HTTP 路由（如 `/api/v1/users`）、命令片段可能被误判为仓库文件路径。
   - **缓解**：一期默认以 `contextHygiene.mode: 'note'` 灰度上线，体积上限仅作用于 `AGENTS.md`，收集真实误报样本完善启发式过滤与 `.context-hygiene.json` `ignorePaths` 白名单后再按需切换为 `'block'`。
2. **工作区磁盘检查与部分暂存提交（`git add -p`）的语义偏差**：因为检查读取工作区当前文件而非仅读暂存区，若用户在工作区留有尚未暂存的新文件或临时修改，可能提前暴露工作区态差异。
   - **缓解**：对单仓默认采用 `note` 模式提示，且仅检查 `docFiles` 及其引用的路径可达性，不扫描未引用的孤立临时文件；在 `git commit` 场景这是消除 `git add && git commit` 竞态的必要权衡。
3. **`tools/post-execute` 结构化返回值冲突**：DSH 宿主中若下游 `accept` 携带 `decision.value` 时再追加 `content` 会导致宿主崩溃。
   - **缓解**：`lib/context-guard.js` 严格复用 [lib/shell-guard.js](../../../../lib/shell-guard.js) 的 `Object.hasOwn(decision, 'value')` 与 `result.isError === true` 防护；二期若考虑扩展到 `write`/`edit` 工具，必须先在目标版本 DSH 源码中核实其 `post-execute` 决策结构。
4. **二期轮次结束钩子死循环与宿主版本漂移**：若模型反复未修好文档而持续被 `turnEndCheck` 拉回，或 DSH 升级改变内部事件签名，会引发死循环或静默失效。
   - **缓解**：当前尚未核实目标版本 DSH 的 `SkillProvider` 与轮次结束事件源码，二期编码前必须先查实签名，并强制要求单轮最多拉回 1 次，超限即降级为错误提示放行。
5. **内网隐私边界**：统计台账若记录完整仓库路径或 prompt 文本，可能引入公司内网合规风险。
   - **缓解**：`~/.dsh/context-hygiene-stats.json` 字段强制白名单限制为 `{ skillName, hitCount, lastUsedAt, repoCount }`（路径仅做不可逆摘要或仅统计个数），全程零外部网络请求。

## Related notes

- [合并提示词覆写与带守卫的 Windows Bash 为 dsh-harness-kit](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md)：沿用其中确立的防循环依赖接线顺序、`tools/pre-execute` 守卫结构与 `POLICY_BLOCKED` 契约。
- [按安全审查加固 Shell 守卫与插件生命周期](../../implemented/bug-fix/2026-12-01-shell-guard-review-fixes.md)：沿用 `tools/post-execute` 的 `WeakMap` 绑定与 `Object.hasOwn(decision, 'value')` 防崩溃边界。
