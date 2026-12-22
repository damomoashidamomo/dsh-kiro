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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
export function kiroSessionsRoot(workspaceRoot) {
    return join(workspaceRoot, '.dsh-kiro', 'sessions');
}
function sessionDir(workspaceRoot, id) {
    return join(kiroSessionsRoot(workspaceRoot), id);
}
function metaPath(workspaceRoot, id) {
    return join(sessionDir(workspaceRoot, id), 'meta.json');
}
function eventsPath(workspaceRoot, id) {
    return join(sessionDir(workspaceRoot, id), 'events.jsonl');
}
/** 创建会话目录 + meta + session 头事件（幂等；已存在则原样返回）。 */
export function ensureKiroSession(workspaceRoot, id, cwd, createdAt = Date.now()) {
    const dir = sessionDir(workspaceRoot, id);
    if (!existsSync(metaPath(workspaceRoot, id))) {
        mkdirSync(dir, { recursive: true });
        const meta = { id, createdAt, cwd, title: '', firstUser: '' };
        writeFileSync(metaPath(workspaceRoot, id), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
        if (!existsSync(eventsPath(workspaceRoot, id))) {
            // 头事件用平铺形状（type/id/createdAt/cwd 顶层）——与导出校验
            // （events[0] 必须是带 id 的 session 行）一致。
            const header = { type: 'session', id, createdAt, cwd, isSeeded: false, delegationDepth: 0 };
            writeFileSync(eventsPath(workspaceRoot, id), `${JSON.stringify(header)}\n`, 'utf8');
        }
    }
    return JSON.parse(readFileSync(metaPath(workspaceRoot, id), 'utf8'));
}
/** 追加一个会话事件（自动确保会话存在）。 */
export function appendKiroEvent(workspaceRoot, id, event) {
    ensureKiroSession(workspaceRoot, id, process.cwd());
    writeFileSync(eventsPath(workspaceRoot, id), `${JSON.stringify(event)}\n`, { encoding: 'utf8', flag: 'a' });
}
/** 读全部事件（含 session 头）。文件缺失返回 []。 */
export function readKiroEvents(workspaceRoot, id) {
    const file = eventsPath(workspaceRoot, id);
    if (!existsSync(file))
        return [];
    const out = [];
    for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.trim() === '')
            continue;
        try {
            const parsed = JSON.parse(line);
            if (typeof parsed?.type === 'string')
                out.push(parsed);
        }
        catch {
            // 尾部半行——跳过
        }
    }
    return out;
}
export function readKiroMeta(workspaceRoot, id) {
    const file = metaPath(workspaceRoot, id);
    if (!existsSync(file))
        return undefined;
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    }
    catch {
        return undefined;
    }
}
export function updateKiroMeta(workspaceRoot, id, patch) {
    const meta = readKiroMeta(workspaceRoot, id);
    if (meta === undefined)
        return;
    const next = { ...meta, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.firstUser !== undefined ? { firstUser: patch.firstUser } : {}), ...(patch.parent !== undefined ? { parent: patch.parent } : {}) };
    writeFileSync(metaPath(workspaceRoot, id), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}
/** events.jsonl 的 mtime（无文件时退回 meta mtime）——最后活跃时间。 */
function eventsMtime(sessionDir) {
    try {
        return statSync(join(sessionDir, 'events.jsonl')).mtimeMs;
    }
    catch {
        try {
            return statSync(join(sessionDir, 'meta.json')).mtimeMs;
        }
        catch {
            return 0;
        }
    }
}
/** 列出某工作区的自有会话（meta 就绪的），新者在前。 */
export function listKiroSessions(workspaceRoot, cwd) {
    const root = kiroSessionsRoot(workspaceRoot);
    if (!existsSync(root))
        return [];
    const rows = [];
    for (const entry of readdirSync(root)) {
        const meta = readKiroMeta(workspaceRoot, entry);
        if (meta === undefined)
            continue;
        if (cwd !== undefined && meta.cwd !== cwd)
            continue;
        rows.push({
            id: meta.id,
            createdAt: meta.createdAt,
            cwd: meta.cwd,
            title: meta.title !== '' ? meta.title : meta.firstUser,
            firstUser: meta.firstUser,
            ...(meta.parent !== undefined ? { parent: meta.parent } : {}),
            lastActive: eventsMtime(join(root, entry)),
            source: 'own',
        });
    }
    rows.sort((a, b) => b.createdAt - a.createdAt);
    return rows;
}
export function deleteKiroSession(workspaceRoot, id) {
    const dir = sessionDir(workspaceRoot, id);
    if (!existsSync(dir))
        return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
}
//# sourceMappingURL=kiro-sessions.js.map