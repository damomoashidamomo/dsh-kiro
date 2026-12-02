/**
 * 0.9.20 — pi-ai 1.3.0 (DSH 0.2.2) projects DeepSeek Messages and REFUSES
 * user-embedded tool-result blocks ("DeepSeek Messages cannot represent
 * user/tool-result content"). Tool results must ride as first-class
 * role:'tool' messages. Every tool-using turn died on its second model call
 * before this fix.
 */

import { describe, it, expect } from 'vitest'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'

interface WireMessage {
  role: string
  toolCallId?: string
  source?: { kind?: string; callId?: string }
  content?: readonly { type: string; text?: string }[]
}

describe('tool results ride as role:tool wire messages (0.9.20)', () => {
  it('the follow-up request carries role:tool, never user/tool-result', async () => {
    const requests: WireMessage[][] = []
    const driver = new KiroLoopDriver({
      ctx: {},
      llmPort: {
        async *stream(request: { messages?: readonly unknown[] }) {
          requests.push((request.messages ?? []) as WireMessage[])
          if (requests.length === 1) {
            yield {
              type: 'tool-call',
              id: 'call-1',
              name: 'read',
              arguments: '{"file_path":"/tmp/x.txt"}',
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text-delta', text: '文件内容是 hi' }
          yield { type: 'finish', reason: 'stop' }
        },
      } as never,
      toolsPort: {
        schemas: () => [{ name: 'read' }],
        execute: async () => ({ isError: false, content: [{ type: 'text', text: 'hi' }] }),
      },
      controller: { ingestEvent: () => {} },
      systemPrompt: () => 'test',
      selection: () => ({ provider: 'test', model: 'm' }),
      agentCtx: () => undefined,
      persona: () => undefined,
      approvalGate: async () => 'allow-once',
      permissionPreset: () => 'workspace-write',
    } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])

    await driver.runTurn('读一下 /tmp/x.txt')

    expect(requests.length).toBe(2)
    const followUp = requests[1] ?? []
    const toolMessages = followUp.filter((m) => m.role === 'tool')
    expect(toolMessages.length).toBeGreaterThanOrEqual(1)
    expect(toolMessages[0]?.toolCallId).toBe('call-1')
    expect(toolMessages[0]?.source?.kind).toBe('tool')
    expect(toolMessages[0]?.source?.callId).toBe('call-1')
    expect(JSON.stringify(followUp)).not.toContain('"type":"tool-result"')
    expect(driver.lastTurnFailure).toBeUndefined()
  })
})
