/**
 * 0.9.25 Phase B — 原生 openai-completions LLM 端口。
 *
 * SSE 流解析 → 内部 LlmChunk 词汇；wire 消息 → openai chat 格式；
 * 路由（glm/ark/scnet 走 native，deepseek-official 走平台回退）；
 * 凭据解析（env / credentials.yaml refs）。
 */

import { describe, it, expect } from 'vitest'
import {
  createNativeLlmPort,
  createRoutedLlmPort,
  resolveNativeRoute,
  toOpenAiMessages,
  toOpenAiTools,
} from '../src/dsh-adapter/native-llm'
import type { LegacyLlmPiAi } from '../src/utils/settings-legacy'

const CATALOG: LegacyLlmPiAi = {
  providers: {
    'glm-codingplan': {
      displayName: 'GLM',
      baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
      api: 'openai-completions',
      apiKeyEnv: 'GLM_CODINGPLAN_API_KEY',
      models: [{ id: 'glm-5.3-flash', reasoningEfforts: ['low', 'high', 'max'] }],
    },
  } as unknown as LegacyLlmPiAi['providers'],
} as unknown as LegacyLlmPiAi

function sseBody(chunks: string[]): ReturnType<typeof Object.getPrototypeOf> extends never ? never : {
  body: ReadableStream<Uint8Array>
  ok: true
  status: number
} {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return { body: stream, ok: true, status: 200 } as never
}

function sseFetcher(events: string[]): typeof fetch {
  return (async () => sseBody(events)) as unknown as typeof fetch
}

async function collect(port: { stream(r: never): AsyncIterable<{ type: string; text?: string; reason?: string }> }, request: Parameters<typeof port.stream>[0]) {
  const out: Array<{ type: string; text?: string; reason?: string }> = []
  for await (const chunk of port.stream(request)) out.push(chunk as { type: string })
  return out
}

