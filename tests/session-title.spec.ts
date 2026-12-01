/**
 * 0.9.18 — two-stage session titling.
 *
 * User report: the difyaas K8s deployment session was unfindable in /chat —
 * its title was "[粘贴 8KB → @.dsh-kiro/paste/pas…", derived from a spilled
 * paste instead of the work actually discussed.
 */

import { describe, it, expect } from 'vitest'
import {
  PASTE_NOTE_RE,
  buildTitleMessages,
  cleanTitleOutput,
  clipForTitle,
  deriveTitleFromSubmission,
  summarizeTitleViaLlm,
} from '../src/runtime/session-title'

describe('stage 1: deriveTitleFromSubmission', () => {
  it('normal submissions clip to 30 chars', () => {
    expect(deriveTitleFromSubmission('帮我规划下中午吃什么')).toBe('帮我规划下中午吃什么')
    const long = '帮我部署 difyaas 到 k8s 集群并完成生产化改造清单核对等等等等等等等等等等'
    expect(deriveTitleFromSubmission(long)).toHaveLength(31) // 30 + ellipsis
    expect(deriveTitleFromSubmission(long).endsWith('…')).toBe(true)
  })

  it('slash commands never produce a title', () => {
    expect(deriveTitleFromSubmission('/chat list')).toBeUndefined()
  })

  it('a spilled paste titles from the SPILL FILE content, not the mention', () => {
    const submission = '[粘贴 8KB → @.dsh-kiro/paste/paste-20261123.txt] 帮我核对这份清单'
    const resolveSpill = (mention: string): string | undefined =>
      mention === '.dsh-kiro/paste/paste-20261123.txt'
        ? '\n\n# difyaas 生产化部署基线 v0.23\n\n## 1. 升级路径\n…'
        : undefined
    expect(deriveTitleFromSubmission(submission, resolveSpill)).toBe('# difyaas 生产化部署基线 v0.23')
  })

  it('unreadable spill falls back to the typed-after text', () => {
    const submission = '[粘贴 8KB → @.dsh-kiro/paste/paste-x.txt] 帮我核对这份清单'
    expect(deriveTitleFromSubmission(submission, () => undefined)).toBe('粘贴：帮我核对这份清单')
  })

  it('unreadable spill with nothing typed gets a placeholder, never the paste path', () => {
    const submission = '[粘贴 8KB → @.dsh-kiro/paste/paste-x.txt]'
    const title = deriveTitleFromSubmission(submission, () => undefined)
    expect(title).toBe('粘贴内容会话')
    expect(title).not.toContain('.dsh-kiro')
  })

  it('the paste-note regex tolerates the no-space variant', () => {
    expect(PASTE_NOTE_RE.exec('[粘贴 8KB → @.dsh-kiro/paste/p.txt]后续')?.[1]).toBe('.dsh-kiro/paste/p.txt')
  })
})

describe('stage 2: AI summary title', () => {
  it('builds a strict naming request from both sides', () => {
    const messages = buildTitleMessages('部署 difyaas', '升级路径是 3.13.0 → 3.13.1 → 3.13.4')
    expect(messages.length).toBe(1)
    expect(messages[0]?.text).toContain('不超过16个字')
    expect(messages[0]?.text).toContain('用户请求：部署 difyaas')
    expect(messages[0]?.text).toContain('模型回复：升级路径是 3.13.0 → 3.13.1 → 3.13.4')
  })

  it('clips oversized sides in the request', () => {
    const messages = buildTitleMessages('长'.repeat(300), '答'.repeat(400))
    expect(messages[0]?.text.length).toBeLessThan(500)
    expect(messages[0]?.text).toContain('…')
  })

  it('cleanTitleOutput strips quotes/periods and clips', () => {
    expect(cleanTitleOutput('「K8s 部署清单」。')).toBe('K8s 部署清单')
    expect(cleanTitleOutput('" difyaas 上线 "', undefined)).toBe('difyaas 上线')
    expect(cleanTitleOutput('   ')).toBeUndefined()
    expect(cleanTitleOutput('长'.repeat(40))?.length).toBe(31)
  })

  it('summarizes via the llm port and cleans the output', async () => {
    const llm = {
      async *stream() {
        yield { type: 'text-delta', text: '「' }
        yield { type: 'text-delta', text: 'difyaas 生产化部署」.' }
        yield { type: 'finish', finish: 'stop' }
      },
    }
    expect(await summarizeTitleViaLlm(llm, '部署 difyaas', '先升级再迁移')).toBe('difyaas 生产化部署')
  })

  it('a provider error/empty reply yields undefined, never throws', async () => {
    const failing = {
      async *stream() {
        yield { type: 'finish', finish: 'error' }
      },
    }
    expect(await summarizeTitleViaLlm(failing, 'a', 'b')).toBeUndefined()
    const throwing = {
      async *stream(): AsyncGenerator<{ type: string }> {
        throw new Error('gateway 429')
      },
    }
    expect(await summarizeTitleViaLlm(throwing, 'a', 'b')).toBeUndefined()
    const silent = {
      async *stream() {
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      },
    }
    expect(await summarizeTitleViaLlm(silent, 'a', 'b')).toBeUndefined()
  })

  it('a hung stream resolves undefined at the timeout instead of blocking forever', async () => {
    const hung = {
      async *stream(): AsyncGenerator<{ type: string }> {
        await new Promise(() => {})
        yield { type: 'text-delta', text: 'never' }
      },
    }
    expect(await summarizeTitleViaLlm(hung, 'a', 'b', 50)).toBeUndefined()
  })

  it('clipForTitle collapses whitespace and is CJK-safe', () => {
    expect(clipForTitle('a\n\n  b\tc')).toBe('a b c')
    expect(clipForTitle('长'.repeat(35)).length).toBe(31)
  })
})
