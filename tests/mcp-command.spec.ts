import { describe, it, expect, afterEach } from 'vitest'
import { groupMcpTools, mcpCommand } from '../src/commands/mcp'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KiroLoopDriver } from '../src/runtime/kiro-loop'

const cleanups: string[] = []
afterEach(() => {
  for (const dir of cleanups.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
})

const SCHEMAS = [
  { name: 'mcp__stencil__search_assets' },
  { name: 'mcp__stencil__render_diagram' },
  { name: 'mcp__github__create_issue' },
  { name: 'read' },
  { name: 'ask_user' },
]

describe('groupMcpTools（分组）', () => {
  it('按服务器分组且排序；非 mcp 工具忽略', () => {
    const groups = groupMcpTools(SCHEMAS, [])
    expect(groups.map((g) => g.server)).toEqual(['github', 'stencil'])
    expect(groups[1]?.tools).toEqual(['render_diagram', 'search_assets'])
  })
  it('禁用集合标记 disabled', () => {
    const groups = groupMcpTools(SCHEMAS, ['github'])
    expect(groups[0]?.disabled).toBe(true)
    expect(groups[1]?.disabled).toBe(false)
  })
})

describe('/mcp 命令（handler 经 kiro-loop 工具注册表）', () => {
  it('list：分组展示 + 状态 + 用法提示', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-mcp-'))
    cleanups.push(ws)
    const llm = { stream: () => (async function* () { yield { type: 'finish', reason: 'stop' } })() }
    const driver = new KiroLoopDriver({
      ctx: { tools: { schemas: () => SCHEMAS } },
      llmPort: llm,
      toolsPort: { schemas: () => SCHEMAS, execute: async () => ({ isError: false, content: [] }) },
      controller: { ingestEvent: () => {} },
      systemPrompt: () => 's',
      selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
      agent: () => undefined,
      agentCtx: () => ({ tools: { schemas: () => SCHEMAS } }),
      approvalGate: async () => 'allowed-once',
      permissionPreset: () => 'workspace-write',
      questionUi: undefined,
      workspaceRootOverride: ws,
    } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
    void driver
    // handler 直测：走 depsOf(agent) 的 ctx.tools.schemas
    const { mcpCommand } = await import('../src/commands/mcp')
    const fakeAgent = { ctx: { get: () => undefined, tools: { schemas: () => SCHEMAS } } }
    const result = await mcpCommand.handler({ agent: fakeAgent, rawInput: '' } as never)
    const text = JSON.stringify(result)
    expect(text).toContain('stencil')
    expect(text).toContain('github')
    expect(text).toContain('2 个工具')
  })

  it('enable/disable：写 tools.json disabledServers', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-mcp2-'))
    cleanups.push(ws)
    mkdirSync(join(ws, '.dsh-kiro'), { recursive: true })
    writeFileSync(join(ws, '.dsh-kiro', 'tools.json'), JSON.stringify({}), 'utf8')
    // /mcp disable github（cwd=ws → tools.json 在 ws）
    const origCwd = process.cwd()
    process.chdir(ws)
    try {
      const { mcpCommand } = await import('../src/commands/mcp')
      const llm = { stream: () => (async function* () { yield { type: 'finish', reason: 'stop' } })() }
      const driver = new KiroLoopDriver({
        ctx: { tools: { schemas: () => SCHEMAS } },
        llmPort: llm,
        toolsPort: { schemas: () => SCHEMAS, execute: async () => ({ isError: false, content: [] }) },
        controller: { ingestEvent: () => {} },
        systemPrompt: () => 's',
        selection: () => ({ provider: 'glm-codingplan', model: 'glm-5.3' }),
        agent: () => undefined,
        agentCtx: () => undefined,
        approvalGate: async () => 'allowed-once',
        permissionPreset: () => 'workspace-write',
        questionUi: undefined,
        workspaceRootOverride: ws,
      } as unknown as ConstructorParameters<typeof KiroLoopDriver>[0])
      // streamOnce 组装即读 disabledServers——直接断言组装行为（经 runTurn 的首次请求）
      const requests: Array<{ tools?: readonly { name?: string }[] }> = []
      ;(driver as unknown as { delegateSub: () => Promise<never> }).delegateSub = async () => ({ report: '', meta: { turns: 0, events: 0, agent: '', model: '' } })
      void driver
      // 简化：验证 handler 输出 + tools.json 内容
      process.chdir(ws)
      const result = await mcpCommand.handler({ agent: { ctx: { get: () => undefined, tools: { schemas: () => SCHEMAS } } }, rawInput: 'disable github' } as never)
      const saved = JSON.parse(require('node:fs').readFileSync(join(ws, '.dsh-kiro', 'tools.json'), 'utf8'))
      expect(saved.disabledServers).toEqual(['github'])
      expect(JSON.stringify(result)).toContain('github')
      void requests
    } finally {
      process.chdir(origCwd)
    }
  })
})
