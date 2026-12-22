/**
 * Row building for the option pickers — pure helpers so the ordering and the
 * height budget can be unit-tested without rendering Ink.
 *
 * 1.4.10：/chat picker 结构化——主会话在前（当前会话标记 ●）、子会话置底、
 * 操作行（list/new/save…）归到末尾，不再与会话混杂。
 *
 * @module @damomoashidamomo/dsh-kiro/ui/pickerRows
 */
/** Abbreviate a session id to the part that tells sessions apart. */
function shortId(id) {
    const stripped = id.replace(/^session-/u, '');
    return stripped.slice(0, 13);
}
/**
 * Build the `/chat` picker rows.
 *
 * 1.4.10 结构：[主会话（当前●置顶，按最后活跃）] → [子会话〔子〕] → [操作行]。
 * label/hint 承载标题、活跃时间与标记；list 行携带总数提示。
 */
export function chatPickerRows(subcommands, sessions, total, maxSessions) {
    const mains = sessions.filter((s) => !s.isSub)
        .sort((a, b) => (a.isCurrent === b.isCurrent ? 0 : a.isCurrent ? -1 : 1));
    const subs = sessions.filter((s) => s.isSub);
    const sessionRow = (session) => {
        const mark = session.isCurrent === true ? '● ' : (session.isSub === true ? '〔子〕' : '');
        const title = session.title !== '' ? session.title : '(未命名会话)';
        const active = session.active ?? session.when;
        return {
            value: `resume ${session.id}`,
            label: `${mark}${shortId(session.id)}`,
            hint: `${title} · 活跃 ${active}`,
        };
    };
    const staticRows = subcommands.map((row) => ({
        value: row.value,
        label: row.value,
        hint: row.value === 'list' && total > Math.min(maxSessions, sessions.length)
            ? `列出全部 ${total} 个会话（表格）`
            : row.hint,
    }));
    const mainsShown = mains.slice(0, maxSessions);
    const remainingBudget = Math.max(0, maxSessions - mainsShown.length);
    const subsShown = subs.slice(0, remainingBudget);
    return [
        ...mainsShown.map(sessionRow),
        ...subsShown.map(sessionRow),
        ...staticRows,
    ];
}
/**
 * How many session rows fit: leave room for the border, the title, the footer
 * and the static subcommands, and never offer fewer than four (a menu that
 * cannot list four sessions is useless — scrolling covers the rest).
 */
export function sessionRowBudget(terminalRows, staticRows) {
    const rows = terminalRows ?? 30;
    const chrome = 4; // border top/bottom, title, footer
    const room = rows - chrome - staticRows;
    return Math.max(4, Math.min(20, room));
}
//# sourceMappingURL=pickerRows.js.map