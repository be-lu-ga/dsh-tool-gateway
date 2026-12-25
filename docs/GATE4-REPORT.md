# Gate 4 实测报告：只读加速器 v0.4.0（A/B + 自动释放验证）

> 日期：2026-12-25（Asia/Shanghai）
> 测试对象：`tools/tool-gateway`（`dsh-tool-gateway@0.4.0`，默认开放 + 只读快路径 + 自动释放）
> 测试环境：本机 DeepSeek Harness 桌面端，`bupt-1214 / deepseek-v4.1-flash-1214 / reasoningEffort max`
> 结论先行：**工具曝光和 token 大幅下降，但两项任务都变慢了——按你“加速 > 省 token”的优先级，v0.4.0 目前不能算达标。** 测试插件已卸载，profile 已清理。

## 1. 一句话结论

| 关注点 | 结果 |
|---|---|
| 首请求工具数 | 189 → 23（A）/ 22（B） |
| 首请求 schema 字符 | 下降 91.6%（A）/ 91.9%（B） |
| 首请求 totalTokens | 下降 72.0%（A）/ 72.3%（B） |
| 整会话 totalTokens | 下降 69.9%（A）/ 72.1%（B） |
| 端到端耗时 | **变慢 184.4%（A，2.84×）/ 变慢 36.0%（B）** |
| 正确性 / 不变量 | 独立验证器 **21 项全部通过** |
| 多轮释放 | 下一条非快路径用户消息后，工具目录从 23 恢复到 189 |
| 当前安装状态 | **已卸载，profile 无残留**；代码与证据保留在工作区 |

两项任务各条件 **n=1**，延迟数字只能作方向性证据，不能当统计显著结论；但本轮没有任何一项加速，不能对外宣称“加速”。

## 2. 方法

- 通过本地测试驱动 `tools/tool-gateway-lab`（作者本地开发环境，不随本仓库发布；`ctx.agents.create()` + `agentPresets.mount(..., "standard")`）新建根会话，每个条件都是全新会话，同一模型、同一提示。
- 条件：
  - **baseline**：停用 `dsh-tool-gateway`，模型看到完整 189 个工具目录。
  - **gated**：启用 `dsh-tool-gateway@0.4.0`（默认 `defaultOpen: true`），仅在命中只读快路径时挂门。
- 任务：
  - **A**：只读列出工作区的自动化任务（命中 `automation-list` 快路径，预取 `automation_list`）。
  - **B**：只读读取 `tools/tool-gateway/package.json` 的 name/version（`file-read` 快路径，不预取额外工具）。
- 数据来源：不信任驱动返回的摘要，独立验证器 `verify-gate4.mjs` 只读解压持久化会话日志（`session.v4.jsonl.zstd`）重新统计工具目录、调用、token 和答案；结果写入 `gate4-report.json`。

## 3. 上机时抓到并修掉的时序问题

第一次 gated-A（`gate4-gated-a.json`，82.9s）虽然答案正确，但持久化日志显示：

| 模型请求 header | 工具数 |
|---|---:|
| 第 1 个（seq 15） | 189 |
| 第 2 个（seq 25） | 23 |

说明 `agent/inbox/inserted` 中的异步挂门晚于首个模型请求的工具目录捕获，等于第一轮没省到，还多了一次挂门开销。这是**修复前证据**，不计入 gated 结果。

**修复**（`tools/tool-gateway/index.js`）：把挂门路径改为同步——在 `agent/inbox/inserted` 处理函数直接调用 `attachGate()`，在 `setHosts()` 完成前不 `await` 任何会话日志读取；新会话此前未挂过门，不存在需要重放的成功激活事件。重载插件后重跑 gated-A，`header 1` 即为 23 个工具且后续 header 不再变化。

## 4. 最终 A/B 结果

| 任务 | 指标 | baseline | v0.4.0 gated | 变化 |
|---|---|---:|---:|---:|
| A 列自动化 | 首请求工具数 | 189 | 23 | −87.8% |
| | 首请求 schema 字符 | 227,618 | 19,021 | −91.6% |
| | 首请求 totalTokens | 84,687 | 23,721 | −72.0% |
| | 会话 totalTokens | 174,347 | 52,465 | −69.9% |
| | 模型请求数 | 2 | 2 | 0 |
| | 工具调用 | `automation_list` | `automation_list` | 无额外发现回合 |
| | 端到端耗时 | 65.3 s | 185.7 s | **+184.4%（变慢 2.84×）** |
| | 答案 | 正确（2 个任务及 ID） | 正确（2 个任务及 ID） | — |
| B 读文件 | 首请求工具数 | 189 | 22 | −88.4% |
| | 首请求 schema 字符 | 227,618 | 18,449 | −91.9% |
| | 首请求 totalTokens | 84,668 | 23,474 | −72.3% |
| | 会话 totalTokens | 169,698 | 47,287 | −72.1% |
| | 模型请求数 | 2 | 2 | 0 |
| | 工具调用 | `read` | `read` | 无额外发现回合 |
| | 端到端耗时 | 26.4 s | 35.9 s | **+36.0%（变慢）** |
| | 答案 | 正确（`dsh-tool-gateway` / `0.4.0`） | 正确（`dsh-tool-gateway` / `0.4.0`） | — |

