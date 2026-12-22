/**
 * native-llm — 原生 openai-completions LLM 端口（0.9.25 Phase B）。
 *
 * 直连 openai 兼容端点（glm-codingplan / volcengine-agent-plan / scnet 等），
 * 不经 host llm 服务（pi-ai）——pi-ai 版本演进对我们零影响。产出内部
 * LlmChunk 词汇（text-delta / reasoning-delta / tool-call / usage / finish），
 * 与平台端口形状一致，kiro-loop 无感切换（DSH_KIRO_LLM=platform 可回退）。
 *
 * 路由规则：provider 在 llm-pi-ai 配置里且 api=openai-completions → native；
 * 其余（如 deepseek-official）→ 回退平台端口（deepseek 有专用插件通道）。
 *
 * @module @damomoashidamomo/dsh-kiro/dsh-adapter/native-llm
 */

import type { LlmChunk, LlmPort, LlmRequest } from './ports'
import type { LegacyLlmPiAi } from '../utils/settings-legacy'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 单个 provider 的路由配置（llm-pi-ai 段形状）。 */
export interface NativeRouteConfig {
  readonly baseURL: string
  readonly api?: string
  readonly apiKeyEnv?: string
  readonly compat?: Record<string, unknown>
}

/** 解析后的运行配置。 */
export interface NativeRouteResolved {
  readonly baseURL: string
  readonly apiKey: string
}

/** 从 ~/.dsh/.credentials.yaml 的 refs 段解析凭据（平铺 key: value）。 */
export function readCredentialRefs(dshRoot = process.env.DSH_HOME ?? join(homedir(), '.dsh')): Record<string, string> {
  const file = join(dshRoot, '.credentials.yaml')
  if (!existsSyncSafe(file)) return {}
  try {
    const out: Record<string, string> = {}
    let inRefs = false
    for (const raw of readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trimEnd()
      if (line.trim() === '' || line.trim().startsWith('#')) continue
      const indent = line.length - line.trimStart().length
      if (indent === 0) inRefs = line.trim() === 'refs:'
      if (!inRefs || indent === 0) continue
      const kv = /^([A-Za-z0-9_]+):\s*(.*)$/u.exec(line.trim())
      if (kv !== null && kv[2] !== '') out[kv[1] ?? ''] = kv[2] ?? ''
    }
    return out
  } catch {
    return {}
  }
}

function existsSyncSafe(path: string): boolean {
  return existsSync(path)
}

/** 解析一个 provider 的运行配置；不可用时返回 undefined。 */
/**
 * B2（1.3.7）：内置已知 provider 回退路由——cordis 配置里没有该 provider
 * 时使用（key 从 credentials refs 解析）。配置条目优先于此表。
 */
