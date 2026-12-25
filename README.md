# dsh-tool-gateway

仓库：<https://github.com/be-lu-ga/dsh-tool-gateway>

v0.4.0：**默认开放、只读快路径按需挂门**的 DSH 工具曝光门试点。

它改变的是模型每一轮能看到哪些工具 schema，而不是权限系统：被隐藏的工具既不出现在模型请求里，也无法被直接调用；需要时由模型通过 `tool_search` 发现、`tool_activate` 激活，下一次模型请求才生效。已有会话不受影响，只有插件挂载后新建的 agent 会被考虑。

## 与 v0.3.0 的区别（Gate 4）

v0.3.0 是 gate-all：每个新 agent 从创建起只暴露 core + 4 个元工具，再用模糊预取猜要激活哪些工具。Gate 3 证明单工具只读任务提速明显，但网页多步任务因为多一次 `tool_search` 变慢；而模糊预取可能猜错、甚至预取到写/副作用工具。

v0.4.0 反过来：**默认给完整目录，只有已证明的单工具只读任务才收窄，复杂任务回退全量。** 旧的 gate-all 行为保留在 `defaultOpen: false` 下作对照。

## 行为（`defaultOpen: true`，默认）

- **启动不挂门**：新 agent 创建时只登记一条轻量会话记录，不注册元工具、不注入提示、不改 host，完整目录原样可用。
- **匹配才挂门**：空闲 agent 刚放入收件箱（`agent/inbox/inserted`，仍早于首步 `ToolStep.capture`）的真实用户消息命中只读快路径时，才为该会话安装只读 host：`coreTools` + 4 个元工具 + 命中的白名单只读工具。这样快路径的工具进入**本次第一个模型请求**。
- **离开即释放**：已门控会话的下一条空闲用户消息不再命中快路径时，立即释放 host、元工具和系统提示，恢复完整目录；该会话此后不再重新挂门（避免上下文切换与 host 反复装卸）。
- **不命中就不碰**：非快路径消息、缺工具、预算不足都不装 host，保持完整目录。
- **只认空闲用户消息**：必须 `source.kind === "user"` 且 `agent.status === "idle"`；`runtime-context`、技能目录、记忆快照、运行中的 steering 消息都不会改变工具集。
- **挂门失败 fail-open**：host 冲突等异常会清理半成品并保留原工具集。
- **旧行为可回退**：`defaultOpen: false` 时恢复 Gate 2/3 的 gate-all（每个新 agent 从创建起被门控，无自动释放；`gateSubagents: false` 仍可跳过子代理）。

## 只读快路径

只保留 Gate 3 已证明的两类任务：

| 规则 id | 自动暴露的工具 | 命中条件 |
|---|---|---|
| `automation-list` | `automation_list` | 话题是自动化/定时任务/计划任务，且有只读意图（列出、查看、有哪些、总数等） |
| `file-read` | 无（`read`/`grep`/`glob` 等本来就是 core） | 提到本地文件、路径或目录，且有读取意图（读取、查看、内容、报告等） |

自动暴露的工具名只能来自 `readOnlyTools` 白名单（默认仅 `["automation_list"]`）；不靠搜索排名、不猜工具、不激活任何写/副作用工具。

命中快路径还需同时满足：

- **只读意图**：先剥离否定从句（“不要创建、修改、删除或立即运行”不算写意图）。否定从句在句末标点或正向连接词（然后、并、再、then、but 等）处结束，所以“不要改它，然后帮我安装依赖”仍会被判为复杂。`是否启用/状态` 这类状态描述不算写意图。
- **不提无关能力**：出现浏览器/Playwright、diagram、motion/视频、PDF/论文、记忆、看板、timeline、桌面操作等词即视为复杂任务，保持全量。
- **有上限**：提示词不超过 600 字符（`FAST_PATH_MAX_CHARS`）；长或多步提示直接回退。
- **工具在目录且预算够**：`prefetchMaxTools`（默认 1）限制自动暴露数量，`prefetchMaxSchemaChars`（默认 8000）限制自动暴露 schema 字符数，并与手动激活共享 `maxActiveTools`（默认 8）与 `maxActiveSchemaChars`（默认 12,000）。工具缺失、白名单为空或预算拒绝时，本次不挂门（`fastPath: false`），而不是挂了门却缺工具。

