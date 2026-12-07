# Agent Note: 为 dsh-harness-kit 引入跨 Harness 复用的上下文保鲜门禁与 Skill 审计体系（context-hygiene）

Status: proposed

## Problem

在多仓库长期使用 AI 编码助手的过程中，仅靠人工维护 `AGENTS.md` 与 `SKILL.md` 会不可避免地出现上下文腐化。以 `DNSHelper` 仓库的实测审计（2026-12-07）为例，暴露出四类典型问题：

1. **常驻文档膨胀并触发宿主静默截断**：根 `AGENTS.md` 膨胀至 `27,831` 字节，导致部分宿主在注入规则时直接截断末尾 `3,887` 字节（验证命令表后半段与项目事实基准全部丢失），同时文中混入相互冲突的历史描述（如已删除的 `TunListener`、RDB 留痕键、已下线的用户协议线上链接以及易腐的硬编码行号）。
2. **散文约束与真实 CI/门禁脱节**：多个已明确写进散文的架构约束（如 UI 禁导 `ConfigStore`、`services/` 禁导 `extension/`、25 个已物理删除符号防复活）缺乏仓库级静态门禁；部分已有的 C++ 单测与 Schema 检查也未全部接入 CI workflow，文案红线脚本仍停留在 warn-only 且词表滞后。
3. **本地 Skills 规模失控且缺乏使用率观测**：`DNSHelper` 通过 `.git/info/exclude` 挂载了 10 个本地 Skill（磁盘约 `1.76 MB`），每次会话都消耗常驻描述预算，但没有任何工具统计哪些 Skill 真正被触发、哪些长期沦为僵尸依赖。
4. **一次性大扫除无法治本**：人工清理虽然将 `DNSHelper` 的 `AGENTS.md` 压减至 `12,110` 字节并补齐门禁（提交 `acb44c57`），但若缺少跨项目复用的自动化机制，新项目或数月后的老项目仍会重新沉积过时散文。

结合外部实证研究与工程实践（详见 `DNSHelper` 仓库 `reports/agents-md-management-comparison-2026-12-07.md` 及 Matt Pocock `writing-for-agents` 实查），方案必须同时满足以下约束与反例教训：

- **ETH Zurich（arXiv:2602.11988）**：长常驻上下文文件平均增加约 `~20%` 推理成本，且由 LLM 自动生成的概述文件对任务成功率并无正向提升甚至略降。
- **Vercel（2026-01）**：纯靠按需 Skill 触发参考知识时，有 `56%` 的测试运行根本不会主动调用 Skill——必须遵守的高危短红线不能只藏在指针或 Skill 背后。
- **Sulat 对 poteto (`/no-prose`) 提示词的复现反例**：按总分门槛做盲测消融，会误删「仅存在于散文、代码里找不到」的关键业务规则（测试中从 `30/30` 跌至 `4/30`）；同时，陈旧散文一旦与代码矛盾，模型有 `7/15` 概率优先采信错散文而写错代码。
- **OpenAI Harness Engineering / HumanLayer / Matt Pocock**：根 `AGENTS.md` 应是短小精准的地图/目录，保鲜必须依靠机械检查而非让模型“每次会话结束后自觉改文档”（散文催更只会诱发流水账膨胀）。
- **Matt Pocock `writing-for-agents`**：补齐了「如何写好常驻指针与精简文档」的 6 条杠杆——Context Pointer 触发分支设计、Context Load vs Cognitive Load 双负载权衡、信息层级与同义共置、环境即真值（不复述目录树与 `package.json`）、正向表达优于否定禁令、猎杀 No-ops 与历史沉积层（Sediment）。

**硬环境约束（决定落地形态）**：

- **多 Harness 并行**：日常同时使用 Antigravity、Claude Code、Codex 以及公司内网开发机上的 DeepSeek Harness（DSH），不能做成单一工具私有插件（如 Antigravity Plugin）。
- **统一通过 `magpie` 分发**：本机与公司内网开发机均已转向 `magpie` 管理全局规则与 Skills，且公司内网环境要求核心检测逻辑**零外部运行时依赖、支持纯离线安装与运行**。
- **可复用基座现成**：[@chenwei116057/dsh-harness-kit](../../../../package.json) 已经是以零外部依赖 Node `>=22` ESM 架构、Cordis 微内核插件（[index.js](../../../../index.js)）与词法级工具守卫（[lib/shell-guard.js](../../../../lib/shell-guard.js)）跑通的现成载体。

