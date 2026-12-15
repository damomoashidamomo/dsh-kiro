# Phase D.1 分析报告：宿主启动流程解剖与自研启动可行性

> 状态：**分析完成（2026-12-15）**。本报告为只读分析产物——未做任何代码变更。
> 结论先行：**Phase D 可行，且有明确的诚实边界**（详见 §5）。

## 0. 分析方法

全部只读：宿主安装目录源码逐层下钻（bin.js → profile-boot → app-boot → dsh-base），
profile 实际目录结构，我们 bundle 的 ctx 服务依赖清单提取。零变更、零写入（本文档除外）。

## 1. 宿主启动流程解剖（四层）

```
bin.js (29 行)
  └─ 解析 CLI → { mode: 'profile', profile: 'kiro', args }
      └─ runProfile (profile-boot-QhDEDXsF.js, 340 行)
          ├─ loadLayeredEnv('dsh')          环境分层加载
          ├─ installProxyFromEnvironment     代理安装
          ├─ composeProfile(profile, patches) ★ 层栈装配
          ├─ boot(NAME, rootConfig, patches, setup)  ★ cordis fork 内核 mount
          │    └─ setup(hostCtx):
          │        ├─ provide('profileContext', {name, dir, layers, cwd, home...})
          │        ├─ provide(DSH_LAUNCH_ENVIRONMENT_KEY, env)
          │        ├─ await hostCtx.plugin(PluginPackages, {resolution})  ★ bundle mount
          │        └─ provideCmdline({args, exit, ready})
          └─ appReady.commit（loader 就绪判定）
```

| 层 | 宿主文件 | 规模 | 职责 |
|---|---|---|---|
| L1 | lib/bin.js | 29 行 | CLI 解析（commander） |
| L2 | lib/profile-boot-*.js | 340 行 | composeProfile + boot 调度 + dispose 链 |
| L3 | @deepseek-ai/dsh-app-boot | 独立 npm 包（cordis fork） | boot/插件加载/fiber 生命周期 |
| L4 | @deepseek-ai/dsh-base bundle | **cordis.patch.yml 99 行插件行（553 行 YAML）** | 整个运行时平台 |

## 2. profile 实际结构（已是最小化）

- `cordis.yml`：**空数组根**（树全部由 patches 组成：bundle 层 → cordis.patch.yml → --patch）
- `package.json` 的 `dsh.profile.bundles`：**只有 2 个 bundle**（dsh-base → dsh-kiro）
- profile node_modules：仅 6 个宿主小包（cosmokit/file-reference×2/hook-protocol/user-questions/schemastery）+ dsh-kiro
  ——**dsh-base 本体从宿主安装目录加载，profile 是最小化的**

我们自己的 patch 层（cordis.patch.yml）只有 2 个条目：agent-default-model（默认模型）+ llm-pi-ai（glm/scnet/volcengine 三 provider）。

## 3. dsh-base = 宿主运行时平台（99 个插件行）

核心行（节选）：`llm`、`llm-pi-ai`、`session`、`session-persistence-jsonl`、`session-projection`、
`agent`、`agent-default-model`、`user-questions`、`session-title(-llm)`、`settings`、`config-editor`、
`credentials`、`authorization`、`approval`、`permission`、`sandbox(-policy/bash/pwsh)`、`tool-bash`、
`tool-working-directory`、`jobs`、`subprocess`、`typert(-loader/gateway)`、`hmr`、`plugin-manager`、`otel`…

**我们 bundle 的 31 个 ctx 服务依赖中，8 个来自 dsh-base**：
`loader`、`commands`、`agents`、`agentDefaultModel`、`sessions`、`sessionQuery`、`planMode`、`settings`
其余 23 个（kiro* 前缀）全部自供。

## 4. Phase D 的两条路线（本质区别）

| 路线 | 内容 | 工作量 | 耦合残留 |
|---|---|---|---|
| **D-a：自有启动器 + mount dsh-base** | 自研 L1+L2 等价（~500-800 行）：profile 装配、cordis 配置合并、bundle mount 调度；**继续 mount 宿主 dsh-base bundle**（99 行平台照常工作）；依赖 @deepseek-ai/dsh-app-boot 作为 npm 依赖 | **中**（~2-4 天 + 兼容测试） | dsh-base 包本身仍随宿主升级（但那是"插件运行时"，有我们 patch 层精准控制；且 app-boot 为独立稳定包） |
| D-b：完全自研平台等价 | 99 行插件行全部自研（agent 生命周期/审批/沙箱/会话投影/typert…） | **不现实**（≈重写半个 DSH；且持续追平宿主新功能的成本无限） | 零 |

**结论：Phase D 的可行边界 = D-a。** 收益 = 启动器接口免疫（bin.js/profile-boot 变化不再影响）；
诚实边界 = dsh-base 插件运行时仍随宿主版本（它属于"插件运行时"而非"启动器"，已有我们 patch 层控制 + 版本门禁兜底）。

## 5. D-a 实施要点（若批准开工）

1. 依赖 `@deepseek-ai/dsh-app-boot`（cordis fork 独立包）作为 npm 依赖——版本耦合转移到这个**远比 dsh 本体稳定**的内核包
2. 复刻 runProfile 的 340 行逻辑：composeProfile（层栈顺序：bundle 层 → cordis.patch.yml → --patch，last-write-wins per row）、
   `!!js` 表达式求值（disable 规则）、pnpm workspace 解析、dispose 链、SIGTERM/SIGINT、fail-loud
3. **精确对齐 composeProfile 语义是最大风险点**（patch 合并顺序/disable 表达式/层栈解析）——需要用
   `--dump-config` 对比宿主与我们装配结果的等价性作为验收
4. 不破坏现有路径：`dsh --profile kiro` 保持可用（自有 launcher 以独立命令并存，如 `dkiro`）
5. 版本门禁改造：自有 boot 下门禁逻辑更新（宿主版本判定改为 app-boot 版本 + dsh-base 版本）

## 6. 工作量与建议

| 项 | 评估 |
|---|---|
| 自有 launcher 实现 | ~500-800 行 + 测试（composeProfile 语义对齐是大头） |
| 验收标准 | `--dump-config` 等价对比 + 全量回归 + 现有启动路径不破坏 |
| 建议 | **收益/成本比一般**：当前宿主升级暴露已清零到"仅启动器"，而启动器（L1+L2）是宿主最薄、最稳的一层（29+340 行，远比 dsh-base/工具层稳定）。**建议维持暂缓**，仅当宿主启动器实际发生破坏性变化时再启动 D-a（届时本报告可直接作为实施蓝本） |
