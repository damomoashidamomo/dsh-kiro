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

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync , statSync } from 'node:fs'
import { join } from 'node:path'

export interface KiroSessionMeta {
  readonly id: string
  readonly createdAt: number
  readonly cwd: string
  title: string
  firstUser: string
  /** S3b：派生本会话的父会话 id（delegate 子会话标注）。 */
  parent?: string
}

export interface KiroSessionRow {
  readonly id: string
  readonly createdAt: number
  /** 1.4.10：最后活跃时间（events.jsonl mtime；无事件 = 创建时间）。 */
  readonly lastActive: number
  readonly cwd: string
  readonly title: string
  readonly firstUser: string
  /** S3b：派生本会话的父会话 id（delegate 子会话才有）。 */
  readonly parent?: string
  /** 'own' = 本自有存储；'host' = 平台 store（仅列表合并时出现）。 */
  readonly source: 'own'
}

export interface KiroSessionEvent {
  readonly type: string
  readonly seq?: number
  readonly time?: number
  readonly data?: unknown
}

export function kiroSessionsRoot(workspaceRoot: string): string {
  return join(workspaceRoot, '.dsh-kiro', 'sessions')
}

function sessionDir(workspaceRoot: string, id: string): string {
  return join(kiroSessionsRoot(workspaceRoot), id)
}

function metaPath(workspaceRoot: string, id: string): string {
  return join(sessionDir(workspaceRoot, id), 'meta.json')
}

function eventsPath(workspaceRoot: string, id: string): string {
  return join(sessionDir(workspaceRoot, id), 'events.jsonl')
}

/** 创建会话目录 + meta + session 头事件（幂等；已存在则原样返回）。 */
export function ensureKiroSession(workspaceRoot: string, id: string, cwd: string, createdAt = Date.now()): KiroSessionMeta {
  const dir = sessionDir(workspaceRoot, id)
  if (!existsSync(metaPath(workspaceRoot, id))) {
    mkdirSync(dir, { recursive: true })
    const meta: KiroSessionMeta = { id, createdAt, cwd, title: '', firstUser: '' }
    writeFileSync(metaPath(workspaceRoot, id), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
    if (!existsSync(eventsPath(workspaceRoot, id))) {
      // 头事件用平铺形状（type/id/createdAt/cwd 顶层）——与导出校验
      // （events[0] 必须是带 id 的 session 行）一致。
      const header = { type: 'session', id, createdAt, cwd, isSeeded: false, delegationDepth: 0 }
      writeFileSync(eventsPath(workspaceRoot, id), `${JSON.stringify(header)}\n`, 'utf8')
    }
  }
  return JSON.parse(readFileSync(metaPath(workspaceRoot, id), 'utf8')) as KiroSessionMeta
}

/** 追加一个会话事件（自动确保会话存在）。 */
export function appendKiroEvent(workspaceRoot: string, id: string, event: KiroSessionEvent): void {
  ensureKiroSession(workspaceRoot, id, process.cwd())
  writeFileSync(eventsPath(workspaceRoot, id), `${JSON.stringify(event)}\n`, { encoding: 'utf8', flag: 'a' })
}

/** 读全部事件（含 session 头）。文件缺失返回 []。 */
export function readKiroEvents(workspaceRoot: string, id: string): KiroSessionEvent[] {
  const file = eventsPath(workspaceRoot, id)
  if (!existsSync(file)) return []
  const out: KiroSessionEvent[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as KiroSessionEvent
      if (typeof parsed?.type === 'string') out.push(parsed)
    } catch {
      // 尾部半行——跳过
    }
  }
  return out
}

export function readKiroMeta(workspaceRoot: string, id: string): KiroSessionMeta | undefined {
  const file = metaPath(workspaceRoot, id)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as KiroSessionMeta
  } catch {
    return undefined
  }
}

export function updateKiroMeta(workspaceRoot: string, id: string, patch: { title?: string; firstUser?: string; parent?: string }): void {
  const meta = readKiroMeta(workspaceRoot, id)
  if (meta === undefined) return
  const next = { ...meta, ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.firstUser !== undefined ? { firstUser: patch.firstUser } : {}), ...(patch.parent !== undefined ? { parent: patch.parent } : {}) }
  writeFileSync(metaPath(workspaceRoot, id), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
}

/** events.jsonl 的 mtime（无文件时退回 meta mtime）——最后活跃时间。 */
function eventsMtime(sessionDir: string): number {
  try {
    return statSync(join(sessionDir, 'events.jsonl')).mtimeMs
  } catch {
    try {
      return statSync(join(sessionDir, 'meta.json')).mtimeMs
    } catch {
      return 0
    }
  }
}

/** 列出某工作区的自有会话（meta 就绪的），新者在前。 */
export function listKiroSessions(workspaceRoot: string, cwd?: string): KiroSessionRow[] {
  const root = kiroSessionsRoot(workspaceRoot)
  if (!existsSync(root)) return []
  const rows: KiroSessionRow[] = []
  for (const entry of readdirSync(root)) {
    const meta = readKiroMeta(workspaceRoot, entry)
    if (meta === undefined) continue
    if (cwd !== undefined && meta.cwd !== cwd) continue
    rows.push({
      id: meta.id,
      createdAt: meta.createdAt,
      cwd: meta.cwd,
      title: meta.title !== '' ? meta.title : meta.firstUser,
      firstUser: meta.firstUser,
      ...(meta.parent !== undefined ? { parent: meta.parent } : {}),
      lastActive: eventsMtime(join(root, entry)),
      source: 'own',
    })
  }
  rows.sort((a, b) => b.createdAt - a.createdAt)
  return rows
}

export function deleteKiroSession(workspaceRoot: string, id: string): boolean {
  const dir = sessionDir(workspaceRoot, id)
  if (!existsSync(dir)) return false
  rmSync(dir, { recursive: true, force: true })
  return true
}
