/**
 * 0.9.12 — resume replay must never produce colliding render ids.
 *
 * Resume merges two event sources: the platform session log and the kiro-loop
 * workspace sidecar. Each counts its own seqs from 0, so verbatim concatenation
 * yielded duplicate ids (`tool-call-4`, `assistant-2` on BOTH sides). With an
 * interrupted turn leaving a streaming message behind, the duplicates landed in
 * the live region and React warned "Encountered two children with the same key"
 * on every render — the user saw screens of warnings during an HTML-report turn.
 */

import { describe, it, expect } from 'vitest'
import { mergeReplayEvents, SIDECAR_SEQ_BASE } from '../src/runtime/session-controller'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

function evt(type: string, seq: number): SessionEvent {
  return { type, seq, time: 0, data: {} } as unknown as SessionEvent
}

describe('replay event merge (0.9.12)', () => {
  it('offsets sidecar seqs so ids from both sources never collide', () => {
    const platform = [evt('turn/start', 0), evt('tool/call', 4), evt('assistant/message', 2)]
    const sidecar = [evt('turn/start', 0), evt('tool/call', 4), evt('assistant/message', 2)]
    const merged = mergeReplayEvents(platform, sidecar)
    expect(merged.length).toBe(6)
    const seqs = merged.map((e) => e.seq)
    expect(new Set(seqs).size).toBe(seqs.length)
    // sidecar keeps its order, shifted past the platform space
    expect(seqs.slice(3)).toEqual([
      SIDECAR_SEQ_BASE + 0,
      SIDECAR_SEQ_BASE + 4,
      SIDECAR_SEQ_BASE + 2,
    ])
  })

  it('keeps platform events untouched and first', () => {
    const platform = [evt('user/message', 0), evt('assistant/message', 1)]
    const merged = mergeReplayEvents(platform, [])
    expect(merged).toEqual(platform)
  })

  it('tolerates sidecar rows without a numeric seq', () => {
    const sidecar = [{ type: 'system/message', data: {} } as unknown as SessionEvent]
    const merged = mergeReplayEvents([], sidecar)
    expect(merged[0]?.seq).toBe(SIDECAR_SEQ_BASE)
  })

  it('empty inputs stay empty', () => {
    expect(mergeReplayEvents([], [])).toEqual([])
  })
})