## Proposal

建立一套「**共享零依赖内核 + DSH 薄插件集成 + `magpie` 通用 Skill + Git 原生 Hook**」的跨 Harness 上下文保鲜体系（`context-hygiene`），把所有项目收敛到三层上下文模型：

1. **第一层（确定性门禁，零散文）**：凡可由类型系统、linter、结构门禁或测试验证的规则，一律进入项目级 CI 与验证脚本，并从 `AGENTS.md` 删除对应细则。
2. **第二层（常驻根 `AGENTS.md`，目标 `6–12 KB`）**：仅保留四类内容——模块代码导航表、门禁无法覆盖的架构不变量、不可约简的高危业务/合规直白红线（避免 56% Skill 未触发风险）、最小验证命令与项目事实基准。
3. **第三层（按需渐进披露）**：决策历史与被否方案留在 `.agents/notes/` 与 `docs/`；低频多步骤工作流留在可按需调用的 Skill 中，并依靠被动观测定期退场僵尸 Skill。

在落地载体上，核心检测逻辑与 DSH 宿主逻辑彻底解耦：

- **在 `dsh-harness-kit` 内新增正交子系统**：
  - 零 Cordis 依赖内核 `lib/context-hygiene.js` 与独立 CLI `bin/context-hygiene.mjs`（同样可打包进 `npm pack` 离线包）；
  - DSH 接线层 `lib/context-guard.js` 与配置段 `contextHygiene`（[lib/config.js](../../../../lib/config.js)），在 DSH 内复用 `tools/pre-execute` / `win_bash` 守门能力并在 Phase 2 对接 DSH 轮次结束与 Skill 命中率观测；
- **在 `magpie` 库配套通用 Skill `context-hygiene` + 2 行全局条件规则**：
  - 萃取融合 `writing-for-agents` 的写作法则与 poteto/Sulat 审计标尺，提供初始化、瘦身迁 CI、文档改写与周期清扫工作流；
  - 为非 DSH 环境（Antigravity、Claude Code、Codex、本地终端）提供薄 Git `pre-commit` 封装，直接调用同一份零依赖内核，确保所有 Harness 共用同一套真相与阈值。

## Architecture and Module Design

### 1. 整体结构与跨 Harness 分发拓扑

```text
@chenwei116057/dsh-harness-kit (Node >= 22, 零外部运行时依赖 ESM)
├── index.js                      # 保持顶层 inject = ['loader', 'agentPresets'] 不变，子级挂载 context-guard
├── cordis.patch.yml              # 保持既有注入契约
├── bin/
│   └── context-hygiene.mjs       # 独立零依赖 CLI（供 Git pre-commit / 项目 CI / 人工审计调用）
├── lib/
│   ├── config.js                 # 新增 contextHygiene 配置段与默认值归一化
│   ├── context-hygiene.js        # 纯标准库核心引擎：健康度检查 + Skill 盘点 + 台账合并
│   ├── context-guard.js          # DSH Cordis 接线层：git commit 守门 + Phase 2 轮次/Skill 观测
│   ├── overrides.js              # 保持既有提示词覆写与 dshHarnessKitReady 机制
│   ├── shell-guard.js            # 既有词法 Shell 守卫（与 context-guard 互不阻塞、独立开关）
│   └── ...
└── test/
    └── context-hygiene.test.mjs  # 正反例 fixture 测试、配置校验与 CLI 行为测试

magpie 全局库（同步至本机与公司内网开发机，跨 Antigravity / Claude Code / Codex / DSH）
├── rules（全局研发规范 §4 追加 2 行触发条件）
└── skills/context-hygiene/
    ├── SKILL.md                  # 精简步骤层：4 条按需工作流
    ├── references/
    │   ├── writing-rules.md      # 萃取自 writing-for-agents 的 6 条核心写作与剪枝法则
    │   └── audit-rubric.md       # 三类分类标尺 + 纯散文红线保护 + 门禁钉语义不钉脆弱字面量
    ├── templates/
    │   └── AGENTS.md.template    # ≤10 KB 四段精简骨架模板
    └── scripts/
        └── setup-git-hook.sh     # 单仓或全局 core.hooksPath 链式接入（不覆盖既有 hook）
```

控制与数据流如下：

