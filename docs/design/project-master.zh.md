# dsh-kiro 项目主文档（事业计划 · 从起源到现在的全部重大决策）

> 状态：**活文档**（随每个重大决策更新）。本文回答三个问题：这个项目是什么、
> 为什么做成现在这样、接下来往哪走。专项细节分发在文末"文档地图"所列的
> 专门文档中；本文与其冲突时，以**各专门文档**为准（本文是索引与决策总账）。
>
> 最后更新：2026-12-10（1.4.4；独立化升级暴露清零，见 §6）

## 0. 项目定位（一句话）

**dsh-kiro**：运行在 DeepSeek Harness（DSH）上的 Kiro-CLI 同级 agent 终端——
自研回合循环 + Rust Landlock 沙箱工具引擎 + 全功能 TUI + 精细化人控审批，
目标是**个人可长期持有、跨 DSH 版本免疫的 agent 外壳**。

## 1. 项目初心（用户钦定，永续有效）

> **核心功能使用自研内核；外部工具类能力走外部通道；通过尽量少、尽量通用
> 的接口接入宿主；不随宿主版本更新而崩溃。**
>
> 配套原则：与 kiro-cli 同级甚至更可控；**权限粒度越细越好、人工参与越多
> 越好——不让 agent 放飞自我做错事情。**

## 2. 重大决策记录（ADR 总账）

| ADR | 决策 | 时间 | 状态 | 详见 |
|---|---|---|---|---|
| ADR-001 | 技术栈：TypeScript + Node + **Ink 5.2.1（自研补丁）** + **Rust 独立沙箱进程**；否决 Go/Bubbletea、Rust/Ratatui、全量 vendor 平台件 | 2026-11 | ✅ 定稿 | kernel-adapter §1 |
| ADR-002 | **数据家彻底解耦 kiro-cli**：~/.dsh-kiro + <工作区>/.dsh-kiro，对 ~/.kiro 零读写；测试三护栏（hermetic 沙箱 + 指纹硬护栏） | 0.7.0 | ✅ 落地 | architecture 2026-11 |
| ADR-003 | **引擎定稿：默认 kiro/rust**（自研回合循环 + Rust Landlock）；双循环并存是 bug 温床，`--engine dsh` 保留为逃生口 | 0.8.0 | ✅ 落地 | kernel-adapter §3 |
| ADR-004 | **五口适配层**：内核只准依赖 LlmPort/ToolsPort/DialogPort/SessionPort/CommandPort（src/dsh-adapter），内核禁 import 平台包（lint 强制） | 0.8.1 | ✅ 落地 | kernel-adapter §2 |
| ADR-005 | **权限三层管控**：Landlock（硬沙箱）→ 审批/信任（人）→ 护栏（提示词）；**审批放行 ≠ 沙箱豁免**；只读工具静默 | 持续 | ✅ 定稿 | kernel-adapter §3/§4 |
| ADR-006 | **测试战略**：单测零平台依赖 + PTY E2E + faux 确定性内核 + 契约测试 + LIVE 行为审计——契约管结构、审计管行为 | 持续 | ✅ 落地 | kernel-adapter §5 |
| ADR-007 | **版本门禁 fail-closed**：启动检测宿主版本，已知不兼容拒绝并如实说明 | 0.9.x | ✅ 落地 | version-gate.ts |
| ADR-008 | **独立化路线**（P5）：原生实现为各端口第二实现、平台通道降为回退；契约面缩小到"启动接口 + 厂商线格式" | 2026-12 | 🚧 Phase A/B/C 完成 | independence-roadmap |
| ADR-009 | **ask_user 原生化**：内核自有工具直驱问答面板，不经宿主 scoped waterfall | 1.0.0 | ✅ 落地 | independence-roadmap Phase A1 |
| ADR-010 | **会话自有存储**：<工作区>/.dsh-kiro/sessions/<id>/（events.jsonl + meta）为主存储；平台 store 仅 /loop dsh 使用 | 1.0.0 | ✅ 落地 | independence-roadmap Phase A2 |
| ADR-011 | **原生 LLM 端口**：直连 openai-completions（SSE→内部 chunk 词汇），按 provider 路由（glm/ark/scnet native；deepseek 平台回退）；`DSH_KIRO_LLM` 双通道 | 1.0.0 | ✅ 落地 | native-llm.ts |
| ADR-012 | **subagent 编排**：自有 `delegate` 工具 + Claude Code Task 模式（子 agent = 独立 KiroLoopDriver 实例 + 独立人格/模型/工具），**不依赖宿主 subagent 子系统** | 2026-12 | ✅ S1 落地（1.1.0） | subagent-orchestration |

