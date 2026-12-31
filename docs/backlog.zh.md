# dsh-kiro 待办台账（deferred backlog）

> 约定：这里积累"确认过要做但排期靠后"和"评估过暂不做"的项。你需要时说一声，
> 我从这里挑出来给你确认再动工。完成或明确放弃的会移到文末归档。
>
> **设计原则（用户钦定，永续有效）**：dsh-kiro 的开发目的 = 与 kiro-cli 同级
> 甚至更可控。权限控制越精细越好，人工参与越多越好——不让 agent 放飞自我
> 做错事情。所有新功能评审时对照此原则。

## 待开发（已确认方向，待排期）

### 独立化路线（2026-12 方向规划，详见 docs/design/independence-roadmap.zh.md）

> DSH 0.2.2 升级实证 6 类契约断点（详见路线图 §0）；P1-P4 三件套防形状
> 不防服务面消失。以下各阶段**每项需用户批准后单独开工**。

| # | 项 | 备注 |
|---|---|---|
| **Phase-A1** | ask_user 原生化（kiro-loop 自有工具→直驱面板） | **修复 L1**（ask_user 面板挂：0.2.2 scoped waterfall 交付不到 bundle 监听器，模型降级文字选项）；DialogPort 留 host 回退 |
| **Phase-A2** | 会话自有存储（sidecar 每会话一文件+索引，/chat 全切自有） | **修复 L2**（/chat new 不落盘：store 所有权拒绝注册）；平台 store 仅 /loop dsh 用 |
| **Phase-B** | 原生 LLM 端口（直连 openai-completions；SSE+tool_call 累积） | 消 pi-ai 协议断点（role:tool 一类）；配置复用 llm-pi-ai 段形状；DSH_KIRO_LLM=native\|platform 双通道 |
| **Phase-C1** | web_search/web_fetch 原生工具 | **选型待定**：A=复刻 DeepSeek Search（现有 key）/ B=自选源（SearXNG/Tavily/Brave/DS） |
| **Phase-C2** | @ 文件补全自有扫描器 | 消 file-reference-local 插件依赖 |
| **Phase-C3** | 工具 schema 收归自有定义 | 消 tool-skill 插件依赖；模型可见工具面全权自有 |
| **Phase-D** | 独立启动入口（直连 cordis 自有 boot） | **暂缓**：A+B+C 后再评估（届时留 dsh 启动器已无痛感） |

### subagent 编排（2026-12-03 方向批准，详见 docs/design/subagent-orchestration.zh.md；ADR-012）

