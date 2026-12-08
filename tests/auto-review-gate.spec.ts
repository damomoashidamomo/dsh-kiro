/**
 * S2c — 自动审查门：主回合内出现过成功的写类工具且 tools.json
 * autoReview:true 时，回合完成前自动派 reviewer 审查本次改动。
 * 优先人工参与原则：默认关闭；子 agent 永不触发（防递归）；
 * 审查失败不影响回合完成。
 */

import { describe, it, expect } from 'vitest'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'

interface DriverHarness { driver: KiroLoopDriver; calls: Array<{ agent?: string; task: string }> }

function makeDriver(opts: { autoReview: boolean; isSub?: boolean; writesHappened: boolean }): DriverHarness {
  const calls: Array<{ agent?: string; task: string }> = []
  const driver = new KiroLoopDriver({
    ctx: {},
    llmPort: { stream: () => (async function* () { yield { type: 'finish', reason: 'stop' } })() },
    toolsPort: { schemas: () => [], execute: async () => ({ isError: false, content: [] }) },
    controller: { ingestEvent: () => {} },
    systemPrompt: () => 's',
    selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
    agent: () => undefined,
    agentCtx: () => undefined,
    approvalGate: async () => 'allowed-once',
    permissionPreset: () => 'workspace-write',
    questionUi: undefined,
    workspaceRootOverride: '/tmp',
  } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
  // 注入内部状态（被测对象就是门控逻辑本身）
  ;(driver as unknown as { settings: { autoReview?: boolean } }).settings = { autoReview: opts.autoReview }
  ;(driver as unknown as { isSubAgent: boolean }).isSubAgent = opts.isSub === true
  ;(driver as unknown as { turnHadWrites: boolean }).turnHadWrites = opts.writesHappened
  ;(driver as unknown as { turnWriteTrail: string[] }).turnWriteTrail = opts.writesHappened ? ['bash: echo hi > demo.txt'] : []
  ;(driver as unknown as { delegateSub: (args: { task: string; agent?: string }) => Promise<{ report: string; meta: { turns: number; events: number; agent: string; model: string } }> }).delegateSub = async (args) => {
    calls.push(args)
    return { report: '未发现问题', meta: { turns: 1, events: 3, agent: '内置·reviewer', model: 'glm-5.3' } }
  }
  return { driver, calls }
}

describe('S2c 自动审查门', () => {
  it('开关开 + 本回合有写入 → 自动派 reviewer 审查', async () => {
    const { driver, calls } = makeDriver({ autoReview: true, writesHappened: true })
    const events: unknown[] = []
    await (driver as unknown as { maybeAutoReview: (e: (x: unknown) => void) => Promise<void> }).maybeAutoReview((e) => events.push(e))
    expect(calls.length).toBe(1)
    expect(calls[0]?.agent).toBe('reviewer')
    expect(JSON.stringify(calls[0])).toContain('demo.txt')
    const types = events.map((e) => (e as { type: string }).type)
    expect(types.filter((t) => t === 'system/message').length).toBe(2)
  })

  it('开关关（默认）→ 不派审查（人工参与优先）', async () => {
    const { driver, calls } = makeDriver({ autoReview: false, writesHappened: true })
    await (driver as unknown as { maybeAutoReview: (e: (x: unknown) => void) => Promise<void> }).maybeAutoReview(() => {})
    expect(calls.length).toBe(0)
  })

  it('本回合无写入 → 不派审查', async () => {
    const { driver, calls } = makeDriver({ autoReview: true, writesHappened: false })
    await (driver as unknown as { maybeAutoReview: (e: (x: unknown) => void) => Promise<void> }).maybeAutoReview(() => {})
    expect(calls.length).toBe(0)
  })

  it('子 agent 永不触发审查门（防递归）', async () => {
    const { driver, calls } = makeDriver({ autoReview: true, writesHappened: true, isSub: true })
    await (driver as unknown as { maybeAutoReview: (e: (x: unknown) => void) => Promise<void> }).maybeAutoReview(() => {})
    expect(calls.length).toBe(0)
  })

  it('审查失败不影响回合（不抛出）', async () => {
    const harness = makeDriver({ autoReview: true, writesHappened: true })
    ;(harness.driver as unknown as { delegateSub: () => Promise<never> }).delegateSub = async () => {
      throw new Error('网关超时')
    }
    const events: unknown[] = []
    await expect((harness.driver as unknown as { maybeAutoReview: (e: (x: unknown) => void) => Promise<void> }).maybeAutoReview((e) => events.push(e))).resolves.toBeUndefined()
    expect(events.some((e) => JSON.stringify(e).includes('自动审查失败'))).toBe(true)
  })
})

describe('S2a 内置角色卡', () => {
  it('delegate agent=reviewer（用户无预设）→ 使用内置卡完成委派', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const ws = mkdtempSync(join(tmpdir(), 'dsh-builtin-'))
    try {
      const scripted: Array<Array<Record<string, unknown>>> = [
        [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"审查 app.ts","agent":"reviewer"}' }],
        [{ type: 'text-delta', text: '内置卡生效' }, { type: 'finish', reason: 'stop' }],
        [{ type: 'text-delta', text: '收到' }, { type: 'finish', reason: 'stop' }],
      ]
      let call = 0
      const requests: unknown[] = []
      const driver = new KiroLoopDriver({
        ctx: {},
        llmPort: {
          stream: (request: { messages?: readonly unknown[] }) => {
            requests.push(request.messages ?? [])
            const script = scripted[Math.min(call, scripted.length - 1)] ?? []
            call += 1
            async function* gen() {
              for (const item of script) {
                if (item.type === 'finish') yield { type: 'finish', reason: 'stop' }
                else if (item.type === 'tool-call') yield { type: 'tool-call', id: 'c1', name: item.name, arguments: item.arguments }
                else yield { type: 'text-delta', text: item.text ?? '' }
              }
            }
            return gen()
          },
        } as never,
        toolsPort: { schemas: () => [{ name: 'read' }], execute: async () => ({ isError: false, content: [] }) },
        controller: { ingestEvent: () => {} },
        systemPrompt: () => 's',
        selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
        agent: () => undefined,
        agentCtx: () => undefined,
        approvalGate: async () => 'allowed-once',
        permissionPreset: () => 'workspace-write',
        questionUi: undefined,
        workspaceRootOverride: ws,
      } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
      await driver.runTurn('触发委派')
      // 内置卡生效：子 agent 首请求是 user 消息（task），未因预设缺失报错
      const subReq = (requests[1] ?? []) as Array<{ role?: string }>
      expect(subReq.length).toBe(1)
      expect(subReq[0]?.role).toBe('user')
      expect(driver.lastTurnFailure).toBeUndefined()
    } finally {
      rmSync(ws, { recursive: true, force: true })
    }
  })
})
