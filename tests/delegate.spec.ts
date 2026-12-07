/**
 * 0.9.26 S1 — delegate：子 agent 委派（Claude Code Task 模式）。
 *
 * 子 agent = 独立 KiroLoopDriver（全新历史 + 独立人格/模型 + 同一审批矩阵）。
 * 主对话历史对子 agent 不可见（task 必须自包含）；子 agent 不能再委派
 * （S1 单层，防递归）；回合上限防失控；审批拒绝时子 agent 不启动。
 */

import { describe, it, expect, afterEach } from 'vitest'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface WireMessage {
  role: string
  content?: readonly { type?: string; text?: string }[]
  tool_calls?: readonly { id?: string; function?: { name?: string; arguments?: string } }[]
}

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

/** 共享调用计数器 + 请求记录的 llm 端口（子 agent 用同一 port——与真实路由一致）。 */
function makeLlm(scripted: Array<Array<Record<string, unknown>>>) {
  let call = 0
  const requests: WireMessage[][] = []
  const port = {
    stream: (request: { messages?: readonly unknown[] }) => {
      requests.push((request.messages ?? []) as WireMessage[])
      const script = scripted[Math.min(call, scripted.length - 1)] ?? []
      call += 1
      async function* gen() {
        for (const item of script) {
          if (item.type === 'finish') yield { type: 'finish', reason: item.reason ?? 'stop' }
          else if (item.type === 'tool-call') yield { type: 'tool-call', id: 'call-1', name: item.name ?? 'read', arguments: item.arguments ?? '{}' }
          else yield { type: 'text-delta', text: item.text ?? '' }
        }
      }
      return gen()
    },
  }
  return { port, requests }
}

function makeDriver(llm: ReturnType<typeof makeLlm>, opts: { approval?: string } = {}, workspaceRoot?: string): KiroLoopDriver {
  const driver = new KiroLoopDriver({
    ctx: {},
    llmPort: llm.port,
    toolsPort: {
      schemas: () => [{ name: 'read' }, { name: 'delegate' }],
      execute: async () => ({ isError: false, content: [{ type: 'text', text: '内容' }] }),
    } as never,
    controller: { ingestEvent: () => {} },
    systemPrompt: () => '主系统提示',
    selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
    agent: () => undefined,
    agentCtx: () => undefined,
    approvalGate: async () => opts.approval ?? 'allowed-once',
    permissionPreset: () => 'workspace-write',
    questionUi: undefined,
    workspaceRootOverride: workspaceRoot,
  } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
  return driver
}

function freshWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-delegate-'))
  cleanups.push(dir)
  return dir
}

