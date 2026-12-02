/**
 * TUI answerer for the platform's user-questions seam. `dsh-plan-mode`'s
 * `exit_plan_mode` (and any future asker, e.g. `dsh-tool-ask-user`) pauses
 * the tool call on the agent-scoped `'user-questions/request'` waterfall
 * until a human answers; this module claims the request, drives the
 * SessionController's question panel, and maps the choice back onto the
 * platform's answer / ASK_CANCELLED contract.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/question-answerer
 */
import type { QuestionRequestUi } from './types';
import type { QuestionChoice } from './types';
/** Structural shape of one question in a request (platform type, restated).
 * 0.9.19：host 0.2.2 的 intent 扩展出 'approval'（固定批准/拒绝动作）。 */
export type QuestionIntentLike = {
    readonly kind: 'plan-review';
    readonly approve: string;
    readonly callId?: string;
} | {
    readonly kind: 'approval';
    readonly approve: string;
    readonly reject: string;
    readonly always?: string;
    readonly subject?: {
        readonly name?: string;
        readonly icon?: string;
    };
    readonly display?: {
        readonly question?: {
            readonly en: string;
            readonly [locale: string]: string;
        };
        readonly detail?: {
            readonly en: string;
            readonly [locale: string]: string;
        };
        readonly approve?: {
            readonly en: string;
            readonly [locale: string]: string;
        };
    };
};
export interface QuestionItemLike {
    readonly id: string;
    readonly header?: string;
    readonly question: string;
    readonly detail?: string;
    readonly options?: readonly {
        readonly label: string;
        readonly description?: string;
    }[];
    readonly intent?: QuestionIntentLike;
}
/** Structural shape of the waterfall request. */
export interface QuestionRequestLike {
    readonly questions: readonly QuestionItemLike[];
    readonly signal?: AbortSignal;
}
/** Structural shape of the answer the waterfall expects back. */
export interface QuestionAnswerLike {
    readonly answers: {
        id: string;
        selected: string[];
        custom?: string;
    }[];
}
/** UI surface the answerer drives (SessionController implements this). */
export interface QuestionUi {
    openQuestion(request: QuestionRequestUi, signal?: AbortSignal): Promise<QuestionChoice>;
}
/**
 * Compose the answerer. Questions are answered strictly in order (one panel
 * at a time); a dismissed panel cancels the whole request.
 */
export declare function createQuestionAnswerer(ui: QuestionUi): (request: QuestionRequestLike) => Promise<QuestionAnswerLike>;