**这不是权限边界。** 门只决定可见性：一旦进入门控，模型仍可按正常预算用 `tool_search` / `tool_activate` 激活写工具（例如任务实际需要创建自动化）。白名单只是“自动暴露”的边界。要完全禁止写工具请用 DSH 权限设置，不要依赖本插件。

## 元工具与预算（门控期间）

- 4 个元工具：`tool_search`、`tool_activate`、`tool_deactivate`、`tool_status`。
- `coreTools` 默认 18 个：read/write/edit/apply_patch/grep/glob/pwsh/job_kill/job_list/job_output/ask_user_question/skill/present/compress/decompress/search_context/web_search/web_fetch。
- 激活是原子的：未知名字、未知工具族、超工具数或超 schema 字符预算整批拒绝，不做部分激活。
- 激活集是会话日志的投影：`reconstructActive()` 只重放**成功**的 `tool_activate` / `tool_deactivate` 结果；失败、被拒预算、错误结果都不改变重建结果。预取只在运行时生效，不写入日志。
- 每个 agent 用独立的 `tools.setHosts()` 只读 host、自己的元工具与提示；`tool_status` 返回可见/激活工具、隐藏数量、工具族与剩余预算。
- `tool_status` 的 `prefetch` 字段记录最近一次判定：`fastPath`、`reason`（`activated` / `core-only` / `already-active-or-budget` / `tool-unavailable` / `budget` / `no-intent` / `disabled`）、`triggered`、`activated`、`skipped`、`atSeq`。未挂门的会话不暴露 `tool_status`。

## 配置

默认值：`enabled: true`、`defaultOpen: true`、`readOnlyTools: ["automation_list"]`、`gateSubagents: true`、`guide: true`、`prefetch: true`、`prefetchMaxTools: 1`、`prefetchMaxSchemaChars: 8000`、`coreTools: DEFAULT_CORE_TOOLS`、`maxActiveTools: 8`、`maxActiveSchemaChars: 12000`、`maxSearchResults: 12`。未知键或非法类型直接报错；`coreTools` 不可包含保留名 `run_code`。

```yaml
# 推荐：只读快路径模式（v0.4.0 默认）
- id: tool-gateway
  name: dsh-tool-gateway
  config:
    defaultOpen: true
    readOnlyTools: [automation_list]   # 设为 [] 可关闭 automation 快路径
    prefetch: true
    prefetchMaxTools: 1
    prefetchMaxSchemaChars: 8000
    maxActiveTools: 8
    maxActiveSchemaChars: 12000
```

```yaml
# 对照：Gate 2/3 的 gate-all 模式
- id: tool-gateway
  name: dsh-tool-gateway
  config:
    defaultOpen: false
    gateSubagents: true
```

## 目录

- `index.js`：插件入口；默认开放的生命周期、只读 host、元工具、提示注入、空闲收件箱判定、释放与卸载清理（`ctx.effect`）。
- `src/policy.js`：纯函数策略（配置、族分类、搜索打分、`FAST_PATH_RULES` / `planPrefetch` 只读快路径、原子激活/停用、预算、事件重放、状态）。
- `test/policy.test.js`：纯策略 + 假 ctx 生命周期集成测试（17 项）。
- `docs/GATE4-REPORT.md`：Gate 4 实测完整报告（已脱敏）；`docs/gate4-verifier-summary.json`：独立验证器 21 项检查与聚合指标摘要。
- 测试驱动（本地 HTTP 驱动、原始 A/B 结果、独立验证器、提示词与会话日志）只保留在作者本地工作区，**不随本仓库发布**。

## 验证

```powershell
node --check index.js
node --check src\policy.js
node --test test/*.test.js     # 17 pass（离线单测 + 假 ctx 生命周期）
```

