/**
 * 0.9.16 — the ` shortcut cycles 关 → low → medium → high → max → 关, and a
 * manually pinned level survives turn/end in the status bar.
 */

import { describe, it, expect } from 'vitest'
import { nextEffortLevel } from '../src/runtime/effort-keywords'
import { SessionController } from '../src/runtime/session-controller'

describe('nextEffortLevel (` cycle)', () => {
  it('cycles off → low → medium → high → max → off', () => {
    const all = ['low', 'medium', 'high', 'max']
    let current: string | undefined = undefined
    const seen: readonly string[] = []
    void seen
    expect(nextEffortLevel(current, all).level).toBe('low')
    expect(nextEffortLevel('low', all).level).toBe('medium')
    expect(nextEffortLevel('medium', all).level).toBe('high')
    expect(nextEffortLevel('high', all).level).toBe('max')
    expect(nextEffortLevel('max', all).level).toBeUndefined()
    current = undefined
    void current
  })

  it('skips levels the model does not declare (and reports them)', () => {
    const result = nextEffortLevel(undefined, ['low', 'max'])
    expect(result.level).toBe('low')
    expect(nextEffortLevel('low', ['low', 'max'])).toEqual({ level: 'max', skipped: ['medium', 'high'] })
  })

  it('a model with no dial cycles straight back to off', () => {
    expect(nextEffortLevel(undefined, undefined)).toEqual({ level: undefined, skipped: ['low', 'medium', 'high', 'max'] })
    expect(nextEffortLevel('high', undefined)).toEqual({ level: undefined, skipped: ['max'] })
  })

  it('an unknown current level starts the cycle from the top', () => {
    expect(nextEffortLevel('xhigh', ['low', 'medium', 'high', 'max']).level).toBe('low')
  })
})

describe('controller: pinned effort survives turn/end', () => {
  const ingest = (ctrl: SessionController, event: unknown): void => ctrl.ingestEvent(event as never)

  it('effort/pinned shows in the status bar and survives turn/end', () => {
    const ctrl = new SessionController()
    ingest(ctrl, { type: 'effort/pinned', seq: 0, data: { effort: 'high' } })
    expect(ctrl.getState().agent.effort).toBe('high')
    ingest(ctrl, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    expect(ctrl.getState().agent.effort).toBe('high')
  })

  it('clearing the pin (回到默认) clears the status bar', () => {
    const ctrl = new SessionController()
    ingest(ctrl, { type: 'effort/pinned', seq: 0, data: { effort: 'max' } })
    ingest(ctrl, { type: 'effort/pinned', seq: 1, data: {} })
    expect(ctrl.getState().agent.effort).toBeUndefined()
    ingest(ctrl, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    expect(ctrl.getState().agent.effort).toBeUndefined()
  })

  it('a pin-less turn keeps the bar empty after the turn', () => {
    const ctrl = new SessionController()
    ingest(ctrl, { type: 'turn/effort', seq: 0, data: { effort: 'low' } })
    expect(ctrl.getState().agent.effort).toBe('low')
    ingest(ctrl, { type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    expect(ctrl.getState().agent.effort).toBeUndefined()
  })
})
