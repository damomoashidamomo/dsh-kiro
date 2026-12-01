/**
 * kiro-session-title — the two-stage session titling (0.9.18).
 *
 * Stage 1 (sync, at first submission): derive a title from the submission
 * text. Oversized pastes spill to a file and the draft becomes
 * `[粘贴 NKB → @.dsh-kiro/paste/paste-x.txt] …` — titling from THAT string
 * produced rows like "[粘贴 8KB → @.dsh-kiro/paste/pas", which is how the
 * user's difyaas deployment session became unfindable. A paste-backed
 * submission now titles from the SPILL FILE's first meaningful lines.
 *
 * Stage 2 (async, after the first turn completes): the model writes a
 * one-line summary title that REPLACES stage 1 in the log (the /chat list
 * reader takes the LAST session/title event).
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/session-title
 */
/** `[粘贴 8KB → @.dsh-kiro/paste/paste-x.txt] ` — spilled-paste prefix. */
export declare const PASTE_NOTE_RE: RegExp;
/** Hard cap for any stored title (matches the old 30-char clip). */
export declare const TITLE_MAX = 30;
/** Clip to the title cap, collapsing whitespace runs (CJK-safe by code point). */
export declare function clipForTitle(text: string, max?: number): string;
/**
 * Stage 1: derive the initial title from the FIRST real submission.
 * Returns undefined for slash commands (no title from commands).
 *
 * `resolveSpill` reads a spilled paste's content (workspace-relative path);
 * injectable so tests don't touch the filesystem.
 */
export declare function deriveTitleFromSubmission(text: string, resolveSpill?: (mention: string) => string | undefined): string | undefined;
/** Build the summarization request: a strict naming instruction + both sides. */
export declare function buildTitleMessages(firstUser: string, firstReply: string): readonly {
    role: 'user';
    text: string;
}[];
/** Post-process model output into a storable title. */
export declare function cleanTitleOutput(raw: string): string | undefined;
export interface TitleLlmPort {
    stream(request: {
        system: string;
        messages: readonly {
            role?: unknown;
            text?: unknown;
        }[];
    }): AsyncIterable<LlmChunkLike>;
}
export interface LlmChunkLike {
    type: string;
    text?: string;
    finish?: string;
}
/**
 * Stage 2: one-shot title summarization. Never throws — a provider hiccup
 * must not break the turn-end hook (the stage-1 title stays on the row).
 */
export declare function summarizeTitleViaLlm(llm: TitleLlmPort, firstUser: string, firstReply: string, timeoutMs?: number): Promise<string | undefined>;
