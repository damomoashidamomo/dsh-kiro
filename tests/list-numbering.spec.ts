/**
 * 0.9.14 — markdown lists survive streaming settle and render their TRUE
 * numbers.
 *
 * User report: a model reply listed a 13-item deployment checklist; on screen
 * every line read "1.". The RAW model text was correct (verified from the
 * loop sidecar: `1.` … `13.`), and rendering the full message was correct
 * too — the corruption happened in the streaming pipeline:
 *
 * 1. `settleCut` treated every line boundary of a tight list as a safe cut,
 *    so each list item settled as its OWN single-item markdown block;
 * 2. `renderList` numbered strictly by index, so each orphan item rendered
 *    as "1." regardless of its literal number.
 */

import { describe, it, expect } from 'vitest'
import { renderMarkdown, stripAnsi } from '../src/markdown/render'
import { settleCut, settlePieceText } from '../src/runtime/streaming-settle'

const REAL_LIST = [
  '上线前待部署清单（7.1，NCC 侧 13 项）：',
  '1. License 正式换发（12-20 前签约换发）',
  '2. 升级 3.13.4（先完成 1.9 前提核对：Helm 版本、installCrd、customCA、PyPI 源、镜像可拉、节点余量等）',
  '3. 升级后重建全部插件 Pod（换 nginx 1.31.9 + 1800s 超时生效）',
  '4. 替换 App Runner controlSigningKey（占位值→随机密钥，重部署各环境应用）',
].join('\n')

describe('ordered lists keep their literal numbers (0.9.14)', () => {
  it('a lone `3. xxx` piece renders as 3., not 1.', () => {
    const out = stripAnsi(renderMarkdown('3. 升级后重建全部插件 Pod'))
    expect(out).toContain('3. 升级后重建全部插件 Pod')
    expect(out).not.toContain('1. 升级后')
  })

  it('a full list starting at 1 still numbers 1..N', () => {
    const out = stripAnsi(renderMarkdown(REAL_LIST))
    for (const n of [1, 2, 3, 4]) expect(out).toContain(`${n}. `)
    expect(out).toContain('1. License 正式换发')
  })

  it('a list whose literal numbers start at 5 numbers 5, 6, 7', () => {
    const out = stripAnsi(renderMarkdown('5. 五\n6. 六\n7. 七'))
    expect(out).toContain('5. 五')
    expect(out).toContain('6. 六')
    expect(out).toContain('7. 七')
  })
})

describe('settleCut never tears a list apart (0.9.14)', () => {
  /** The settled piece without trailing blank padding (markdown ignores it). */
  const trimmed = (piece: string): string => piece.replace(/\n+$/u, '')

  it('does not cut between list items (tight list only)', () => {
    const list = ['1. 第一项', '2. 第二项', '3. 第三项'].join('\n')
    // 整个输入只有列表 → 列表未完（尾部须保留）→ 无可结算边界
    expect(settleCut(list + '\n')).toBe(-1)
  })

  it('settles intro + list as ONE piece, trailer stays live', () => {
    const text = '清单如下：\n1. 甲\n2. 乙\n3. 丙\n后续说明。'
    const cut = settleCut(text)
    expect(cut).toBeGreaterThan(0)
    const settled = trimmed(settlePieceText(text, 0, cut))
    // 列表整体不被撕裂：第一块 = 介绍行 + 完整清单
    expect(settled).toBe('清单如下：\n1. 甲\n2. 乙\n3. 丙')
    expect(settled).not.toContain('后续说明')
  })

  it('settles the WHOLE list once the next block arrives (list intact)', () => {
    const text = '1. 甲\n2. 乙\n3. 丙\n\n新的段落。'
    const cut = settleCut(text)
    expect(cut).toBeGreaterThan(0)
    expect(trimmed(settlePieceText(text, 0, cut))).toBe('1. 甲\n2. 乙\n3. 丙')
  })

  it('loose lists (blank line between items) also stay intact', () => {
    const text = '1. 甲\n\n2. 乙\n\n3. 丙\n后续说明。'
    const cut = settleCut(text)
    expect(trimmed(settlePieceText(text, 0, cut))).toBe('1. 甲\n\n2. 乙\n\n3. 丙')
  })

  it('still never cuts inside tables or code fences', () => {
    const table = '标题\n| a | b |\n|---|---|\n| 1 | 2 |\n尾巴'
    const tableCut = settleCut(table)
    // 表格行之间的边界全部 unsafe：要么无可结算，要么切块必须包含完整表格
    if (tableCut !== -1) {
      expect(settlePieceText(table, 0, tableCut)).toContain('| 1 | 2 |')
    }
    const code = '前文\n```bash\none\ntwo\nthree\n```\n后文'
    const codeCut = settleCut(code)
    if (codeCut !== -1) {
      const piece = settlePieceText(code, 0, codeCut)
      // 围栏不破碎：```bash 与 ``` 要么成对出现，要么都不出现
      expect((piece.match(/```/gu) ?? []).length % 2).toBe(0)
    }
  })

  it('end-to-end: the settled piece renders 1..N, never duplicate 1.', () => {
    const full = REAL_LIST + '\n以上完成后即可进入升级窗口。'
    const cut = settleCut(full)
    expect(cut).toBeGreaterThan(0)
    const piece = trimmed(settlePieceText(full, 0, cut))
    const out = stripAnsi(renderMarkdown(piece))
    expect(out).toContain('1. License 正式换发')
    expect(out).toContain('2. 升级 3.13.4')
    expect(out).toContain('3. 升级后重建全部插件 Pod')
    expect(out).toContain('4. 替换 App Runner controlSigningKey')
    // 修正前：清单被逐行撕开独立渲染，这里会渲染出 4 个 "1. "
    expect(out.match(/^1\. /gm)?.length).toBe(1)
    expect(out).not.toContain('以上完成后')
  })
})
