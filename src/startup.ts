/**
 * dsh-kiro CLI startup — Commander adapter that parses the inner arguments
 * handed over by the `dsh --profile kiro` launcher, publishes a typed
 * `kiroStartup` service, and prints the TUI's `--help`.
 *
 * The launcher (`apps/cli/src/args.ts`) parses only `--profile`/`--patch`/
 * `--dump-config` and hands everything after them verbatim. This startup
 * plugin owns its flag family and its `--help` text — `--resume`, `--agent`,
 * `--list-models`, `--trust-all-tools`, etc. all live here.
 *
 * Mirrors `@deepseek-ai/dsh-web-app/startup` and `@deepseek-ai/dsh-headless/startup`
 * in shape, but provides a richer flag surface tuned for the Kiro CLI parity.
 *
 * @module @damomoashidamomo/dsh-kiro/startup
 */

import { Command, CommanderError } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import {
  parseCmdline,
  type AppExit,
} from './dsh-adapter/platform'
import { readFileSync, statSync } from 'node:fs'
import { getLastUsedAgent } from './utils/agent-store'
import { join, resolve } from 'node:path'
import { banner, resetPalette, colorLevel } from './theme/palette'
import { splashMark } from './theme/banner'
import { describeMigration, migrateLegacyKiro } from './migration/legacy-kiro'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Resolved CLI values from `dsh --profile kiro` arguments. Provided once on startup. */
    kiroStartup?: KiroStartup
  }
}

/** Stable Cordis plugin name. */
export const name = 'kiro-startup'

/** Core services required before the CLI is parsed. */
export const inject = ['cmdlineArgs']

/** Service identifier published by this plugin's action. */
export const KIRO_STARTUP = 'kiroStartup'

/** Single tool names that the CLI may pre-trust at startup. */
export type TrustList = 'all' | readonly string[]

/** Resolved startup values. */
export interface KiroStartup {
  /** Positional task text — when present the TUI seeds the prompt with it. */
  readonly task: string | undefined
  /** Restore the most recent session from the current workspace. */
  readonly resume: boolean
  /** Restore an explicit session by id. */
  readonly resumeId: string | undefined
  /** Open the resume picker instead of starting a session. */
  readonly resumePicker: boolean
  /** Whole-unit engine preset at boot: 'kiro' | 'dsh' (P2). */
  readonly engine: 'kiro' | 'dsh' | undefined
  /** List all stored sessions and exit without booting the TUI. */
  readonly listSessions: boolean
  /** Delete a stored session by id and exit. */
  readonly deleteSessionId: string | undefined
  /** Restrict --delete-session lookups to one storage source. */
  readonly sessionSource: 'v1' | 'v2' | undefined
  /** List available models and exit without booting the TUI. */
  readonly listModels: boolean
  /** Override the model the agent selects at session start. */
  readonly model: string | undefined
  /** Reasoning-effort override, model-dependent. */
  readonly effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined
  /** Agent engine override. */
  readonly agentEngine: 'v2' | 'v1' | 'kas' | undefined
  /** Agent mode — vibe (default) or spec. */
  readonly mode: 'vibe' | 'spec' | undefined
  /** Pre-trust all built-in tools. */
  readonly trustAllTools: boolean
  /** Pre-trust a comma-separated list of tool names. */
  readonly trustTools: readonly string[] | undefined
  /** Run non-interactively — process the task and exit. */
  readonly noInteractive: boolean
  /** Output format for the non-interactive mode. */
  readonly format: 'plain' | 'json' | 'json-pretty' | undefined
  /** Require every configured MCP server to start successfully. */
  readonly requireMcpStartup: boolean
  /** Use the TUI surface. */
  readonly tui: boolean
  /** Force the legacy (no-Ink) surface for parity checks. */
  readonly legacy: boolean
  /** Wrap mode for stdout. */
  readonly wrap: 'always' | 'never' | 'auto' | undefined
  /** Verbosity for diagnostic logging. */
  readonly verbose: number
  /** Profile name override for the launched agent. */
  readonly agent: string | undefined
  /** Workspace override (--cwd): chdir before the session is created. */
  readonly workspaceDir: string | undefined
}