| # | 项 | 备注 |
|---|---|---|
| ~~S1~~ | delegate 工具 + 子 KiroLoopDriver + /delegate 命令 | ✅ 1.1.0 落地（⚙ 状态消息替代折叠卡片——折叠卡归 S2 渲染增强） |
| ~~S2~~ | 角色卡库 + 并行委派 + 自动审查门 | ✅ 1.3.0 落地（内置卡 reviewer/researcher/planner；delegate 并行上限 4；审查门默认关） |
| ~~S3~~ | /team 编排命令 + 后台运行 + 子会话归档查看 | ✅ 1.3.0 落地（内置 plan-review/research-plan + teams/*.json + 内联链；子会话〔子〕标记） |

**当前跟踪的已知故障（Phase A 的直接目标）**：

- **L1**：ask_user 面板不弹（工具报 `Tool batch execution failed`；模型自动
  降级为文字选项，HITL 缺失）。根因：0.2.2 scoped waterfall（scopeTarget
  分发）不到 bundle 作用域监听器，setup/root 双注册实测均未触发。
- **L2**：`/chat new` 会话不落盘（/chat list 看不到、重启丢内容，仅 sidecar
  有底账）。根因：host 0.2.2 会话 store 所有权——非 store 注册的会话 append
  被拒（`cannot append outside a SessionStore`）。**临时规避：需要新会话时
  重启 dsh，少用 /chat new**。

### 适配层路线（2026-11 方向定稿，详见 docs/design/kernel-adapter.zh.md；P1-P4 已全部落地归档）

| # | 项 | 备注 |
|---|---|---|
| ~~P1~~ | 五口立桩 | ✅ 0.8.1 落地（ports.ts + 边界 lint + ratchet 0/0） |
| ~~P2a~~ | faux 假模型供应商 | ✅ 落地（DSH_KIRO_FAUX_LLM，3 个确定性 E2E） |
| ~~P2b~~ | 协议容错 + 契约测试 | ✅ 落地（chunk 容错+计数；契约套件在 dsh-adapter.spec） |
| ~~P2c~~ | DSH 版本门禁 | ✅ 落地（version-gate fail-closed + DSH_KIRO_DSH_COMPAT 覆盖） |
| ~~P3~~ | 升级演练 + headless 备用适配器 | ✅ 0.9.0/0.9.1 落地（自动降级 + headless-llm.ts + runbook） |
| P4 | 现代化（择机） | TypeBox+AJV 工具 schema / 缓冲工具输出折叠 / 分段输入模型（文本+文件 chip+粘贴 chip） |
| B-2 | Checkpoint 面板 | /checkpoint 命令存在，overlay 占位；**依据使用数据你不用 checkpoint，优先级最低** |
| B-5 | 图像生成插件修复 | settings 里 `Qwen-Image-2.0` 是无效模型名（正确为 `Qwen-Image-2512`），且插件发的 OpenAI 格式与网关要求的 `input.prompt` schema 不符——后者是 harness 侧代码，本仓库修不了 |

## 工程债（评估报告遗留，见评估对话）

| # | 项 | 备注 |
|---|---|---|
| T-3 | 依赖可移植性 | 两个 file: 依赖指向本机全局树，clone 后无法构建 |

## 归档（已完成或放弃）

- ✅ **与 kiro-cli 彻底解耦（0.7.0，破坏性）**：数据家迁 ~/.dsh-kiro +
      <ws>/.dsh-kiro（DSH_KIRO_HOME 可覆盖）；38 文件路径清零统一 kiro-home；
      一次性只读迁移（旧目录零写入、排除 cli.json、幂等）；hermetic 测试
      三护栏（HOME/DSH_KIRO_HOME/DSH_HOME 全沙箱 + 指纹硬护栏）
- ✅ **HITL 交互链修复（0.6.60-0.7.6）**：ask_user 答案回传 / 多问题逐页 /
      ✏️ 自定义输入行（被吞 bug）/ 面板真实光标定位 / 技能目录注入系统提示
      （LIVE 实证）/ 技能加载 description 崩修 / 菜单 React key 撞名 /
      swap 后状态栏标签不更新 + /agent swap default
- ✅ **引擎定稿（0.7.7 + 0.8.0）**：--engine kiro 启动竞态（标签说谎）修复；
      Rust 写路径键归一（此前经批准的写必失败）；只读工具审批静默；
      **默认引擎 kiro/rust** + 缺二进制自动回落；--engine dsh、/loop dsh 保留
- ✅ **交互审计体系（长期资产）**：test_interaction_audit.py（LIVE 门控，
      真实按键+真实模型）：审批三决策路径 / 多页问答 / Esc 打断 / 插话回执；
      测试基建修正（面板等待区域隔离、插话=回车非 Esc）
- ✅ **整洁专项（0.7.5）**：E2E 会话沙箱化（真实 ~/.dsh/sessions 零新增）、
      仓库噪声出库+gitignore、单测 sidecar 不再写仓库 cwd

- ✅ @文件补全 / steering 注入 / 审批 diff / todo 清单 / 热重载 / 审批项目级持久化（0.3.x）
- ✅ 习惯驱动五项：粘贴落盘 / 上下文提醒 / README+skills 常载 / 首字延迟 / 变更护栏（0.4.x）
- ✅ /effort 真实化 + 关键词自动升档（B 方案，glm 先行，其他模型按声明接入）
- ✅ 粒度化信任（B-11）：审批面板二级"信任范围"（整个工具/仅此命令/命令前缀），
      patterns 落盘 .kiro/approvals.json v2，匹配自动放行；审批≠沙箱豁免（分层管控）
- ✅ /approvals 查看器（B-8）：列出/移除 项目工具信任 + 项目/会话模式信任
- ✅ /paste list|clean（B-7）：列出/清理 `.kiro/paste/` 落盘粘贴文件（只删
      paste-*.txt，目录空则一并删除）
- ✅ 模型抖动反馈（B-9）：回合失败按 超时/限流/5xx/鉴权/网络/模型 分类，
      给出 /retry 重发、等待退避、/model 切换等具体建议；新增 /retry 命令
- ✅ PTY E2E 入仓（T-2）：scripts/e2e/（harness + 13 用例）+ pnpm e2e；
      强制 truecolor（历史 bug 只在真彩暴露）；不调模型，全程 /tmp
- ✅ 思考档位通用策略（B-6，升级为全模型方案）：档位阶梯解析
      模型声明 > Provider 默认 > 名称推断（标注来源）；/effort probe 实测
      网关是否转发 reasoning_effort；档位字段被拒归类为新失败类并给建议
- ✅ /doctor 诊断（T-6）：版本/服务装载/ink 补丁与 tokenize 版本自检/
      当前模型窗口与档位来源/终端能力/工作区 .kiro 状态，一键输出
- ✅ 恢复会话上下文估算（N-1）：回放后状态栏显示「约 N%」，真实投影
      到达后自动替换为准确值
- ✅ 占位清理（T-7）：/code /tangent /prompts 描述明确标注「未实现」
- ✅ MCP 面板（B-1）：/mcp 输出服务器分组清单（工具数/启用状态，1.4.13
      重构为分组结构 + enable/disable 写 tools.json 实时过滤）
      - ✅ 已验证结论（2026-12-23）：dsh-mcp-manager（servers/status/
        reconnect 服务面）不在 tui/kiro profile 装配（web/desktop 专用包，
        dsh-base patch 不引用）——连接状态/重连在当前架构不可行；stdio
        模型下 client 挂掉由宿主自动重启子进程，无需手动重连
- ✅ 拆分 session-controller（T-1）：trust-store（策略存储）/ event-helpers
      （投影纯函数）/ streaming-settle（沉降边界）三个模块拆出；交互状态机
      因与 publish/unbind 耦合留在控制器（1264→~1130 行）
- ✅ Knowledge 浏览（B-4a）：/knowledge view <ref> 渲染源文件前 80 行
- ✅ CI（T-5）：.github/workflows/ci.yml——install（补丁/override 生效）
      + test + build，PTY E2E 在有 dsh 的 runner 上自动跑
- ✅ /agent swap（B-3 诚实子集）：应用预设声明的模型/档位；人格级隔离
      待平台支持（swap 输出会提示）
- ✅ logo 眨眼（B-10）：启动时 tagline 分隔符在 live 区闪 4 次后冻结 Static
- ✅ Prompt 输入归并（T-8）：多字节折叠 foldInputChunk 抽入 runtime/input
- ✅ UI 文案目录（T-4 最小集）：ui/strings.ts 收口常驻界面文案
- ⏸ Editor 面板化（B-4b）——**用户确认不做**：外部 $EDITOR + 8KB 粘贴
      落盘已覆盖长提示场景
- ✅ Skill 平台联动 + 选择性加载（用户需求）：dsh-base 的 skill 子系统
      （registry + filesystem + tool-skill 模型工具）+ kiro-skills provider
      （.kiro/skills 根 + .kiro/skills.json 选择）；/skills 列表与 on|off，
      停用项对模型目录完全不可见
- ✅ 自建 agent loop P1：kiro-loop 驱动器（纯对话）+ /loop dsh|kiro 切换，
      合成平台事件形状→同一转录/审批 UI；PT 实测对话与双向切换通过
- ✅ 自建 agent loop P2（Node 侧）：完整工具循环（tool-call 解析 →
      toolsSettings 预检 → ctx.tools 执行 → 结果回填续跑）、退避重试 +
      停滞流保护、上下文自动压缩；实测模型调 read 工具并原样返回文件内容
- ✅ Rust 工具引擎（P2 完成）：engine/kiro-toold（execute_bash + fs_read +
      fs_write），进程启动即 Landlock 自限（只许写工作区+/tmp，全盘只读），
      每次调用新进程；/tools rust|dsh 切换；实测内核级拒绝越界写入、
      模型经引擎完成 bash 工具往返
- ✅ 大清单批次（用户全批）：
      P0 A1/A2 审批门修复——kiloop 双引擎过同一审批面板+护栏进系统提示
      P1 A3 sidecar 落盘+resume 合并回放 / A4 中途插话 / A5 @文件注入 / A6 子代理实测
      P2 E1 /engine 一键整体切换+预设引擎字段+--engine 参数 / E2 状态栏 [kiro/rust] 徽章
      P3 S1 Spec 模式（requirements→design→tasks 逐相人工门）/ S2 确认优先预设模板
      P4 C1 checkpoint 补全（自动每回合快照+确认式 /undo，全局实例桥修 shadow 代理坑）
      P5 T1 /loop trace 透明视图 / T2 web-search-recency skill 安装（~/.kiro/skills）
      P6 R-1 fs_edit+diff语义 / R-2 grep / R-3 glob_tree / R-4 seccomp --strict
         / R-5 子进程 RLIMIT / R-6 Landlock 网络限制（--allow-net/--net-deny-all，
         ABI4 结构体布局坑已修）/ R-7 engine-audit.jsonl / R-9 多请求单进程
- ✅ P3 扩展（kiro-loop 内）：并行工具分发（只读工具重叠执行，上限 4，
      写操作强制串行）；kiro_todo_write / kiro_think 工具注册进平台工具表
      （两种 loop 均可用，转录实时渲染清单与思考摘要）；子代理委派经
      P2 工具缝直接可用（平台 subagent 工具已在注册表）
- ✅ Agent 预设对齐（kiro-cli schema 三差距）：prompt 注入系统提示（swap 即
      生效，实测「审计模式已激活」人格短语）；tools 过滤模型可见工具面；
      allowedTools 并入会话级免审批；MCP 相关三项暂缓（未使用）
- ✅ 修复 kiro-loop 静默哑火回归：finish:error 被吞、重试从未触发——模型
      首字超时（今日 TTFT 10.5s）时空回复照常"完成"；现在错误必抛出，
      退避重试接管
- ⏸ checkpoint / 子代理 UI——**数据驱动放弃**（96 会话 0/2 次使用）
- ⏸ P1 bash 自动放开——安全降级，不做（B2 的项目级持久化已覆盖需求）
