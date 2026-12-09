/**
 * C3.4/C3.5 — 工具面契约：自有优先组装 + 引擎映射完备性。
 *
 * 宿主注册表（base）改核心工具名/形状/增删，都不得影响我们模型可见的
 * 核心工具面（自有 CORE_TOOL_SCHEMAS 定义）；宿主第三方工具（MCP 等）
 * 照常透传；宿主 subagent/workflow 系被排除（管控通道唯一）。
 */

import { describe, it, expect } from 'vitest'
import { assembleToolFace, CORE_TOOL_SCHEMAS, CORE_TOOL_NAMES } from '../src/runtime/kiro-loop'
import { toEngineCall } from '../src/engine/bridge'

const namesOf = (face: ReadonlyArray<{ name: string }>): string[] => face.map((t) => t.name)

describe('C3.4 工具面契约（自有优先组装）', () => {
  it('宿主核心工具改名/移除 → 自有核心 schema 稳定在工具面', () => {
    // 模拟宿主"大改"：read 改名 file_read、bash 移除、edit 形状变化、加 MCP 工具
    const face = assembleToolFace([{ name: 'file_read' }, { name: 'edit_v2' }, { name: 'mcp_weather' }], false)
    const names = namesOf(face)
    for (const core of CORE_TOOL_SCHEMAS) {
      expect(names).toContain(core.name)
      const ours = face.find((t) => t.name === core.name)
      expect(ours?.description).toBe(core.description) // 自有描述（非宿主形状）
    }
    expect(names).toContain('file_read') // 非接管名 → 第三方透传 ✓
    expect(names).toContain('mcp_weather') // 第三方透传 ✓
    // 排除名单生效
    expect(names).not.toContain('workflow')
    expect(names).not.toContain('list_subagent_models')
    expect(names).not.toContain('subagent_spawn')
  })

  it('子 agent 工具面：无 delegate（S1 单层）', () => {
    const names = namesOf(assembleToolFace([{ name: 'read' }, { name: 'delegate' }], true))
    expect(names).not.toContain('delegate')
    expect(names).toContain('read')
  })

  it('主循环工具面：delegate 在（唯一委派通道）', () => {
    const names = namesOf(assembleToolFace([{ name: 'read' }], false))
    expect(names).toContain('delegate')
  })

  it('宿主注册表的 ask_user/web/skill 同名项被自有定义替换（不再重复）', () => {
    const face = assembleToolFace([{ name: 'ask_user' }, { name: 'web_search' }, { name: 'skill' }, { name: 'read' }], false)
    const names = namesOf(face)
    expect(names.filter((n) => n === 'ask_user').length).toBe(1)
    expect(names.filter((n) => n === 'web_search').length).toBe(1)
    expect(names.filter((n) => n === 'skill').length).toBe(1)
    expect(names.filter((n) => n === 'read').length).toBe(1)
  })

  it('核心 schema 与引擎映射一一对应（C3.5）', () => {
    for (const tool of CORE_TOOL_SCHEMAS) {
      expect(toEngineCall(tool.name, {}), `${tool.name} 应映射到引擎`).toBeDefined()
    }
  })

  it('CORE_TOOL_NAMES 与 CORE_TOOL_SCHEMAS 一致', () => {
    expect(CORE_TOOL_NAMES.size).toBe(CORE_TOOL_SCHEMAS.length)
    for (const t of CORE_TOOL_SCHEMAS) expect(CORE_TOOL_NAMES.has(t.name)).toBe(true)
  })
})
