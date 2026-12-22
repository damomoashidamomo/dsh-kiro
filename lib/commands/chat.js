/**
 * `/chat` — manage saved sessions: list, resume, switch, delete.
 *
 * Reads headers directly from `$DSH_HOME/sessions/<source>/<id>/session.v3.jsonl.zstd`
 * via {@link import("../utils/sessions.js").listSessions}, which keeps the
 * dependency surface narrow (no `dsh-session-query-sqlite` plumbing). By
 * default the listing only shows sessions whose working directory matches
 * (or is a parent of) the current `cwd` — most users only want their own
 * recent sessions.
 *
 * `resume`/`new` switch sessions IN PLACE through the `kiroSessionSwitch`
 * service (flush + dispose + agents.resume/create + transcript replay) —
 * no exit/restart needed. `--resume`/`--resume-id` remain boot-time
 * equivalents handled by `startup.ts` + the runtime mount.
 */
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { joinPathTokens, tokenizeArgs } from "../utils/args.js";
import { deleteKiroSession, ensureKiroSession, listKiroSessions, readKiroEvents, readKiroMeta, updateKiroMeta } from "../utils/kiro-sessions.js";
import { deleteSession, filterSessions, formatTimestamp, listSessions, readSessionTitleAsync, } from "../utils/sessions.js";
import { buildExport, parseSaveArgs, readExportFile, readLogEvents, resolveUserPath, restoreId, writeExportFile, } from "../utils/session-export.js";
/** `dsh-kiro@<version>`, recorded inside every export for diagnostics. */
function exporterLabel() {
    try {
        const require = createRequire(import.meta.url);
        const version = require('../../package.json').version;
        return version === undefined ? 'dsh-kiro' : `dsh-kiro@${version}`;
    }
    catch {
        return 'dsh-kiro';
    }
}
function serviceOf(agentCtx, name) {
    const ctx = agentCtx.ctx;
    if (ctx === undefined || ctx === null)
        return undefined;
    const get = ctx.get;
    return typeof get === 'function' ? get.call(ctx, name) : undefined;
}
/**
 * 0.9.19：把"会切换会话"的 switchTo 延后一个 macrotask。host 的命令执行器
 * 在 handler 结束后向**命令开始时的会话**追加 command/done；若 handler 中途
 * dispose 了那个会话（detach），收尾追加会撞 store 所有权拒绝并以
 * `/chat failed` 覆盖真正的成功输出。先返回成功、再切换，切换完成后把最终
 * 说明以系统消息补进转录。
 */