```mermaid
flowchart LR
  subgraph Core["零依赖共享内核 (lib/context-hygiene.js)"]
    H["checkContextHealth()"]
    S["auditSkills()"]
  end

  subgraph DSH["DSH 宿主 (dsh-harness-kit)"]
    G["context-guard (tools/pre-execute 拦截 git commit)"]
    T["Phase 2: 轮次结束守门 + Skill 命中台账 (~/.dsh/context-hygiene-stats.json)"]
  end

  subgraph NonDSH["非 DSH Harness (Antigravity / Claude Code / Codex)"]
    Hook["Git pre-commit (bin/context-hygiene.mjs --strict --staged-only)"]
  end

  subgraph Magpie["magpie 全局分发"]
    Rule["2 行条件触发规则"]
    Skill["context-hygiene Skill + writing-rules.md"]
  end

  G --> H
  Hook --> H
  T --> S
  Rule --> Skill
  Skill --> H
  Skill --> S
```

### 2. 零依赖核心引擎（`lib/context-hygiene.js` + `bin/context-hygiene.mjs`）

仅使用 `node:fs`、`node:path`、`node:child_process`，确保内网离线与无 `node_modules` 场景下毫秒级执行（目标 `<50ms`）。

- **CLI 入口参数**：
  - `--cwd <dir>`：指定目标仓库根目录（默认 `process.cwd()`）；
  - `--strict`：仅当命中「硬门禁」级别问题时返回退出码 `1`，用于 `pre-commit` 与 CI；
  - `--staged-only`：检查 `git diff --cached --name-status`，仅当仓内存在 `AGENTS.md` 且暂存区涉及文件增删重命名或文档/脚本（`package.json`、`scripts/`）改动时才执行完整检查，普通局部改代码秒级跳过；
  - `--json`：输出结构化诊断 JSON（供 `lib/context-guard.js` 与外部脚本解析）；
  - `--audit-skills`：执行 Skill 目录体积、常驻描述开销与 DSH 台账命中率审计。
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
- **检查项分级与防误报规则**：

| 级别 | 检查项 | 判定与防误报策略 | 处置方式 |
| --- | --- | --- | --- |
| **硬门禁**（`--strict` 阻断） | `AGENTS.md` 体积/行数上限 | 默认 `<= 12800` 字节且 `<= 180` 行（可由项目配置覆盖）；防止单文件重新膨胀至宿主截断阈值 | 报错并提示把历史背景/细则下沉至 `.agents/notes/` 或 `docs/` |
| **硬门禁**（`--strict` 阻断） | 死路径与死链接 | 先剥离围栏代码块与 HTML 注释，再校验 Markdown 相对链接及反引号内显式仓库路径（要求含 `/` 且匹配已知前缀或文件后缀，排除 URL、CLI 参数、`<占位符>` 与通配符 `*`） | 精准打印所在文件、行号与缺失路径，逼模型同步地图 |
| **体检提示**（非阻塞 warn） | 硬编码行号锚点 | 检测 `Foo.ets:123` / `bar.ts:45-60` 等极易随编辑腐化的行号引用 | 建议改用符号名或文件级路径 |
| **体检提示**（非阻塞 warn） | 历史墓碑与未登记脚本 | 统计多处日期+「已删除/曾用」模式密度；对比 `package.json` scripts 与 `AGENTS.md` 验证表覆盖缺口 | 在审计/清扫工作流中集中清理 |
| **审计输出**（`--audit-skills`） | Skill 开销与僵尸识别 | 扫描项目 `.agents/skills/` 与全局 Skill 目录，统计文件大小、`SKILL.md` 行数、`description` 长度；若存在 `~/.dsh/context-hygiene-stats.json` 则按命中率与最近使用时间标出僵尸候选 | 辅助人工定期停用/移除无效 Skill |

### 3. DSH 插件接入设计（`lib/config.js` + `lib/context-guard.js`）

严格延续 [2026-12-01-dsh-harness-kit-unified-plugin.md](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md) 确立的防循环依赖与降级原则：

