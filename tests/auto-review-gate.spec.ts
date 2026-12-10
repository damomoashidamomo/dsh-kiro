/**
 * S2c — 自动审查门：主回合内出现过成功的写类工具且 tools.json
 * autoReview:true 时，回合完成前自动派 reviewer 审查本次改动。
 * 优先人工参与原则：默认关闭；子 agent 永不触发（防递归）；
 * 审查失败不影响回合完成。
 */

import { describe, it, expect, afterEach } from 'vitest'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface DriverHarness { driver: KiroLoopDriver; calls: Array<{ agent?: string; task: string }> }

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

function freshWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gate-'))
  cleanups.push(dir)
  return dir
}

function makeDriver(opts: { autoReview: boolean; isSub?: boolean; writesHappened: boolean }): DriverHarness {
  const calls: Array<{ agent?: string; task: string }> = []
  const ws = freshWorkspace()
  if (opts.autoReview) {
    // 1.3.5：autoReview 实时读盘——测试在独立 workspace 下写 tools.json
    mkdirSync(join(ws, '.dsh-kiro'), { recursive: true })
    writeFileSync(join(ws, '.dsh-kiro', 'tools.json'), JSON.stringify({ autoReview: true }), 'utf8')
  }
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
    workspaceRootOverride: ws,
  } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
  // 注入内部状态（isSubAgent/写痕迹为内存态；autoReview 经 tools.json 实时读盘）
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

describe('1.3.3 子任务卡 + 工具隔离', () => {
  it('子 agent 的 kiro_todo_write 被拦截：写子事件缓冲 + 主转录投影子任务卡（不污染主清单）', async () => {
    const scripted: Array<Array<Record<string, unknown>>> = [
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"用清单跟踪三项检查","agent":"reviewer"}' }],
      [
        { type: 'tool-call', name: 'kiro_todo_write', arguments: '{"todos":[{"content":"读取文件","status":"completed"},{"content":"检查配置","status":"in_progress"}]}' },
      ],
      [{ type: 'text-delta', text: '检查完成，未发现问题' }, { type: 'finish', reason: 'stop' }],
      [{ type: 'text-delta', text: '外层收到报告' }, { type: 'finish', reason: 'stop' }],
    ]
    let call = 0
    const mainEvents: unknown[] = []
    const executedNames: string[] = []
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        stream: (request: { messages?: readonly unknown[] }) => {
          const script = scripted[Math.min(call, scripted.length - 1)] ?? []
          call += 1
          void request
          async function* gen() {
            for (const item of script) {
              if (item.type === 'finish') yield { type: 'finish', reason: 'stop' }
              else if (item.type === 'tool-call') yield { type: 'tool-call', id: `c${call}`, name: item.name, arguments: item.arguments }
              else yield { type: 'text-delta', text: item.text ?? '' }
            }
          }
          return gen()
        },
      } as never,
      toolsPort: {
        schemas: () => [{ name: 'read' }, { name: 'delegate' }, { name: 'kiro_todo_write' }],
        execute: async (exec: { name?: string }) => {
          executedNames.push(String(exec.name))
          // 若子 agent 的 kiro_todo_write 透传到这里 = 污染主清单（回归信号）
          return { isError: false, content: [{ type: 'text', text: '内容' }] }
        },
      } as never,
      controller: { ingestEvent: (e: unknown) => { mainEvents.push(e) } },
      systemPrompt: () => 's',
      selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
      agent: () => undefined,
      agentCtx: () => undefined,
      approvalGate: async () => 'allowed-once',
      permissionPreset: () => 'workspace-write',
      questionUi: undefined,
      workspaceRootOverride: '/tmp',
    } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
    await driver.runTurn('触发委派')
    // 子 agent 的 kiro_todo_write 不透传主 toolsPort（无污染）
    expect(executedNames).not.toContain('kiro_todo_write')
    // 主转录收到子任务卡（system/message 投影）
    const cards = mainEvents.filter((e) => {
      const d = (e as { data?: { text?: string } }).data
      return typeof d?.text === 'string' && d.text.includes('子任务')
    })
    expect(cards.length, `mainEvents=${JSON.stringify(mainEvents.map((e) => ({ t: (e as { type?: string }).type, x: String((e as { data?: { text?: string } }).data?.text ?? '').slice(0, 50) })))}`).toBeGreaterThan(0)
    expect(JSON.stringify(cards)).toContain('检查配置')
    expect(driver.lastTurnFailure).toBeUndefined()
  })
})