function deferSessionSwitch(agent, label, run, successNote, errorIsResult = false) {
    setTimeout(() => {
        void (async () => {
            const result = await run();
            const controller = controllerOf(agent);
            const report = (text) => controller?.pushSystem?.(text);
            if (!result.ok && !errorIsResult) {
                report(`✗ ${label}: ${result.message}`);
                return;
            }
            if (successNote !== undefined)
                report(successNote);
            if (errorIsResult && !result.ok)
                report(result.message);
        })().catch((error) => {
            controllerOf(agent)?.pushSystem?.(`✗ ${label}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }, 0);
}
function controllerOf(agent) {
    return serviceOf(agent, 'kiroController');
}
function delegateServiceOf(agent) {
    const ctx = agent.ctx;
    if (ctx === null || typeof ctx !== 'object')
        return undefined;
    const get = ctx.get;
    if (typeof get !== 'function')
        return undefined;
    return get.call(ctx, 'kiroDelegate');
}
function switchServiceOf(agentCtx) {
    const ctx = agentCtx.ctx;
    if (ctx === undefined || ctx === null)
        return undefined;
    const get = ctx.get;
    return typeof get === 'function'
        ? get.call(ctx, 'kiroSessionSwitch')
        : undefined;
}
/** Truncate a title for one-line display (width-aware for CJK). */
function clipTitle(title, maxUnits = 48) {
    const oneLine = title.replace(/\s+/gu, ' ').trim();
    if (oneLine === '')
        return '';
    let units = 0;
    let out = '';
    for (const ch of oneLine) {
        const w = ch.charCodeAt(0) > 0xff ? 2 : 1;
        if (units + w > maxUnits - 1)
            return `${out}…`;
        units += w;
        out += ch;
    }
    return out;
}
/**
 * One-line description for a session row.
 *
 * Order: the durable title, then the first user message, then — for a session
 * that only ever ran slash commands (no message at all) — the commands it ran,
 * because a bare timestamp cannot tell two of those apart.
 */
export function summaryOf(session) {
    if (session.title !== '')
        return clipTitle(session.title);
    if (session.firstUser !== '')
        return clipTitle(session.firstUser);
    if (session.commands.length > 0)
        return `（无对话）· ${session.commands.length} 条命令`;
    return '';
}
/**
 * Best-effort one-line description of a session: the durable `session/title`
 * event (session-title-llm summarizes with the model), falling back to the
 * first user message excerpt.
 *
 * The log is read STRAIGHT FROM DISK (`readSessionTitle`). Going through the
 * platform's session query looked cleaner, but its persistence listing refuses
 * to load any log when the store holds a duplicate session id ("appears in
 * multiple project directories") or a log whose tail fails validation — and
 * then every row silently lost its title. The platform reader stays as a
 * second chance for whatever the file did not answer (forks, live sessions).
 */
async function loadTitles(agentCtx, ids, limit = 10) {
    const titles = new Map();
    const wanted = ids.slice(0, limit);
    const dirs = new Map(listSessions().map((row) => [row.id, row.dir]));
    const unresolved = [];
    // Scan the logs concurrently but off the render path: readSessionTitleAsync
    // awaits each frame, so the menu keeps repainting while titles stream in.
    const scanned = await Promise.all(wanted.map(async (id) => {
        const dir = dirs.get(id);
        if (dir === undefined)
            return { id, clipped: '' };
        return { id, clipped: summaryOf(await readSessionTitleAsync(dir)) };
    }));
    for (const { id, clipped } of scanned) {
        if (clipped !== '')
            titles.set(id, clipped);
        else
            unresolved.push(id);
    }
    if (unresolved.length === 0)
        return titles;
    // Through the runtime-provided bridge (see kiro-runtime index.tsx): a
    // direct agent-scope ctx.get('sessionQuery') hits a cordis shadow proxy
    // that breaks the engine's receiver.
    const ctx = agentCtx.ctx;
    const get = ctx?.get;
    const readSession = typeof get === 'function'
        ? get.call(ctx, 'kiroSessionReader')?.readSession
        : undefined;
    if (readSession === undefined)
        return titles;
    await Promise.all(unresolved.map(async (id) => {
        try {
            const snapshot = await readSession(id);
            let title = '';
            let firstUser = '';
            for (const event of snapshot.events ?? []) {
                if (event.type === 'session/title') {
                    const data = event.data;
                    if (typeof data?.title === 'string' && data.title.trim() !== '')
                        title = data.title;
                }
                if (firstUser === '' && event.type === 'user/message') {
                    const data = event.data;
                    if (data?.source?.kind === 'user' && Array.isArray(data.content)) {
                        const text = data.content
                            .filter((c) => typeof c === 'object' && c !== null && c.type === 'text')
                            .map((c) => c.text)
                            .join(' ')
                            .trim();
                        if (text !== '')
                            firstUser = text;
                    }
                }
            }
            const clipped = summaryOf({ title, firstUser, commands: [] });
            if (clipped !== '')
                titles.set(id, clipped);
        }
        catch {
            // unreadable log — no title for this row
        }
    }));
    return titles;
}
function parseSubcommand(input) {
    const trimmed = input.trim();
    if (trimmed === '')
        return { name: 'list', args: [] };
    const tokens = trimmed.split(/\s+/u);
    return { name: tokens[0] ?? 'list', args: tokens.slice(1) };
}
/** Render the listing table: one line per session, id · date · summary. */
function listText(rows, opts) {
    if (rows.length === 0) {
        return opts.all
            ? '(no sessions under $DSH_HOME/sessions)'
            : '(no sessions for the current working directory — pass `--all` to see every session on disk)';
    }
    const header = `${rows.length.toString().padStart(4)} session(s):`;
    const lines = [header];
    for (const row of rows.slice(0, 50)) {
        const date = formatTimestamp(row.createdAt);
        const title = opts.titles?.get(row.id) ?? '';
        const tail = title !== ''
            ? (opts.all ? `${title}  ${row.cwd}` : title)
            : (opts.all ? row.cwd : '');
        lines.push(`  ${row.id.padEnd(40)}  ${date}  ${tail}`.trimEnd());
    }
    if (rows.length > 50)
        lines.push(`  … and ${rows.length - 50} more`);
    return lines.join('\n');
}
/**
 * Hint for `/chat resume` without an id.
 *
 * It used to re-print the five most recent sessions, which duplicated the table
 * `/chat list` already prints. Point at the two ways to pick a session instead.
 */
export function resumeHint() {
    return [
        'usage: /chat resume <session-id>  —  在当前 TUI 内直接切换，无需重启',
        '  不知道 id？/chat list 看全部；直接 /chat ⏎ 菜单里也能选（最近 ' + PICKER_SESSIONS + ' 个）',
    ].join('\n');
}
/** How many recent sessions the option menu offers (before height fitting). */
export const PICKER_SESSIONS = 20;
export function chatListBridge(cwd = process.cwd(), currentId) {
    // 1.4.10：按【最后活跃】排序 + 当前会话标记 + 子会话分组置底
    const own = listKiroSessions(cwd);
    const ownTitles = new Map();
    for (const row of own) {
        const title = row.title !== '' ? row.title : row.firstUser;
        if (title !== '')
            ownTitles.set(row.id, title);
    }
    const hostRows = filterSessions(listSessions()).filter((row) => !ownTitles.has(row.id));
    const toRow = (input) => ({
        id: input.id,
        title: input.title !== '' ? input.title : (input.firstUser !== undefined && input.firstUser !== '' ? input.firstUser : '(未命名会话)'),
        when: formatTimestamp(input.createdAt),
        active: formatTimestamp(input.lastActive ?? input.createdAt),
        isCurrent: currentId !== undefined && input.id === currentId,
        isSub: input.parent !== undefined || input.id.startsWith('sub-'),
    });
    const merged = [
        ...own.map((row) => toRow({
            id: row.id,
            createdAt: row.createdAt,
            lastActive: row.lastActive,
            title: row.title,
            firstUser: row.firstUser,
            parent: row.parent,
        })),
        ...hostRows.map((row) => toRow({
            id: row.id,
            createdAt: row.createdAt,
            title: '',
            firstUser: '',
        })),
    ].sort((a, b) => {
        // 当前会话永远第一；主会话在前、子会话置底（组内保持原序）
        if (a.isCurrent !== b.isCurrent)
            return a.isCurrent ? -1 : 1;
        if (a.isSub !== b.isSub)
            return a.isSub ? 1 : -1;
        return 0;
    });
    const untitled = merged.filter((row) => row.title === '(未命名会话)').length;
    return {
        total: merged.length,
        // picker 面板只展示预算内的行（chatPickerRows 已按 当前→主→子 排好序）
        sessions: merged.slice(0, PICKER_SESSIONS),
        untitled,
    };
}
/**
 * Load the one-line titles for the sessions the option menu shows, keyed by
 * id (`session/title`, falling back to the first user message). An empty map
 * means the reader is unavailable — the rows then show the timestamp only.
 */
export async function chatTitlesBridge(runtimeCtx, ids) {
    return loadTitles({ ctx: runtimeCtx }, ids, PICKER_SESSIONS);
}
const SAVE_USAGE = [
    'Usage: /chat save <PATH> [-f|--force]',
    '',
    'Arguments:',
    '  <PATH>  Path where the chat session will be saved',
    '',
    'Options:',
    '  -f, --force  Force overwrite if file already exists',
    '  -h, --help   Print help',
].join('\n');
const LOAD_USAGE = [
    'Usage: /chat load <PATH> [--no-continue]',
    '',
    'Arguments:',
    '  <PATH>  Path to the chat session file to load',
    '',
    'Options:',
    '  --no-continue  Restore without asking the model to continue',
    '  -h, --help     Print help',
].join('\n');
export const chatCommand = {
    name: 'chat',
    description: 'Manage sessions: list, resume, switch, delete',
    input: { hint: '<list|resume|new|delete> [args]' },
    handler: async ({ agent, rawInput }) => {
        const { name: sub, args } = parseSubcommand(rawInput);
        switch (sub) {
            case 'new': {
                const service = switchServiceOf(agent);
                if (service === undefined) {
                    return { kind: 'error', text: '/chat new: 会话切换服务不可用' };
                }
                // 0.9.25：自有存储开新会话（重置驱动/转录 + 新 id）——不经 host
                // store（L2 根因），无需延后切换。
                if (service.ownNew !== undefined) {
                    const id = service.ownNew();
                    return { kind: 'success', text: `◇ 已开启新会话 ${id}（自有存储）。` };
                }
                deferSessionSwitch(agent, '/chat new', () => service.switchTo(undefined), '◇ 已开启新会话。');
                return { kind: 'success', text: '◇ 正在开启新会话…' };
            }
            case 'list':
            case '': {
                const all = args.includes('--all');
                const summaries = listSessions();
                const filtered = all ? summaries : filterSessions(summaries);
                // The table prints up to 50 rows; load a summary for ALL of them (it
                // used to stop at 10, so later rows showed nothing even when titled).
                const titles = await loadTitles(agent, filtered.slice(0, 50).map((r) => r.id), 50);
                // 0.9.25：自有存储行并入（/chat new 的会话都在自有存储里——不并入
                // 就会"丢失"）。自有行标题直接来自 meta，排在最前（新者优先）。
                const ownRows = listKiroSessions(process.cwd(), process.cwd())
                    .map((row) => ({ id: row.id, createdAt: row.createdAt, cwd: row.cwd, title: row.title, firstUser: row.firstUser, ...(row.parent !== undefined ? { parent: row.parent } : {}) }));
                const ownTitles = new Map();
                for (const row of ownRows) {
                    // S3b：子会话标题加 parent 标记（一眼看出是委派产物）
                    const mark = row.parent !== undefined ? '〔子〕' : '';
                    if (row.title !== '' || row.firstUser !== '')
                        ownTitles.set(row.id, `${mark}${row.title !== '' ? row.title : row.firstUser}`);
                }
                const merged = new Map([...ownTitles, ...titles]);
                const seen = new Set(ownRows.map((r) => r.id));
                const hostOnly = filtered.filter((r) => !seen.has(r.id));
                const combined = [...ownRows, ...hostOnly].sort((a, b) => b.createdAt - a.createdAt);
                return { kind: 'success', text: listText(combined, { all, titles: merged }) };
            }
            case 'resume': {
                const id = args[0];
                if (id === undefined)
                    return { kind: 'success', text: resumeHint() };
                const service = switchServiceOf(agent);
                if (service === undefined) {
                    return { kind: 'error', text: '/chat resume: 会话切换服务不可用' };
                }
                // 0.9.25：自有存储优先（/chat new 的会话都在这里）
                if (service.ownResume !== undefined && readKiroMeta(process.cwd(), id) !== undefined) {
                    const resumed = service.ownResume(id);
                    return resumed.ok
                        ? { kind: 'success', text: resumed.message }
                        : { kind: 'error', text: resumed.message };
                }
                deferSessionSwitch(agent, '/chat resume', () => service.switchTo(id), undefined, true);
                return { kind: 'success', text: '◇ 正在恢复会话…' };
            }
            case 'rename': {
                // 0.9.25：改自有会话标题（/chat 列表与 picker 直接读 meta.title）
                const target = args[0];
                const title = args.slice(1).join(' ').trim();
                if (target === undefined || title === '') {
                    return { kind: 'success', text: 'usage: /chat rename <session-id> <新标题>' };
                }
                if (readKiroMeta(process.cwd(), target) === undefined) {
                    return { kind: 'error', text: `/chat rename: 自有存储中没有 ${target}（平台会话标题不可改）` };
                }
                updateKiroMeta(process.cwd(), target, { title });
                return { kind: 'success', text: `✔ 已将 ${target} 标题改为「${title}」` };
            }
            case 'retitles': {
                // 1.2.1：批量语义标题（走模型，对自有存储全部会话各一次小调用）
                const service = delegateServiceOf(agent);
                if (service?.retitlesAll === undefined) {
                    return { kind: 'error', text: '/chat retitles: 语义标题服务不可用' };
                }
                const result = await service.retitlesAll();
                const lines = [
                    `✔ 语义标题批量完成：成功 ${result.done} · 失败/跳过 ${result.failed}`,
                    ...result.notes.map((n) => `  ${n}`),
                ];
                return { kind: 'success', text: lines.join('\n') };
            }
            case 'delete': {
                const target = args[0];
                if (target === undefined)
                    return { kind: 'success', text: 'usage: /chat delete <session-id>' };
                // 0.9.25：自有存储优先，回落平台 store
                if (deleteKiroSession(process.cwd(), target)) {
                    return { kind: 'success', text: `deleted session ${target}（自有存储）` };
                }
                const removed = deleteSession(target);
                return removed
                    ? { kind: 'success', text: `deleted session ${target}` }
                    : { kind: 'error', text: `no session found for "${target}"` };
            }
            case 'save': {
                // kiro-cli shape: /chat save <PATH> [-f|--force]
                // Paths may contain spaces ("deepseek harness work zone"): tokenize
                // quote-aware, then join every non-flag token back into one path.
                const tokens = tokenizeArgs(args.join(' '));
                const parsed = parseSaveArgs(tokens);
                if (parsed.help)
                    return { kind: 'success', text: SAVE_USAGE };
                const pathTokens = tokens.filter((token) => !token.startsWith('-'));
                const pathArg = pathTokens.length > 0 ? joinPathTokens(pathTokens) : parsed.path;
                if (pathArg === undefined) {
                    return { kind: 'error', text: `error: the following required arguments were not provided:\n  <PATH>\n\n${SAVE_USAGE}` };
                }
                const info = serviceOf(agent, 'kiroSessionInfo');
                const currentId = info?.currentId();
                if (currentId === undefined) {
                    return { kind: 'error', text: '/chat save: 拿不到当前会话 id（运行时未就绪）' };
                }
                // 0.9.25：自有存储优先——当前 kiro 会话在自有存储里就直接导出
                // （新 host 懒持久化下平台日志不可靠，自有 events.jsonl 才是权威）。
                const ownId = switchServiceOf(agent)?.ownCurrent?.();
                const ownMeta = ownId !== undefined ? readKiroMeta(process.cwd(), ownId) : undefined;
                if (ownMeta !== undefined) {
                    const events = readKiroEvents(process.cwd(), ownMeta.id);
                    const target = resolveUserPath(pathArg);
                    try {
                        writeExportFile(target, buildExport({
                            id: ownMeta.id,
                            createdAt: ownMeta.createdAt,
                            cwd: ownMeta.cwd,
                            title: ownMeta.title !== '' ? ownMeta.title : ownMeta.firstUser,
                            events: events,
                            exporter: exporterLabel(),
                        }), parsed.force);
                    }
                    catch (error) {
                        return { kind: 'error', text: `/chat save: ${error instanceof Error ? error.message : String(error)}` };
                    }
                    return {
                        kind: 'success',
                        text: [
                            `✔ 已导出会话状态到 ${target}`,
                            `  事件 ${events.length} 条 · 会话 ${ownMeta.id}（自有存储）`,
                            `  以后恢复用：/chat load ${target}`,
                        ].join('\n'),
                    };
                }
                const summaryRow = listSessions().find((row) => row.id === currentId);
                if (summaryRow === undefined) {
                    // 0.9.19：新 host 懒持久化——空白会话没有磁盘日志可导出。如实提示
                    // （发一条消息后日志落盘，save 即可用）。
                    return { kind: 'error', text: `/chat save: 当前会话 ${currentId} 还不在磁盘上（先发一条消息）` };
                }
                // Flush first: the log on disk lags the live transcript until a write
                // lands, and the export reads the log.
                await info?.flush();
                const events = readLogEvents(summaryRow.dir);
                if (events.length === 0) {
                    return { kind: 'error', text: `/chat save: ${summaryRow.dir} 里读不到事件` };
                }
                const { title, firstUser, commands } = await readSessionTitleAsync(summaryRow.dir);
                const target = resolveUserPath(pathArg);
                try {
                    writeExportFile(target, buildExport({
                        id: currentId,
                        createdAt: summaryRow.createdAt,
                        cwd: summaryRow.cwd,
                        title: summaryOf({ title, firstUser, commands }),
                        events,
                        exporter: exporterLabel(),
                    }), parsed.force);
                }
                catch (error) {
                    return { kind: 'error', text: `/chat save: ${error instanceof Error ? error.message : String(error)}` };
                }
                return {
                    kind: 'success',
                    text: [
                        `✔ 已导出会话状态到 ${target}`,
                        `  事件 ${events.length} 条 · 会话 ${currentId}`,
                        `  以后恢复用：/chat load ${target}`,
                    ].join('\n'),
                };
            }
            case 'load': {
                const tokens = tokenizeArgs(args.join(' '));
                const pathTokens = tokens.filter((token) => !token.startsWith('-'));
                const target = pathTokens.length > 0 ? joinPathTokens(pathTokens) : undefined;
                if (target === undefined) {
                    return { kind: 'error', text: `error: the following required arguments were not provided:\n  <PATH>\n\n${LOAD_USAGE}` };
                }
                const noContinue = args.includes('--no-continue');
                const path = resolveUserPath(target);
                let doc;
                try {
                    doc = readExportFile(path);
                }
                catch (error) {
                    return { kind: 'error', text: `/chat load: ${error instanceof Error ? error.message : String(error)}` };
                }
                const service = switchServiceOf(agent);
                if (service === undefined) {
                    return { kind: 'error', text: '/chat load: 会话切换服务不可用' };
                }
                // Reuse the exported id when it is free; a second session with the same
                // id in another project dir breaks the platform's whole store listing.
                // 0.9.25：占用集合合并平台行 + 自有行 + 当前活会话 id。
                const taken = new Set([
                    ...listSessions().map((row) => row.id),
                    ...listKiroSessions(process.cwd()).map((row) => row.id),
                ]);
                const liveId = switchServiceOf(agent)?.ownCurrent?.();
                if (liveId !== undefined)
                    taken.add(liveId);
                const { id, reused } = restoreId(doc.session.id, taken, () => `session-${randomUUID()}`);
                const cwd = process.cwd();
                const createdAt = reused ? doc.session.createdAt : Date.now();
                ensureKiroSession(cwd, id, cwd, createdAt);
                {
                    const eventsFile = join(cwd, '.dsh-kiro', 'sessions', id, 'events.jsonl');
                    const lines = doc.events.map((e) => JSON.stringify(e)).join('\n');
                    writeFileSync(eventsFile, lines.length > 0 ? `${lines}\n` : '', 'utf8');
                }
                updateKiroMeta(cwd, id, {
                    title: typeof doc.session.title === 'string' ? doc.session.title : '',
                });
                const notes = [
                    `✔ 已从 ${path} 恢复会话（自有存储）`,
                    `  ${reused ? `沿用原会话 id ${id}` : `原 id ${doc.session.id} 已存在，改用新 id ${id}`}`,
                    `  事件 ${doc.events.length} 条 · 导出时间 ${formatTimestamp(doc.savedAt)}`,
                ];
                // 0.9.25：恢复回自有存储 + 同步 ownResume（不经 host store）。
                // kiro-cli re-drives the conversation right after a load; `--no-continue`
                // keeps the restored transcript quiet if the user would rather look first.
                const resumed = service.ownResume !== undefined
                    ? service.ownResume(id)
                    : { ok: false, message: 'ownResume 不可用', total: 0 };
                if (!resumed.ok) {
                    return { kind: 'error', text: `/chat load: ${resumed.message}` };
                }
                notes.push(resumed.message);
                const submit2 = noContinue ? undefined : serviceOf(agent, 'kiroRetry');
                if (submit2 !== undefined) {
                    setTimeout(() => {
                        try {
                            submit2.submit('继续');
                        }
                        catch (error) {
                            const report = serviceOf(agent, 'kiroController');
                            report?.pushSystem?.(`✗ 自动继续发送失败：${error instanceof Error ? error.message : String(error)}`);
                        }
                    }, 0);
                }
                return { kind: 'success', text: notes.join('\n') };
            }
            case 'help':
                return {
                    kind: 'success',
                    text: [
                        '/chat <list|resume|new|save|load|delete|rename|retitles> [args]',
                        '  list [--all]        list sessions for this cwd (or all with --all)',
                        '  resume <id>         在当前 TUI 内切换到该会话（回放最近 300 条事件）',
                        '  new                 存盘当前会话并开启新会话',
                        '  save <path> [-f]    把当前会话导出成自包含 JSON（-f 覆盖同名文件）',
                        '  load <path>         从 JSON 恢复会话（默认自动接着聊，--no-continue 关闭）',
                        '  delete <id>         删除一个存盘会话',
                    ].join('\n'),
                };
            default:
                return { kind: 'success', text: `unknown subcommand: ${sub}. Try /chat help.` };
        }
    },
};
export { listText };
//# sourceMappingURL=chat.js.map