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

import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

interface TeamService {
  runChain(steps: readonly { agent?: string; model?: string; task?: string }[], task: string, labels: readonly string[]): Promise<{ reports: string[]; notes: string[] }>
}

function serviceOf(agent: unknown): TeamService | undefined {
  const ctx = (agent as { ctx?: unknown }).ctx
  if (ctx === null || typeof ctx !== 'object') return undefined
  const get = (ctx as { get?: (name: string) => unknown }).get
  if (typeof get !== 'function') return undefined
  return get.call(ctx, 'kiroTeam') as TeamService | undefined
}

const BUILTIN_TEAMS: Record<string, { steps: { agent: string; task: string }[]; describe: string }> = {
  'plan-review': {
    describe: '规划 → 只读审核（planner 出方案，reviewer 挑毛病）',
    steps: [
      { agent: 'planner', task: '为下述任务产出分步实施方案' },
      { agent: 'reviewer', task: '审查上一步产出的方案：步骤是否可行、风险是否遗漏、验收是否可测' },
    ],
  },
  'research-plan': {
    describe: '调研 → 规划（researcher 收集事实，planner 出方案）',
    steps: [
      { agent: 'researcher', task: '调研下述主题的现状与关键事实' },
      { agent: 'planner', task: '基于调研要点产出分步实施方案' },
    ],
  },
}

function teamsRoot(): string {
  return join(process.cwd(), '.dsh-kiro', 'teams')
}

function namedTeams(): { name: string; describe: string }[] {
  const root = teamsRoot()
  if (!existsSync(root)) return []
  const out: { name: string; describe: string }[] = []
  for (const file of readdirSync(root)) {
    if (!file.endsWith('.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(root, file), 'utf8')) as { name?: unknown; describe?: unknown }
      out.push({ name: String(parsed.name ?? file.replace(/\.json$/, '')), describe: String(parsed.describe ?? '') })
    } catch {
      out.push({ name: file.replace(/\.json$/, ''), describe: '（定义不可读）' })
    }
  }
  return out
}

function parseInlineChain(raw: string): { task: string; steps: { agent?: string; model?: string }[] } {
  // 形如 `"任务" | planner → reviewer` 或 `planner → reviewer <task>`；
  // 无 | 时整段都是链（task 由首条消息/无）。
  let task = ''
  let chain = raw
  const pipe = raw.indexOf('|')
  if (pipe >= 0) {
    task = raw.slice(0, pipe).trim().replace(/^"|"$/g, '')
    chain = raw.slice(pipe + 1).trim()
  }
  const steps: { agent?: string; model?: string }[] = []
  for (const seg of chain.split('→').map((p) => p.trim()).filter((p) => p !== '')) {
    // 段内允许 `model:` 前缀或 provider/model 形态
    if (seg.includes('/') && !seg.includes(' ')) steps.push({ model: seg })
    else steps.push({ agent: seg })
  }
  return { task, steps }
}

export const teamCommand: CommandDefinition = {
  name: 'team',
  description: 'Multi-agent pipeline orchestration (sequential chains over delegate)',
  input: { hint: '[run <name|chain>] | <name> → <name>…' },
  handler: async ({ agent, rawInput }) => {
    const service = serviceOf(agent)
    const arg = rawInput.trim()
    if (arg === '' || arg === 'list') {
      const lines = ['内置流水线：', ...Object.entries(BUILTIN_TEAMS).map(([name, t]) => `  ${name} — ${t.describe}`)]
      const named = namedTeams()
      if (named.length > 0) {
        lines.push('具名流水线（.dsh-kiro/teams/）：')
        for (const t of named) lines.push(`  ${t.name} — ${t.describe}`)
      } else {
        lines.push('具名流水线：无（可放 .dsh-kiro/teams/<name>.json：{"name","describe","steps":[{"agent","task"}…]}）')
      }
      lines.push('内联：/team run "初始任务" | planner → reviewer')
      return { kind: 'success', text: lines.join('\n') }
    }
    if (!arg.startsWith('run ')) {
      return { kind: 'error', text: 'usage: /team [list] | /team run <名称 | 内联链>' }
    }
    if (service?.runChain === undefined) {
      return { kind: 'error', text: '/team: 编排服务不可用（kiro-loop 未就绪）' }
    }
    const specRaw = arg.slice(4).trim()
    let task = ''
    let steps: { agent?: string; model?: string; task?: string }[] = []
    let labels: string[] = []
    if (BUILTIN_TEAMS[specRaw] !== undefined) {
      steps = BUILTIN_TEAMS[specRaw].steps.map((st) => ({ ...st }))
      labels = steps.map((st) => `内置·${st.agent}`)
      task = ''
    } else {
      const namedFile = join(teamsRoot(), `${specRaw}.json`)
      if (existsSync(namedFile)) {
        try {
          const parsed = JSON.parse(readFileSync(namedFile, 'utf8')) as { steps?: { agent?: string; model?: string; task?: string }[] }
          steps = Array.isArray(parsed.steps) ? parsed.steps : []
          labels = steps.map((st, i) => `#${i + 1} ${st.agent ?? st.model ?? 'generic'}`)
        } catch (error) {
          return { kind: 'error', text: `/team: 流水线定义不可读：${error instanceof Error ? error.message : String(error)}` }
        }
      } else {
        const inline = parseInlineChain(specRaw)
        task = inline.task
        steps = inline.steps
        labels = steps.map((st) => st.agent ?? st.model ?? 'generic')
      }
    }
    if (steps.length === 0) {
      return { kind: 'error', text: '/team run: 流水线没有可用步骤' }
    }
    // 非阻塞启动（进度/汇总由服务实时推入转录）
    void service.runChain(steps, task, labels).catch(() => undefined)
    return { kind: 'success', text: `✔ 流水线已启动（${labels.join(' → ')}，共 ${steps.length} 步）——每步进度实时推入转录，完成后给出汇总` }
  },
}