**当前状态：已完成离线测试 + 真实 DSH 上机实测（Gate 4，见下）；测试后已卸载，profile 已清理，未默认启用。**

**Gate 4 实测结论（v0.4.0，2026-12-25）**：同模型同提示、每条件 n=1、每次新建根会话，独立验证器 21/21 通过。

| 任务 | 指标 | baseline | v0.4.0 gated | 变化 |
|---|---|---:|---:|---:|
| A 列自动化 | 首请求工具数 / schema chars | 189 / 227,618 | 23 / 19,021 | −87.8% / −91.6% |
| | 首请求 / 整会话 totalTokens | 84,687 / 174,347 | 23,721 / 52,465 | −72.0% / −69.9% |
| | 端到端耗时 | 65.3 s | 185.7 s | **+184.4%（变慢 2.84×）** |
| B 读 package.json | 首请求工具数 / schema chars | 189 / 227,618 | 22 / 18,449 | −88.4% / −91.9% |
| | 首请求 / 整会话 totalTokens | 84,668 / 169,698 | 23,474 / 47,287 | −72.3% / −72.1% |
| | 端到端耗时 | 26.4 s | 35.9 s | **+36.0%（变慢）** |

两臂答案均正确、零工具错误、模型请求数均为 2，无额外发现回合。多轮自动释放实测：快路径会话收到下一条非快路径用户消息后，工具目录从 23 恢复到 189，第一轮只调用 `automation_list`，第二轮正常产出、零错误。上机首跑曾暴露 `await` 导致挂门晚一轮（header 189→23），已改为在 `agent/inbox/inserted` 同步挂门后重测通过。

**按“加速 > 省 token”的优先级：v0.4.0 显著省 token / schema 字符，但两项任务都变慢（n=1，仅方向性证据），不能宣称加速；因此保持不默认安装。** 完整数据、时序根因与清理记录见 [docs/GATE4-REPORT.md](docs/GATE4-REPORT.md) 与 [docs/gate4-verifier-summary.json](docs/gate4-verifier-summary.json)。

## 历史实测证据（v0.3.0 gate-all，来自 Gate 3）

同一模型（`bupt-1214 / deepseek-v4.1-flash-1214 / reasoningEffort max`）、同一提示、每次新建根会话；每条件 n=1，只作方向性证据，不能当统计显著，也**不能直接当作 v0.4.0 的效果**。

| 任务 | 指标 | 未门控基线 | v0.3.0 门控 + 预取 |
|---|---|---:|---:|
| A 只读列出自动化 | 首请求工具数 / schema chars | 189 / 227,618 | 23 / 19,021 |
| | 首请求 / 整会话 totalTokens | 84,733 / 89,813 | 23,776 / 28,873 |
| | 端到端耗时 | 211.3s | **64.1s** |
| B 只读读 package.json | 首请求工具数 / schema chars | 189 / 227,618 | 22 / 18,449（不预取无关工具） |
| | 端到端耗时 | 113.4s | **24.5s** |
| C 用 Playwright 开页取标题 | 模型请求 / 工具调用 | 4 / 3 | 5 / 4（多一次 tool_search） |
| | 端到端耗时 | 86.7s | 162.5s（**+87%**，MCP 不可用，两臂都回退本地浏览器） |

结论：单工具、意图明确的只读任务收益明确；多步、含糊或外部依赖失败的任务会付额外发现回合。Gate 3 的报告与原始数据保留在作者本地工作区，未随本仓库发布。

## 安装 / 卸载

当前**未安装**（Gate 4 测试后已卸载并清理 profile）。需要启用时，须先得到用户明确同意，再把本仓库克隆到本地（`git clone https://github.com/be-lu-ga/dsh-tool-gateway.git`），用 DSH 的 `plugin_manager install_bundle` 指向克隆后的仓库根目录；用 `plugin_manager remove_bundle` 指向包名 `dsh-tool-gateway` 卸载。实验驱动仅测试期临时安装，不随本仓库发布，不要当作生产插件常驻。
