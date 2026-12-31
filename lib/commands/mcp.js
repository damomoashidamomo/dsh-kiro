/**
 * `/mcp` — 列出/启用/禁用 MCP 服务器（1.4.13）。
 *
 * 数据源：宿主工具注册表（ctx.tools.schemas）中 `mcp__<server>__<tool>`
 * 前缀的工具，按服务器分组；启用/禁用写 tools.json `disabledServers`
 * （组装层实时过滤，无需重启）。
 *
 * @module @damomoashidamomo/dsh-kiro/commands/mcp
 */
import { loadToolsSettings, saveToolsSettings } from "../runtime/tool-settings.js";
const MCP_TOOL_RE = /^mcp__([a-zA-Z0-9_-]+)__([a-zA-Z0-9_-]+)$/u;
function depsOf(agent) {
    const ctx = agent.ctx;
    if (ctx === null || typeof ctx !== 'object')
        return undefined;
    const tools = ctx.tools;
    if (tools?.schemas === undefined)
        return undefined;
    return { schemas: () => tools.schemas() };
}
/** 把全部 MCP 工具按服务器分组的清单（list 用）。 */
export function groupMcpTools(all, disabledServers = []) {
    const grouped = new Map();
    for (const schema of all) {
        const m = MCP_TOOL_RE.exec(schema.name);
        if (m === null)
            continue;
        const server = m[1] ?? '';
        const list = grouped.get(server) ?? [];
        list.push(m[2] ?? '');
        grouped.set(server, list);
    }
    const disabled = new Set(disabledServers);
    return [...grouped.entries()]
        .map(([server, tools]) => ({ server, tools: tools.sort(), disabled: disabled.has(server) }))
        .sort((a, b) => a.server.localeCompare(b.server));
}
export const mcpCommand = {
    name: 'mcp',
    description: 'List / enable / disable MCP servers and their tools',
    input: { hint: '[list] | enable <server> | disable <server>' },
    handler: async ({ agent, rawInput }) => {
        const ctx = agent.ctx;
        const deps = depsOf(agent);
        if (deps === undefined) {
            return { kind: 'error', text: '/mcp: 工具注册表不可用（需在 kiro-loop 会话内）' };
        }
        const settings = loadToolsSettings();
        const arg = rawInput.trim();
        const [verb, target] = arg.split(/\s+/u);
        if (verb === undefined || verb === '' || verb === 'list') {
            const groups = groupMcpTools(deps.schemas(), settings.disabledServers ?? []);
            if (groups.length === 0) {
                return {
                    kind: 'success',
                    text: [
                        'MCP 服务器：无（未连接任何服务器）',
                        '接入方式：cordis.patch.yml 追加 dsh-mcp-client 条目（stdio 或 streamable-http），',
                        '工具以 mcp__<server>__<tool> 进入工具面。参考：templates/mcp/（dsh-doc）。',
                    ].join('\n'),
                };
            }
            const lines = [`MCP 服务器（${groups.length} 个）：`];
            for (const group of groups) {
                const state = group.disabled ? '⛔ 已禁用' : '✅ 启用';
                lines.push(`  ${state} ${group.server} — ${group.tools.length} 个工具`);
                for (const tool of group.tools.slice(0, 6))
                    lines.push(`      · mcp__${group.server}__${tool}`);
                if (group.tools.length > 6)
                    lines.push(`      · …共 ${group.tools.length} 个`);
            }
            lines.push('启用/禁用：/mcp enable|disable <server>（禁用即时生效于后续回合）');
            return { kind: 'success', text: lines.join('\n') };
        }
        if ((verb === 'enable' || verb === 'disable') && target !== undefined && target !== '') {
            const groups = groupMcpTools(deps.schemas(), settings.disabledServers ?? []);
            const known = groups.find((g) => g.server === target);
            if (known === undefined) {
                return { kind: 'error', text: `/mcp: 未找到服务器 "${target}"（/mcp list 查看已连接）` };
            }
            const current = new Set(settings.disabledServers ?? []);
            if (verb === 'disable')
                current.add(target);
            else
                current.delete(target);
            saveToolsSettings({ ...settings, disabledServers: [...current].sort() });
            const state = verb === 'disable' ? '⛔ 已禁用' : '✅ 已启用';
            return { kind: 'success', text: `${state} MCP 服务器 "${target}"（${known.tools.length} 个工具）——后续回合即时生效` };
        }
        return { kind: 'error', text: 'usage: /mcp [list] | /mcp enable|disable <server>' };
    },
};
//# sourceMappingURL=mcp.js.map