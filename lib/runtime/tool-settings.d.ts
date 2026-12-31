/**
 * toolsSettings matrix (P2, kiro-cli-compatible): per-tool allow/deny rules
 * evaluated BEFORE the platform tool pipeline — deny-first, anchored command
 * regex (kiro-cli semantics: patterns must match the whole command), gitignore-style
 * path globs, and autoAllowReadonly for read-only shell commands.
 *
 * File: `.dsh-kiro/tools.json`
 *   { "tools": {
 *       "bash": { "allowedCommands": ["git status"], "deniedCommands": ["rm .*"],
 *                 "autoAllowReadonly": true },
 *       "write": { "allowedPaths": ["./src/**"], "deniedPaths": ["**" + "/.env"] } } }
 *
 * Decision: 'allow' skips the approval prompt (matrix already consented),
 * 'deny' refuses without executing, 'prompt' defers to the platform approval
 * waterfall unchanged.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/tool-settings
 */
/** One tool's rules. */
export interface ToolRule {
    readonly allowedCommands?: readonly string[];
    readonly deniedCommands?: readonly string[];
    readonly allowedPaths?: readonly string[];
    readonly deniedPaths?: readonly string[];
    readonly autoAllowReadonly?: boolean;
}
export interface ToolsSettings {
    readonly tools?: Readonly<Record<string, ToolRule>>;
    /** 1.4.13：禁用的 MCP 服务器名（工具面过滤 mcp__<server>__* 前缀）。 */
    disabledServers?: readonly string[];
    /**
     * S2c 自动审查门：开启后，主回合内出现过成功的写类工具（fs_edit/bash
     * 写路径）时，回合结束自动派 reviewer 子 agent 审查本次改动并把报告
     * 推回转录。默认关闭（人工参与优先）；`/tools autoreview on|off` 切换。
     */
    autoReview?: boolean;
}
/** Persist settings back to `.dsh-kiro/tools.json`（1.2.2 S2c）。 */
export declare function saveToolsSettings(settings: ToolsSettings, cwd?: string): void;
/** Outcome of the matrix evaluation. */
export type SettingsVerdict = 'allow' | 'deny' | 'prompt';
/** Load `.dsh-kiro/tools.json` best-effort. */
export declare function loadToolsSettings(cwd?: string): ToolsSettings;
/** The command-relevant text of a tool call (bash -> command, else raw JSON). */
export declare function commandTextOfCall(name: string, args: unknown): string;
/** The path-relevant text of a file tool call. */
export declare function pathTextOfCall(args: unknown): string;
/** Rule lookup tolerant of kiro-cli tool spellings (bash/execute_bash…). */
export declare function ruleFor(settings: ToolsSettings, toolName: string): ToolRule | undefined;
/**
 * Evaluate the matrix for one call. Deny wins; explicit allow bypasses the
 * approval prompt; readonly auto-allow applies only to the bash family.
 */
export declare function verdictFor(settings: ToolsSettings, toolName: string, args: unknown): SettingsVerdict;
