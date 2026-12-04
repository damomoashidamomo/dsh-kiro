/**
 * kiro-file-search — 自有工作区文件补全扫描器（0.9.25 Phase C2）。
 *
 * 替代 host file-reference-local（0.2.2 插件行依赖）——@ 补全不再依赖任何
 * host 插件。有界深度 walk + 排除目录 + 相关性排序（前缀 > 子串 > 子序列）。
 *
 * @module @damomoashidamomo/dsh-kiro/utils/kiro-file-search
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
const SKIP_DIRS = new Set([
    '.git', '.dsh-kiro', '.kiro', 'node_modules', 'dist', 'build', 'target',
    'out', '.venv', 'venv', '__pycache__', '.next', 'coverage', '.cache',
    '.idea', '.vscode', 'vendor',
]);
const MAX_DEPTH = 7;
const MAX_RESULTS = 30;
function walk(cwd, query, out) {
    const lower = query.toLowerCase();
    const scored = [];
    const visit = (dir, depth) => {
        if (depth > MAX_DEPTH || scored.length > 2000)
            return;
        let entries;
        try {
            entries = readdirSync(dir);
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (SKIP_DIRS.has(entry))
                continue;
            const full = join(dir, entry);
            let isDir = false;
            try {
                isDir = statSync(full).isDirectory();
            }
            catch {
                continue;
            }
            const rel = relative(cwd, full).replace(/\\/gu, '/');
            if (isDir) {
                if (lower !== '' && entry.toLowerCase().includes(lower)) {
                    scored.push({ rel: `${rel}/`, score: entry.toLowerCase().startsWith(lower.toLowerCase()) ? 2 : 1 });
                }
                visit(full, depth + 1);
                continue;
            }
            if (lower === '' || entry.toLowerCase().includes(lower)) {
                scored.push({ rel, score: entry.toLowerCase().startsWith(lower.toLowerCase()) ? 3 : 1 });
            }
        }
    };
    visit(cwd, 0);
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
    for (const { rel } of scored.slice(0, MAX_RESULTS)) {
        out.push({ insert: `${rel} `, label: rel, hint: 'file' });
    }
}
/** @ 补全：返回工作区内与 query 匹配的文件/目录（最多 30 个）。 */
export function searchWorkspaceFiles(cwd, query) {
    const out = [];
    try {
        walk(cwd, query.trim(), out);
    }
    catch {
        // 扫描失败 → 空结果（不阻塞输入）
    }
    return out;
}
//# sourceMappingURL=kiro-file-search.js.map