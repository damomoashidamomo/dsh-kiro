/**
 * 上下文 token 估算（1.4.6 统一口径）。
 *
 * 此前两套口径并存且不一致：自动压缩触发用"历史字符 × 0.4"粗估，
 * 转录 % 显示用"CJK 0.8 / latin 0.25"精估——CJK 密集会话两者可差约
 * 2 倍，导致 % 显示超阈值而自动压缩不触发（或反之）。
 * 现在两处共用同一函数，保证触发时机与显示一致。
 */
/** 对一段文本集合做 token 估算：CJK ~0.8 token/字符，latin ~0.25。 */
export function estimateTokensFromText(texts) {
    let cjk = 0;
    let latin = 0;
    for (const text of texts) {
        for (const ch of text) {
            if ((ch.codePointAt(0) ?? 0) > 0x2e80)
                cjk += 1;
            else
                latin += 1;
        }
    }
    return Math.round(cjk * 0.8 + latin * 0.25);
}
//# sourceMappingURL=token-estimate.js.map