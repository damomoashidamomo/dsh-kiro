/**
 * Row building for the option pickers — pure helpers so the ordering and the
 * height budget can be unit-tested without rendering Ink.
 *
 * 1.4.10：/chat picker 结构化——主会话在前（当前会话标记 ●）、子会话置底、
 * 操作行（list/new/save…）归到末尾，不再与会话混杂。
 *
 * @module @damomoashidamomo/dsh-kiro/ui/pickerRows
 */
import type { OptionItem } from './OptionMenu';
import type { SubcommandRow } from '../commands/subcommands';
/** One saved session as the picker sees it. */
export interface PickerSession {
    readonly id: string;
    readonly title: string;
    /** 创建时间（显示用）。 */
    readonly when: string;
    /** 最后活跃时间（1.4.10）。 */
    readonly active?: string;
    /** 当前会话（● 标记 + 置顶）。 */
    readonly isCurrent?: boolean;
    /** 子会话（〔子〕标记 + 置底分组）。 */
    readonly isSub?: boolean;
}
/**
 * Build the `/chat` picker rows.
 *
 * 1.4.10 结构：[主会话（当前●置顶，按最后活跃）] → [子会话〔子〕] → [操作行]。
 * label/hint 承载标题、活跃时间与标记；list 行携带总数提示。
 */
export declare function chatPickerRows(subcommands: readonly SubcommandRow[], sessions: readonly PickerSession[], total: number, maxSessions: number): readonly OptionItem[];
/**
 * How many session rows fit: leave room for the border, the title, the footer
 * and the static subcommands, and never offer fewer than four (a menu that
 * cannot list four sessions is useless — scrolling covers the rest).
 */
export declare function sessionRowBudget(terminalRows: number | undefined, staticRows: number): number;