补充：

- baseline 首请求都是完整 189 工具目录；gated-A 首请求 23 个工具（18 个 core + `automation_list` + 4 个元工具），gated-B 首请求 22 个工具（18 个 core + 4 个元工具，不预取无关能力）。
- 两臂模型请求数都是 2，gated 没有多出发现回合；全部工具错误数为 0。
- **限制**：每条件 n=1；延迟是在真实桌面环境按时间顺序测得，可能受模型服务/排队波动影响，无法据此把变慢完全归因于插件本身，但同样**没有证据表明它带来加速**。token/schema 的下降是结构性的、幅度很大。与 Gate 3 的 v0.3.0 数据（A −69.7% 耗时 / B −78.4%）不可直接比较：那是不同的版本、不同的门控策略。

## 5. 多轮自动释放（`gate4-followup.json`）

同一会话先发快路径只读消息，再发一条非快路径用户消息（要求写一首四行短诗，不调用工具）：

| 观察项 | 结果 |
|---|---|
| 模型请求 header 演化 | `seq 15 → 23 tools`，`seq 34 → 189 tools` |
| 模型请求数 | 3（第一轮 1 次 + 第二轮 2 次） |
| 工具调用 | 仅 `automation_list`（只发生在第一轮） |
| 工具错误 | 0 |
| 两轮答案 | 第一轮正确列出 2 个自动化；第二轮给出一首四行诗 |
| 端到端耗时 | 70.4 s |

说明该会话第二轮离开快路径后，门已释放，完整目录恢复。

## 6. 独立验证器

`node tools/tool-gateway-lab/verify-gate4.mjs` → **21 passed / 0 failed**（`gate4-report.json`）。覆盖：

- A/B baseline 与 gated 均完成、零工具错误；baseline 首请求为完整目录；
- gated-A 首请求即 23 个工具、无写/变更类自动化工具被误暴露、未调用 `tool_search/tool_activate/tool_status`、没有增加发现请求、答案包含两个已知自动化且总数为 2；
- gated-B 未预取无关能力（22 个工具）、只用 `read` 并答对版本号；
- 首次失败运行作为时序证据保留（189 → 23）；
- 多轮释放：首轮 23、第二轮释放到 189、首轮只用预取工具、第二轮有非空答案且无错误。

## 7. 与用户优先级的关系及建议

用户优先级是 **加速 > 省 token**。本轮实测：

- **省 token：成立且明显**（首请求 −72%，整会话约 −70%，schema 字符 −92%）。
- **加速：不成立**（A 慢 2.84×，B 慢 1.36×；n=1，两项同向变慢）。

因此建议：

1. **保持不默认安装/启用**（当前状态）。v0.4.0 作为已验证过的实验性插件保留在工作区，不作为默认体验。
2. 如果后续愿意为了省 token 接受潜在变慢，可由用户明确同意后再安装，并继续扩大样本；那与“加速优先”的目标不一致，不建议。
3. 如果仍要继续追“加速”，下一步应针对延迟做多样本测量和归因，不要再基于 n=1 直接扩大功能；在拿到稳定加速证据前不改变默认配置。

## 8. 清理状态

- `plugin_manager remove_bundle target=dsh-tool-gateway-lab`：已卸载（rc 0）。
- `plugin_manager remove_bundle target=dsh-tool-gateway`：已卸载（rc 0）。
- 复核 profile（`<DSH_HOME>\profiles\desktop\package.json`、`cordis.patch.yml`）：已无任何 `tool-gateway` 依赖、bundle 或配置行；`tools/tool-gateway-lab/runtime.json` 不存在；lab 端口无监听。
- `node_modules` 中卸载后残留的两个指向工作区的 junction 已删除（`cmd /c rmdir`，仅删链接，工作区源码仍在）。另有一个**先前就存在**且目标已不存在的 `dsh-gateway-lab-reaper` junction，不属于本次安装（不在 profile 依赖/bundles 列表中），未擅自处理。
- 单元测试：`cd tools/tool-gateway; node --test test/*.test.js` → **17 pass / 0 fail**；`node --check` 三个文件通过。

## 9. 证据与复现

- 原始驱动输出、独立验证器、提示词与持久化会话日志保留在作者本地工作区 `tools/tool-gateway-lab/`（含 `gate4-report.json`、`verify-gate4.mjs`、`gate4-baseline-*.json`、`gate4-gated-*.json`、`gate4-followup.json` 与 `prompts/`），不随本仓库发布。
- 本仓库收录脱敏后的报告与验证摘要：`docs/GATE4-REPORT.md`、`docs/gate4-verifier-summary.json`。摘要仅保留 21 项检查的名称与通过状态、聚合指标和结构化观察结果，不含 `sessionId`、本地路径、完整工具清单或原始回答。
- 复现完整 A/B 需要在配置好 DSH 且可使用同一模型的环境里运行本地 lab 驱动；本仓库只包含插件本体。离线单测可在插件目录执行 `node --test test/*.test.js`。
