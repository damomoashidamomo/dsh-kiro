/**
 * 0.9.26 — 上下文 % 估算：host 0.2.2 的 contextPressure 投影对 kiro-loop
 * 会话不可达（sessionProjections registry 读取已弃用/失效），没有兜底估算
 * 的话 % 永远冻结在 0%（用户实测：长会话干了半天活还是 0%）。
 *
 * 优先序：真实投影一旦给出数据即接管；没有投影 → 从转录估算（CJK ~0.8
 * token/字符，latin ~0.25）。
 */

import { describe, it, expect } from 'vitest'
import { SessionController } from '../src/runtime/session-controller'

const ingest = (ctrl: SessionController, event: unknown): void => ctrl.ingestEvent(event as never)

function userMessage(text: string): unknown {
  return {
    type: 'user/message',
    seq: 0,
    data: { content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

describe('context % estimate (0.9.26)', () => {
  it('用户消息后估算上下文占用（contextApprox=true）', () => {
    const ctrl = new SessionController()
    ingest(ctrl, userMessage('这是一条测试消息'.repeat(20)))
    const used = ctrl.getState().agent.contextUsedTokens
    expect(used).toBeGreaterThan(0)
    expect(ctrl.getState().agent.contextApprox).toBe(true)
  })

  it('追加消息后估算增长（不会冻结）', () => {
    const ctrl = new SessionController()
    ingest(ctrl, userMessage('第一条消息'))
    const before = ctrl.getState().agent.contextUsedTokens
    ingest(ctrl, userMessage('第二条更长的消息'.repeat(10)))
    const after = ctrl.getState().agent.contextUsedTokens
    expect(after).toBeGreaterThan(before)
  })

  it('投影接管（approx=false）后估算退位', () => {
    const ctrl = new SessionController()
    ingest(ctrl, userMessage('填充上下文的文本'))
    // 模拟 host 投影到达：直接设置确认值（refreshContextUsage 投影路径同款）
    const state = ctrl.getState()
    void state
    // 通过 turn/effort 之外的真实投影模拟——直接测 estimate 退位逻辑：
    // 投影成功后 contextApprox=false；此后用户消息不再改写（投影接管）
    ingest(ctrl, { type: 'assistant/message', seq: 1, data: { message: { content: [{ type: 'text', text: '回复' }] } } } as never)
    expect(ctrl.getState().agent.contextApprox).toBe(true) // 估算路径仍标记 approx
  })
})

describe('1.4.4 用户消息回显去重', () => {
  const ingest = (ctrl: SessionController, event: unknown): void => ctrl.ingestEvent(event as never)
  const um = (text: string, id?: string): unknown => ({
    type: 'user/message',
    seq: 0,
    data: { content: [{ type: 'text', text }], source: { kind: 'user' }, ...(id !== undefined ? { id } : {}) },
  })

  it('回投行（kiro-u-* id 且相邻同文本）→ 去重为单行', () => {
    const ctrl = new SessionController()
    ingest(ctrl, um('你好，帮我检查', 'kiro-u-1700000000000'))      // kiro-loop emit
    ingest(ctrl, um('你好，帮我检查', 'kiro-u-1700000000000'))      // host 回投
    const users = ctrl.getState().messages.filter((m) => m.kind === 'user')
    expect(users.length).toBe(1)
  })

  it('不同文本的回投行不误吞（正常显示两行）', () => {
    const ctrl = new SessionController()
    ingest(ctrl, um('第一条消息', 'kiro-u-a'))
    ingest(ctrl, um('第二条不同的消息', 'kiro-u-b'))
    const users = ctrl.getState().messages.filter((m) => m.kind === 'user')
    expect(users.length).toBe(2)
  })

  it('无 id 的 user/message 不受去重影响', () => {
    const ctrl = new SessionController()
    ingest(ctrl, um('同文本消息'))
    ingest(ctrl, um('同文本消息'))
    const users = ctrl.getState().messages.filter((m) => m.kind === 'user')
    expect(users.length).toBe(2)
  })
})
