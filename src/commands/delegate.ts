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

import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { joinPathTokens, tokenizeArgs } from '../utils/args'
import { agentDirs, findAgent } from '../utils/agent-store'
import { BUILTIN_AGENT_CARDS } from '../runtime/kiro-loop'

interface DelegateService {
  delegate(args: {
    task: string
    agent?: string | undefined
    model?: string | undefined
    max_turns?: number | undefined
  }): Promise<{ report: string; meta: { turns: number; events: number; agent: string; model: string } }>
}

function serviceOf<T>(ctx: unknown, name: string): T | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const get = (ctx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  return get.call(ctx, name) as T | undefined
}

export const delegateCommand: CommandDefinition = {
  name: 'delegate',
  description: 'Manually delegate a task to a sub-agent (independent context/persona/model)',
  input: { hint: '[agent | provider/model] <task>' },
  handler: async ({ agent, rawInput }) => {
    const service = serviceOf<DelegateService>((agent as unknown as { ctx?: unknown }).ctx, 'kiroDelegate')
    if (service === undefined) {
      return { kind: 'error', text: '/delegate: 委派服务不可用（kiro-loop 未就绪）' }
    }
    const tokens = tokenizeArgs(rawInput)
    if (tokens.length === 0) {
      return {
        kind: 'success',
        text: [
          'usage: /delegate [agent | provider/model] <task>',
          '  /delegate 审查这个目录的风险点                     通用子 agent（当前模型）',
          '  /delegate reviewer 审查 src/ 的安全风险            指定角色卡',
          '  /delegate glm-codingplan/glm-5.3 总结文档要点       指定模型',
          '角色卡用 /agent create 配置；子 agent 独立上下文，task 需自包含。',
        ].join('\n'),
      }
    }
    let agentName: string | undefined
    let modelOverride: string | undefined
    let rest = tokens
    const first = tokens[0] ?? ''
    if (tokens.length >= 2 && first.includes('/')) {
      modelOverride = first
      rest = tokens.slice(1)
    } else if (tokens.length >= 2 && (findAgent(agentDirs(process.cwd()), first) !== undefined || first.toLowerCase() in BUILTIN_AGENT_CARDS)) {
      // S2a：内置角色卡名（reviewer/researcher/planner）与用户预设同样可作
      // /delegate 的第一段身份
      agentName = first
      rest = tokens.slice(1)
    }
    const task = joinPathTokens(rest)
    if (task.trim() === '') {
      return { kind: 'error', text: '/delegate: task 不能为空（子 agent 独立上下文，任务需自包含）' }
    }
    try {
      const { report, meta } = await service.delegate({
        task,
        agent: agentName,
        model: modelOverride,
      })
      return {
        kind: 'success',
        text: [
          `✔ 子agent ${meta.agent} · ${meta.model} · ${meta.turns} 回合 · ${meta.events} 事件`,
          '',
          report,
        ].join('\n'),
      }
    } catch (error) {
      return { kind: 'error', text: `/delegate: ${error instanceof Error ? error.message : String(error)}` }
    }
  },
}
