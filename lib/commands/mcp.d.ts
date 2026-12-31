/**
 * `/mcp` — 列出/启用/禁用 MCP 服务器（1.4.13）。
 *
 * 数据源：宿主工具注册表（ctx.tools.schemas）中 `mcp__<server>__<tool>`
 * 前缀的工具，按服务器分组；启用/禁用写 tools.json `disabledServers`
 * （组装层实时过滤，无需重启）。
 *
 * @module @damomoashidamomo/dsh-kiro/commands/mcp
 */
import type { CommandDefinition } from '@deepseek-ai/dsh-commands';
interface McpToolSchema {
    readonly name: string;
}
/** 把全部 MCP 工具按服务器分组的清单（list 用）。 */
export declare function groupMcpTools(all: readonly McpToolSchema[], disabledServers?: readonly string[]): {
    server: string;
    tools: string[];
    disabled: boolean;
}[];
export declare const mcpCommand: CommandDefinition;
export {};
