# dsh-kiro 独立化路线图（方向规划 v1）

> 状态：**待用户批准**（2026-12）。本文是 `docs/design/kernel-adapter.zh.md`
> （北极星）P1-P4 全部落地之后的下一阶段规划：把与 DSH 的契约面从
> "几十个服务+事件+协议"压缩到一个极小的启动接口，达到**升级免疫**。
> 每一阶段实施前需用户单独批准；本文只定方向，不构成开工许可。

## 0. 背景与动机：DSH 0.2.2 升级事件的教训

2026-12-01 host 从 0.1.2-rc.1 升级到 0.2.2-rc.5（cordis 4.1.0、pi-ai 1.3.0），
dsh-kiro 做了 9 项适配（0.9.19 ~ 0.9.24）。根因归为 **6 类契约断点**：

| # | 断点（本次实际发生） | 依赖的 host 能力 | 对应独立化方案 |
|---|---|---|---|
| 1 | 三个 profile 插件行被 host 禁用（user-questions / tool-skill / file-reference-local） | host 内置插件包的 peer-dep 声明 | Phase C：自有工具注册 |
| 2 | 会话事件 schema 变（surfaceOp 必填、assistant/chunk 移出持久联合） | host 会话日志格式 | Phase A2：自有会话存储 |
| 3 | pi-ai 1.3.0 协议变（工具结果必须 role:tool 消息） | host LLM 服务（pi-ai） | Phase B：原生 LLM 端口 |
| 4 | settings.yaml 被改名 .imported、服务迁移（模型目录/档位声明读不到） | host settings 服务 | 已完成一半（0.9.22 解析器）→ Phase B 配置自有化 |
| 5 | scoped waterfall 交付不到 bundle 作用域监听器（ask_user 面板挂，L1） | host user-questions 服务 | Phase A1：自有 ask_user 工具 |
| 6 | 会话 store 所有权（/chat new 不落盘、重启丢内容，L2） | host 会话注册 | Phase A2：自有会话存储 |

**教训**：P1-P4 三件套（契约测试/版本门禁/协议容错）防得住"结构形状"变化，
防不住**服务面本身消失/迁移**（如 settings.yaml 被改名、scoped 分发改语义）。
唯一根治办法是**缩小契约面本身**——这正是本路线图的目的。

## 1. 独立性判定矩阵

### 1.1 已独立（升级免疫资产，0.7.0 ~ 0.9.x 积累）

| 层 | 内容 | 说明 |
|---|---|---|
| UI 全家 | App/Transcript/Message/Prompt/StatusBar/全部面板/Markdown 渲染/主题 | 零平台依赖 |
| 回合引擎 | **KiroLoopDriver**（kiro-loop） | 自有循环：历史、重试、压缩、插话、并行分发 |
| 工具引擎 | **kiro-toold Rust 引擎（Landlock）** | read/bash/grep/glob/edit 内核级沙箱 |
| 命令层 | 全部斜杠命令逻辑 | 服务缝已抽象 |
| 周边资产 | knowledge / 技能目录 / steering / hooks / checkpoint / 护栏 / trust | 全自有 |
| 测试体系 | 566 单测（零 DSH 依赖）+ PTY E2E + faux 确定性内核 | 内核正确性独立可证 |
| 数据家 | ~/.dsh-kiro + <工作区>/.dsh-kiro | 与 kiro-cli 零关联 |

### 1.2 可独立（本路线图主体）

| 能力 | 现状依赖 | 独立方式 | 阶段 |
|---|---|---|---|
| **LLM 调用** | host llm 服务（pi-ai 包装） | 原生 LlmPort：直连 openai-completions HTTP——glm/ark/scnet 全部是 openai 兼容端点；内部 `LlmChunk` 词汇（text-delta/reasoning-delta/tool-call/usage/finish）已就位，原生端口直接产出 | B |
| **ask_user** | user-questions 服务（scoped waterfall，当前 L1 故障点） | kiro-loop 自有工具（同 kiro_todo_write 注册通道）→ 直驱 QuestionPanel → 结构化答案返回，不经任何 host 瀑布 | A1 |
| **会话存储** | host v4 zstd 格式 + store 所有权（L2 根因） | sidecar 升级为主存储：每会话一文件 + 索引；/chat list/resume/new/save/load 全走自有格式 | A2 |
| **web_search / web_fetch** | dsh-web 插件（DeepSeek Search API） | 原生工具：自有 HTTP 客户端（见 §2） | C1 |
| **@ 文件补全** | dsh-file-reference-local | 自有扫描器（glob + 排除规则，~150 行） | C2 |
| **工具 schema** | ctx.tools 注册表 | 自有定义 + rust 引擎映射 | C3 |
| **settings 读取** | host settings 服务 | legacy 解析器（0.9.22 已有）→ 迁到自有配置文件 | B2 |

