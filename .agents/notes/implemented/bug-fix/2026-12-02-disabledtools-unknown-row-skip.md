# Agent Note: disabledTools 未知行 ID 降级为告警并跳过

Status: implemented

## Problem

`disabledTools` 的每个 ID 都应在运行时对照 `standard` 预设的实际行进行校验。此前 `lib/overrides.js` 在 `internal/config` 钩子内发现未知行 ID 时直接 `throw`，而该钩子位于预设配置加载链路上：配置里一个拼写错误就会让整个 `standard` 预设加载失败，用户侧表现为「预设消失」，影响面远大于配置本身。

## Decision

`lib/overrides.js` 在应用 `disabledTools` 前先用 `flattenRows(config.plugins)` 建立已知行 ID 集合：

- 命中已知行的 ID 进入 `disabledIds`，继续传给 `applyEntryPatches` 以设置 `disabled: true`。
- 未命中的 ID 通过 `ctx.logger?.warn?.()` 输出 `dsh-harness-kit: disabledTools names "<id>", which is not a row of the standard preset; skipping.`，然后跳过。
- 所有 ID 都未知时直接返回原 `config`，并写入 `patched` 缓存，避免同一 config 对象重复告警；不再调用 `applyEntryPatches`。

未知 ID 不再中断 `internal/config` 钩子，因此不会拖垮预设加载；有效 ID 与未知 ID 混用时，有效项仍正常生效。

## Alternatives considered

- **保留抛错（fail-fast）** — 优点是配置错误立即暴露，不会带着笔误运行；但代价是整个 `standard` 预设加载失败，单处笔误被放大为「预设消失」，因此否掉。
- **静默忽略未知 ID** — 能保证预设加载不受影响，但用户无法发现拼写错误，`disabledTools` 会无声失效，因此改为告警。
- **在 `Config` Schema 中校验行 ID** — Schema 只拿到原始配置，无法访问运行时 `standard` 预设的行集合，校验只能放在 `internal/config` 钩子里，故不采用。

## Consequences

- **收益**：`disabledTools` 的拼写错误不再影响预设加载；告警保留可观测性，便于定位无效配置。
- **代价与已知上限**：未知 ID 属于配置错误但不再阻断启动，只能依赖日志被发现；若未来 preset 行结构改变，`flattenRows` 的覆盖范围需要同步复核。

## Verification

- `npm test`：22/22 通过。`test/plugin.test.mjs` 的 `apply wires overrides...` 用例覆盖有效 ID `tool-web` 与未知 ID `typo-row` 混用，断言前者被禁用、后者产生告警，且全部未知时返回原配置不抛错。
- `npm run check`：全部入口 `node --check` 通过。
