# Agent Note: 修复 Shell guard 顺序误拦并收口 context hygiene 边界

Status: implemented

## Problem

对 `dsh-harness-kit` 0.6.0 的代码审查发现几处行为缺陷：

1. `evaluateCommandGuard` 在单次 `for` 循环里逐条更新 `hasGenuineAction`，`ls dist && npm run build` 先遇到只读的 `ls` 时，`hasGenuineAction` 仍是 `false`，后面的真实动作在判定时被 `block`；同一命令倒序则不拦，结果依赖语句顺序（[lib/guard.js](../../../../lib/guard.js)）。
2. `tools/post-execute` 的 `additionalContexts` 分支没有 `isSubagentAgent` 过滤（`agent/turn-stopping` 已有），子代理编辑 `docFiles` 时会在自己的 `write_scopes` 外被提醒修改根上下文文档；`tools/pre-execute` 的 baseline 捕获与 `tools/result` 的 dirty 标记同样漏了过滤（[lib/context-guard.js](../../../../lib/context-guard.js)）。
3. `steer` 的 `(agent, cwd)` baseline 只在首次捕获后从不更新：同一未修复问题会在每个新回合重复 `agent.steer()`，违背「仅对新增或继续膨胀问题拉回」的语义；`agent/turn-stopping` 的 `hasStructuralGitChanges()` 还要同步执行 `execFileSync('git', ..., timeout: 2000)`，每个 dirty 回合同步阻塞事件循环。
4. 小项：带尾换行的文件把 `raw.split(/\r?\n/)` 的末尾空串多计一行；`isAgentsDoc` 用 `path.basename` 会把子目录的 `AGENTS.md` 误当根文档受 `maxBytes/maxLines` 约束；`context_hygiene_audit` 的 `skills.list()` 失败被静默吞掉；`resolveStatsPath` 忽略 `DSH_HOME`。

## Decision

- **guard 两遍扫描**：先对 `parseStatements(scanCommand)` 的结果全量 `classifyStatement`，用 `results.some(result => result.kind === 'action')` 得到 `hasGenuineAction`，再进入原循环消费同一批结果；不再依赖语句顺序（[lib/guard.js](../../../../lib/guard.js)）。
- **子代理边界**：`tools/pre-execute` 的 baseline 捕获、`tools/post-execute` 的文档改动提醒、`tools/result` 的 `steer` dirty 标记都以 `isSubagentAgent(ctx, exec.agent) === false` 为准；`skillTelemetry` 的 skill 调用统计不受影响（仍记录所有会话）。
- **baseline 刷新**：`tools/post-execute` 算完 `diffContextHealth(baseline, health)` 后把 `health` 写回该 `(agent, cwd)` 的 baseline；`agent/turn-stopping` 在 steer 判定后同样写回。这样同一问题跨轮不重复喊，只有本轮新出现的问题才触发。
- **异步 git 预检**：`hasStructuralGitChangesAsync` 用 `promisify(execFile)` 替代阻塞的 `execFileSync` 路径，`checkContextHealthAsync` 作为 hook 专用入口，`context-guard.js` 的 4 处调用改走它；同步 `checkContextHealth` 保持原 API 不变（测试仍可直接调用）。
- **小项**：新增 `countTextLines`（去尾换行后计数）、`isAgentsDoc` 仅匹配根级 `AGENTS.md`、`skills.list` catch 后 `ctx.logger.warn`、`resolveStatsPath` 优先读 `DSH_HOME`。
- **Skill telemetry 口径与并发**：`recordSkillHit` 增加 `source`（`skill-tool` / `skill-invocation`）分来源计数和 `firstUsedAt`，用 `.lock` 文件（wx + 2s 超时）串行化同 statsPath 的读改写，避免双通道/多进程互相覆盖。

## Alternatives considered

### 1. 在 `classifyStatement` 或解析层特判 `&&` 的顺序

- **最强理由**：只改一处且测试最小。
- **否定原因**：误拦源于整条命令的状态机把「已见 action」当逐句局部变量，特判一个分隔符会漏掉 `;`、管道和子命令组合的同类顺序；先全量分类再判是同一复杂度下更直接的修法。

### 2. 对子代理关闭所有 context hygiene 路径（包括 skillTelemetry）

- **最强理由**：一处入口早退最简单。
- **否定原因**：`skillTelemetry` 是跨全会话的被动统计，子代理的 `skill` 调用同样是真实命中；只需隔离会诱发越界改文档的提醒与 dirty 标记，不能牺牲统计完整性。

### 3. 保留 `execFileSync`，仅把 timeout 缩短

- **最强理由**：改动最少，不引入 Promise API。
- **否定原因**：即使 10ms 也仍在事件循环上同步等子进程；`agent/turn-stopping` 每次 dirty 都会走，异步化成本低且行为等价。

## Consequences

- `ls dist && npm run build` 这类「只读 + 真实动作」的组合恢复按 README 的混合命令 note 语义，不再误 blocking；
- 子代理不再收到越界的 `additionalContexts`/dirty 标记；同一问题跨轮不再重复 `agent.steer()`，新问题仍会触发；
- `agent/turn-stopping` 的 git 预检不再阻塞事件循环；
- 代价：`checkContextHealthAsync` 与 `checkContextHealth` 两条入口并存（同步入口留给测试/兼容）；baseline 刷新后，若上一轮已提示但模型未修，下一轮不会再次催促（依赖 `/context-hygiene` 的显式流程）。

## Verification

- `npm run check`：全仓 `node --check` 通过。
- `npm test`：41/41 通过（原 38 + 新增 3 条回归：guard 双向顺序、async git 预检、子代理 post-execute 跳过；并更新 baseline 跨轮用例断言）。
- 运行 `write-notes-like-deepseek` 的 tree/format/archived 校验脚本通过。