### 1.3 不独立（接受并隔离，写明理由）

| 项 | 理由 |
|---|---|
| **dsh 启动器**（进程引导、profile/bundle 装载） | 接口极小极稳（package.json bundles + patch 行，0.2.x 才变一次）；保留它 = 零成本获得进程管理 + 与机器上 dsh 生态共存。独立它属 Phase D，暂缓 |
| **cordis 事件总线** | 直接依赖 npm 包 `@deepseek-ai/cordis`，**自己锁版本**（4.0.2→4.1.0 对我们无感）——它独立于 dsh 版本演进，不是升级断点 |
| **厂商 API 协议本身** | glm/ark 改 HTTP API 时任何客户端都要跟（kiro-cli 同等暴露）。固有成本，与 dsh 无关 |
| MCP 集成 | 当前未使用；需要时再评估（可走 host 或自有实现） |

## 2. web_search 专项（用户点名确认）

**可以独立。** 两个方案（C1 开工前用户选型）：

| 方案 | 做法 | 代价 | 备注 |
|---|---|---|---|
| **A. 复刻 DeepSeek Search** | 依已装 host 源码读出调用形状，自实现 ~100-200 行 HTTP 客户端，复用现有 DeepSeek key（~/.dsh/.credentials.yaml） | 与现在相同的按能力计费 | 行为与现状最接近 |
| **B. 自选搜索源** | 通用搜索工具，支持 SearXNG（自托管免费）/ Tavily / Brave / DeepSeek，key 配在自有配置 | 一处 key 配置 | 完全掌控，可换免费源 |

工具注册进 kiro-loop 自有工具集（kiro_todo 同通道），**不走 ctx.tools**——
对 dsh 升级永远无感。

## 3. 分阶段计划

> 纪律：**每阶段做完 → 全量回归（vitest + PTY E2E + 真模型实测 + ~/.kiro
> 指纹）→ 向用户汇报确认 → 才进下一阶段。** 每阶段独立可交付、可回退。

### Phase A：自有交互与会话（止血 L1 + L2）⭐ 建议首先

| 项 | 内容 |
|---|---|
| **目标** | 消掉本次升级 6 类断点中的 3 类（#2/#5/#6）；同时修复两个已知故障 |
| A1 | **ask_user 原生化**：kiro-loop 注册自有 `ask_user` 工具 → 直驱 QuestionPanel → 答案结构化返回。DialogPort 保留 host 通道为回退 |
| A2 | **会话自有存储**：`.dsh-kiro/sessions/<id>/events.jsonl` + `index.json`（id/标题/时间戳/cwd）；/chat list\|resume\|new\|save\|load 全部切到自有存储；resume 走已有 seedHistory 通路；平台 store 仅 /loop dsh 模式使用 |
| **消掉的断点** | #2 会话事件 schema（surfaceOp/chunk）、#5 scoped waterfall（ask_user）、#6 store 所有权（/chat new） |
| **修复的已知项** | L1（ask_user 面板不弹）、L2（/chat new 不落盘 + 重启丢内容） |
| **验收标准** | 真模型 ask_user 面板弹出且答案回传；/chat new 会话在 /chat list 可见、重启后 resume 完整；E2E 4 个 expectedFailure 转绿；host user-questions 插件行可移除 |
| **预估** | ~600-800 行（面板/seedHistory/sidecar 均已存在，主要是接线与索引） |

### Phase B：原生 LLM 端口（消 pi-ai 协议断点）