/** Construct the Kiro TUI commander program (exported for the parse tests). */
export function kiroCommand(): Command {
  const cmd = new Command()
    .name('dsh --profile kiro')
    .description('Launch the dsh-kiro TUI — Kiro-CLI-compatible agent for DeepSeek Harness.')
    .helpOption('-h, --help', 'show this help')
    .argument('[task...]', 'optional first prompt to seed the TUI with; multiple words are joined by spaces')
    .option('-r, --resume', 'resume the most recent session from the current working directory')
    .option('--resume-id <id>', 'resume a specific session by id')
.option('--resume-picker, --list', 'open an interactive resume picker before booting the TUI')
    .option('--engine <kiro|dsh>', 'whole-unit engine at boot (default: kiro + rust; pass dsh for the platform loop)')
    .option('-l, --list-sessions', 'list stored sessions for the current directory and exit')
    .option('-d, --delete-session <id>', 'delete a stored session by id and exit')
    .option('--session-source <v1|v2>', 'restrict --delete-session lookup to one storage source')
    .option('--list-models', 'list available models and exit')
    .option('--agent <agent>', 'start the TUI with a custom agent by name')
    .option('--cwd <dir>', 'set the session workspace directory (sandbox + .dsh-kiro/ anchor here)')
    .option('--model <model>', 'override the model the agent selects')
    .option('--effort <level>', 'reasoning-effort override: low | medium | high | xhigh | max')
    .option('--agent-engine <v2|v1|kas>', 'select the agent engine; default is v2')
    .option('--mode <vibe|spec>', 'agent mode: vibe (default) or spec')
    .option('-a, --trust-all-tools', 'pre-trust all built-in tools without prompting')
    .option('--trust-tools <list>', 'pre-trust a comma-separated list of tool names')
    .option('--no-interactive', 'run non-interactively — process the task and exit')
    .option('-f, --format <plain|json|json-pretty>', 'output format for non-interactive mode')
    .option('--require-mcp-startup', 'fail boot if any configured MCP server does not start')
    .option('--tui', 'use the rich terminal UI (default)')
    .option('--legacy, --classic', 'use the legacy non-Ink surface')
    .option('-w, --wrap <always|never|auto>', 'wrap long lines in the transcript')
    .option('-v, --verbose', 'increase diagnostic verbosity (repeatable)', (_, prev: number) => prev + 1, 0)
    .addHelpText('after', `
Examples:
  dsh --profile kiro                              start the TUI with a fresh session
  dsh --profile kiro -r                           resume the most recent session in cwd
  dsh --profile kiro --resume-picker              open an interactive resume picker
  dsh --profile kiro --agent backend-specialist  start with a custom agent
  dsh --profile kiro --list-models                list available models and exit
  dsh --profile kiro --cwd ~/it-k8s               set the workspace to ~/it-k8s
  dsh --profile kiro "fix the failing test"       seed the prompt with a task
`)
  return cmd
}

/**
 * Parse one Commander program into a typed {@link KiroStartup}. Throws when
 * a flag carries an invalid value; Commander handles help/version/rejection
 * internally so we never see those here.
 *
 * Exported as the CLI-parse test seam (0.9.10): the `--no-interactive` flag
 * mapping is exactly the kind of thing that silently rots.
 */