- **接线顺序不破坏现有契约**：[index.js](../../../../index.js) 顶层保持 `inject = ['loader', 'agentPresets']`，绝对不把 `tools` 或内部新服务提升到顶层依赖，确保 `dshHarnessKitReady` 与 `system-prompt` 永不死锁；`context-guard` 通过独立子级 `ctx.inject(['tools'], ...)` 挂载，并在 `win_bash` 执行链路复用同一检查函数。
- **`lib/config.js` 新增 `contextHygiene` 配置段**（沿用 `guard` 一致的设计哲学与 Cordis `'~standard'` Schema 校验）：
  ```js
  contextHygiene: {
    mode: 'note',            // 'block' | 'note' | 'off'（初期默认 note 灰度观察，稳定后可切 block）
    maxBytes: 12800,
    maxLines: 180,
    docFiles: ['AGENTS.md', 'README.md'],
    checkOnGitCommit: true,  // 在 tools/pre-execute 与 win_bash 中针对 git commit 触发 --staged-only 检查
    turnEndCheck: false,     // Phase 2：对齐宿主轮次结束事件后开启
    skillTelemetry: false,   // Phase 2：对齐宿主 Skill 事件后开启被动命中统计
    statsPath: '',           // 默认 ~/.dsh/context-hygiene-stats.json
  }
  ```
- **触发路径 A（Phase 1，基于已验证的 `tools/pre-execute` 与 `win_bash` 即可落地）**：
  - 当检测到命令行包含 `git commit`（复用 `lib/guard.js` 语句解析，忽略 `git commit --amend` 之外的只读 git 子命令或带 `--no-verify` 的用户显式绕过需求需谨慎处理——默认对模型触发的 `git commit` 均执行 `checkContextHealth({ stagedOnly: true })`）。
  - 检查未通过时：`mode === 'block'` 返回与 [lib/shell-guard.js](../../../../lib/shell-guard.js) 同构的 `POLICY_BLOCKED` 拒绝信号，给出精确的文件路径与超限字节数，迫使模型在当轮修好文档并重新暂存提交；`mode === 'note'` 则通过 `tools/post-execute` 在命令结果后追加 `[note: context-hygiene ...]` 提示。
- **触发路径 B（Phase 2，需先核对目标版本 DSH 宿主事件后实施）**：
  - **轮次结束守门**：若 DSH 暴露对应轮次结束/停机钩子且支持单轮防循环状态标记，仅在本轮发生过文件写删改时静默跑一次 `checkContextHealth`，零问题无感放行，有死路径则拉回一轮修复（单轮最多触发一次，避免死循环）。
  - **被动 Skill 命中率埋点**：监听 DSH `SkillProvider` 激活事件，仅增量更新本机 `~/.dsh/context-hygiene-stats.json` 中的 `{ skillName, hitCount, lastUsedAt, repoCount }`（对仓库路径做不可逆 hash 或仅计个数，**严禁记录 prompt 内容、代码片段或业务敏感路径**）。
- **离线交付**：零外部 npm 依赖，仍通过 `npm pack` 生成单一 `.tgz` 离线包或 `dsh plugin add link:...` 在内网开发机安装。

### 4. `magpie` 通用 Skill 与全局规则接入（跨 Harness 一致性）

- **4 条按需工作流（`SKILL.md`）**：
  1. **新项目初始化**：读取 `templates/AGENTS.md.template`，生成 `<= 10 KB` 的 4 段式 `AGENTS.md` 骨架并按需挂载 `setup-git-hook.sh`。
  2. **老项目瘦身迁 CI**：跑 `context-hygiene` 基线盘点，按 `audit-rubric.md` 将全量规则分为「删（复述代码/历史墓碑）」「迁 CI（边界/schema/文案正则）」「保护留存（仅存在于散文的业务与合规红线）」三桶，先建门禁再删散文。
  3. **文档/Skill 新建与改写**：加载 `references/writing-rules.md`，应用 6 条写作法则压缩冗余与消除否定词陷阱。
  4. **周期清扫与僵尸 Skill 退场**：运行 `--audit-skills` 结合 DSH 统计台账清理过期条目与长期 0 命中的 Skill。
