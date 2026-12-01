/**
 * 0.9.15 — the driver broadcasts the turn's effective reasoning effort, and
 * the controller puts it on the status bar and the reasoning rows, so the
 * user can see WHICH level was in effect when the model thought.
 */

import { describe, it, expect } from 'vitest'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'

function makeDriver(effort: string | undefined): { driver: KiroLoopDriver; events: unknown[] } {
  const events: unknown[] = []
  const driver = new KiroLoopDriver({
    ctx: {},
    llmPort: {
      async *stream() {
        yield { type: 'reasoning-delta', text: '想一想' }
        yield { type: 'text-delta', text: '答案是 2' }
        yield { type: 'finish', reason: 'stop' }
      },
    },
    toolsPort: undefined,
    controller: { ingestEvent: (event: unknown) => { events.push(event) } },
    systemPrompt: () => 'test',
    selection: () => ({
      provider: 'test',
      model: 'test-model',
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
    }),
    agentCtx: () => undefined,
    persona: () => undefined,
    approvalGate: async () => 'deny',
    permissionPreset: () => 'workspace-write',
  } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
  return { driver, events }
}

describe('turn/effort broadcast (0.9.15)', () => {
  it('emits the effective level before streaming when one is set', async () => {
    const { driver, events } = makeDriver('high')
    await driver.runTurn('1+1 等于几')
    const emitted = events.find((e) => (e as { type?: string }).type === 'turn/effort') as
      | { data?: { effort?: string } }
      | undefined
    expect(emitted?.data?.effort).toBe('high')
    expect(driver.lastTurnFailure).toBeUndefined()
  })

  it('emits nothing when the turn has no effort level', async () => {
    const { driver, events } = makeDriver(undefined)
    await driver.runTurn('1+1 等于几')
    expect(events.some((e) => (e as { type?: string }).type === 'turn/effort')).toBe(false)
  })
})

import { SessionController } from '../src/runtime/session-controller'

describe('controller: effort reaches the status bar and reasoning rows', () => {
  it('turn/effort updates the snapshot and tags reasoning messages; turn/end clears it', () => {
    const ctrl = new SessionController()
    const ingest = (event: unknown): void => ctrl.ingestEvent(event as never)
    ingest({ type: 'turn/effort', seq: 0, data: { effort: 'high' } })
    expect(ctrl.getState().agent.effort).toBe('high')
    ingest({ type: 'assistant/chunk', seq: 1, data: { chunk: { type: 'reasoning-delta', text: '想一想' } } })
    const reasoning = ctrl.getState().messages.find((m) => m.kind === 'reasoning')
    expect(reasoning?.effort).toBe('high')
    ingest({ type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    expect(ctrl.getState().agent.effort).toBeUndefined()
  })

  it('an empty/absent effort is ignored (no dial on this model)', () => {
    const ctrl = new SessionController()
    ctrl.ingestEvent({ type: 'turn/effort', seq: 0, data: {} } as never)
    expect(ctrl.getState().agent.effort).toBeUndefined()
  })
})