describe('native llm port (Phase B)', () => {
  it('wire 消息 → openai chat 格式（system/user/assistant+tool_calls/tool）', () => {
    const messages = [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '读文件' }] },
      {
        role: 'assistant',
        source: { kind: 'assistant' },
        content: [
          { type: 'text', text: '好的' },
          { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"/tmp/x"}' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
        content: [{ type: 'text', text: '文件内容' }],
      },
    ]
    const openai = toOpenAiMessages('系统提示', messages)
    expect(openai[0]).toEqual({ role: 'system', content: '系统提示' })
    expect(openai[1]).toEqual({ role: 'user', content: '读文件' })
    expect(openai[2]?.role).toBe('assistant')
    expect(openai[2]?.tool_calls?.[0]?.function?.name).toBe('read')
    expect(openai[3]).toEqual({ role: 'tool', tool_call_id: 'call-1', content: '文件内容' })
  })

  it('tools schema → openai tools 数组', () => {
    const tools = toOpenAiTools([{ name: 'read', description: '读', parameters: { type: 'object' } }])
    expect(tools?.[0]).toEqual({
      type: 'function',
      function: { name: 'read', description: '读', parameters: { type: 'object' } },
    })
  })

  it('SSE 流解析：文本/推理增量、usage、finish', async () => {

    const port = createNativeLlmPort({
      catalog: () => CATALOG,
      fetcher: sseFetcher([
        'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
        'data: [DONE]\n\n',
      ]),
    })
    const chunks = await collect(port, { provider: 'glm-codingplan', model: 'glm-5.3-flash', system: 's', messages: [] } as never)
    expect(chunks.map((c) => c.type)).toEqual(['reasoning-delta', 'text-delta', 'usage', 'finish'])
    expect(chunks.find((c) => c.type === 'text-delta')?.text).toBe('答案')
    expect(chunks.find((c) => c.type === 'finish')?.reason).toBe('stop')
  })

  it('流式 tool_call 累积 → 完整 tool-call chunk + finish tool-calls', async () => {
    const port = createNativeLlmPort({
      catalog: () => CATALOG,
      fetcher: sseFetcher([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-9","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"x\\"}"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    })
    const chunks = await collect(port, { provider: 'glm-codingplan', model: 'glm-5.3-flash', system: 's', messages: [] } as never)
    const call = chunks.find((c) => c.type === 'tool-call') as { id: string; name: string; arguments: string } | undefined
    expect(call?.id).toBe('call-9')
    expect(call?.name).toBe('read')
    expect(call?.arguments).toBe('{"path":"x"}')
    expect(chunks.find((c) => c.type === 'finish')?.reason).toBe('tool-calls')
  })

  it('HTTP 非 2xx → 抛错（驱动器分类接管）', async () => {
    const fetcher = (async () => ({ ok: false, status: 401, text: async () => 'unauthorized' })) as unknown as typeof fetch
    const port = createNativeLlmPort({ catalog: () => CATALOG, fetcher })
    await expect(
      collect(port, { provider: 'glm-codingplan', model: 'm', system: 's', messages: [] } as never),
    ).rejects.toThrow('HTTP 401')
  })

  it('handles(): 配置内的 provider 为 true；内置路由表（deepseek-official）也为 true', () => {
    const port = createNativeLlmPort({ catalog: () => CATALOG, fetcher: sseFetcher([]) })
    expect(port.handles('glm-codingplan')).toBe(true)
    expect(port.handles('deepseek-official')).toBe(true) // B2：内置回退路由
    expect(port.handles('unknown-provider-xyz')).toBe(false)
  })

  it('resolveNativeRoute：env key 优先，credentials refs 兜底；key 缺失 → undefined', () => {
    process.env.GLM_CODINGPLAN_API_KEY = 'env-key'
    const r1 = resolveNativeRoute('glm-codingplan', CATALOG)
    expect(r1?.apiKey).toBe('env-key')
    delete process.env.GLM_CODINGPLAN_API_KEY
    const r2 = resolveNativeRoute('glm-codingplan', CATALOG, { GLM_CODINGPLAN_API_KEY: 'ref-key' })
    expect(r2?.apiKey).toBe('ref-key')
    expect(resolveNativeRoute('glm-codingplan', CATALOG, {})).toBeUndefined()
  })
})

describe('routed port (native 优先，platform 回退)', () => {
  it('native 可路由的 provider 走 native；其余走平台回退', async () => {
    const nativeCalls: string[] = []
    const fallbackCalls: string[] = []
    const native = createNativeLlmPort({
      catalog: () => CATALOG,
      fetcher: sseFetcher(['data: {"choices":[{"delta":{"content":"native"}}]}\n\n', 'data: [DONE]\n\n']),
    })
    const fallback: { stream(r: never): AsyncIterable<{ type: string }> } = {
      stream: async function* (request: { provider?: string }) {
        fallbackCalls.push(request.provider ?? '')
        yield { type: 'text-delta', text: 'platform' }
      },
    } as never
    const routed = createRoutedLlmPort(native, fallback)
    const out1 = await collect(routed as never, { provider: 'glm-codingplan', model: 'm', system: 's', messages: [] } as never)
    expect(out1.some((c) => c.text === 'native')).toBe(true)
    // B2：deepseek-official 现在走内置路由表 → native（不再是平台回退）
    const out2 = await collect(routed as never, { provider: 'deepseek-official', model: 'deepseek-chat', system: 's', messages: [] } as never)
    expect(out2.some((c) => c.text === 'native')).toBe(true)
    const out3 = await collect(routed as never, { provider: 'totally-unknown', model: 'm', system: 's', messages: [] } as never)
    expect(out3.some((c) => c.text === 'platform')).toBe(true)
  })
})

describe('B2：内置 provider 回退路由（deepseek-official）', () => {
  it('配置无该 provider 时走内置路由表，key 从 refs 解析', async () => {
    const { resolveNativeRoute } = await import('../src/dsh-adapter/native-llm')
    const refs = { DEEPSEEK_API_KEY: 'sk-test-123' }
    const route = resolveNativeRoute('deepseek-official', undefined, refs)
    expect(route).toBeDefined()
    expect(route?.baseURL).toBe('https://api.deepseek.com')
    expect(route?.apiKey).toBe('sk-test-123')
  })

  it('配置条目优先于内置路由表', async () => {
    const { resolveNativeRoute } = await import('../src/dsh-adapter/native-llm')
    const catalog = { providers: { 'deepseek-official': { baseURL: 'https://custom.example.com', apiKeyEnv: 'DEEPSEEK_API_KEY', api: 'openai-completions' } } }
    const route = resolveNativeRoute('deepseek-official', catalog as never, { DEEPSEEK_API_KEY: 'sk-x' })
    expect(route?.baseURL).toBe('https://custom.example.com')
  })
})

describe('1.4.5：reasoning_effort 兼容（未声明模型不发该字段）', () => {
  it('model 未声明 reasoningEfforts → 不发送 reasoning_effort', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetcher = (async (url: string, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>)
      async function* gen() {
        yield 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
        yield 'data: [DONE]\n\n'
      }
      return new Response(
        (function () { return gen() })() as unknown as ReadableStream,
        { status: 200 },
      ) as unknown as globalThis.Response
    }) as never
    // volcengine：ark-code-latest 未声明 reasoningEfforts
    const catalog = {
      providers: {
        'volcengine-agent-plan': {
          baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
          apiKeyEnv: 'VOLCENGINE_AGENT_PLAN_API_KEY',
          api: 'openai-completions',
          models: [{ id: 'ark-code-latest' }],
        },
      },
    }
    const port = createNativeLlmPort({ catalog: () => catalog as never, fetcher, credentialRefs: { VOLCENGINE_AGENT_PLAN_API_KEY: 'k' } })
    const chunks: Array<{ type: string }> = []
    for await (const c of port.stream({ provider: 'volcengine-agent-plan', model: 'ark-code-latest', system: 's', messages: [], reasoningEffort: 'high' } as never)) {
      chunks.push(c as { type: string })
    }
    expect(bodies[0]?.reasoning_effort).toBeUndefined()
    expect(chunks.some((c) => c.type === 'text-delta')).toBe(true)
  })

  it('model 声明了 reasoningEfforts → 正常发送 reasoning_effort', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const fetcher = (async (url: string, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}') as Record<string, unknown>)
      async function* gen() {
        yield 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
        yield 'data: [DONE]\n\n'
      }
      return new Response(
        (function () { return gen() })() as unknown as ReadableStream,
        { status: 200 },
      ) as unknown as globalThis.Response
    }) as never
    const catalog = {
      providers: {
        'glm-codingplan': {
          baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
          apiKeyEnv: 'GLM_CODINGPLAN_API_KEY',
          api: 'openai-completions',
          models: [{ id: 'glm-5.3', reasoningEfforts: ['low', 'high', 'max'] }],
        },
      },
    }
    const port = createNativeLlmPort({ catalog: () => catalog as never, fetcher, credentialRefs: { GLM_CODINGPLAN_API_KEY: 'k' } })
    for await (const c of port.stream({ provider: 'glm-codingplan', model: 'glm-5.3', system: 's', messages: [], reasoningEffort: 'high' } as never)) {
      void c
    }
    expect(bodies[0]?.reasoning_effort).toBe('high')
  })
})
