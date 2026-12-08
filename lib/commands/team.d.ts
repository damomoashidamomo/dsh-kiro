/**
 * `/team` — 多 agent 流水线编排（0.9.26 S3，ADR-012）。
 *
 * 用法：
 *   /team                                   列出内置流水线 + .dsh-kiro/teams/*.json
 *   /team run <名称>                        运行具名流水线
 *   /team run planner → reviewer            内联链（→ 分隔；每段可写 agent 名或
 *                                           provider/model 覆盖，形如
 *                                           `reviewer → glm-5.3→planner`）
 *   /team run "<task>" | planner → reviewer 内联链 + 初始任务
 *
 * 语义：顺序链——每步以上一步的最终报告作为本步任务的上下文注入。
 * 步骤定义里可用内置角色卡（reviewer/researcher/planner）、用户预设名或
 * provider/model 覆盖。执行为后台任务（进度实时推入转录），不阻塞输入。
 *
 * @module @damomoashidamomo/dsh-kiro/commands/team
 */
import type { CommandDefinition } from '@deepseek-ai/dsh-commands';
export declare const teamCommand: CommandDefinition;
