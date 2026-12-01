/**
 * Streaming settle logic (T-1 split from session-controller): decide how much
 * of a streaming answer can be frozen into Ink's `<Static>` (printed once,
 * never rewritten) while the unfinished tail stays in the live region.
 *
 * Pure module: text in, boundaries out.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/streaming-settle
 */
import { displayWidth } from "../markdown/render.js";
/**
 * Find the offset just past the LAST safe line boundary for settling a
 * streaming answer into `<Static>` pieces. A boundary is unsafe when:
 * - it would cut inside a fenced code block (``` / ~~~ unbalanced),
 * - either adjacent line contains `|` (GFM table rows must stay together),
 * - the next line is a fenced opener or a setext underline (=== / ---),
 * - there would be no non-empty tail left to keep streaming.
 * Returns -1 when nothing can be settled yet.
 */
export function settleCut(text) {
    if (!text.includes('\n'))
        return -1;
    const lines = text.split('\n');
    // 0.9.14：markdown 列表是不可拆块。把列表行之间的边界判为 unsafe——否则
    // 每个条目结算成独立单条列表，渲染端按索引重新编号，整份清单全部显示
    // 1.（实测：13 项清单全变 1.，模型原文 1..13 完全正确）。
    const member = listMembership(lines);
    let offset = 0;
    let fenceOpen = false;
    let cut = -1;
    for (let i = 0; i < lines.length - 1; i += 1) {
        const line = lines[i] ?? '';
        const next = lines[i + 1] ?? '';
        if (/^\s*(```|~~~)/u.test(line))
            fenceOpen = !fenceOpen;
        offset += line.length + 1;
        if (fenceOpen)
            continue;
        if (offset >= text.length)
            continue;
        if (line.includes('|') || next.includes('|'))
            continue;
        if (/^\s{0,3}(={2,}|-{2,})\s*$/u.test(next))
            continue;
        if (member[i] === true && member[i + 1] === true)
            continue;
        cut = offset;
    }
    return cut;
}
/** An ordered/bullet list item opener (indented ≤3 spaces). */
const LIST_MARKER_RE = /^\s{0,3}(?:\d{1,9}[.)]|[-*+])\s/u;
/**
 * Which lines belong to a markdown list block. Markers are members; indented
 * continuation lines of an open item are members; a blank line INSIDE a list
 * (member on both non-blank sides) is a member too. Everything else is not.
 */
function listMembership(lines) {
    const member = new Array(lines.length).fill(false);
    let prevMember = false;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (line.trim() === '')
            continue;
        if (LIST_MARKER_RE.test(line)) {
            member[i] = true;
            prevMember = true;
            continue;
        }
        // 缩进续行仍属于未完结的列表项；顶格非 marker 行结束列表
        member[i] = prevMember && /^\s/u.test(line);
        prevMember = member[i];
    }
    for (let i = 0; i < lines.length; i += 1) {
        if ((lines[i] ?? '').trim() !== '')
            continue;
        member[i] = prevNonBlankMember(lines, member, i) && nextNonBlankMember(lines, member, i);
    }
    return member;
}
function prevNonBlankMember(lines, member, from) {
    for (let i = from - 1; i >= 0; i -= 1) {
        if ((lines[i] ?? '').trim() === '')
            continue;
        return member[i] === true;
    }
    return false;
}
function nextNonBlankMember(lines, member, from) {
    for (let i = from + 1; i < lines.length; i += 1) {
        if ((lines[i] ?? '').trim() === '')
            continue;
        return member[i] === true;
    }
    return false;
}
/**
 * The settled piece's display text: the slice past the previous settle
 * point up to (and including) the boundary newline, with that trailing
 * newline dropped — a piece is its own markdown block.
 */
export function settlePieceText(full, settledUpTo, cut) {
    return full.slice(settledUpTo, cut).replace(/\n$/u, '');
}
/** Terminal rows `text` occupies after markdown-ish wrapping. */
export function estimateRows(text, columns) {
    const cols = Math.max(20, columns);
    let rows = 0;
    for (const line of text.split('\n')) {
        rows += Math.max(1, Math.ceil(displayWidth(line) / cols));
    }
    return rows;
}
/**
 * Wall-of-text guard: a model that streams ONE unbroken line (no newline at
 * all) keeps the whole answer in Ink's live region, so the region grows to a
 * full screen of text that only ever exists on screen — never in the
 * scrollback. `settleCut` cannot help (there is no boundary to cut at) and
 * cutting without a newline is only safe for plain paragraphs, which is
 * exactly what this guard targets: fenced code and tables always carry
 * newlines, so they are left to `settleCut`.
 *
 * Returns the offset to settle up to, or -1 when the tail is already small
 * enough or is line-structured (not this guard's job).
 */
export function wallCut(text, settledUpTo, maxRows, columns) {
    const tail = text.slice(settledUpTo);
    if (tail.includes('\n'))
        return -1;
    const cols = Math.max(20, columns);
    if (estimateRows(tail, cols) <= maxRows)
        return -1;
    // Never settle past the end of the tail: an offset beyond `text.length`
    // would advance `settledUpTo` while the emitted piece is clamped short,
    // and the next piece would then start INSIDE already-shown text
    // (duplicated words on screen).
    const limit = Math.min(tail.length, Math.max(40, maxRows * cols));
    const slice = tail.slice(0, limit);
    // Prefer a word boundary near the limit so the piece reads as a paragraph.
    const space = slice.lastIndexOf(' ');
    const at = space > limit * 0.5 ? space + 1 : limit;
    return settledUpTo + at;
}
//# sourceMappingURL=streaming-settle.js.map