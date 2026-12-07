/**
 * `/delegate` — 手动委派子 agent（0.9.26 S1）。
 *
 * 用法：
 *   /delegate <task>                          通用子 agent（当前模型）
 *   /delegate <agent名> <task>                指定角色卡（.dsh-kiro/agents/*）
 *   /delegate <provider/model> <task>         指定模型覆盖
 *
 * 用户亲手输入 = 天然授权（不经审批面板；工具路径仍走审批）。
 *
 * @module @damomoashidamomo/dsh-kiro/commands/delegate
 */
import type { CommandDefinition } from '@deepseek-ai/dsh-commands';
export declare const delegateCommand: CommandDefinition;
