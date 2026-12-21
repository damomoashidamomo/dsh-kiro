/**
 * Legacy settings.yaml reader for the `llm-pi-ai` provider catalog.
 *
 * DSH 0.2.2 removed `settings.yaml` (renamed to `settings.yaml.imported` by
 * dsh-settings' importLegacyDocument) and migrated only some sections into the
 * profile patch document. The `llm-pi-ai` providers block did not migrate, so
 * the /model picker lost its catalog. This reader parses the section straight
 * from the file — a targeted indentation walk, not a general YAML parser.
 *
 * @module @damomoashidamomo/dsh-kiro/utils/settings-legacy
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
/** Strip a trailing comment (` # …`) — naive, but `#` in quoted values is rare in this section. */
function stripComment(line) {
    const hash = line.indexOf(' #');
    return (hash === -1 ? line : line.slice(0, hash)).trimEnd();
}
/** Indentation width (spaces; tabs counted as 2 — settings files use spaces). */
function indentOf(line) {
    let width = 0;
    for (const ch of line) {
        if (ch === ' ')
            width += 1;
        else if (ch === '\t')
            width += 2;
        else
            break;
    }
    return width;
}
/**
 * Parse the `llm-pi-ai:` section of a settings.yaml document into the picker
 * catalog shape. Tolerates comments, blank lines, and extra sibling keys;
 * `reasoningEfforts` maps and unknown sub-keys are ignored.
 */
export function parseLlmPiAiSection(yaml) {
    const lines = yaml.split('\n');
    let start = -1;
    let baseIndent = 0;
    for (let i = 0; i < lines.length; i += 1) {
        const line = stripComment(lines[i] ?? '');
        if (line.trim() === '')
            continue;
        if (/^llm-pi-ai:\s*$/u.test(line)) {
            start = i;
            baseIndent = indentOf(line);
            break;
        }
    }
    if (start === -1)
        return undefined;
    const providers = {};
    let route;
    let inModels = false;
    let currentModel;
    const pushModel = (routeKey, model) => {
        const provider = providers[routeKey];
        if (provider === undefined)
            return;
        providers[routeKey] = { ...provider, models: [...provider.models, model] };
    };
    const replaceLastModel = (routeKey, model) => {
        const provider = providers[routeKey];
        if (provider === undefined || provider.models.length === 0)
            return;
        const models = [...provider.models];
        models[models.length - 1] = model;
        providers[routeKey] = { ...provider, models };
    };
    for (let i = start + 1; i < lines.length; i += 1) {
        const raw = lines[i] ?? '';
        const line = stripComment(raw);
        if (line.trim() === '')
            continue;
        const indent = indentOf(line);
        if (indent <= baseIndent && line.trim() !== '')
            break; // left the llm-pi-ai section
        const trimmed = line.trim();
        const contentIndent = indent;
        // 列表条目（`- id: x` / `- name: y` / `name: y`）——归属当前 model
        if (inModels && /^-\s+/u.test(trimmed)) {
            const rest = trimmed.replace(/^-\s+/u, '');
            const idMatch = /^id:\s*(.+)$/u.exec(rest);
            if (idMatch !== null && idMatch[1] !== undefined && route !== undefined) {
                currentModel = { id: idMatch[1].trim() };
                pushModel(route, currentModel);
                continue;
            }
            const nameMatch = /^name:\s*(.+)$/u.exec(rest);
            if (nameMatch !== null && nameMatch[1] !== undefined && currentModel !== undefined && route !== undefined) {
                currentModel = { ...currentModel, name: nameMatch[1].trim() };
                replaceLastModel(route, currentModel);
                continue;
            }
            continue;
        }
        const kv = /^([^:\s][^:]*):\s*(.*)$/u.exec(trimmed);
        if (kv === null)
            continue;
        const key = kv[1]?.trim() ?? '';
        const value = kv[2]?.trim() ?? '';
        if (contentIndent === baseIndent + 2 && key === 'providers')
            continue;
        // provider 路由键（缩进 base+4）：无论是否在 models 列表里，都开启新路由
        if (contentIndent === baseIndent + 4) {
            route = key;
            providers[route] = { displayName: undefined, models: [] };
            inModels = false;
            currentModel = undefined;
            continue;
        }
        if (route !== undefined && contentIndent > baseIndent + 4 && key === 'displayName') {
            const provider = providers[route];
            if (provider !== undefined)
                providers[route] = { ...provider, displayName: value };
            continue;
        }
        // 1.4.5 修复：provider 级连接字段（此前无分支处理 → 静默丢失 →
        // 原生路由对全部 provider 失效，流量全走平台回退）
        if (route !== undefined && contentIndent > baseIndent + 4 && !inModels
            && (key === 'apiKeyEnv' || key === 'api' || key === 'baseURL')) {
            const provider = providers[route];
            if (provider !== undefined)
                providers[route] = { ...provider, [key]: value };
            continue;
        }
        if (route !== undefined && key === 'models') {
            inModels = true;
            currentModel = undefined;
            continue;
        }
        if (inModels) {
            // models 列表内部：name/续行归属当前 model；reasoningEfforts 是
            // 档位声明嵌套映射（收集后续更深缩进的 `档位: 档位` 键）
            if (key === 'reasoningEfforts' && currentModel !== undefined && route !== undefined) {
                const efforts = [];
                let j = i + 1;
                let mapIndent = -1;
                for (; j < lines.length; j += 1) {
                    const l = stripComment(lines[j] ?? '');
                    if (l.trim() === '')
                        continue;
                    const ind = indentOf(l);
                    if (ind <= indent)
                        break;
                    if (mapIndent === -1)
                        mapIndent = ind;
                    if (ind < mapIndent)
                        break;
                    const kv2 = /^([^:\s][^:]*):\s*(.*)$/u.exec(l.trim());
                    if (kv2 !== null)
                        efforts.push(kv2[1]?.trim() ?? '');
                }
                if (efforts.length > 0) {
                    currentModel = { ...currentModel, reasoningEfforts: efforts };
                    replaceLastModel(route, currentModel);
                }
                i = j - 1;
                continue;
            }
            if (key === 'name' && currentModel !== undefined && route !== undefined) {
                currentModel = { ...currentModel, name: value };
                replaceLastModel(route, currentModel);
            }
            continue;
        }
    }
    if (Object.keys(providers).length === 0)
        return undefined;
    return { providers };
}
/** The settings document candidates, newest migration state first. */
export function settingsDocumentCandidates(dshRoot = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
    return [
        join(dshRoot, 'settings.yaml'),
        join(dshRoot, 'settings.yaml.imported'),
    ];
}
/**
 * Read the llm-pi-ai provider catalog from the settings document. Returns
 * undefined when neither file exists or neither carries the section.
 */
export function readLlmPiAiCatalog(dshRoot = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
    for (const file of settingsDocumentCandidates(dshRoot)) {
        if (!existsSync(file))
            continue;
        try {
            const parsed = parseLlmPiAiSection(readFileSync(file, 'utf8'));
            if (parsed !== undefined)
                return parsed;
        }
        catch {
            // unreadable file — try the next candidate
        }
    }
    return undefined;
}
//# sourceMappingURL=settings-legacy.js.map