- **融合 Matt Pocock `writing-for-agents` 的 6 条精华法则（沉淀为按需读取的 `references/writing-rules.md`，约 `2–3 KB`）**：
  1. **Context Pointer 纪律**：`description` 与 `AGENTS.md` 跳转行写清「是什么 + 互斥触发分支」，高频关键词前置，删同义重复；触发不稳先锐化指针措辞，无效再把短红线直接内联。
  2. **双负载权衡（Context Load vs Cognitive Load）**：按需低频技能不长期挂在自动触发列表里；明确标注 `disable-model-invocation` 属于部分 Harness 特性，在 `magpie` 体系中通过「是否挂入当前项目配置」控制常驻负载。
  3. **信息层级与同义共置**：主流程只保留所有分支都要用的步骤，分支细则一律下沉至指针背后；同一概念的定义、规则与例外放在一起。
  4. **环境即真值**：可从 `package.json`、目录树、`--help` 一眼查清的信息不重复抄进 `AGENTS.md`；文档只缓存不可发现的暗坑与设计取舍。
  5. **正向表达优于否定禁令**：优先写清目标做法，仅在硬红线处用禁止句并紧跟正向替代方案。
  6. **猎杀 No-ops 与沉积层**：模型默认能做到的要求整句删除而非缩句；定期清理只增不减形成的过期“沉积层”。
- **可放入 `magpie` 全局规则 `§4 条件触发规范` 的 2 行触发协议**（紧邻 `write-notes-like-deepseek`）：
  ```markdown
  - **上下文地图保鲜（精简 `AGENTS.md`）**：仅当新增/删除/移动核心入口、配置字段、脚本或踩中不可机检暗坑时，同步更新 `AGENTS.md` 对应条目（优先写成 CI/单测，常规改码禁止顺手改写 `AGENTS.md`）；新建、大幅重构或瘦身 `AGENTS.md`/`SKILL.md` 时载入 `context-hygiene`。
  - **禁止会话内静默改写共享 Skill**：按某 `magpie` Skill 执行遇到步骤失效或 API 过期时，仅在最终汇报指出待修订点，严禁在项目会话内直接修改挂载的全局 Skill 源文件。
  ```
  - 与 `write-notes-like-deepseek` 职责边界：`write-notes-like-deepseek` 记录「为什么这样改、否了什么方案」的深层决策史（按需检索，不吃常驻窗口）；`context-hygiene` 守护「常驻 `AGENTS.md`、目录地图与 Skills 列表」的体积、鲜活度与边界清晰度。

## Alternatives considered

### 1. 直接做成 Antigravity 全局 Plugin（使用 Antigravity `Stop` / `PreToolUse` `hooks.json`）
- **最强理由**：Antigravity 原生支持 `Stop` hook 与 `continuationActive` 防循环标记，能实现零修改业务流程的无感收尾检查。
- **否决原因**：仅对 Antigravity 生效，无法覆盖并行的 Claude Code、Codex 以及公司内网主力 DSH 环境，维护两套分叉的规则检测逻辑成本过高。

### 2. 做成纯 `SKILL.md` 散文，在全局规则中要求模型每次会话结束“自觉检查文档”
- **最强理由**：零代码实现成本，几分钟即可写完并由 `magpie` 全量分发。
- **否决原因**：Vercel 实测证明按需 Skill 有 `56%` 概率根本不被主动触发；同时散文催更会诱导模型在普通 bug 修复后也强行往 `AGENTS.md` 追加流水账，很快重演 `27 KB` 膨胀截断问题。

### 3. 把全部检测与审计逻辑直接写死在 DSH Cordis 插件内部
- **最强理由**：一次开发直接接入 DSH 生命周期，无需拆出独立 CLI 与 Git Hook 适配层。
- **否决原因**：非 DSH 的 Harness（Antigravity / Claude Code / Codex）与仓库级 CI（如 GitHub Actions）无法直接复用，违背「一次编写、多端零分叉」目标。

### 4. 照搬 `writing-for-agents` 全文（~11 KB）或引入 AI 定时 `doc-gardening` 机器人
- **最强理由**：`writing-for-agents` 原文论述完备；OpenAI 的定时整理 Agent 能自动开 PR 修旧文档。
- **否决原因**：把 11 KB 理论文档直接塞进主 Skill 违背其自身的「步骤层不被长参考淹没」原则；而定时 AI 巡检对个人与内网单兵仓库而言 token 成本、维护面与误改风险过高，确定性脚本 + `pre-commit` 已覆盖核心保鲜需求。

### 5. 使用 TypeScript + `npx tsx` 编写校验脚本（对齐 `write-notes-like-deepseek` 脚本写法）
- **最强理由**：与 `write-notes-like-deepseek` 现有工具链一致，可享静态类型检查。
- **否决原因**：`dsh-harness-kit` 本身全仓采用零构建、零外部依赖的纯 Node `>=22` ESM（`.js`/`.mjs`）形态；公司内网开发机往往离线或无全局 `tsx`，纯标准库 `.mjs` 可确保开箱即用、零联网依赖。

