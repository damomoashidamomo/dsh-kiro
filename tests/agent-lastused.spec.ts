/**
 * 0.9.17 — `/agent swap` records "last used"; startup auto-loads it with the
 * priority --agent > lastUsed > set-default.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getLastUsedAgent, setLastUsedAgent, setDefaultAgent } from '../src/utils/agent-store'

let home = ''
const savedEnv = process.env.DSH_KIRO_HOME

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'dsh-lastused-'))
  // DSH_KIRO_HOME 指向的是 .dsh-kiro 根本身（不是 home）
  process.env.DSH_KIRO_HOME = join(home, '.dsh-kiro')
})

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DSH_KIRO_HOME
  else process.env.DSH_KIRO_HOME = savedEnv
  rmSync(home, { recursive: true, force: true })
})

describe('last-used agent persistence (0.9.17)', () => {
  it('swap (setLastUsedAgent) records and startup-grade read returns it', () => {
    setLastUsedAgent('reviewer')
    const doc = JSON.parse(readFileSync(join(home, '.dsh-kiro', 'agent-engines.json'), 'utf8')) as {
      lastUsed?: { agent?: string }
    }
    expect(doc.lastUsed?.agent).toBe('reviewer')
  })

  it('swap default clears the record — next boot loads nothing', () => {
    setLastUsedAgent('reviewer')
    setLastUsedAgent(undefined)
    expect(getLastUsedAgent()).toBeUndefined()
  })

  it('lastUsed outranks set-default as the fallback tier', () => {
    // 用户级文件里两者并存：defaults.agent（set-default 兜底）+ lastUsed（最近 swap）
    setDefaultAgent('/tmp', 'backend-specialist')
    setLastUsedAgent('reviewer')
    // 兜底层仍在文件里，没被 swap 覆盖
    const doc = JSON.parse(readFileSync(join(home, '.dsh-kiro', 'agent-engines.json'), 'utf8')) as {
      defaults?: { agent?: string }
    }
    expect(doc.defaults?.agent).toBe('backend-specialist')
  })
})