export function readStartup(program: Command): KiroStartup {
  const opts = program.opts<{
    resume?: boolean
    resumeId?: string
    resumePicker?: boolean
    engine?: 'kiro' | 'dsh'
    listSessions?: boolean
    deleteSession?: string
    sessionSource?: 'v1' | 'v2'
    listModels?: boolean
    agent?: string
    model?: string
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    agentEngine?: 'v2' | 'v1' | 'kas'
    mode?: 'vibe' | 'spec'
    trustAllTools?: boolean
    trustTools?: string
    noInteractive?: boolean
    /**
     * `--no-interactive` is declared as a negatable flag, so Commander records
     * it as `interactive: false` — `noInteractive` itself is never set (0.9.10
     * fix: reading only `noInteractive` silently made the whole non-interactive
     * path dead code, and `-f/--format` always failed its validation).
     */
    interactive?: boolean
    format?: 'plain' | 'json' | 'json-pretty'
    requireMcpStartup?: boolean
    tui?: boolean
    legacy?: boolean
    wrap?: 'always' | 'never' | 'auto'
    verbose?: number
    cwd?: string
  }>()

  const taskArg = (program.args as readonly string[]).join(' ').trim()
  const trustList: readonly string[] | undefined = opts.trustTools === undefined
    ? undefined
    : opts.trustTools.split(',').map(entry => entry.trim()).filter(entry => entry !== '')

  // 默认 agent：优先读 dsh-kiro 私有的 .dsh-kiro/agent-engines.json（set-default
  // 的落点），兼容回退 settings.json 的 agent 键。显式 --agent 仍然最优先。
  const settingsAgent = readDefaultAgent(opts.cwd ?? process.cwd())
  // 0.9.17：上次使用的 agent（/agent swap 落点，用户级全局）——比 set-default
  // 兜底更优先；显式 --agent 仍然最优先。
  const lastUsedAgent = getLastUsedAgent()


/** 默认 agent：.dsh-kiro/agent-engines.json 的 defaults.agent，兼容回退 settings.json。 */
function readDefaultAgent(cwd: string): string | undefined {
  try {
    const raw = readFileSync(join(cwd, '.dsh-kiro', 'agent-engines.json'), 'utf8')
    const parsed = JSON.parse(raw) as { defaults?: { agent?: unknown } }
    const agent = parsed.defaults?.agent
    if (typeof agent === 'string' && agent.trim() !== '') return agent
  } catch {
    // fall through to the legacy settings.json location
  }
  try {
    const raw = readFileSync(join(cwd, '.dsh-kiro', 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as { agent?: unknown }
    return typeof parsed.agent === 'string' && parsed.agent.trim() !== '' ? parsed.agent : undefined
  } catch {
    return undefined
  }
}

  return {
    task: taskArg === '' ? undefined : taskArg,
    resume: opts.resume === true,
    resumeId: opts.resumeId,
    resumePicker: opts.resumePicker === true,
    engine: opts.engine === 'kiro' || opts.engine === 'dsh' ? opts.engine : undefined,
    listSessions: opts.listSessions === true,
    deleteSessionId: opts.deleteSession,
    sessionSource: opts.sessionSource,
    listModels: opts.listModels === true,
    agent: opts.agent ?? lastUsedAgent ?? settingsAgent,
    workspaceDir: opts.cwd,
    model: opts.model,
    effort: opts.effort,
    agentEngine: opts.agentEngine,
    mode: opts.mode,
    trustAllTools: opts.trustAllTools === true,
    trustTools: trustList,
    // 0.9.10：`--no-interactive` 是负向 flag（Commander → interactive:false），
    // 只读 opts.noInteractive 会让非交互模式永远不生效（-f 校验必然报错）。
    noInteractive: opts.noInteractive === true || opts.interactive === false,
    format: opts.format,
    requireMcpStartup: opts.requireMcpStartup === true,
    tui: opts.tui !== false,
    legacy: opts.legacy === true,
    wrap: opts.wrap,
    verbose: opts.verbose ?? 0,
  }
}

/** Validate flag combinations before publishing (exported for the parse tests). */
export function validate(startup: KiroStartup, program: Command): void {
  if (startup.resume && startup.resumeId !== undefined) {
    program.error('error: --resume and --resume-id are mutually exclusive')
  }
  if (startup.listSessions && startup.listModels) {
    program.error('error: --list-sessions and --list-models are mutually exclusive')
  }
  if (startup.deleteSessionId !== undefined && (startup.listSessions || startup.listModels || startup.task !== undefined)) {
    program.error('error: --delete-session takes no other action flags')
  }
  if (startup.noInteractive && startup.task === undefined) {
    program.error('error: --no-interactive requires a positional task')
  }
  if (startup.format !== undefined && !startup.noInteractive) {
    program.error('error: --format only applies to --no-interactive mode')
  }
}

/** Print --list-models and exit. */
async function printModels(ctx: Context, exit: AppExit): Promise<void> {
  void ctx.get('agents') // Reserved for future /agent integration.
  const defaultModel = ctx.get('agentDefaultModel')
  if (defaultModel === undefined) {
    process.stderr.write('dsh-kiro: agentDefaultModel service is not available\n')
    exit(1)
    return
  }
  // dsh-agent-default-model exposes currentSelection() and a settings-backed
  // source. It does not advertise a model catalog method directly; print the
  // current selection and reference the underlying dsh-llm registry for the
  // full list.
  const selection = defaultModel.currentSelection()
  const lines: string[] = []
  lines.push('Default selection:')
  lines.push(` * ${selection.provider}/${selection.model}`)
  lines.push('')
  lines.push('(See /model <provider/model> to override; the live catalog is published')
  lines.push(' by the @deepseek-ai/dsh-llm plugins mounted by dsh-base.)')
  process.stdout.write(`${lines.join('\n')}\n`)
  exit(0)
}

/** Mount the kiro-startup plugin. */
export function apply(ctx: Context): void {
  // --- Color initialization -------------------------------------------------
  // chalk's `supportsColor` is unreliable in three common scenarios:
  //   - launched from VS Code's terminal task runner (which masquerades as a
  //     pipe but is actually a TTY),
  //   - inside pnpm/node `npm exec` scripts (process.stdout.isTTY is false
  //     even when the user's outer terminal IS a TTY),
  //   - sandbox / CI agents that strip TTY detection.
  // Be aggressive: on a real TTY without an explicit NO_COLOR / DSH_KIRO_COLOR=0
  // override, force truecolor so the TUI never silently renders as blank white.
  if (
    process.stdout.isTTY === true
    && process.env.NO_COLOR === undefined
    && process.env.DSH_KIRO_COLOR === undefined
  ) {
    process.env.FORCE_COLOR = '3'
  }
  // The palette singleton was built at import time before we could see
  // FORCE_COLOR; rebuild it now that the env is settled.
  resetPalette()
  // Diagnostic: report the RESOLVED level (env-aware) — chalk's
  // `supportsColor` is a stale module-load snapshot and can't be trusted here.
  const level = colorLevel()
  const label = level === 3 ? 'truecolor' : level === 2 ? '256-color' : level === 1 ? '16-color' : 'no color'
  process.stderr.write(`[dsh-kiro] color level: ${String(level)} (${label})\n`)

  const program = kiroCommand()
  program.action(() => {
    const startup = readStartup(program)
    validate(startup, program)
    // --cwd: move to the requested workspace BEFORE any session exists —
    // agent tools, the sandbox and .dsh-kiro/ all anchor to the cwd at session
    // creation. Must be a real, accessible directory (fail loud otherwise).
    if (startup.workspaceDir !== undefined) {
      const target = resolve(startup.workspaceDir)
      const stat = statSync(target, { throwIfNoEntry: false })
      if (stat === undefined || !stat.isDirectory()) {
        program.error(`error: --cwd target is not a directory: ${target}`)
        return
      }
      process.chdir(target)
    }
    // 一次性迁移：把 dsh-kiro 曾散落在 kiro-cli 目录里的自有数据复制到独立
    // 目录（对旧目录只读；带标记文件，只跑一次）。此后 dsh-kiro 与 kiro-cli
    // 零关联。
    const migration = migrateLegacyKiro()
    const migrationNote = describeMigration(migration)
    if (migrationNote !== undefined) {
      process.stderr.write(`[dsh-kiro] ${migrationNote}\n`)
    }
    const exit = ctx.get('appExit')
    if (exit === undefined) {
      program.error('error: launcher did not provide ctx.appExit')
      return
    }
    if (startup.listModels) {
      void printModels(ctx, exit)
      return
    }
    if (startup.listSessions) {
      // Defer to the commands plugin so the same formatter is reused.
      ctx.provide('kiroStartupListSessions', true)
    }
    if (startup.deleteSessionId !== undefined) {
      ctx.provide('kiroStartupDeleteSession', startup.deleteSessionId)
      if (startup.sessionSource !== undefined) {
        ctx.provide('kiroStartupSessionSource', startup.sessionSource)
      }
    }
    ctx.provide(KIRO_STARTUP, startup)
  })

  // Pre-print the splash banner so the TUI does not need to. Commander's
  // --help exits before our action runs, so this is the only place we can
  // hook the banner.
  const originalHelp = program.helpInformation.bind(program)
  program.helpInformation = function helpWithBanner(): string {
    return `${splashMark(process.stdout.columns)}\n${originalHelp()}`
  }

  try {
    parseCmdline(ctx, program)
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exit(error.exitCode)
    }
    throw error
  }
}