const BUILTIN_PROVIDER_ROUTES: Record<string, { baseURL: string; apiKeyEnv: string; api: string }> = {
  'deepseek-official': { baseURL: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', api: 'openai-completions' },
}

export function resolveNativeRoute(
  provider: string,
  catalog: LegacyLlmPiAi | undefined,
  refs: Record<string, string> = readCredentialRefs(),
): NativeRouteResolved | undefined {
  const entry = catalog?.providers?.[provider] ?? BUILTIN_PROVIDER_ROUTES[provider]
  const cfg = (entry ?? {}) as { baseURL?: string; api?: string; apiKeyEnv?: string }
  if (cfg.api !== undefined && cfg.api !== 'openai-completions') return undefined
  if (typeof cfg.baseURL !== 'string' || cfg.baseURL === '') return undefined
  let apiKey = ''
  if (typeof cfg.apiKeyEnv === 'string' && cfg.apiKeyEnv !== '') {
    apiKey = process.env[cfg.apiKeyEnv] ?? refs[cfg.apiKeyEnv] ?? ''
  }
  if (apiKey === '') return undefined
  return { baseURL: cfg.baseURL.replace(/\/+$/u, ''), apiKey }
}

/** OpenAI chat 消息（wire 格式转换后）。 */
interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

/** 把 kiro-loop 的 wire 消息（user/assistant/tool + content 块）转成 openai chat 消息。 */
export function toOpenAiMessages(system: string, messages: readonly unknown[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = []
  if (system.trim() !== '') out.push({ role: 'system', content: system })
  for (const raw of messages) {
    const m = raw as {
      role?: string
      content?: readonly { type?: string; text?: string }[]
      tool_calls?: readonly { id?: unknown; name?: unknown; arguments?: unknown }[]
      toolCallId?: string
      isError?: boolean
    }
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'tool' ? 'tool' : 'user'
    const texts: string[] = []
    const toolCalls: NonNullable<OpenAiMessage['tool_calls']> = []
    for (const block of m.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
      else if (block?.type === 'tool-call' && typeof block === 'object') {
        const call = block as unknown as { id?: unknown; name?: unknown; arguments?: unknown }
        if (typeof call.id === 'string' && typeof call.name === 'string') {
          toolCalls.push({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : '{}' },
          })
        }
      }
    }
    if (role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: typeof m.toolCallId === 'string' ? m.toolCallId : '',
        content: texts.join('\n'),
      })
      continue
    }
    const msg: OpenAiMessage = { role, content: texts.join('\n') }
    if (role === 'assistant' && toolCalls.length > 0) msg.tool_calls = toolCalls
    // 1.4.7：'(空)' 占位会被模型复读并显示到转录——assistant 带 tool_calls
    // 时按 OpenAI 规范允许空 content（保持 ''）；无 tool_calls 的空文本用
    // 中性 '…'（模型不易复读，复读也无害）
    if (msg.content === '') msg.content = '…'
    out.push(msg)
  }
  return out
}

/** 请求 tools（schema 列表）→ openai tools 数组。 */
export function toOpenAiTools(tools: readonly { name: string }[] | undefined): unknown[] | undefined {
  if (tools === undefined || tools.length === 0) return undefined
  return tools.map((tool) => {
    const full = tool as { name: string; description?: string; parameters?: unknown }
    return {
      type: 'function',
      function: {
        name: full.name,
        ...(full.description !== undefined ? { description: full.description } : {}),
        ...(full.parameters !== undefined ? { parameters: full.parameters } : {}),
      },
    }
  })
}

/** 累积中的流式 tool_call。 */
interface PendingToolCall {
  id: string
  name: string
  arguments: string
}

export type Fetcher = typeof fetch

export interface NativeLlmOptions {
  /** llm-pi-ai 目录（settings-legacy 解析结果），惰性读取。 */
  readonly catalog: () => LegacyLlmPiAi | undefined
  /** 测试注入用 fetch；缺省 global fetch。 */
  readonly fetcher?: Fetcher
  /** 凭据 refs 覆盖（测试注入用）。 */
  readonly credentialRefs?: Record<string, string>
}

/**
 * 原生 openai-completions 端口。handles(provider) 判定可路由性（provider
 * 在 llm-pi-ai 配置中且 key 可解析）；不可路由的 provider 由上层回落平台端口。
 */