| 项 | 内容 |
|---|---|
| **目标** | LLM 调用不再经过 host llm 服务 → pi-ai 版本永远与我们无关 |
| B1 | openai-completions 原生客户端：SSE 流解析（text/reasoning 增量、tool_call 累积、usage、finish）→ 直接产出内部 LlmChunk |
| B2 | 配置自有化：复用 llm-pi-ai 段形状（settings-legacy 解析器已有）+ apiKeyEnv 凭据解析 |
| B3 | 失败分类 / 退避重试 / 停滞看门狗：复用 kiro-loop 现有机制 |
| **消掉的断点** | #3 pi-ai 协议（role:tool 等）、#4 settings 服务（彻底） |
| **验收标准** | glm / volcengine / scnet 三路由真模型回归（对话 + 工具调用 + 思考档位）；契约测试只钉厂商线格式（与 pi-ai 脱钩的证明）；`DSH_KIRO_LLM=native\|platform` 双通道切换 + 回退验证 |
| **预估** | ~400 行 + 三路由实测 |

### Phase C：工具与补全独立（消插件行依赖）

| 项 | 内容 |
|---|---|
| **目标** | 三个 host 插件行全部不再需要 |
| C1 | web_search / web_fetch 原生工具（§2 选型后实施） |
| C2 | @ 文件补全自有扫描器（glob + 排除规则） |
| C3 | 工具 schema 收归自有定义（模型可见工具面我们全权定义）——**✅ 1.4.0 核心六工具落地** |
| **消掉的断点** | #1 插件行禁用（user-questions 由 A1 消、tool-skill 与 file-reference-local 由本阶段消） |
| **验收标准** | profile patch 中三个插件行移除后全量回归绿；工具调用真模型实测 |
| **预估** | ~500 行（C1 选型影响范围） |

### Phase D：独立启动入口（**暂缓，需另行批准**）

| 项 | 内容 |
|---|---|
| 内容 | 自有 boot：直连 cordis + 自有插件树，不经 dsh 启动器 |
| 收益 | 完全独立进程 |
| 代价 | 失去与 dsh 生态共存（MCP、未来平台能力红利） |
| 建议 | **A+B+C 完成后评估是否还需要**——届时留在 dsh profile 里已无升级痛感，保留启动器是纯收益 |

## 4. 不可消除的残余风险（诚实边界）

| 风险 | 应对 |
|---|---|
| 厂商 API 变更（glm 改协议） | 与 kiro-cli 同等暴露，无法消除；线格式契约测试钉住（对 mock 服务钉协议形状） |
| 自有会话格式需自行维护迁移 | JSONL 明文格式由我们设计，比 v4 zstd 简单可控；版本字段 + 迁移器 |
| 双通道维护成本（native + platform 回退） | 五端口适配器 + version-gate 本就是此设计；回退通道保留 = 升级期保命 |
| 失去 dsh 新功能免费红利 | 工具协议是 openai function-calling，抄形状即可；技能/插件按需移植 |

## 5. 与既有资产的关系

- **五端口适配器（0.8.1）**：本路线图不推翻它——native 实现成为各 Port 的
  **第二实现**（in-process 降级为回退）。端口数据面纪律不变：审批权、
  工具放行权永远在内核；
- **契约测试/版本门禁（0.9.x）**：保留，但守护对象从"DSH 协议全集"缩小为
  "启动接口 + 厂商线格式"两小块；
- **sidecar（A3，0.8.x）**：升级为会话主存储的数据基础；
- **kiro-loop 自有工具通道（kiro_todo/kiro_think）**：A1 与 C1 的注册模式。

## 6. 执行顺序与当前状态

| 阶段 | 状态 |
|---|---|
| P1-P4（适配层） | ✅ 全部落地（0.8.1 ~ 0.9.1） |
| 0.2.2 应急适配 | ✅ 完成（0.9.19 ~ 0.9.24；L1/L2 两个已知项跟踪中） |
| **Phase A** | ⏳ 待批准（建议首先；修复 L1+L2） |
| **Phase B** | ⏳ 待批准 |
| **Phase C** | ⏳ 待批准（C1 需先选 web_search 方案 A/B） |
| **Phase D** | ⏸ 暂缓（A+B+C 后再评估） |

---

*依据：2026-12 DSH 0.2.2 升级适配全过程（0.9.19~0.9.24 六类断点实证）、
host 0.2.2 源码走读（dsh-settings 迁移行为、dsh-scope scoped 分发、
pi-ai 1.3.0 线协议、user-questions 服务面）、五端口适配层设计
（docs/design/kernel-adapter.zh.md）。*
