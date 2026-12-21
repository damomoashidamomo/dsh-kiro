import { describe, it, expect } from 'vitest'
import { estimateTokensFromText } from '../src/utils/token-estimate'

describe('token 估算统一口径（1.4.6）', () => {
  it('纯 CJK：~0.8 token/字符', () => {
    expect(estimateTokensFromText(['一二三四五六七八九十'])).toBe(8)
  })
  it('纯 latin：~0.25 token/字符', () => {
    expect(estimateTokensFromText(['aaaaaaaaaa'])).toBe(3) // 10×0.25=2.5→3
  })
  it('混合与多段累计', () => {
    expect(estimateTokensFromText(['十个汉字十个汉字', 'plain-text'])).toBeGreaterThan(8)
  })
  it('空输入 → 0', () => {
    expect(estimateTokensFromText([])).toBe(0)
    expect(estimateTokensFromText([''])).toBe(0)
  })
})
