# dsh-kiro subagent 编排（方向定稿 + S1 立项规划）

> 状态：**S1 已落地（1.1.0，2026-12-07）**；S2/S3 规划保留，逐个批准。
> 本文是 subagent 编排的设计定稿：S1 详细规划 + S2/S3 概要。
> 与 `docs/design/project-master.zh.md` ADR-012 对应。

## 0. 方向定稿（用户已批准）

**模式：自有 `delegate` 工具 + Claude Code Task 模式**——子 agent = 一个
**独立的 KiroLoopDriver 实例**（全新历史 + 独立人格提示 + 独立模型路由 +
同一审批/沙箱矩阵），同步或并行跑完，**最终回复作为工具结果返回主循环**。
不依赖宿主 dsh-subagent 子系统（0.2.x 大改源，自建 = 升级免疫）。

**理由**：我们的自有循环让"子 agent"= 第二个驱动器实例——独立模型（路由
层现成）、独立人格（agent 预设现成）、同一沙箱与审批（设计原则继承）、
折叠卡片渲染（先例现成）。

## 1. 场景（用户点名的两个 + 补充）

| 场景 | 价值 |
|---|---|
| **代码审核**：主 agent 写完 → 审核 agent（换模型 + 只读工具 + 审核人格）审 diff/文件 → 问题清单回传 | 跨模型审查抓同模型盲区；审核者只读，"只挑刺不动手" |
| **轻量委托**：调研/查找/总结派给便宜快速模型 → 结果汇总回主 agent | 省 token、降延迟、主上下文不被污染 |
| 并行调研：同一问题派 2 个模型分别答 → 主 agent 对比 | 交叉验证 |
| 专业流水线：架构师 → 实现 → 审核 → 测试（agent 预设即角色卡） | 团队分工模式 |

## 2. S1 详细规划（✅ 已落地 1.1.0）

### 2.1 delegate 工具规格（模型可见 + 命令可用）

```
名称：delegate
说明：把一个自包含任务委派给子 agent（独立上下文/人格/模型）执行，
      返回其最终报告。子 agent 看不到主对话历史——task 必须自包含。
参数：
  task     (string, 必填)  自包含任务描述。需包含：目标、涉及的文件/路径、
                           期望产出、完成标准。子 agent 看不到主对话。
  agent    (string, 可选)  子 agent 预设名（.dsh-kiro/agents/*.json，
                           如 reviewer 只读审核卡）。缺省 = 无人格通用助手。
  model    (string, 可选)  provider/model 覆盖（如 glm-codingplan/glm-5.3）。
                           缺省 = 当前会话模型。
  max_turns(number, 可选)  子 agent 回合上限（缺省 12；上限 30）。
返回：子 agent 的最终报告（文本）；附子 agent 元信息（名字/模型/回合数/
      工具调用数/耗时）。
```

命令形式（S1 同步提供，面向用户手动编排）：

```
/delegate <agent名|model|task…>   — 手动派发一次委派并显示报告
```

### 2.2 子 agent 构成（SubKiroLoop）

| 部件 | 设计 |
|---|---|
| 驱动 | 新建 **KiroLoopDriver 实例**：全新 history；`systemPrompt()` = agent
        预设 prompt（无人格时用通用子任务提示）；`selection()` = 覆盖模型或
        当前会话模型；`workspaceRoot`/`toolsPort`/审批门/看门狗/重试 全部
        复用主循环同一套 |
| 工具面 | 同一 Rust 引擎 + 同一审批矩阵；**审核者预设 = 只读工具集**（deny
        edit/bash 写路径）——审核者"只挑刺不动手"由 toolsSettings/预设保证 |
| 审批 | 子 agent 的工具调用走**同一审批面板**（同一信任矩阵）；批准互不继承
        （子会话的批准不回流主会话）——权限粒度原则 |
| 上限 | `max_turns` 回合上限 + 停滞看门狗 + 主取消联动（主 abort → 子 abort） |
| 存储 | 子会话事件落自有存储（`.dsh-kiro/sessions/<子id>/`，meta 标
        `parent`）——可查可回放（S1 只写不露出，S3 加 /chat 查看） |
| 渲染 | 子 agent 运行 = **折叠卡片**（标题 `⚙ 子agent reviewer · glm-5.3 ·
        回合 2/12 · running`；展开看子转录；结束后显示最终报告），复用
        todo/思考摘要卡的折叠模式 |

### 2.3 主循环接入

- delegate 工具与 ask_user 同通道注册（kiro-loop 自有工具：schema 注入 +
  executeTool 拦截），工具面**过滤宿主 subagent 工具**（避免双通道混淆）；
- 子 driver 的运行**阻塞 delegate 调用**（同步语义，Claude Code Task 同款）；
  并行委派属 S2；
- 主 agent 的 abort → 子 driver abort（主取消联动）；
- 审批面板在子 agent 运行期间照常可弹（panel 优先级高于子卡片）。

### 2.4 验收标准（全绿才算完成）

| # | 标准 |
|---|---|
| 1 | 单测：子 driver 隔离（主对话不可见）、审批继承（矩阵生效）、回合上限、取消联动、元信息返回 |
| 2 | **真模型端到端**：主 agent 写一个文件 → delegate 给审核 agent（不同模型）→ 审核报告回传 → 主 agent 回应报告 |
| 3 | PTY E2E：折叠卡片渲染 / 展开看子转录 / 手动 /delegate 命令 |
| 4 | 只读预设实测：审核 agent 尝试写文件被 deny（沙箱+矩阵双重保证） |
| 5 | 全量回归：vitest + E2E + ~/.kiro 指纹零污染 |

### 2.5 预估

~400 行（子 driver 构成、工具注册、卡片渲染、/delegate 命令）+ 测试。

## 3. S2/S3 概要（S1 验证后逐个批准）

| 阶段 | 内容 |
|---|---|
| **S2 角色卡 + 并行** | 内置角色卡库（reviewer 只读 / researcher 便宜模型 / planner）；同批多委派**并行**执行 + 结果汇总；自动审查门开关（写完自动送审，用户钦定原则的自然延伸）；子会话在 /chat 可查（meta 标 parent） |
| **S3 编排命令** | `/team`（定义/运行多 agent 流水线：顺序/并行/汇合）；`/delegate` 增强（后台运行 + 通知）；子 agent 结果落盘归档 |

## 4. 风险与对策

| 风险 | 对策 |
|---|---|
| 上下文隔离 → 子 agent 缺少必要上下文 | task 参数自包含要求 + 主 agent 自动打包相关 @引用 + 卡片展开可核对 |
| 成本倍增 | 角色卡标注推荐模型（便宜源）；max_turns 上限；模型路由走原生端口的便宜路由 |
| 与宿主 subagent 工具混淆 | kiro-loop 工具面过滤宿主 subagent 工具（自有 delegate 是唯一委派通道） |
| 失控/死循环子 agent | 回合上限 + 看门狗 + 主取消联动 + 审批矩阵照常生效 |

## 5. 与既有资产的关系

- **KiroLoopDriver**：子 agent = 第二实例；主循环纪律（重试/看门狗/压缩/插话）全部继承；
- **agent 预设体系（0.8.x）**：升级为子 agent 角色卡的载体；
- **审批矩阵 + Landlock**：子 agent 完全继承（权限三层管控不变）；
- **自有会话存储（1.0.0 ADR-010）**：子会话落盘的归属；
- **ADR-012**：本设计的决策记录编号。