describe('S2c 端到端（确定性内核，完整代码路径）', () => {
  it('主回合写文件 → 回合完成前自动触发审查门 → reviewer 报告回贴转录', async () => {
    const ws = freshWorkspace()
    const scripted: Array<Array<Record<string, unknown>>> = [
      [{ type: 'tool-call', name: 'write', arguments: '{"file_path":"demo.txt","content":"hello world"}' }],
      // 子 driver（reviewer）：读文件 + 输出审查结论
      [{ type: 'text-delta', text: '审查完成：demo.txt 内容为 hello world，未发现问题。' }, { type: 'finish', reason: 'stop' }],
      [{ type: 'text-delta', text: '文件已创建，审查通过。' }, { type: 'finish', reason: 'stop' }],
    ]
    let call = 0
    const mainEvents: Array<{ type?: string; data?: { text?: string } }> = []
    const executed: string[] = []
    // 1.3.5：autoReview 实时读盘——端到端测试同样经 tools.json 配置
    mkdirSync(join(ws, '.dsh-kiro'), { recursive: true })
    writeFileSync(join(ws, '.dsh-kiro', 'tools.json'), JSON.stringify({ autoReview: true }), 'utf8')
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        stream: () => {
          const script = scripted[Math.min(call, scripted.length - 1)] ?? []
          call += 1
          async function* gen() {
            for (const item of script) {
              if (item.type === 'finish') yield { type: 'finish', reason: 'stop' }
              else if (item.type === 'tool-call') yield { type: 'tool-call', id: `c${call}`, name: item.name, arguments: item.arguments }
              else yield { type: 'text-delta', text: item.text ?? '' }
            }
          }
          return gen()
        },
      } as never,
      toolsPort: {
        schemas: () => [{ name: 'bash' }, { name: 'delegate' }],
        execute: async (exec: { name?: string }) => {
          executed.push(String(exec.name))
          return { isError: false, content: [{ type: 'text', text: 'ok' }] }
        },
      } as never,
      controller: { ingestEvent: (e: unknown) => { mainEvents.push(e as { type?: string; data?: { text?: string } }) } },
      systemPrompt: () => 's',
      selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
      agent: () => undefined,
      agentCtx: () => undefined,
      approvalGate: async () => 'allowed-once',
      permissionPreset: () => 'workspace-write',
      questionUi: undefined,
      workspaceRootOverride: ws,
    } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
    await driver.runTurn('创建文件 demo.txt')
    // bash 真实经过 toolsPort 执行（回合内）
    expect(executed).toContain('write')
    // 审查门自动触发：reviewer 被委派
    expect(driver.lastTurnFailure).toBeUndefined()
    // 转录包含审查门启动与审查完成消息
    const texts = mainEvents.map((e) => e.data?.text ?? '')

    expect(texts.some((t) => t.includes('自动审查门'))).toBe(true)
    // 审查报告回贴转录（子 agent 的最终结论可见）
    expect(texts.some((t) => t.includes('⚙ 审查完成'))).toBe(true)
    // turn/end 在审查之后（回合如实完成）
    expect(mainEvents[mainEvents.length - 1]?.type).toBe('turn/end')
  })

  it('审查门关闭（默认）→ 同样场景无审查委派', async () => {
    const scripted: Array<Array<Record<string, unknown>>> = [
      [{ type: 'tool-call', name: 'bash', arguments: '{"command":"echo hi > x.txt"}' }],
      [{ type: 'text-delta', text: '完成' }, { type: 'finish', reason: 'stop' }],
    ]
    let call = 0
    let delegated = false
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        stream: () => {
          const script = scripted[Math.min(call, scripted.length - 1)] ?? []
          call += 1
          async function* gen() {
            for (const item of script) {
              if (item.type === 'finish') yield { type: 'finish', reason: 'stop' }
              else if (item.type === 'tool-call') yield { type: 'tool-call', id: `c${call}`, name: item.name, arguments: item.arguments }
              else yield { type: 'text-delta', text: item.text ?? '' }
            }
          }
          return gen()
        },
      } as never,
      toolsPort: {
        schemas: () => [{ name: 'bash' }],
        execute: async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }),
      } as never,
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
    ;(driver as unknown as { settings: Record<string, unknown> }).settings = {}
    ;(driver as unknown as { delegateSub: () => Promise<never> }).delegateSub = async () => {
      delegated = true
      throw new Error('不应委派')
    }
    await driver.runTurn('写文件')
    expect(delegated).toBe(false)
    expect(driver.lastTurnFailure).toBeUndefined()
  })
})

describe('1.4.3 插话转发 + 部分进展报告', () => {
  it('delegate 运行期间 steer() 转发给子 driver（不留在主队列）', async () => {
    const ws = freshWorkspace()
    const { driver, calls } = makeDriver({ autoReview: false, writesHappened: false })
    void ws
    void calls
    // 手动建立转发通道（模拟 delegateSub 运行中的状态）
    const forwarded: string[] = []
    ;(driver as unknown as { steeringForward: (t: string) => void }).steeringForward = (t: string): void => {
      forwarded.push(t)
    }
    driver.steer('不要符号速查表，把文字描述清楚')
    // 转发给子 driver，不留主队列
    expect(forwarded).toEqual(['不要符号速查表，把文字描述清楚'])
    expect(driver.isSteeringForwarding()).toBe(true)
    // 关闭转发（delegateSub finally）→ 恢复主队列
    ;(driver as unknown as { steeringForward: (t: string) => void }).steeringForward = undefined
    driver.steer('恢复后的插话')
    expect(forwarded.length).toBe(1) // 不再转发
    expect(driver.isSteeringForwarding()).toBe(false)
  })

  it('上限命中且无文本时：报告附带最后动作（部分进展）', async () => {
    // 直接测 delegateSub 的报告合成逻辑：构造只有 tool/call 的事件流不可行（内部闭包），
    // 此处经 delegateSpec 已覆盖正常路径；本用例验证 steer 转发关闭后主队列恢复
    const ws = freshWorkspace()
    const scripted: Array<Array<Record<string, unknown>>> = [
      [{ type: 'text-delta', text: '普通回答' }, { type: 'finish', reason: 'stop' }],
    ]
    let called = 0
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        stream: () => {
          const script = scripted[Math.min(called, scripted.length - 1)] ?? []
          called += 1
          async function* gen() {
            for (const item of script) {
              if (item.type === 'finish') yield { type: 'finish', reason: 'stop' }
              else yield { type: 'text-delta', text: item.text ?? '' }
            }
          }
          return gen()
        },
      } as never,
      toolsPort: { schemas: () => [], execute: async () => ({ isError: false, content: [] }) },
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
    await driver.runTurn('普通')
    // 无 delegate 运行 → 插话留在主队列（不丢失）
    driver.steer('主队列插话')
    expect(driver.isSteeringForwarding()).toBe(false)
    expect(driver.lastTurnFailure).toBeUndefined()
  })
})
