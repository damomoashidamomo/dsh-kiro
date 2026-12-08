/**
 * 0.9.13 — the stream-stall watchdog: wider default, env-tunable, retried.
 *
 * Live evidence driving this: during a glm-codingplan gateway congestion
 * window, long generations stalled >25s while still alive server-side, so the
 * old 25s/2-retry watchdog killed turns that would have resumed ("把报告保存为
 * HTML 文件" failed twice with thinking chunks flowing, then death).
 */

import { describe, it, expect, afterEach } from 'vitest'
import { stallTimeoutMs } from '../src/runtime/kiro-loop'

afterEach(() => {
  delete process.env.DSH_KIRO_STALL_MS
})

describe('stream-stall watchdog (0.9.13)', () => {
  it('defaults to 180s (0.9.13 was 60s, 0.9.13 前 25s)', () => {
    expect(stallTimeoutMs()).toBe(180_000)
  })

  it('honours DSH_KIRO_STALL_MS without a rebuild', () => {
    process.env.DSH_KIRO_STALL_MS = '90000'
    expect(stallTimeoutMs()).toBe(90_000)
  })

  it('clamps nonsense values to the safe default', () => {
    for (const bad of ['abc', '-5', '999999', '0', '500']) {
      process.env.DSH_KIRO_STALL_MS = bad
      expect(stallTimeoutMs()).toBe(180_000)
    }
  })
})

describe('stalled stream aborts and surfaces as a turn failure', () => {
  it('a never-yielding stream fails fast under a small stall window', async () => {
    process.env.DSH_KIRO_STALL_MS = '1000'
    const { KiroLoopDriver } = await import('../src/runtime/kiro-loop')
    const events: unknown[] = []
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        // A gateway that accepts the request and never sends a byte again.
        async *stream() { await new Promise(() => {}) },
      },
      toolsPort: undefined,
      controller: { ingestEvent: (event: unknown) => { events.push(event) } },
      systemPrompt: () => 'test',
      selection: () => ({ provider: 'test', model: 'test-model' }),
      agentCtx: () => undefined,
      persona: () => undefined,
      approvalGate: async () => 'deny',
      permissionPreset: () => 'workspace-write',
    } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
    await driver.runTurn('生成报告')
    // 4 attempts (1 + 3 retries) × 1s stall + 1+2+4s backoffs ≈ 13s worst case
    expect(driver.lastTurnFailure).toContain('stream stalled')
    const end = events.find((e) => (e as { type?: string }).type === 'turn/end') as
      | { data?: { reason?: { kind?: string; error?: { message?: string } } } }
      | undefined
    expect(end?.data?.reason?.kind).toBe('error')
    expect(end?.data?.reason?.error?.message).toContain('stream stalled')
    expect(driver.busy).toBe(false)
  }, 30_000)
})