## Acceptance criteria

### Phase 1：共享内核 + `dsh-harness-kit` git-commit 守门 + `magpie` Skill 闭环
- `lib/context-hygiene.js` 与 `bin/context-hygiene.mjs` 仅依赖 Node 标准库（零第三方 `dependencies`），运行耗时在典型中等仓库下 `<100ms`。
- `node --test test/` 覆盖正反例 fixture：
  - 超字节/超行数的 `AGENTS.md` 被 `--strict` 拦截；
  - 真实死路径、死 Markdown 链接被精准定位拦截；
  - 代码块内示例路径、URL、CLI 参数与 `<占位符>` 不触发误报；
  - `--staged-only` 在仅修改普通业务代码且无增删文件时秒级放行。
- `dsh-harness-kit` 接入 `contextHygiene` 配置与 `context-guard` 后，`npm run check`、`npm test`、`npm pack --dry-run` 全部通过，且不影响既有 [lib/overrides.js](../../../../lib/overrides.js) 与 [lib/shell-guard.js](../../../../lib/shell-guard.js) 行为。
- `magpie` 侧完成 `context-hygiene` Skill（含融合后的 `references/writing-rules.md`）与全局 2 行规则分发，非 DSH 环境下通过 `setup-git-hook.sh` 在测试仓库实测 `pre-commit` 阻断死路径提交并能放行正常提交。

### Phase 2：DSH 原生增强（接口对齐后）
- 与目标版本 DSH（本机及内网版本）确认轮次结束事件与 `SkillProvider` 触发事件签名后，接入 `turnEndCheck`（带单轮防循环保护）与 `skillTelemetry`。
- 在内网/本机 DSH 环境通过 `npm pack` 离线包实测：① 轮次修改导致 `AGENTS.md` 死路径时自动拉回修复 1 次；② 正常会话零打扰；③ `~/.dsh/context-hygiene-stats.json` 正确累计 Skill 命中次数，且不包含任何敏感对话或源码内容。

### Phase 3：实证退场周期
- 积累 2–4 周真实使用数据后，通过 `--audit-skills` 在 `DNSHelper` 等仓库实盘识别并退场长期 `0` 命中的高体积 Skill，验证常驻上下文预算下降且核心任务质量无回退。

## Risks

1. **路径正则提取误报打断正常提交**：文档中反引号包裹的分支名、HTTP 路由（如 `/api/v1/users`）、命令片段可能被误判为仓库文件路径。
   - **缓解**：Phase 1 先以 `contextHygiene.mode: 'note'` 为默认灰度模式，收集真实误报样本完善启发式过滤与 `.context-hygiene.json` `ignorePaths` 白名单后，再按项目切换为 `'block'`。
2. **DSH 轮次结束 Hook 死循环**：若模型反复未修好文档而持续被拉回，会空耗大量 token。
   - **缓解**：Phase 2 必须实现严格的单轮状态标记，每轮最多强制续跑 1 次；仍未解决则降级为报错提示交由人工处理。
3. **跨机内网环境与隐私边界**：统计台账若记录完整仓库路径或 prompt 文本，可能引入内网合规隐患。
   - **缓解**：埋点台账字段强制白名单限制为 `{ skillName, hitCount, lastUsedAt, repoCount }`；零外部网络请求。
4. **门禁过度正则化导致维护脆弱**：如将业务级字面量断言塞入通用内核，重构时易大面积误红。
   - **缓解**：`context-hygiene` 只守通用鲜活度（体积上限、路径/链接可达、行号锚点提示、Skill 盘点）；业务语义门禁保留在各项目自有仓库脚本（如 `DNSHelper` 的 `check-boundaries.mjs`）。
5. **Phase 2 接口对齐前提**：当前尚未读取目标版本 DSH 宿主的 `SkillProvider` 与轮次结束事件源码，Phase 2 编码前必须先查实对应版本事件签名，不得凭猜测硬编码。

## Related notes

- [合并提示词覆写与带守卫的 Windows Bash 为 dsh-harness-kit](../../implemented/architecture/2026-12-01-dsh-harness-kit-unified-plugin.md)：本方案沿用其中确立的防循环依赖接线顺序、`tools/pre-execute` 守卫结构与 `POLICY_BLOCKED` 契约。
