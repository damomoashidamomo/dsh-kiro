/**
 * kiro-session-title — the two-stage session titling (0.9.18).
 *
 * Stage 1 (sync, at first submission): derive a title from the submission
 * text. Oversized pastes spill to a file and the draft becomes
 * `[粘贴 NKB → @.dsh-kiro/paste/paste-x.txt] …` — titling from THAT string
 * produced rows like "[粘贴 8KB → @.dsh-kiro/paste/pas", which is how the
 * user's difyaas deployment session became unfindable. A paste-backed
 * submission now titles from the SPILL FILE's first meaningful lines.
 *
 * Stage 2 (async, after the first turn completes): the model writes a
 * one-line summary title that REPLACES stage 1 in the log (the /chat list
 * reader takes the LAST session/title event).
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/session-title
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** `[粘贴 8KB → @.dsh-kiro/paste/paste-x.txt] ` — spilled-paste prefix. */
export const PASTE_NOTE_RE = /^\[粘贴 \d+KB → @([^\]]+)\] ?/u

/** Hard cap for any stored title (matches the old 30-char clip). */
export const TITLE_MAX = 30

/** Clip to the title cap, collapsing whitespace runs (CJK-safe by code point). */
export function clipForTitle(text: string, max = TITLE_MAX): string {
  const collapsed = text.replace(/\s+/gu, ' ').trim()
  const chars = [...collapsed]
  return chars.length <= max ? collapsed : `${chars.slice(0, max).join('')}…`
}

/**
 * Stage 1: derive the initial title from the FIRST real submission.
 * Returns undefined for slash commands (no title from commands).
 *
 * `resolveSpill` reads a spilled paste's content (workspace-relative path);
 * injectable so tests don't touch the filesystem.
 */
export function deriveTitleFromSubmission(
  text: string,
  resolveSpill: (mention: string) => string | undefined = (mention) => {
    try {
      return readFileSync(join(process.cwd(), mention), 'utf8')
    } catch {
      return undefined
    }
  },
): string | undefined {
  if (text.startsWith('/')) return undefined
  const pasteMatch = PASTE_NOTE_RE.exec(text)
  if (pasteMatch !== null) {
    const content = resolveSpill(pasteMatch[1] ?? '')
    const firstLine = content !== undefined
      ? (content.split('\n').find((line) => line.trim() !== '') ?? '').trim()
      : ''
    if (firstLine !== '') return clipForTitle(firstLine)
    const typed = text.slice(pasteMatch[0].length).trim()
    if (typed !== '') return clipForTitle(`粘贴：${typed}`)
    return '粘贴内容会话'
  }
  const clipped = clipForTitle(text)
  return clipped === '' ? undefined : clipped
}

/** Build the summarization request: a strict naming instruction + both sides. */
export function buildTitleMessages(firstUser: string, firstReply: string): readonly {
  role: 'user'
  text: string
}[] {
  const clip = (text: string, max: number): string => {
    const chars = [...text.replace(/\s+/gu, ' ').trim()]
    return chars.length <= max ? chars.join('') : `${chars.slice(0, max).join('')}…`
  }
  return [
    {
      role: 'user',
      text: [
        '根据下面的对话开头，给这个会话起一个中文标题。',
        '要求：不超过16个字；只输出标题本身；不要引号、句号或任何前后缀。',
        `用户请求：${clip(firstUser, 160)}`,
        `模型回复：${clip(firstReply, 240)}`,
      ].join('\n'),
    },
  ]
}

/** Post-process model output into a storable title. */
export function cleanTitleOutput(raw: string): string | undefined {
  // 引号/句尾标点可能交错出现（如 「标题」。）——循环剥到稳定
  let stripped = raw.trim()
  for (;;) {
    const before = stripped
    stripped = stripped
      .replace(/^["'「『《【（(]+/u, '')
      .replace(/["'」』》】）)]+$/u, '')
      .replace(/[。.!！?？\s]+$/u, '')
      .trim()
    if (stripped === before) break
  }
  if (stripped === '') return undefined
  const clipped = clipForTitle(stripped)
  return clipped === '' ? undefined : clipped
}

export interface TitleLlmPort {
  stream(request: {
    system: string
    messages: readonly { role?: unknown; text?: unknown }[]
  }): AsyncIterable<LlmChunkLike>
}

export interface LlmChunkLike {
  type: string
  text?: string
  finish?: string
}

/**
 * Stage 2: one-shot title summarization. Never throws — a provider hiccup
 * must not break the turn-end hook (the stage-1 title stays on the row).
 */
export async function summarizeTitleViaLlm(
  llm: TitleLlmPort,
  firstUser: string,
  firstReply: string,
  timeoutMs = 30_000,
): Promise<string | undefined> {
  try {
    const request = {
      system: '你是会话命名器：只输出标题本身。',
      messages: buildTitleMessages(firstUser, firstReply),
    }
    const result = await Promise.race([
      (async (): Promise<string | undefined> => {
        let text = ''
        for await (const chunk of llm.stream(request)) {
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
          else if (chunk.type === 'finish' && chunk.finish === 'error') return undefined
        }
        return cleanTitleOutput(text)
      })(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ])
    return result
  } catch {
    return undefined
  }
}