## 3. 演进时间线（简史）

| 版本段 | 主题 | 关键内容 |
|---|---|---|
| 0.1–0.3 | 打地基 | TUI、@补全、steering、审批 diff、todo、热重载、MCP 面板 |
| 0.4–0.6 | 习惯驱动 | 粘贴落盘、上下文提醒、首字延迟、变更护栏、/effort 真实化、粒度信任、/retry、/doctor、交互审计 |
| **0.7.0** | **解耦** | 数据家迁出 kiro-cli；38 文件路径清零；hermetic 测试三护栏 |
| 0.7.x | HITL 修复 | ask_user 回传/多问逐页/光标定位/技能目录注入/引擎竞态 |
| **0.8.0–0.8.1** | **引擎与适配层** | 默认 kiro/rust；五口适配层 + 双实现降级 + 边界 lint + 版本门禁 + faux |
| 0.9.0–0.9.12 | 平台与韧性 | 升级演练/runbook、模型列表、折叠卡片、零装饰渲染、复制通道、会话标题、伪会话修复、0.2.2 升级事件、/chat 自有存储第一阶段 |
| **1.3.0** | **subagent S2+S3** | 并行委派、内置角色卡、自动审查门、/team 编排、子会话标注 |
| 1.3.1 | workflow 工具面过滤 | 模型不再绕道 host 编排（实证修复） |
| 1.3.2 | 检索失败早停 + 失败原因回传 | web_search 连续失败提示放弃；delegate 附失败线索 |
| 1.3.3 | 子任务卡实时投影 + 插话转发 | 子 agent todo 实时可见；隔离修复（子清单曾污染主清单） |
| 1.3.4 | web_search 双后端 | Bing 优先（国内可达）+ DDG 回退——根因：DDG 被 GFW 屏蔽 |
| 1.3.5 | 审查门实时读盘 | /tools autoreview 会话内立即生效；workspaceRootOverride 生效 |
| 1.3.6 | 审查门三类专项检查 | 时效性/敏感信息声明/危险操作标记（诚实声明制） |
| 1.4.0 | **C3 完全体 + B2** | 核心工具 schema 自有（宿主大改免疫）+ deepseek 原生路由 |
| 1.4.1 | 工具参数键对齐宿主 | /tools dsh 模式 edit 兼容（键兼容守卫测试） |
| 1.4.2 | 结构化压缩模板 | 自动压缩升级为八段交接摘要（借鉴 kiro-cli） |
| 1.4.3 | 插话实时转发 + 部分进展 | delegate 运行中插话直达子 agent；上限命中附最后动作 |
| 1.4.4 | 用户消息回显去重 | 双写（host append + kiro emit）去重，消息不再两行 |
| 1.1.0 | **subagent S1** | delegate 工具 + /delegate 命令 + 子 agent 独立驱动器 + ⚙ 状态消息 + system/message 渲染修复 |
| 0.9.13–1.0.1 | **0.2.2 升级对齐 + 独立化** | 看门狗放宽、失忆修复、重复 key 修复、ask_user 原生化、**自有会话存储**、**原生 LLM 端口**、web 工具、@自有扫描器、/agent default、档位声明回退、` 快捷键、/model 修复、effort 触发强化 |

## 4. 当前能力清单（1.0.1）

- 回合引擎：kiro-loop（历史/退避重试/停滞看门狗/上下文压缩/中途插话/并行工具分发）
- 工具：Rust 引擎（read/bash/grep/glob/edit，Landlock）+ 内核自有工具（ask_user 面板直驱、web_fetch、web_search、kiro_todo_write、kiro_think）+ 平台工具回退
- 模型：多 provider 路由（glm/ark/scnet 原生；deepseek 平台）、/model 直连、思考档位（` 快捷键 + 声明回退）
- 会话：自有存储（list/resume/new/save/load/delete）、/chat resume 老平台会话兼容
- 交互：ask_user 面板、审批三级信任、@补全、粘贴落盘、todo 实时清单、` 档位循环
- agent：预设（人格/工具/模型/引擎）、自动加载上次使用、/agent default
- 诊断：/doctor、/loop trace、/usage、指纹护栏

## 5. 已知问题（跟踪中）

| # | 问题 | 状态 |
|---|---|---|
| K1 | DSH 0.2.2 scoped waterfall 交付不到 bundle 监听器（host ask_user 面板不弹；已由 ADR-009 原生化绕过） | 迁移跟踪（expectedFailure 标注） |
| K2 | DSH 0.2.2 store 所有权——`/loop dsh` 模式下的宿主会话行为差异 | /loop dsh 用户影响有限；自有存储为主后影响面缩小 |
| K3 | echo 布局偶发（低频，新旧 host 均出现过） | 排查中 |
| K4 | 979 个测试垃圾会话目录（~/.dsh/sessions） | 待用户批准清理 |

## 6. 未来方向

| 方向 | 状态 |
|---|---|
| **subagent 编排（S1→S3）** | ✅ S1+S2+S3 全部落地（1.1.0 / 1.3.0） |
| **独立化收尾（C3 完全体 + B2）** | ✅ 1.4.0 落地——**升级暴露清零**：宿主升级最坏情况仅剩启动器（Phase D） |
| 审查门增强（三类专项检查） | ✅ 1.3.6 落地（时效性/敏感信息/危险操作） |
| 自动压缩结构化模板 | ✅ 1.4.2 落地（八段交接摘要，借鉴 kiro-cli） |
| 插话实时转发 | ✅ 1.4.3 落地（delegate 运行中插话直达子 agent） |
| 前置敏感拦截（写盘/外发前实时检测） | 评估中——模型遵守型审查已覆盖，沙箱级强制为独立功能 |
| 折叠卡片渲染升级 | 已被工具结果卡覆盖（暂不做） |
| 独立化 Phase D（自有启动入口） | 暂缓——A+B+C 后留 dsh 启动器已无痛感 |
| 现代化（TypeBox schema / 折叠输出 / 分段输入） | 择机 |

## 7. 文档地图

| 文档 | 内容 |
|---|---|
| design/kernel-adapter.zh.md | 北极星：内核+五口适配层设计（P1-P4） |
| **design/independence-roadmap.zh.md** | 独立化路线图（Phase A/B/C/D，独立性判定矩阵，web_search 选型） |
| **design/subagent-orchestration.zh.md** | subagent 编排方向定稿 + S1 立项规划 |
| **design/phase-d-analysis.zh.md** | Phase D.1 启动流程解剖与自研可行性分析（D-a 路线蓝本） |
| architecture.zh.md | 架构与平台对接清单（含 2026-04 ~ 2026-12 各增量） |
| backlog.zh.md | 待办台账（已批待排 + 工程债 + 归档） |
| upgrade-runbook.zh.md | DSH 升级运维手册 |
| acceptance-checklist.zh.md | 验收清单 |
| kiro-habits-analysis.zh.md | kiro-cli 习惯分析（大量设计的依据） |
