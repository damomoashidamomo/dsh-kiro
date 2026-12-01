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
/**
 * Ordered strongest-first: 'max' phrases win when a prompt matches both
 * tiers (e.g. "极限模式下深入分析这个崩溃").
 */
const RULES = [
    {
        level: 'max',
        words: ['ultrathink', '极限模式', '全面审查', '穷尽所有', '最难'],
    },
    {
        level: 'high',
        words: ['深入分析', '仔细推理', '认真思考', '排查根因', '架构设计', 'think hard', '深入思考', '彻底调查'],
    },
];
/**
 * Level-SET keywords (0.9.15): 低思考/中思考/高思考/最高思考 pin the manual
 * effort dial for SUBSEQUENT turns — natural-language /effort. Ordered
 * strongest-first because `高思考` is a substring of `最高思考`.
 */
const SET_RULES = [
    { level: 'max', words: ['最高思考'] },
    { level: 'high', words: ['高思考'] },
    { level: 'medium', words: ['中思考'] },
    { level: 'low', words: ['低思考'] },
];
/**
 * Detect a level-set keyword anywhere in the prompt. Unlike
 * {@link detectEffortHint} (per-turn escalation), a hit PINS the manual dial.
 */
export function detectEffortSetKeyword(prompt) {
    for (const rule of SET_RULES) {
        for (const word of rule.words) {
            if (prompt.includes(word))
                return { level: rule.level, keyword: word };
        }
    }
    return undefined;
}
/** Remove every level-set keyword occurrence (the rest is the real task). */
export function stripEffortSetKeywords(prompt) {
    let out = prompt;
    for (const rule of SET_RULES) {
        for (const word of rule.words)
            out = out.split(word).join('');
    }
    return out;
}
/**
 * Detect an effort hint in the prompt. Returns the strongest matching
 * level, or undefined when the prompt carries no escalation phrase.
 */
export function detectEffortHint(prompt) {
    for (const rule of RULES) {
        for (const word of rule.words) {
            if (prompt.toLowerCase().includes(word.toLowerCase()))
                return rule.level;
        }
    }
    return undefined;
}
/**
 * Resolve the effective effort for this turn:
 *   manual (/effort)  >  keyword hint  >  undefined (model/profile default)
 * `declared` is the model's catalog-declared effort list; a hinted level the
 * model does not declare is ignored (the adapter would reject it).
 */
export function resolveAutoEffort(hinted, manual, declared) {
    if (manual !== undefined)
        return manual;
    if (hinted === undefined)
        return undefined;
    if (declared === undefined)
        return undefined;
    return declared.includes(hinted) ? hinted : undefined;
}
//# sourceMappingURL=effort-keywords.js.map