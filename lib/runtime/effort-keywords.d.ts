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
export type EffortHint = 'high' | 'max';
/** All four levels the set-keywords can pin. */
export type EffortSetLevel = 'low' | 'medium' | 'high' | 'max';
/** One detected level-set keyword. */
export interface EffortSetHit {
    readonly level: EffortSetLevel;
    readonly keyword: string;
}
/**
 * Detect a level-set keyword anywhere in the prompt. Unlike
 * {@link detectEffortHint} (per-turn escalation), a hit PINS the manual dial.
 */
export declare function detectEffortSetKeyword(prompt: string): EffortSetHit | undefined;
/** Remove every level-set keyword occurrence (the rest is the real task). */
export declare function stripEffortSetKeywords(prompt: string): string;
/**
 * Detect an effort hint in the prompt. Returns the strongest matching
 * level, or undefined when the prompt carries no escalation phrase.
 */
export declare function detectEffortHint(prompt: string): EffortHint | undefined;
/**
 * Resolve the effective effort for this turn:
 *   manual (/effort)  >  keyword hint  >  undefined (model/profile default)
 * `declared` is the model's catalog-declared effort list; a hinted level the
 * model does not declare is ignored (the adapter would reject it).
 */
export declare function resolveAutoEffort(hinted: EffortHint | undefined, manual: string | undefined, declared: readonly string[] | undefined): string | undefined;
/** Cycle order for the ` shortcut: default(off) → low → medium → high → max → off. */
export declare const EFFORT_CYCLE_ORDER: readonly ('off' | EffortSetLevel)[];
export interface EffortCycleResult {
    /** The next level to pin; `undefined` = back to default (no manual pin). */
    readonly level: string | undefined;
    /** Levels skipped because the current model does not declare them. */
    readonly skipped: readonly string[];
}
/**
 * Next stop on the ` cycle. `off` is always reachable; concrete levels are
 * only stopped at when the model declares them — undeclared stops are
 * skipped (and reported) instead of silently failing later.
 */
export declare function nextEffortLevel(current: string | undefined, declared: readonly string[] | undefined): EffortCycleResult;
