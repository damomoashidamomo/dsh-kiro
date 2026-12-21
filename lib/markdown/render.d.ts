/**
 * dsh-kiro markdown → plain-text renderer with ANSI color and box-drawing
 * tables. We deliberately avoid bringing React into the markdown path; the
 * Ink renderer composes this output as a single `<Text>` block so word-wrapping
 * and selection behavior match the rest of the transcript.
 *
 * The renderer is a faithful subset of CommonMark + GFM:
 *   - Headings (h1–h6) underlined in the accent color
 *   - Paragraphs and hard line breaks
 *   - Inline: emphasis, strong, code, links, strikethrough
 *   - Fenced and indented code blocks (syntax-highlighted via cli-highlight)
 *   - Block quotes
 *   - Ordered and unordered lists (nested)
 *   - GFM tables (rendered with box-drawing characters)
 *   - Horizontal rules
 *
 * @module @damomoashidamomo/dsh-kiro/markdown/render
 */
import { type Tokens } from 'marked';
/** Strip ANSI escape codes for length measurement. */
/** Strip SGR colors and OSC 8 envelopes. */
export declare function stripAnsi(text: string): string;
/** Tell the renderer the available pane width (display columns). */
export declare function setMarkdownColumns(columns: number | undefined): void;
/** Display width of visible text: CJK/fullwidth count as 2 columns. */
/** Visible width of text: CJK/fullwidth count as 2 columns, ANSI ignored. */
export declare function displayWidth(text: string): number;
/**
 * Wrap a single visible-text line at `width` display columns, preserving
 * ANSI in exact stream order. Escape tokens (SGR colors AND OSC 8 hyperlink
 * envelopes) are emitted verbatim with zero visible width — the previous
 * pendingAnsi-prefix design OVERWROTE consecutive escapes, which silently
 * dropped link openings.
 */
/** Wrap a styled line at `width` columns; escapes kept verbatim, zero width. */
export declare function wrapAnsi(text: string, width?: number): string[];
/** box 表行块 → Tokens.Table；少于 2 行或列数不稳定时返回 undefined（原文保留）。 */
export declare function boxTableLinesToToken(lines: readonly string[]): Tokens.Table | undefined;
export declare function renderMarkdown(source: string): string;
/** Render the markdown source trimmed of any surrounding whitespace. */
export declare function renderInline_(source: string): string;
