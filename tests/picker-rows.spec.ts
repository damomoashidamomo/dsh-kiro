import { describe, it, expect } from 'vitest'
import { chatPickerRows, sessionRowBudget } from '../src/ui/pickerRows'
import { COMMAND_PICKERS } from '../src/commands/subcommands'

const subs = COMMAND_PICKERS.chat.rows

const sessions = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `session-abc${i}`,
    title: `标题 ${i}`,
    when: `2026-12-0${(i % 9) + 1} 10:00`,
    active: `2026-12-1${i % 10} 11:00`,
  }))

describe('chat picker rows（1.4.10 分组结构）', () => {
  it('主会话在前、操作行在末尾（不再混杂）', () => {
    const rows = chatPickerRows(subs, sessions(3), 3, 20)
    const values = rows.map((r) => r.value)
    // 第一行 = 第一个会话（主会话置顶）
    expect(values[0]).toMatch(/^resume session-/)
    // 操作行全部在末尾
    const last = values[values.length - 1]
    expect(last).toBe('help')
    expect(values).toContain('save <path>')
    expect(values).toContain('load <path>')
    expect(values).toContain('delete <id>')
    expect(values).toContain('rename <id> <标题>')
    expect(values).toContain('retitles')
    // list/new/resume 不再插在会话中间
    expect(values.indexOf('list')).toBeGreaterThan(values.indexOf('resume session-abc2'))
  })

  it('当前会话 ● 标记 + 置顶', () => {
    const list = [...sessions(3).map((s) => ({ ...s })), { id: 'session-current', title: '当前会话', when: 'x', active: 'y', isCurrent: true }]
    const rows = chatPickerRows(subs, list, 4, 20)
    const first = rows[0]
    expect(first.label).toContain('●')
    expect(first.value).toBe('resume session-current')
    expect(first.hint).toContain('当前会话')
    expect(first.hint).toContain('活跃')
  })

  it('子会话〔子〕置底（在操作行之前、主会话之后）', () => {
    const list = [
      { id: 'session-main1', title: '主1', when: 'a', active: 'a' },
      { id: 'sub-1', title: '〔子〕审查', when: 'a', active: 'a', isSub: true },
      { id: 'session-main2', title: '主2', when: 'b', active: 'b' },
      { id: 'sub-2', title: '〔子〕审查2', when: 'c', active: 'c', isSub: true },
    ]
    const rows = chatPickerRows(subs, list, 4, 20)
    const values = rows.map((r) => r.value)
    expect(values.indexOf('resume sub-2')).toBeLessThan(values.indexOf('list'))
    expect(values.indexOf('resume session-main1')).toBeLessThan(values.indexOf('resume sub-1'))
    const subRow = rows.find((r) => r.value === 'resume sub-1')
    expect(subRow?.label).toContain('〔子〕')
  })

  it('空标题兜底 "(未命名会话)"', () => {
    const rows = chatPickerRows(subs, [{ id: 'session-empty', title: '', when: '2026-12-22 13:04', active: '13:10' }], 1, 20)
    expect(rows[0].hint).toContain('(未命名会话)')
    expect(rows[0].hint).toContain('活跃 13:10')
  })

  it('list 行携带总数提示（截断时）', () => {
    const rows = chatPickerRows(subs, sessions(3), 451, 3)
    const listRow = rows.find((r) => r.value === 'list')
    expect(listRow?.hint).toContain('451')
  })

  it('预算限制生效（sessionRowBudget）', () => {
    expect(sessionRowBudget(undefined, 9)).toBeGreaterThanOrEqual(4)
    expect(sessionRowBudget(undefined, 9)).toBeLessThanOrEqual(20)
  })
})
