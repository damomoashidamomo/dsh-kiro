/**
 * kiro-sessions — dsh-kiro 自有会话存储（0.9.25，Phase A2）。
 *
 * DSH 0.2.2 的会话 store 所有权语义使 `/chat new` 创建的会话不落盘（L2）。
 * 本模块把会话主存储收归自有：`<工作区>/.dsh-kiro/sessions/<id>/` 下
 * `events.jsonl`（每行一个会话事件，首行为 session 头）+ `meta.json`
 * （id/createdAt/cwd/title/firstUser）。/chat list|resume|new|save|load
 * 全部以这里为权威数据源；平台 store 仅 /loop dsh 模式使用。
 *
 * 事件形状与平台 SessionEvent 兼容（type/seq/time/data），resume 直接
 * 走 controller.replayEvents 既有投影。
 *
 * @module @damomoashidamomo/dsh-kiro/utils/kiro-sessions
 */
export interface KiroSessionMeta {
    readonly id: string;
    readonly createdAt: number;
    readonly cwd: string;
    title: string;
    firstUser: string;
    /** S3b：派生本会话的父会话 id（delegate 子会话标注）。 */
    parent?: string;
}
export interface KiroSessionRow {
    readonly id: string;
    readonly createdAt: number;
    /** 1.4.10：最后活跃时间（events.jsonl mtime；无事件 = 创建时间）。 */
    readonly lastActive: number;
    readonly cwd: string;
    readonly title: string;
    readonly firstUser: string;
    /** S3b：派生本会话的父会话 id（delegate 子会话才有）。 */
    readonly parent?: string;
    /** 'own' = 本自有存储；'host' = 平台 store（仅列表合并时出现）。 */
    readonly source: 'own';
}
export interface KiroSessionEvent {
    readonly type: string;
    readonly seq?: number;
    readonly time?: number;
    readonly data?: unknown;
}
export declare function kiroSessionsRoot(workspaceRoot: string): string;
/** 创建会话目录 + meta + session 头事件（幂等；已存在则原样返回）。 */
export declare function ensureKiroSession(workspaceRoot: string, id: string, cwd: string, createdAt?: number): KiroSessionMeta;
/** 追加一个会话事件（自动确保会话存在）。 */
export declare function appendKiroEvent(workspaceRoot: string, id: string, event: KiroSessionEvent): void;
/** 读全部事件（含 session 头）。文件缺失返回 []。 */
export declare function readKiroEvents(workspaceRoot: string, id: string): KiroSessionEvent[];
export declare function readKiroMeta(workspaceRoot: string, id: string): KiroSessionMeta | undefined;
export declare function updateKiroMeta(workspaceRoot: string, id: string, patch: {
    title?: string;
    firstUser?: string;
    parent?: string;
}): void;
/** 列出某工作区的自有会话（meta 就绪的），新者在前。 */
export declare function listKiroSessions(workspaceRoot: string, cwd?: string): KiroSessionRow[];
export declare function deleteKiroSession(workspaceRoot: string, id: string): boolean;