export function createNativeLlmPort(options: NativeLlmOptions): LlmPort & { handles(provider: string): boolean } {
  const fetcher: Fetcher = options.fetcher ?? fetch
  const resolve = (provider: string): NativeRouteResolved | undefined =>
    resolveNativeRoute(provider, options.catalog(), options.credentialRefs ?? readCredentialRefs())
  return {
    handles(provider: string): boolean {
      return resolve(provider) !== undefined
    },
    async *stream(request: LlmRequest): AsyncGenerator<LlmChunk> {
      const route = resolve(request.provider)
      if (route === undefined) {
        yield { type: 'finish', reason: 'error', failureMessage: `native: provider ${request.provider} 不可路由（配置或 key 缺失）` }
        return
      }
      const messages = toOpenAiMessages(request.system, request.messages)
      // 1.4.5：reasoning_effort 兼容——仅在模型声明了 reasoningEfforts（或
      // compat.supportsReasoningEffort）时发送；ark-code-latest 等未声明模型
      // 收到该字段会被 volcengine 拒绝（用户实测回合失败）。
      const entry = options.catalog()?.providers?.[request.provider]
      const modelEntry = entry?.models?.find((m) => m.id === request.model)
      const compat = entry as unknown as { compat?: { supportsReasoningEffort?: boolean } } | undefined
      const reasoningSupported = modelEntry?.reasoningEfforts !== undefined
        || compat?.compat?.supportsReasoningEffort === true
      const body: Record<string, unknown> = {
        model: request.model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        ...(toOpenAiTools(request.tools) !== undefined ? { tools: toOpenAiTools(request.tools) } : {}),
        ...(request.reasoningEffort !== undefined && reasoningSupported ? { reasoning_effort: request.reasoningEffort } : {}),
      }
      let response: Response
      try {
        response = await fetcher(`${route.baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${route.apiKey}`,
          },
          body: JSON.stringify(body),
          ...(request.signal !== undefined ? { signal: request.signal } : {}),
        })
      } catch (error) {
        throw new Error(`native llm: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`native llm: HTTP ${response.status} ${text.slice(0, 200)}`)
      }
      if (response.body === undefined || response.body === null) {
        throw new Error('native llm: 响应无 body')
      }
      const decoder = new TextDecoder()
      let buffer = ''
      const pending = new Map<number, PendingToolCall>()
      let finishReason: string | undefined
      let sawUsage = false
      type Chunk = { done: boolean; value: LlmChunk }
      const reader = (response.body as unknown as { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; releaseLock(): void } }).getReader()
      const emitToolCalls = function* (): Generator<LlmChunk> {
        for (const call of pending.values()) {
          yield { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments === '' ? '{}' : call.arguments }
        }
      }
      let doneStreaming = false
      while (!doneStreaming) {
        const read = await reader.read()
        if (read.done) break
        buffer += decoder.decode(read.value, { stream: true })
        let nl: number
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/u, '')
          buffer = buffer.slice(nl + 1)
          if (!line.startsWith('data:')) continue
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            doneStreaming = true
            break
          }
          let parsed: {
            choices?: Array<{ delta?: { content?: string; reasoning_content?: string; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> }; finish_reason?: string | null }>
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null
          } | undefined
          try {
            parsed = JSON.parse(payload)
          } catch {
            continue
          }
          if (parsed?.usage !== undefined && parsed.usage !== null) {
            sawUsage = true
            yield { type: 'usage', inputTokens: parsed.usage.prompt_tokens ?? 0, outputTokens: parsed.usage.completion_tokens ?? 0, totalTokens: parsed.usage.total_tokens ?? 0 }
          }
          const choice = parsed?.choices?.[0]
          const delta = choice?.delta
          if (delta !== undefined) {
            if (typeof delta.content === 'string' && delta.content !== '') yield { type: 'text-delta', text: delta.content }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') yield { type: 'reasoning-delta', text: delta.reasoning_content }
            for (const call of delta.tool_calls ?? []) {
              const index = call.index ?? 0
              const current = pending.get(index) ?? { id: call.id ?? `call-${index}`, name: '', arguments: '' }
              if (typeof call.id === 'string' && call.id !== '') current.id = call.id
              if (typeof call.function?.name === 'string' && call.function.name !== '') current.name = call.function.name
              if (typeof call.function?.arguments === 'string') current.arguments += call.function.arguments
              pending.set(index, current)
            }
          }
          if (typeof choice?.finish_reason === 'string' && choice.finish_reason !== '') {
            finishReason = choice.finish_reason
          }
        }
      }
      if (pending.size > 0) yield* emitToolCalls()
      if (finishReason === 'tool_calls' || pending.size > 0) {
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        if (!sawUsage) yield { type: 'usage', inputTokens: 0, outputTokens: 0, totalTokens: 0 }
        yield { type: 'finish', reason: 'stop' }
      }
    },
  }
}

/** 路由复合端口：native 可路由的 provider 走原生，其余回落平台端口。 */
export function createRoutedLlmPort(native: LlmPort & { handles(provider: string): boolean }, fallback: LlmPort): LlmPort {
  return {
    stream(request: LlmRequest): AsyncIterable<LlmChunk> {
      const useNative = process.env.DSH_KIRO_LLM !== 'platform' && native.handles(request.provider)
      return useNative ? native.stream(request) : fallback.stream(request)
    },
  }
}
