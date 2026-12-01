/**
 * Keyword-driven reasoning-effort hints (P11-adjacent, habits analysis):
 * the model never self-adjusts its thinking depth — effort is an external
 * request parameter. This module maps natural escalation phrases in the
 * user's prompt to a symbolic level, so "深入分析一下" quietly gets more
 * thinking without a manual /effort toggle. Zero-cost deterministic
 * matching; the platform adapter translates the symbolic level per model
 * (models without declared efforts skip escalation gracefully).
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/effort-keywords
 */

/** Escalation levels the hint table can produce. */
export type EffortHint = 'high' | 'max'

interface KeywordRule {
  readonly level: EffortHint
  readonly words: readonly string[]
}

/**
 * Ordered strongest-first: 'max' phrases win when a prompt matches both
 * tiers (e.g. "极限模式下深入分析这个崩溃").
 */
const RULES: readonly KeywordRule[] = [
  {
    level: 'max',
    words: ['ultrathink', '极限模式', '全面审查', '穷尽所有', '最难'],
  },
  {
    level: 'high',
    words: ['深入分析', '仔细推理', '认真思考', '排查根因', '架构设计', 'think hard', '深入思考', '彻底调查'],
  },
]

/** All four levels the set-keywords can pin. */
export type EffortSetLevel = 'low' | 'medium' | 'high' | 'max'

/**
 * Level-SET keywords (0.9.15): 低思考/中思考/高思考/最高思考 pin the manual
 * effort dial for SUBSEQUENT turns — natural-language /effort. Ordered
 * strongest-first because `高思考` is a substring of `最高思考`.
 */
const SET_RULES: readonly { level: EffortSetLevel; words: readonly string[] }[] = [
  { level: 'max', words: ['最高思考'] },
  { level: 'high', words: ['高思考'] },
  { level: 'medium', words: ['中思考'] },
  { level: 'low', words: ['低思考'] },
]

/** One detected level-set keyword. */
export interface EffortSetHit {
  readonly level: EffortSetLevel
  readonly keyword: string
}

/**
 * Detect a level-set keyword anywhere in the prompt. Unlike
 * {@link detectEffortHint} (per-turn escalation), a hit PINS the manual dial.
 */
export function detectEffortSetKeyword(prompt: string): EffortSetHit | undefined {
  for (const rule of SET_RULES) {
    for (const word of rule.words) {
      if (prompt.includes(word)) return { level: rule.level, keyword: word }
    }
  }
  return undefined
}

/** Remove every level-set keyword occurrence (the rest is the real task). */
export function stripEffortSetKeywords(prompt: string): string {
  let out = prompt
  for (const rule of SET_RULES) {
    for (const word of rule.words) out = out.split(word).join('')
  }
  return out
}

/**
 * Detect an effort hint in the prompt. Returns the strongest matching
 * level, or undefined when the prompt carries no escalation phrase.
 */
export function detectEffortHint(prompt: string): EffortHint | undefined {
  for (const rule of RULES) {
    for (const word of rule.words) {
      if (prompt.toLowerCase().includes(word.toLowerCase())) return rule.level
    }
  }
  return undefined
}

/**
 * Resolve the effective effort for this turn:
 *   manual (/effort)  >  keyword hint  >  undefined (model/profile default)
 * `declared` is the model's catalog-declared effort list; a hinted level the
 * model does not declare is ignored (the adapter would reject it).
 */
export function resolveAutoEffort(
  hinted: EffortHint | undefined,
  manual: string | undefined,
  declared: readonly string[] | undefined,
): string | undefined {
  if (manual !== undefined) return manual
  if (hinted === undefined) return undefined
  if (declared === undefined) return undefined
  return declared.includes(hinted) ? hinted : undefined
}

/** Cycle order for the ` shortcut: default(off) → low → medium → high → max → off. */
export const EFFORT_CYCLE_ORDER: readonly ('off' | EffortSetLevel)[] = ['off', 'low', 'medium', 'high', 'max']

export interface EffortCycleResult {
  /** The next level to pin; `undefined` = back to default (no manual pin). */
  readonly level: string | undefined
  /** Levels skipped because the current model does not declare them. */
  readonly skipped: readonly string[]
}

/**
 * Next stop on the ` cycle. `off` is always reachable; concrete levels are
 * only stopped at when the model declares them — undeclared stops are
 * skipped (and reported) instead of silently failing later.
 */
export function nextEffortLevel(
  current: string | undefined,
  declared: readonly string[] | undefined,
): EffortCycleResult {
  // 未知档位（如 xhigh）从循环顶部开始；无 dial（declared === undefined）
  // 与“声明列表里没有”同等对待——具体档位全部跳过。
  const found = EFFORT_CYCLE_ORDER.indexOf((current ?? 'off') as 'off' | EffortSetLevel)
  const index = found === -1 ? 0 : found
  const skipped: string[] = []
  const total = EFFORT_CYCLE_ORDER.length
  for (let step = 1; step <= total; step += 1) {
    const candidate = EFFORT_CYCLE_ORDER[(index + step) % total] as 'off' | EffortSetLevel
    if (candidate === 'off') return { level: undefined, skipped }
    if (declared === undefined || !declared.includes(candidate)) {
      skipped.push(candidate)
      continue
    }
    return { level: candidate, skipped }
  }
  return { level: undefined, skipped }
}