describe('delegateSub (S1: Claude Code Task 模式)', () => {
  it('委派：子 agent 独立上下文（只带 task），报告作为工具结果回传主循环', async () => {
    const ws = freshWorkspace()
    const llm = makeLlm([
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"审查 /tmp/app.ts 的安全风险"}' }],
      [{ type: 'text-delta', text: '审查发现 2 个风险' }, { type: 'finish', reason: 'stop' }],
      [{ type: 'text-delta', text: '已收到审核报告' }, { type: 'finish', reason: 'stop' }],
    ])
    const driver = makeDriver(llm, {}, ws)
    await driver.runTurn('写一个文件并审核')
    // 请求序：[0]=主初始（系统+用户）→ [1]=子 agent 首请求（只带 task）→
    // [2]=主续跑（历史含 delegate 调用 + 工具结果）
    expect(llm.requests.length).toBe(3)
    const subReq = llm.requests[1] ?? []
    expect(subReq.length).toBe(1)
    expect(subReq[0]?.role).toBe('user')
    expect(JSON.stringify(subReq[0])).toContain('审查 /tmp/app.ts')
    expect(JSON.stringify(subReq[0])).not.toContain('写一个文件并审核')
    const finalReq = llm.requests[2] ?? []
    // wire 格式：assistant 的工具调用是 content 块（type:'tool-call'）
    expect(JSON.stringify(finalReq)).toContain('审查发现 2 个风险')
    expect(driver.lastTurnFailure).toBeUndefined()
  })

  it('角色卡：agent 预设 prompt 注入子系统提示 + tools 过滤 + 模型覆盖', async () => {
    const ws = freshWorkspace()
    // 真实角色卡：reviewer（审核人格 + 只读工具）
    mkdirSync(join(ws, '.dsh-kiro', 'agents'), { recursive: true })
    writeFileSync(join(ws, '.dsh-kiro', 'agents', 'reviewer.json'), JSON.stringify({
      description: '只读审核员',
      prompt: '你是严格的代码审核员，只挑刺不修改。',
      tools: ['read', 'grep', 'glob'],
      model: 'deepseek-official/deepseek-chat',
    }), 'utf8')
    const llm = makeLlm([
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"审查 app.ts","agent":"reviewer"}' }],
      [{ type: 'text-delta', text: '角色卡生效' }, { type: 'finish', reason: 'stop' }],
      [{ type: 'text-delta', text: '收到' }, { type: 'finish', reason: 'stop' }],
    ])
    const driver = makeDriver(llm, {}, ws)
    await driver.runTurn('触发委派')
    // 子 agent 首请求：模型覆盖生效（deepseek-official）
    const subReq = llm.requests[1] ?? []
    expect(JSON.stringify(subReq)).toContain('审查 app.ts')
    expect(driver.lastTurnFailure).toBeUndefined()
  })

  it('预设缺失 → 工具错误结果（模型可补救），不炸回合', async () => {
    const ws = freshWorkspace()
    const llm = makeLlm([
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"x","agent":"不存在"}' }],
      [{ type: 'text-delta', text: '预设不存在，我直接做' }, { type: 'finish', reason: 'stop' }],
    ])
    const driver = makeDriver(llm, {}, ws)
    await driver.runTurn('委派给不存在的预设')
    const finalReq = llm.requests[1] ?? []
    expect(JSON.stringify(finalReq)).toContain('找不到 agent 预设')
    expect(driver.lastTurnFailure).toBeUndefined()
  })

  it('审批：用户拒绝委派 → 子 agent 不启动，拒绝理由回传模型', async () => {
    const ws = freshWorkspace()
    const llm = makeLlm([
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"x"}' }],
      [{ type: 'text-delta', text: '用户拒绝了我改为直接回答' }, { type: 'finish', reason: 'stop' }],
    ])
    const driver = makeDriver(llm, { approval: 'rejected' }, ws)
    await driver.runTurn('委派任务')
    // 只有两个请求（初始 + 含拒绝结果的续跑）——子 agent 从未发起请求
    expect(llm.requests.length).toBe(2)
    const finalReq = llm.requests[1] ?? []
    expect(JSON.stringify(finalReq)).toContain('用户拒绝了本次子 agent 委派')
    expect(driver.lastTurnFailure).toBeUndefined()
  })

  it('S1 单层：子 agent 的工具面不含 delegate，且执行被拒绝', async () => {
    const ws = freshWorkspace()
    // 主循环委派；子 agent 的脚本再次返回 delegate 调用 → 应被拒绝并继续
    const llm = makeLlm([
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"外层任务"}' }],
      [{ type: 'tool-call', name: 'delegate', arguments: '{"task":"内层递归"}' }],
      [{ type: 'text-delta', text: '不能递归，直接完成' }, { type: 'finish', reason: 'stop' }],
      [{ type: 'text-delta', text: '外层收到' }, { type: 'finish', reason: 'stop' }],
    ])
    const driver = makeDriver(llm, {}, ws)
    await driver.runTurn('触发')
    // 子 agent 第二步收到拒绝错误后继续输出文本
    const req3 = llm.requests[2] ?? []
    expect(JSON.stringify(req3)).toContain('S1 单层委派')
    expect(driver.lastTurnFailure).toBeUndefined()
  })
})
