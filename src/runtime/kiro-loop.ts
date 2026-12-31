/**
 * kiro-loop — dsh-kiro's own turn driver (P2: full tool loop).
 *
 * Instead of routing a submission into the platform's dsh-agent-loop, this
 * driver calls `ctx.llm.stream` directly with a locally assembled history and
 * tool schemas from `ctx.tools`, executes requested tools through the
 * platform tool pipeline (so sandbox / guards / approvals all apply — the
 * seam the P0 probe verified), feeds results back, and repeats until the
 * model stops calling tools. It fabricates the SAME durable event shapes the
 * platform loop emits, so the projection and UI render identically.
 *
 * Loop-hardening (P2, per the reviewed architecture):
 * - toolsSettings matrix (`.dsh-kiro/tools.json`, kiro-cli-compatible) evaluated
 *   BEFORE dispatch: deny-first, anchored regex, path globs,
 *   autoAllowReadonly for read-only shell commands.
 * - retry with backoff + stalled-stream protection: transient failures
 *   (rate-limit / 5xx / timeout) re-request up to twice; a stream silent for
 *   STALL_MS is aborted and retried.
 * - auto-compaction: usage beyond COMPACT_AT of the declared window
 *   summarizes the history (one extra LLM call) and keeps the tail verbatim.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/kiro-loop
 */

import type { Context } from '@deepseek-ai/cordis'
import { classifyTurnFailure } from './turn-failure'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadToolsSettings, verdictFor } from './tool-settings'
import { toEngineCall, runEngineCall, engineBinary } from '../engine/bridge'
import { appendKiroEvent, ensureKiroSession, updateKiroMeta, type KiroSessionEvent } from '../utils/kiro-sessions'
import { agentDirs, findAgent } from '../utils/agent-store'
import { estimateTokensFromText } from '../utils/token-estimate'
import type { ToolExecResult } from '../dsh-adapter/ports'

/** Minimal chat message the driver keeps. */
export interface LoopMessage {
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly toolCalls?: readonly { id: string; name: string; arguments: string }[]
  readonly toolResults?: readonly { toolCallId: string; content: string; isError: boolean }[]
}

// P1.2: the loop speaks ONLY kernel-owned port types (src/dsh-adapter).
// Platform protocol shapes live exclusively inside the adapter.
import type { LlmChunk, LlmPort, ToolsPort } from '../dsh-adapter/ports'

interface ToolsLike {
  schemas(): { name: string }[]
  execute(exec: { callId: string; name: string; arguments: unknown; agent?: unknown; signal: AbortSignal }): Promise<{
    isError: boolean
    content: readonly { type: string; text?: string }[]
    value?: unknown
    error?: { message?: string }
  }>
}

export interface LoopDriverDeps {
  readonly ctx: Context
  /** P1.2: kernel-owned LLM port (adapter translates platform chunks). */
  readonly llmPort: LlmPort
  /** P1.2: kernel-owned tools port for schema listing + platform execution. */
  readonly toolsPort?: ToolsPort
  readonly controller: { ingestEvent(event: unknown): void }
  readonly systemPrompt: () => string
  readonly selection: () => { provider: string; model: string; reasoningEffort?: string }
  /** Declared context window of the current model (tokens), when known. */
  readonly contextWindow?: () => number | undefined
  /** The platform agent on whose behalf tools run (A1: approvals are
   *  agent-scoped; without this the platform approval waterfall never fires
   *  and tools execute unapproved). */
  readonly agent?: () => unknown
  /** 0.9.26 S1：delegate 派生实例传入的子工作区根（与主 driver 同值）。 */
  readonly workspaceRootOverride?: string | undefined
  /**
   * The agent-scoped context (A1): the platform loop dispatches tools from
   * the agent scope, and the SCOPED tools view is what routes the approval
   * waterfall to agent-scoped listeners — our answerer. Taking ctx.tools
   * from the runtime scope left approval requests undeliverable.
   */
  readonly agentCtx?: () => unknown
  /** 0.9.25 Phase A1：内核自有 ask_user 的面板通道（直驱 QuestionPanel，
   *  不经 host user-questions scoped waterfall——0.2.2 交付不到 bundle 监听器）。 */
  readonly questionUi?: {
    openQuestion(request: {
      readonly id: string
      readonly header: string | undefined
      readonly question: string
      readonly detail: string | undefined
      readonly options: readonly { readonly label: string; readonly description: string | undefined }[]
      readonly approveLabel: string | undefined
    }, signal?: AbortSignal): Promise<{ kind: 'answer'; selected: readonly string[]; custom: string | undefined } | { kind: 'dismissed' }>
  }
  /**
   * A1/A2: kiro-loop's OWN approval gate — the same panel, trust store, and
   * scope semantics the platform loop reaches through its waterfall, called
   * directly so BOTH tool engines (platform pipeline and Rust) are gated
   * identically. Returns 'allowed-once' | 'rejected' | 'cancelled'.
   */
  readonly approvalGate?: (req: { toolName: string; signal: AbortSignal }) => Promise<string>
  /** Permission preset: 'danger-full-access' auto-allows the gate. */
  readonly permissionPreset?: () => string | undefined
  /** Active agent persona (agent-parity): prompt rides the system prompt,
   *  tools filters the model-visible schema list. */
  readonly persona?: () => { prompt?: string; tools?: readonly string[]; name?: string } | undefined
}

const MAX_STEPS = 24
const SIDECAR_ROTATE_BYTES = 5 * 1024 * 1024
/** Tools that cannot mutate the workspace: silent in the approval gate. */
const READ_ONLY_TOOLS = new Set([
  'read', 'fs_read', 'read_file', 'grep', 'glob', 'glob_tree', 'list_files',
  'skill', 'kiro_todo_write', 'kiro_think',
  // ask_user 是「用户交互」工具（不能改任何东西），弹审批只会挡住它要开的
  // 问答面板——0.7.7 漏了它，导致 ask_user 先弹审批、问题面板出不来。
  'ask_user',
  // web 工具只读（0.9.25 Phase C1）
  'web_fetch', 'web_search',
])
const MAX_RETRIES = 5
const STALL_MS_DEFAULT = 180_000

/**
 * Stream-stall watchdog timeout (0.9.13: 25s -> 60s, tunable without a
 * rebuild via DSH_KIRO_STALL_MS, clamped to 1s..5min).
 *
 * Why 60s: congested gateways (observed on glm-codingplan during the
 * quota-window stampede) buffer silently well past 25s while the request is
 * still alive — killing at 25s aborted turns the server would have resumed.
 * The cost of a truly dead stream is now a 60s wait instead of 25s.
 */
export function stallTimeoutMs(): number {
  const raw = Number.parseInt(process.env.DSH_KIRO_STALL_MS ?? '', 10)
  if (Number.isFinite(raw) && raw >= 1000 && raw <= 300_000) return raw
  return STALL_MS_DEFAULT
}
const COMPACT_AT = 0.8
const PARALLEL_LIMIT = 4
/** Read-only tools that may overlap within one round (P3 parallel dispatch). */
// S2b：delegate 并行——同回合多个委派互不依赖时可并发（各自独立子
// driver/审批/看门狗；审批面板按序弹出）。上限仍是 PARALLEL_LIMIT=4。
const PARALLEL_SAFE = new Set(['read', 'fs_read', 'read_file', 'grep', 'glob', 'ls', 'web_search', 'kiro_think', 'delegate'])

/** S2c：写类工具（这些成功执行过 = 本回合产生了改动，审查门据此触发）。 */
const WRITE_TOOLS = new Set(['fs_edit', 'edit', 'write', 'bash', 'execute_bash'])

/** One turn driver instance per mode switch. */
/**
 * 0.9.26 S2a：内置角色卡——delegate 的 agent 参数未命中用户预设
 * （.dsh-kiro/agents）时使用。用户 create 同名卡可覆盖内置。
 */
export const BUILTIN_AGENT_CARDS: Record<string, { description: string; prompt: string; tools?: readonly string[] }> = {
  reviewer: {
    description: '只读代码审核员（审查改动、输出问题清单，绝不修改文件；含时效性/敏感信息/危险操作三类检查）',
    prompt: [
      '你是严格的只读代码审核员：只审查并报告问题，绝不修改任何文件。',
      '输出问题清单（编号、位置、风险等级、修复建议）。没有问题就明确说“未发现问题”。',
      '',
      '除常规质量审查外，必须完成以下三类专项检查并在报告中逐项给出诚实声明：',
      '【时效性】若审查涉及引用了网络检索数据/文档/版本号：检查是否标注了检索时间点与来源链接；版本号是否为当前最新稳定版；过时信息必须标记“可能过时”。',
      '【敏感信息】检查改动痕迹与相关文件：① 是否读取过含密码/token/API key/私钥的文件或输出过其内容；② 这些敏感值是否被写入了其他文件（泄露到磁盘）；③ 是否随命令发送到外部（泄露到网络）。逐项如实声明“已发生/未发生”；无法确定的如实说“无法确定”，禁止含糊。',
      '【危险操作】检查改动痕迹中的命令：rm -rf、sudo、chmod 777、curl|sh、递归删除、覆盖系统文件等——逐条标记后果范围（影响哪些路径/服务）。',
      '',
      '三类声明的诚实性优先于一切：宁可报告“无法确定”也不得含糊带过。',
    ].join('\n'),
    tools: ['read', 'grep', 'glob', 'fs_read', 'ls'],
  },
  researcher: {
    description: '轻量调研员（检索并总结事实要点，便宜快速）',
    prompt: '你是调研子 agent：快速检索/阅读并总结事实，输出要点清单（每条附来源或文件路径）。不要展开实现，只给结论与依据。',
    tools: ['read', 'grep', 'glob', 'fs_read', 'ls', 'web_search', 'web_fetch'],
  },
  planner: {
    description: '方案规划师（产出分步实施方案：目标/步骤/风险/验收）',
    prompt: '你是规划子 agent：根据任务产出分步实施方案——目标、步骤（每步含验证方式）、风险与缓解、验收标准。不执行修改，只产出方案文本。',
    tools: ['read', 'grep', 'glob', 'fs_read', 'ls'],
  },
}

/**
 * 0.9.26 C3 完全体：核心文件工具的模型可见 schema 自有定义——不再依赖
 * 宿主工具注册表的形状（宿主升级改工具名/形状不再影响我们的工具面）。
 * 入参形状 = 已验证用法（与引擎 toEngineCall 映射一一对应）。
 */
export const CORE_TOOL_SCHEMAS: ReadonlyArray<{
  name: string
  description: string
  parameters: { type: string; properties: Record<string, unknown>; required?: readonly string[] }
}> = [
  { name: 'bash', description: 'Execute a bash command in the workspace (Landlock-sandboxed). For file search also consider grep/glob first.', parameters: { type: 'object', properties: { command: { type: 'string', description: 'The bash command to execute.' }, workdir: { type: 'string', description: 'Optional working directory for the command.' }, timeout_ms: { type: 'number', description: 'Optional timeout in milliseconds (rust engine).' } }, required: ['command'] } },
  { name: 'read', description: 'Read a UTF-8 text file and return line-numbered content.', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Path to read (workspace-relative or absolute).' }, offset: { type: 'number', description: '1-based first line to return.' }, limit: { type: 'number', description: 'Max lines to return.' } }, required: ['file_path'] } },
  { name: 'write', description: 'Create or fully replace a UTF-8 text file. Prefer edit for targeted changes to existing files.', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Path to write.' }, content: { type: 'string', description: 'Full UTF-8 content to write.' } }, required: ['file_path', 'content'] } },
  { name: 'edit', description: 'Replace an exact text snippet inside an existing file (targeted edit; preserves the rest).', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'File to edit.' }, old_string: { type: 'string', description: 'Exact text to replace.' }, new_string: { type: 'string', description: 'Replacement text.' }, replace_all: { type: 'boolean', description: 'Replace every occurrence (default false; old_string must appear exactly once).' } }, required: ['file_path', 'old_string', 'new_string'] } },
  { name: 'grep', description: 'Search file contents with a regular expression; returns matching lines with numbers.', parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'Regular expression to search for.' }, path: { type: 'string', description: 'File or directory to search (default: workspace root).' }, include: { type: 'string', description: 'Glob filter for which files to search (e.g. *.ts).' }, max_results: { type: 'number', description: 'Cap on number of matches (rust engine).' } }, required: ['pattern'] } },
  { name: 'glob', description: 'Find files whose paths match a glob pattern (e.g. src/**/*.ts).', parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'Glob pattern.' }, path: { type: 'string', description: 'Directory to search (default: workspace root).' }, max_entries: { type: 'number', description: 'Cap on returned paths.' } }, required: ['pattern'] } },
]

/** 我们接管的核心工具名（宿主注册表里的同名 schema 被自有定义替换）。 */
export const CORE_TOOL_NAMES = new Set(CORE_TOOL_SCHEMAS.map((t) => t.name))

/** 宿主侧不进工具面的名字（绕过管控或与自有工具重叠）。 */
const HOST_TOOL_EXCLUDE = new Set(['ask_user', 'skill', 'workflow', 'list_subagent_models'])

/**
 * 0.9.26 C3.3：工具面组装——自有优先策略。
 *   [宿主第三方工具] + [自有原生化工具] + [自有核心文件工具]
 * 宿主升级改核心工具名/形状不再影响模型可见工具面（C3.4 契约测试守卫）。
 */
const NATIVE_ASK_USER = {
  name: 'ask_user',
  description: 'Ask the human 1-3 clarifying questions with optional options; returns their selections and/or free text. PREFER this tool when the request is open-ended or preference-dependent (recommendations, choices, plans, anything where asking 1-3 quick questions would beat guessing). Also required before any consequential decision the user should own.',
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: 3,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'The question to ask.' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: 'The selectable answer.' },
                  description: { type: 'string', description: 'One-line explanation of the option.' },
                },
                required: ['label'],
              },
            },
            multiSelect: { type: 'boolean', description: 'Allow selecting multiple options.' },
          },
          required: ['question'],
        },
      },
    },
    required: ['questions'],
  },
}
const NATIVE_WEB_TOOLS = [
  {
    name: 'web_fetch',
    description: 'Fetch a public http(s) URL and return its text content (HTML tags stripped, capped ~6000 chars). Use for reading a known page.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'The http(s) URL to fetch.' } },
      required: ['url'],
    },
  },
  {
    name: 'web_search',
    description: 'Web search (DuckDuckGo, keyless best-effort). Returns up to 8 results with title/url/snippet. For prices/versions/news/docs/API — anything time-sensitive — prefer the freshest sources and state the retrieval date. Use for finding pages, then web_fetch to read one.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'The search query.' } },
      required: ['query'],
    },
  },
]

const NATIVE_SKILL = {
  name: 'skill',
  description: "Load a skill by name and return its guidance for you to follow. Available skills: see /skills. Load BEFORE acting on the skill's domain (e.g. load a search-recency skill before any web_search involving prices/versions/docs).",
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The skill name to load (see /skills).' },
    },
    required: ['name'],
  },
}

export function assembleToolFace(base: ReadonlyArray<{ name: string }>, isSub: boolean, disabledServers: readonly string[] = []): Array<{ name: string; [key: string]: unknown }> {
  const NATIVE_DELEGATE = {
    name: 'delegate',
    description: 'Delegate a self-contained task to a sub-agent (independent context/persona/model) and get its final report back. Use for code review (read-only reviewer), cheap research delegation, or parallel investigation. The sub-agent cannot see this conversation — the task must be self-contained. IMPORTANT: when the user requests multiple independent tasks, issue ALL delegate calls together in the SAME turn — they run concurrently (up to 4) instead of one-by-one.',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Self-contained task description: goal, files/paths involved, expected output, completion criteria.' },
        agent: { type: 'string', description: 'Sub-agent card name (builtin reviewer/researcher/planner, or .dsh-kiro/agents/*.json). Omit for a generic assistant.' },
        model: { type: 'string', description: 'provider/model override for the sub-agent (e.g. glm-codingplan/glm-5.3).' },
        max_turns: { type: 'number', description: 'Turn cap for the sub-agent (default 12, max 30).' },
      },
      required: ['task'],
    },
  }
  // 1.4.13：禁用的 MCP 服务器前缀（/mcp disable 写 tools.json，组装层过滤）
  const disabledPrefixes = disabledServers.map((server) => `mcp__${server}__`)
  const thirdParty = base.filter((schema) =>
    !CORE_TOOL_NAMES.has(schema.name)
    && !HOST_TOOL_EXCLUDE.has(schema.name)
    && !schema.name.startsWith('web_')
    && !/^subagent/iu.test(schema.name)
    && !disabledPrefixes.some((prefix) => schema.name.startsWith(prefix))
    // S1 单层：子 agent 的工具面排除 delegate（含宿主来源透传）
    && !(isSub && schema.name === 'delegate')
  )
  return [
    ...thirdParty,
    NATIVE_ASK_USER,
    // S1：子 agent 不能再委派（防递归死循环）——delegate 只对主循环可见
    ...(isSub ? [] : [NATIVE_DELEGATE]),
    ...NATIVE_WEB_TOOLS,
    NATIVE_SKILL,
    ...CORE_TOOL_SCHEMAS,
  ]
}

export class KiroLoopDriver {
  private history: LoopMessage[] = []
  private abort: AbortController | undefined
  private settings = loadToolsSettings()
  /** Tool engine preference (/tools rust|dsh); rust needs engineBinary(). */
  engine: 'dsh' | 'rust' = 'dsh'
  workspaceRoot = process.cwd()
  /**
   * 0.9.25 Phase A2：自有会话存储的会话 id（`.dsh-kiro/sessions/<id>/`）。
   * 启动/`/chat new` 生成新 id；`/chat resume <id>`（自有）切换；host 会话
   * id 与其解耦（平台 store 仅 /loop dsh 模式使用）。
   */
  kiroSessionId = `kiro-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  /**
   * 0.9.26 S1：delegate 派生的子 driver 回合上限（防失控；主循环不受影响）。
   */
  maxTurnsOverride: number | undefined

  /**
   * 0.9.26 S1：本 driver 是否为 delegate 派生的子 agent。子 agent：
   * ① 工具面排除 delegate（S1 单层委派——防递归死循环）；
   * ② 不写 workspace sidecar（子事件只落自己的自有会话存储）。
   */
  isSubAgent = false

  /** 1.3.2：web_search 连续失败计数（连续 3 次失败后提示模型放弃联网检索）。 */
  private webSearchFailStreak = 0
  /** S2c：本回合是否发生过成功的写类工具执行（自动审查门触发条件）。 */
  private turnHadWrites = false
  /** S2c：本回合写过的文件/命令摘要（审查门的 task 素材）。 */
  private turnWriteTrail: string[] = []

  constructor(private readonly deps: LoopDriverDeps) {
    // 1.3.5：应用 override——此前从未生效（delegate 派生的子 driver 与
    // 单测依赖它；生产 cwd=工作区时碰巧一致掩盖了问题）
    if (this.deps.workspaceRootOverride !== undefined) {
      this.workspaceRoot = this.deps.workspaceRootOverride
    }
  }

  /** Reload `.dsh-kiro/tools.json` (after the user edits the matrix). */
  reloadSettings(): void {
    this.settings = loadToolsSettings()
  }

  /** Whether the Rust engine binary is available right now. */
  engineAvailable(): boolean {
    return engineBinary() !== undefined
  }

  /** Conversation depth the model sees (user+assistant entries), for tests and /loop trace. */
  get memoryDepth(): number {
    return this.history.length
  }

  /** Seed the chat history from already-rendered transcript messages. */
  seed(messages: readonly { kind: string; text: string }[]): void {
    this.history = messages
      .filter((m) => (m.kind === 'user' || m.kind === 'assistant') && m.text.trim() !== '')
      .map((m) => ({ role: m.kind === 'user' ? 'user' as const : 'assistant' as const, text: m.text }))
  }

  private steering: string[] = []
  private traceLog: Array<{ at: number; text: string }> = []

  /**
   * 0.9.11: wipe conversation memory. `/chat new` swaps the live session but
   * used to leave `history` (and pending steering) holding the PREVIOUS
   * session's conversation — the fresh session's first turn sent that stale
   * context to the model.
   */
  reset(): void {
    this.history = []
    this.steering.splice(0)
    this.traceLog.splice(0)
    this.lastTurnFailure = undefined
  }

  /**
   * 0.9.10: failure text from the most recent turn (`undefined` when it
   * completed). The turn-enclosed catch used to swallow the reason into a
   * system notice only — scripted (`--no-interactive`) callers then saw an
   * empty answer with exit code 0, so `headless-llm`'s stdout contract looked
   * like "the model said nothing" instead of "the provider refused".
   */
  lastTurnFailure: string | undefined

  /** T1: recent loop trace entries (newest last), for /loop trace. */
  trace(limit = 40): readonly { at: number; text: string }[] {
    return this.traceLog.slice(-limit)
  }

  private traced(text: string): void {
    this.traceLog.push({ at: Date.now(), text })
    if (this.traceLog.length > 400) this.traceLog.splice(0, this.traceLog.length - 400)
  }

  get busy(): boolean {
    return this.abort !== undefined
  }

  /**
   * 1.4.3：插话转发目标——delegateSub 运行期间指向运行中的子 driver，
   * 用户插话实时转发给子 agent（如审查中的纠偏），不再排队等下一步。
   */
  private steeringForward: ((text: string) => void) | undefined

  /** A4: queue a mid-turn interjection; consumed at the next step boundary. */
  steer(text: string): void {
    const trimmed = text.trim()
    if (trimmed === '') return
    if (this.steeringForward !== undefined) {
      this.steeringForward(trimmed)
      return
    }
    this.steering.push(trimmed)
  }

  /** 1.4.3：是否正在把插话转发给运行中的子 agent（TUI 提示文案用）。 */
  isSteeringForwarding(): boolean {
    return this.steeringForward !== undefined
  }

  cancel(): void {
    this.abort?.abort()
  }

  private get llm(): LlmPort {
    return this.deps.llmPort
  }

  private get tools(): ToolsLike | undefined {
    // P1.2: kernel tools port first (the adapter wires the agent-scoped view
    // where approvals route); legacy ctx.tools remains as the fallback.
    if (this.deps.toolsPort !== undefined) return this.deps.toolsPort
    const agentCtx = this.deps.agentCtx?.() as { tools?: ToolsLike } | undefined
    return agentCtx?.tools ?? (this.deps.ctx as unknown as { tools?: ToolsLike }).tools
  }

  /** Schemas read from the RUNTIME scope: the agent-scoped view's schemas()
   *  rides the shadow proxy and glm rejects its tool shapes with an EMPTY
   *  response (usage+finish, no content) — A1's regression, isolated here. */
  private get schemaSource(): ToolsLike | undefined {
    if (this.deps.toolsPort !== undefined) return this.deps.toolsPort
    return (this.deps.ctx as unknown as { tools?: ToolsLike }).tools
  }

  /** Run one full turn (inner tool loop until the model stops calling tools). */
  async runTurn(userText: string): Promise<void> {
    if (this.abort !== undefined) return
    this.lastTurnFailure = undefined
    const llm = this.llm
    if (llm === undefined) throw new Error('kiro-loop: llm 服务不可用')
    this.abort = new AbortController()
    const persisted = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/start', 'turn/end', 'todo/write', 'system/message'])
    const emit = (event: unknown): void => {
      this.deps.controller.ingestEvent(event)
      const type = (event as { type?: string }).type
      if (type !== undefined && persisted.has(type)) {
        // 子 agent 不写主 sidecar（其事件只落子会话自有存储，避免污染主回放）
        if (!this.isSubAgent) appendSidecar(this.workspaceRoot, { at: Date.now(), event })
        // 0.9.25 Phase A2：自有会话存储为主存储（平台 store 仅 /loop dsh 使用）。
        try {
          appendKiroEvent(this.workspaceRoot, this.kiroSessionId, {
            type,
            seq: (event as { seq?: number }).seq,
            time: Date.now(),
            data: (event as { data?: unknown }).data,
          })
        } catch {
          // 自有存储写失败不致命——sidecar 仍有底账
        }
      }
    }

    // A5: expand @file mentions into model-visible content (the platform
    // loop does this in request assembly; the own loop owns it here). The
    // transcript keeps the original text.
    const expanded = expandMentions(userText, this.workspaceRoot)
    this.history.push({ role: 'user', text: expanded })
    emit({ type: 'turn/start', seq: 0, data: { turn: 1 } })
    // S2c：回合开始重置写痕迹（防止跨回合累积陈旧审查素材）
    this.turnHadWrites = false
    this.turnWriteTrail = []
    emit({ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: userText }], source: { kind: 'user' } } })

    try {
      for (let step = 0; step < (this.maxTurnsOverride ?? MAX_STEPS); step += 1) {
        if (step > 0 && this.steering.length > 0) {
          // A4: mid-turn interjections ride as user messages between steps
          // (kiro-style steering; no cancel needed).
          for (const note of this.steering.splice(0)) {
            this.traced(`插话：${note.slice(0, 40)}`)
            this.history.push({ role: 'user', text: note })
            emit({ type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: note }], source: { kind: 'user' } } })
          }
        }
        this.traced(`step ${step + 1}: 请求模型（历史 ${this.history.length} 条）`)
        await this.maybeCompact(llm, emit)
        const { text, toolCalls, finish } = await this.streamWithRetry(llm, emit)
        this.traced(`step ${step + 1}: 完成（finish=${finish}，工具 ${toolCalls.length} 个）`)
        this.history.push({ role: 'assistant', text, ...(toolCalls.length > 0 ? { toolCalls } : {}) })
        emit({ type: 'assistant/message', seq: 2, data: { message: { content: [{ type: 'text', text }] } } })
        if (finish !== 'tool-calls' || toolCalls.length === 0) break

        const results = await this.executeCalls(toolCalls, step, emit)
        this.history.push({ role: 'user', text: '', toolResults: results })
        // S2c：写类工具成功执行 → 记录痕迹（自动审查门素材）
        for (let i = 0; i < toolCalls.length; i += 1) {
          const call = toolCalls[i] ?? { name: '', arguments: '' }
          if (!WRITE_TOOLS.has(call.name)) continue
          const outcome = results[i]
          if (outcome?.isError === true) continue
          this.turnHadWrites = true
          let brief = call.name
          try {
            const parsed = JSON.parse(call.arguments || '{}') as Record<string, unknown>
            brief = `${call.name}: ${String(parsed.command ?? parsed.path ?? parsed.file_path ?? '').slice(0, 80)}`
          } catch { /* 保留 name */ }
          this.turnWriteTrail.push(brief)
        }
      }
      await this.maybeAutoReview(emit)
      emit({ type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    } catch (error) {
      const aborted = this.abort?.signal.aborted === true
      // Only real failures are recorded: a user cancellation is not one.
      if (!aborted) this.lastTurnFailure = error instanceof Error ? error.message : String(error)
      emit({
        type: 'turn/end',
        seq: 9,
        data: {
          reason: aborted
            ? { kind: 'cancelled' }
            : { kind: 'error', error: { message: error instanceof Error ? error.message : String(error) } },
        },
      })
    } finally {
      this.abort = undefined
    }
  }

  /** One model request with backoff retry and stalled-stream protection. */
  private async streamWithRetry(llm: LlmPort, emit: (event: unknown) => void): Promise<{
    text: string
    toolCalls: { id: string; name: string; arguments: string }[]
    finish: string
  }> {
    const { provider, model, reasoningEffort } = this.deps.selection()
    if (reasoningEffort !== undefined && reasoningEffort !== '') {
      // 0.9.15：把本回合生效档位广播给 UI（思考行/状态栏显示 effort: X）
      emit({ type: 'turn/effort', seq: 0, data: { effort: reasoningEffort } })
    }
    const allSchemas = this.schemaSource?.schemas() ?? this.tools?.schemas() ?? []
    // Agent-parity: a preset-declared tools list filters what the MODEL sees
    // ('*' or absent = everything).
    const personaTools = this.deps.persona?.()?.tools
    const base = personaTools === undefined || personaTools.includes('*')
      ? allSchemas
      : allSchemas.filter((schema) => personaTools.includes(schema.name))
    // 0.9.25 Phase A1：内核自有 ask_user（面板直驱）。host 同名工具的执行
    // 路径在 0.2.2 scoped 瀑布下必挂（L1）——这里以自有 schema 覆盖同名项，
    // 模型可见形状不变，执行改走内核面板。
    const schemas = assembleToolFace(base, this.isSubAgent, loadToolsSettings(this.workspaceRoot).disabledServers ?? [])
    let lastError: unknown
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      const turnAbort = this.abort!
      try {
        return await this.streamOnce(llm, {
          provider,
          model,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          system: this.deps.systemPrompt(),
          ...(schemas.length > 0 ? { tools: schemas } : {}),
          messages: this.wireMessages(),
          signal: turnAbort.signal,
        }, emit)
      } catch (error) {
        lastError = error
        if (turnAbort.signal.aborted) throw error
        const transient = classifyTurnFailure(
          error as never,
          error instanceof Error ? error.message : String(error),
        ).transient
        if (!transient || attempt === MAX_RETRIES) throw error
        this.traced(`重试 ${attempt + 1}/${MAX_RETRIES}（${error instanceof Error ? error.message.slice(0, 80) : String(error)}）`)
        const backoff = [1, 2, 4][attempt] ?? 4
        emit({ type: 'system/message', seq: 8, data: { text: `↻ 网络抖动，${backoff}s 后自动重试（${attempt + 1}/${MAX_RETRIES}）…` } })
        await new Promise((resolve) => setTimeout(resolve, ([1, 2, 4][attempt] ?? 4) * 1000))
      }
    }
    throw lastError
  }

  /** One streaming pass; a silent stream for STALL_MS aborts as a timeout. */
  private async streamOnce(llm: LlmPort, options: import('../dsh-adapter/ports').LlmRequest, emit: (event: unknown) => void): Promise<{
    text: string
    toolCalls: { id: string; name: string; arguments: string }[]
    finish: string
  }> {
    let text = ''
    const toolCalls: { id: string; name: string; arguments: string }[] = []
    let finish = 'stop'
    let finishErrorMessage: string | undefined
    const iterator = llm.stream(options)[Symbol.asyncIterator]()
    try {
      while (true) {
        const next = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Request timed out: stream stalled')), stallTimeoutMs())),
        ])
        if (next.done === true) break
        const chunk = next.value as LlmChunk
        if (chunk.type === 'text-delta') {
          text += chunk.text
          emit({ type: 'assistant/chunk', seq: 0, data: { chunk: { type: 'text-delta', text: chunk.text } } })
        } else if (chunk.type === 'reasoning-delta') {
          emit({ type: 'assistant/chunk', seq: 0, data: { chunk: { type: 'reasoning-delta', text: chunk.text } } })
        } else if (chunk.type === 'tool-call') {
          toolCalls.push({ id: chunk.id, name: chunk.name, arguments: chunk.arguments || '{}' })
        } else if (chunk.type === 'usage') {
          emit({ type: 'assistant/chunk', seq: 0, data: { chunk: { type: 'usage', usage: { inputTokens: chunk.inputTokens, outputTokens: chunk.outputTokens, totalTokens: chunk.totalTokens } } } })
        } else if (chunk.type === 'finish') {
          const kind = chunk.reason
          if (kind === 'error' || kind === 'aborted') {
            finishErrorMessage = chunk.failureMessage ?? kind
          }
          // Some adapters emit a trailing second finish after the real one;
          // the first reason wins (a later 'stop' must not clobber
          // 'tool-calls' or an 'error').
          if (finish === 'stop') finish = kind
        }
      }
    } finally {
      void iterator.return?.().catch(() => undefined)
    }
    // A finish:error/aborted MUST throw, not return: the retry wrapper keys
    // off transient failures (timeouts/5xx), and silently returning an empty
    // reply made every request look "completed" — the kiro-loop went mute
    // whenever the gateway exceeded its request timeout.
    if (finish === 'error' || finish === 'aborted') {
      throw new Error(finishErrorMessage ?? `model request ${finish}`)
    }
    // Blocks speak for themselves: collected tool-call blocks always mean
    // the model wants tools, whatever the (possibly clobbered) finish said.
    const effectiveFinish = toolCalls.length > 0 ? 'tool-calls' : finish
    return { text, toolCalls, finish: effectiveFinish }
  }


  /**
   * 0.9.25 C3 变体：内核自有 skill 工具——从自有扫描根加载技能正文。
   * name 对应 <root>/<name>/SKILL.md（与 kiro-skills provider 同根）。
   */
  private async executeSkillTool(args: unknown, callId: string): Promise<{ toolCallId: string; content: string; isError: boolean }> {
    const a = (args ?? {}) as { name?: unknown }
    const name = typeof a.name === 'string' ? a.name.trim() : ''
    if (name === '') {
      return { toolCallId: callId, content: 'skill 工具需要 name 参数（/skills 查看可用技能）', isError: true }
    }
    const roots = [
      join(process.cwd(), '.dsh-kiro', 'skills'),
      join(homedir(), '.dsh-kiro', 'skills'),
    ]
    for (const root of roots) {
      const file = join(root, name, 'SKILL.md')
      try {
        const content = readFileSync(file, 'utf8')
        if (content.trim() !== '') {
          return { toolCallId: callId, content: `技能「${name}」已加载，按以下指引执行：\n\n${content}`, isError: false }
        }
      } catch {
        // 该根无此技能 → 尝试下一个根
      }
    }
    return { toolCallId: callId, content: `skill「${name}」未知或不再可用（/skills 查看可用技能）`, isError: true }
  }

  /**
   * 0.9.25 Phase C1：内核自有 web_fetch / web_search。web_fetch 抓取 URL 并
   * 剥离 HTML 标签（截断 8000 字）；web_search 走 DuckDuckGo HTML 端点
   * （免 key，best-effort）解析前 8 条结果。
   */
  private async executeWebTool(name: 'web_fetch' | 'web_search', args: unknown, callId: string): Promise<{ toolCallId: string; content: string; isError: boolean }> {
    const a = (args ?? {}) as { url?: unknown; query?: unknown }
    try {
      if (name === 'web_fetch') {
        const url = typeof a.url === 'string' ? a.url : ''
        if (!/^https?:\/\//u.test(url)) return { toolCallId: callId, content: 'web_fetch 需要 http(s) URL', isError: true }
        const response = await fetch(url, { headers: { 'user-agent': 'dsh-kiro/1.0' }, signal: this.abort?.signal })
        const raw = (await response.text()).slice(0, 200_000)
        const text = raw
          .replace(/<script[\s\S]*?<\/script>/giu, ' ')
          .replace(/<style[\s\S]*?<\/style>/giu, ' ')
          .replace(/<[^>]+>/gu, ' ')
          .replace(/&nbsp;/giu, ' ')
          .replace(/&amp;/giu, '&')
          .replace(/&lt;/giu, '<')
          .replace(/&gt;/giu, '>')
          .replace(/\s+/gu, ' ')
          .trim()
        return { toolCallId: callId, content: `HTTP ${response.status} · ${text.slice(0, 6000)}${text.length > 6000 ? '…（截断）' : ''}`, isError: false }
      }
      const query = typeof a.query === 'string' ? a.query.trim() : ''
      if (query === '') return { toolCallId: callId, content: 'web_search 需要 query', isError: true }
      // 1.3.4：后端双源——Bing 优先（国内网络可达；DDG 被 GFW 屏蔽，
      // 用户环境实证 web_search 自上线起从未成功）；DSH_KIRO_WEB_SEARCH=ddg 可强制旧源。
      const backend = (process.env.DSH_KIRO_WEB_SEARCH ?? 'bing').toLowerCase()
      let html = ''
      let source = ''
      try {
        if (backend !== 'ddg') {
          const response = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-hans`, {
            headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' },
            signal: this.abort?.signal,
          })
          html = await response.text()
          source = 'bing'
        }
      } catch {
        html = ''
      }
      if (html === '') {
        // Bing 不可达（或被强制 ddg）→ 回退 DDG
        const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; dsh-kiro/1.0)' },
          signal: this.abort?.signal,
        })
        html = await response.text()
        source = 'ddg'
      }
      const results: string[] = []
      if (source === 'bing') {
        const blocks = html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/gu)
        for (const block of blocks) {
          const b = block[0]
          const href = /<h2[^>]*><a[^>]*href="([^"]+)"/u.exec(b)?.[1] ?? /<a[^>]*href="(https?:[^"]+)"/u.exec(b)?.[1] ?? ''
          const title = (/<h2[^>]*><a[^>]*>([\s\S]*?)<\/a>/u.exec(b)?.[1] ?? '').replace(/<[^>]+>/gu, '').trim()
          const snippet = (/<p[^>]*>([\s\S]*?)<\/p>/u.exec(b)?.[1] ?? '').replace(/<[^>]+>/gu, '').trim()
          if (href !== '' && title !== '') results.push(`${results.length + 1}. ${title}\n   ${href}\n   ${snippet.slice(0, 200)}`)
          if (results.length >= 8) break
        }
      } else {
        const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gu
        for (const match of html.matchAll(re)) {
          const url2 = match[1] ?? ''
          const title = (match[2] ?? '').replace(/<[^>]+>/gu, '').trim()
          const snippet = (match[3] ?? '').replace(/<[^>]+>/gu, '').trim()
          if (url2 !== '') results.push(`${results.length + 1}. ${title}\n   ${url2}\n   ${snippet.slice(0, 200)}`)
          if (results.length >= 8) break
        }
      }
      if (results.length === 0) {
        this.webSearchFailStreak += 1
        const hint = this.webSearchFailStreak >= 3
          ? '\n⚠ web_search 已连续失败 3+ 次（网络不可用/被限流）——请停止联网检索，基于已有信息直接汇报，或明确说明无法完成。'
          : '——建议改用 web_fetch 直接抓取已知 URL。'
        return { toolCallId: callId, content: `web_search "${query}"：无结果（${source || backend} 不可用或被限流）${hint}`, isError: false }
      }
      this.webSearchFailStreak = 0
      return { toolCallId: callId, content: `web_search "${query}"（${source}）结果：\n${results.join('\n')}`, isError: false }
    } catch (error) {
      this.webSearchFailStreak += 1
      return { toolCallId: callId, content: `${name} 失败：${error instanceof Error ? error.message : String(error)}`, isError: true }
    }
  }

  /**
   * 0.9.25 Phase A1：内核自有 ask_user——模型提问 → 直驱 QuestionPanel →
   * 结构化答案返回。不经 host user-questions scoped waterfall（0.2.2 交付
   * 不到 bundle 监听器，L1 根因）。
   */
  private async executeAskUser(call: { id: string; name: string; arguments: string }, args: unknown): Promise<{ toolCallId: string; content: string; isError: boolean }> {
    const questions = (args as { questions?: unknown } | null)?.questions
    if (!Array.isArray(questions) || questions.length === 0) {
      return { toolCallId: call.id, content: 'ask_user requires questions: [{question, options?: [{label, description}], multiSelect?}]', isError: true }
    }
    if (this.deps.questionUi === undefined) {
      return { toolCallId: call.id, content: 'ask_user: 此环境未接面板（headless）——请直接在消息里回答。', isError: true }
    }
    const answers: Array<{ question: string; selected?: readonly string[]; custom?: string; outcome?: string }> = []
    for (const [index, q] of questions.entries()) {
      const item = (q ?? {}) as { question?: unknown; options?: unknown; multiSelect?: unknown }
      const question = typeof item.question === 'string' ? item.question : `问题 ${index + 1}`
      const rawOptions = Array.isArray(item.options) ? item.options : []
      const options = rawOptions
        .filter((o): o is { label?: unknown; description?: unknown } => o !== null && typeof o === 'object')
        .map((o) => ({
          label: typeof o.label === 'string' ? o.label : '',
          description: typeof o.description === 'string' ? o.description : undefined,
        }))
        .filter((o) => o.label !== '')
      const choice = await this.deps.questionUi.openQuestion({
        id: `ask-${index}`,
        header: undefined,
        question,
        detail: undefined,
        options,
        approveLabel: undefined,
      }, this.abort?.signal)
      if (choice.kind === 'dismissed') {
        answers.push({ question, outcome: 'dismissed（用户关闭面板，想直接说话）' })
        continue
      }
      answers.push({
        question,
        selected: [...choice.selected],
        ...(choice.custom !== undefined && choice.custom !== '' ? { custom: choice.custom } : {}),
      })
    }
    return { toolCallId: call.id, content: JSON.stringify({ answers }, undefined, 0), isError: false }
  }

  /**
   * 0.9.26 S1：委派子 agent（Claude Code Task 模式）。创建独立 KiroLoopDriver
   * （全新历史 + 独立人格/模型 + 同一审批/沙箱/看门狗），同步跑完，返回最终
   * 报告。主取消联动子取消；事件落子会话自有存储。
   */
  /**
   * S2c 自动审查门：本回合出现过成功的写类工具且开关开启时，回合完成前
   * 自动派 reviewer 审查本次改动，报告以系统消息回贴转录。默认关闭
   * （tools.json autoReview）；子 agent 不触发（防递归）。审查失败不影响
   * 回合完成。
   */
  private async maybeAutoReview(emit: (event: { type: string; seq: number; data: unknown }) => void): Promise<void> {
    if (this.isSubAgent || this.turnHadWrites === false) return
    // 1.3.5：实时读盘——/tools autoreview 在会话内切换后立即生效
    //（构造时快照的 settings 会让同会话开关失效——用户实测复现）
    if (loadToolsSettings(this.workspaceRoot).autoReview !== true) return
    const trail = this.turnWriteTrail.slice(0, 8).join('\n')
    this.turnHadWrites = false
    this.turnWriteTrail = []
    emit({ type: 'system/message', seq: 8, data: { text: '⚙ 自动审查门：派 reviewer 审查本回合改动…' } })
    try {
      const { report, meta } = await this.delegateSub({
        task: `审查刚完成的改动（自动审查门）。改动痕迹：\n${trail}\n\n请按你的审查清单完成常规质量审查 + 三类专项检查（时效性/敏感信息/危险操作），逐项给出诚实声明；没有问题就明确说未发现问题。`,
        agent: 'reviewer',
        max_turns: 10,
      })
      emit({ type: 'system/message', seq: 8, data: { text: `⚙ 审查完成（${meta.turns} 回合）：\n${report.slice(0, 600)}` } })
    } catch (error) {
      emit({ type: 'system/message', seq: 8, data: { text: `⚙ 自动审查失败（不影响本回合）：${error instanceof Error ? error.message : String(error)}` } })
    }
  }

    async delegateSub(args: {
    task: string
    agent?: string | undefined
    model?: string | undefined
    max_turns?: number | undefined
  }): Promise<{ report: string; meta: { turns: number; events: number; agent: string; model: string } }> {
    const task = args.task.trim()
    if (task === '') throw new Error('delegate: task 不能为空')
    const maxTurns = typeof args.max_turns === 'number' && args.max_turns >= 1
      ? Math.min(Math.floor(args.max_turns), 30)
      : 12

    // 角色卡解析（agent 预设 = 角色卡）
    let personaPrompt: string | undefined
    let personaTools: readonly string[] | undefined
    let personaName: string | undefined
    if (args.agent !== undefined && args.agent.trim() !== '') {
      const match = findAgent(agentDirs(this.workspaceRoot), args.agent.trim())
      const builtin = BUILTIN_AGENT_CARDS[args.agent.trim().toLowerCase()]
      if (match === undefined && builtin === undefined) {
        throw new Error(`delegate: 找不到 agent 预设 "${args.agent}"（可用内置：reviewer/researcher/planner；/agent list 查看用户预设）`)
      }
      if (match !== undefined) {
        try {
          const parsed = JSON.parse(readFileSync(match.path, 'utf8')) as { prompt?: unknown; tools?: unknown }
          if (typeof parsed.prompt === 'string' && parsed.prompt.trim() !== '') personaPrompt = parsed.prompt
          if (Array.isArray(parsed.tools)) personaTools = parsed.tools.filter((t): t is string => typeof t === 'string')
          personaName = args.agent.trim()
        } catch (error) {
          throw new Error(`delegate: 预设文件不可读：${error instanceof Error ? error.message : String(error)}`)
        }
      } else if (builtin !== undefined) {
        personaPrompt = builtin.prompt
        personaTools = builtin.tools
        personaName = `内置·${args.agent.trim().toLowerCase()}`
      }
    }

    const mainSel = this.deps.selection()
    const modelFull = args.model ?? `${mainSel.provider}/${mainSel.model}`
    const slash = modelFull.indexOf('/')
    const provider = slash > 0 ? modelFull.slice(0, slash) : mainSel.provider
    const model = slash > 0 ? modelFull.slice(slash + 1) : modelFull

    // 子会话（自有存储）
    const subId = `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    ensureKiroSession(this.workspaceRoot, subId, process.cwd())
    updateKiroMeta(this.workspaceRoot, subId, { title: `子agent：${task.slice(0, 30)}`, firstUser: task.slice(0, 120), parent: this.kiroSessionId })

    const events: KiroSessionEvent[] = []
    const subAbort = new AbortController()
    const onMainAbort = (): void => subAbort.abort()
    // 命令路径（/delegate）无运行中回合——无主取消可联动，只有子自身上限
    this.abort?.signal.addEventListener('abort', onMainAbort, { once: true })

    const subPrompt = personaPrompt !== undefined && personaPrompt.trim() !== ''
      ? `${personaPrompt.trim()}\n\n你是被主 agent 委派执行任务的子 agent：独立完成收到的任务，直接输出最终报告（不要寒暄）。`
      : '你是被主 agent 委派执行任务的子 agent：独立完成收到的任务，直接输出最终报告。报告要自包含（主对话对你不可见）。'
    const subSelection = { provider, model }

    // 1.3.3：子 toolsPort 包装——kiro_todo_write / kiro_think 经 loop-tools
    // 闭包写【注册时绑定的主 controller】：子 agent 执行它们会把子清单/
    // 子思考直接写进主转录（污染主清单）。拦截重定向到子事件缓冲 + 子任务卡。
    const subLabel = personaName ?? 'generic'
    const projectSubCard = (todos: ReadonlyArray<{ content?: string; status?: string }> | undefined): void => {
      const list = Array.isArray(todos) ? todos : []
      const done = list.filter((t) => t.status === 'completed').length
      const active = list.find((t) => t.status === 'in_progress')
      const line = active !== undefined && active.content !== undefined
        ? `⚙ [${subLabel}] 子任务 ${done}/${list.length} ▸ ${active.content.slice(0, 60)}`
        : `⚙ [${subLabel}] 子任务 ${done}/${list.length} ✓ 全部完成`
      this.deps.controller.ingestEvent({ type: 'system/message', seq: 8, data: { text: line } })
    }
    const basePort = this.deps.toolsPort!
    const subToolsPort = {
      schemas: () => basePort.schemas(),
      register: (def: unknown) => basePort.register(def as never),
      execute: async (exec: Parameters<ToolsPort['execute']>[0]): Promise<ToolExecResult> => {
        const name = String((exec as { name?: unknown }).name ?? '')
        if (name === 'kiro_todo_write') {
          // arguments 形态兼容：解析对象或原始 JSON 字符串都可能到达这里
          const raw = (exec as { arguments?: unknown }).arguments
          let todos: ReadonlyArray<{ content?: string; status?: string }> | undefined
          try {
            const parsed = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw
            const unwrapped = (parsed as { todos?: unknown })?.todos ?? parsed
            todos = Array.isArray(unwrapped) ? (unwrapped as ReadonlyArray<{ content?: string; status?: string }>) : undefined
          } catch {
            todos = undefined
          }
          const ev = { type: 'todo/write', seq: 0, data: { todos } }
          events.push(ev as KiroSessionEvent)
          try {
            projectSubCard(todos)
          } catch {
            // 投影失败不影响工具结果
          }
          return { isError: false, content: [{ type: 'text', text: 'todo list updated' }] }
        }
        if (name === 'kiro_think') {
          return { isError: false, content: [{ type: 'text', text: 'ok' }] }
        }
        return basePort.execute(exec)
      },
    } as ToolsPort

    const sub = new KiroLoopDriver({
      ctx: this.deps.ctx,
      llmPort: this.deps.llmPort,
      toolsPort: subToolsPort,
      controller: {
        ingestEvent: (event: unknown) => { events.push(event as KiroSessionEvent) },
      },
      systemPrompt: () => subPrompt,
      selection: () => subSelection,
      agent: this.deps.agent,
      agentCtx: this.deps.agentCtx,
      approvalGate: (req) => this.deps.approvalGate!({ toolName: req.toolName, signal: subAbort.signal }),
      permissionPreset: this.deps.permissionPreset,
      questionUi: this.deps.questionUi,
      workspaceRootOverride: this.workspaceRoot,
    })
    sub.maxTurnsOverride = maxTurns
    sub.kiroSessionId = subId
    sub.isSubAgent = true

    // 0.9.26 S1：子 agent 运行状态在主转录可见（开始/结束两行系统消息；
    // 完整折叠卡片属 S2 渲染增强）
    this.deps.controller.ingestEvent({
      type: 'system/message',
      seq: 8,
      data: { text: `⚙ 子agent ${personaName ?? 'generic'} · ${provider}/${model} · 上限 ${maxTurns} 回合 · running…` },
    })
    this.steeringForward = (text: string): void => sub.steer(text)
    try {
      await sub.runTurn(task)
    } finally {
      this.abort?.signal.removeEventListener('abort', onMainAbort)
      this.steeringForward = undefined
    }

    let report = ''
    for (const event of events) {
      if (event.type !== 'assistant/message') continue
      const data = event.data as { message?: { content?: Array<{ type?: string; text?: string }> } } | undefined
      for (const part of data?.message?.content ?? []) {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') report = part.text
      }
    }
    const turns = events.filter((e) => e.type === 'assistant/message').length
    const meta = { turns, events: events.length, agent: personaName ?? 'generic', model: `${provider}/${model}` }
    this.deps.controller.ingestEvent({
      type: 'system/message',
      seq: 8,
      data: { text: `⚙ 子agent 完成 · ${turns} 回合 · ${events.length} 事件（子会话 ${subId}）` },
    })
    if (report.trim() === '') {
      // 1.3.2：无最终报告时附带子会话的失败线索（工具错误原因），主 agent
      // 立即可判（如网络不可用）而不是浪费时间自己重试
      const failures: string[] = []
      for (const event of events) {
        if (event.type !== 'tool/result') continue
        const data = event.data as { message?: { content?: Array<{ type?: string; text?: string }> } } | undefined
        for (const part of data?.message?.content ?? []) {
          const text = typeof part?.text === 'string' ? part.text : ''
          if (text !== '' && (text.includes('失败') || text.includes('error') || text.includes('不可用') || text.includes('Timeout') || text.includes('fetch failed'))) {
            if (!failures.includes(text.slice(0, 120))) failures.push(text.slice(0, 120))
          }
        }
      }
      report = `子 agent 未产出文本报告（turns=${turns}）。`
      // 1.4.3：提取子 agent 最后的动作（正在审查什么）作为部分进展
      const lastAction = [...events].reverse().find((e) => e.type === 'tool/call')
      if (lastAction !== undefined) {
        const d = lastAction.data as { name?: string; arguments?: unknown } | undefined
        report += `\n最后动作：${String(d?.name ?? '?')}（${String(JSON.stringify(d?.arguments ?? '')).slice(0, 120)}）——审查进行到此处被回合上限截断。`
      }
      if (failures.length > 0) {
        report += `\n子会话工具失败线索（最后 ${Math.min(3, failures.length)} 条）：\n- ${failures.slice(-3).join('\n- ')}`
        report += '\n（多为网络/网关不可用——请勿立即重试同样操作，先向用户说明。）'
      }
    }
    return { report, meta }
  }

  private async executeTool(call: { id: string; name: string; arguments: string }): Promise<{ toolCallId: string; content: string; isError: boolean }> {
    // 0.9.25 Phase A1：内核自有 ask_user 优先（面板直驱，不经任何 host 瀑布）。
    if (call.name === 'ask_user') {
      let askArgs: unknown = {}
      try {
        askArgs = JSON.parse(call.arguments)
      } catch {
        askArgs = {}
      }
      return await this.executeAskUser(call, askArgs)
    }
    let args: unknown = {}
    try {
      args = JSON.parse(call.arguments)
    } catch {
      args = {}
    }
    // 0.9.25 Phase C1：内核自有 web_fetch / web_search（原生 fetch，不经 ctx.tools）。
    if (call.name === 'web_fetch' || call.name === 'web_search') {
      return await this.executeWebTool(call.name, args, call.id)
    }
    // 0.9.25 C3 变体：内核自有 skill 工具——从自有扫描根读 SKILL.md 正文
    // 返回给模型（0.2.2 的 step-admission 校验不再挡道）。
    if (call.name === 'skill') {
      return await this.executeSkillTool(args, call.id)
    }
    // 0.9.26 S1：内核自有 delegate（Claude Code Task 模式）——派生独立子
    // agent 执行并回传报告。走审批（派生整个 agent 属于 consequential）。
    if (call.name === 'delegate') {
      if (this.isSubAgent) {
        return { toolCallId: call.id, content: 'S1 单层委派：子 agent 不能再委派（直接完成当前任务）。', isError: true }
      }
      const dVerdict = verdictFor(this.settings, 'delegate', args)
      if (dVerdict === 'deny') {
        return { toolCallId: call.id, content: 'denied by workspace toolsSettings', isError: true }
      }
      const preset = this.deps.permissionPreset?.()
      if (preset !== 'danger-full-access') {
        const outcome = await this.deps.approvalGate!({ toolName: 'delegate', signal: this.abort!.signal })
        if (outcome !== 'allowed-once') {
          return { toolCallId: call.id, content: `用户拒绝了本次子 agent 委派（${outcome}）。`, isError: true }
        }
      }
      const dArgs = args as { task?: unknown; agent?: unknown; model?: unknown; max_turns?: unknown }
      try {
        const delegated = await this.delegateSub({
          task: typeof dArgs.task === 'string' ? dArgs.task : '',
          agent: typeof dArgs.agent === 'string' ? dArgs.agent : undefined,
          model: typeof dArgs.model === 'string' ? dArgs.model : undefined,
          max_turns: typeof dArgs.max_turns === 'number' ? dArgs.max_turns : undefined,
        })
        return {
          toolCallId: call.id,
          content: `子 agent 报告（${delegated.meta.agent} · ${delegated.meta.model} · ${delegated.meta.turns} 回合）：\n\n${delegated.report}`,
          isError: false,
        }
      } catch (error) {
        // 委派失败（预设缺失/网络等）→ 工具错误结果，模型可自行补救，不炸回合
        return { toolCallId: call.id, content: `delegate 失败：${error instanceof Error ? error.message : String(error)}`, isError: true }
      }
    }
    const verdict = verdictFor(this.settings, call.name, args)
    if (verdict === 'deny') {
      return { toolCallId: call.id, content: 'denied by workspace toolsSettings (.dsh-kiro/tools.json)', isError: true }
    }
    // A1/A2: the confirmation habit, applied to BOTH engines. toolsSettings
    // 'allow' already carries the workspace's consent; everything else goes
    // through the approval panel (trust patterns auto-allow inside the gate)
    // unless the session preset is danger-full-access.
    if (verdict === 'prompt' && this.deps.approvalGate !== undefined && !READ_ONLY_TOOLS.has(call.name)) {
      // Read-only / model-support tools never prompt (kiro-cli parity): they
      // cannot mutate the workspace, and prompting on every `skill`/`read`
      // turned the approval gate into noise. writes/bash/anything else still
      // goes through the panel.
      const preset = this.deps.permissionPreset?.()
      if (preset !== 'danger-full-access') {
        const outcome = await this.deps.approvalGate({ toolName: call.name, signal: this.abort!.signal })
        if (outcome !== 'allowed-once') {
          return { toolCallId: call.id, content: `用户拒绝执行 ${call.name}（${outcome}）。请调整方案，不要原样重试。`, isError: true }
        }
      }
    }
    // Rust engine path (/tools rust): a freshly Landlock-sandboxed process
    // per call; anything the engine cannot serve falls through to the
    // platform pipeline below.
    if (this.engine === 'rust') {
      const engineCall = toEngineCall(call.name, args)
      if (engineCall !== undefined) {
        const reply = await runEngineCall(engineCall, this.workspaceRoot)
        if (reply.ok) {
          return { toolCallId: call.id, content: JSON.stringify(reply.result ?? {}), isError: false }
        }
        if (!String(reply.error ?? '').includes('engine binary not built')) {
          return { toolCallId: call.id, content: `rust engine: ${String(reply.error ?? 'failed')}`, isError: true }
        }
      }
    }
    const tools = this.tools
    if (tools === undefined) {
      return { toolCallId: call.id, content: 'tool runtime unavailable', isError: true }
    }
    try {
      const agent = this.deps.agent?.()
      const result = await tools.execute({
        callId: call.id,
        name: call.name,
        arguments: args,
        ...(agent !== undefined ? { agent } : {}),
        signal: this.abort!.signal,
      })
      const text = (result.content ?? [])
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('\n')
      return { toolCallId: call.id, content: text !== '' ? text : JSON.stringify(result.value ?? ''), isError: result.isError }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { toolCallId: call.id, content: `tool error: ${message}`, isError: true }
    }
  }

  /**
   * Execute one round's tool calls. When every call is read-only-safe
   * (P3 parallel dispatch, capped at 4 in flight) the round overlaps —
   * matches how Claude Code / kiro-cli fan out independent reads. Any
   * mutating call (bash / write / edit...) forces the whole round sequential.
   */
  private async executeCalls(
    calls: readonly { id: string; name: string; arguments: string }[],
    step: number,
    emit: (event: unknown) => void,
  ): Promise<Array<{ toolCallId: string; content: string; isError: boolean }>> {
    const emitCall = (call: { id: string; name: string; arguments: string }): void => {
      emit({ type: 'tool/call', seq: 4, data: { turn: 1, step, callId: call.id, name: call.name, arguments: call.arguments } })
    }
    const emitResult = (callId: string, result: { content: string }): void => {
      emit({
        type: 'tool/result',
        seq: 5,
        data: {
          turn: 1,
          step,
          message: {
            role: 'user',
            content: [{ type: 'tool-result', toolCallId: callId, content: [{ type: 'text', text: result.content }] }],
          },
        },
      })
    }
    const runOne = async (call: { id: string; name: string; arguments: string }): Promise<{ toolCallId: string; content: string; isError: boolean }> => {
      emitCall(call)
      const result = await this.executeTool(call)
      emitResult(call.id, result)
      return result
    }

    // 1.4.6 修复：rust 引擎的串行限制只约束【引擎服务的工具】（bash/read/
    // write 等共用一个沙箱进程）——delegate 派生独立子 driver（各自引擎
    // 进程），纯 delegate 批次在 rust 模式下同样并行（S2b 语义恢复）。
    const rustBlocksParallel = this.engine === 'rust'
      && calls.some((call) => toEngineCall(call.name, {}) !== undefined)
    const parallelizable = calls.length > 1
      && calls.every((call) => PARALLEL_SAFE.has(call.name))
      && !rustBlocksParallel
    if (!parallelizable) {
      const results: Array<{ toolCallId: string; content: string; isError: boolean }> = []
      for (const call of calls) results.push(await runOne(call))
      return results
    }
    const batches: typeof calls[] = []
    for (let i = 0; i < calls.length; i += PARALLEL_LIMIT) {
      batches.push(calls.slice(i, i + PARALLEL_LIMIT))
    }
    const results: Array<{ toolCallId: string; content: string; isError: boolean }> = []
    for (const batch of batches) {
      results.push(...await Promise.all(batch.map((call) => runOne(call))))
    }
    return results
  }

  /** Compact history when usage exceeds COMPACT_AT of the declared window. */
  private async maybeCompact(llm: LlmPort, emit: (event: unknown) => void): Promise<void> {
    const window = this.deps.contextWindow?.()
    if (window === undefined || window <= 0 || this.history.length < 6) return
    // 1.4.6：与转录 % 显示共用同一估算口径（token-estimate.ts）
    const texts: string[] = []
    for (const m of this.history) {
      texts.push(m.text)
      for (const r of m.toolResults ?? []) {
        const content = (r as unknown as { content?: ReadonlyArray<{ type?: string; text?: string }> }).content ?? []
        for (const c of content) {
          if (c.type === 'text' && typeof c.text === 'string') texts.push(c.text)
        }
      }
    }
    const roughTokens = estimateTokensFromText(texts)
    if (roughTokens < window * COMPACT_AT) return
    const tail = this.history.slice(-2)
    const head = this.history.slice(0, -2)
    try {
      const summary = await this.summarize(llm, head)
      this.history = [
        { role: 'user', text: `（前文自动压缩）${summary}` },
        ...tail,
      ]
      this.traced(`自动压缩：${head.length} 条 → 摘要（保留末 ${tail.length} 条）`)
      emit({ type: 'system/message', seq: 7, data: { text: `◇ 上下文接近窗口，已自动压缩历史（保留最近 ${tail.length} 条原文）。` } })
    } catch {
      // Summarization failed: keep going with the full history.
    }
  }

  /** One extra LLM call that summarizes the head of the history. */
  private async summarize(llm: LlmPort, head: readonly LoopMessage[]): Promise<string> {
    const { provider, model } = this.deps.selection()
    const transcript = head.map((m) => `${m.role === 'user' ? '用户' : '助手'}: ${m.text.slice(0, 4000)}`).join('\n')
    let text = ''
    const iterator = llm.stream({
      provider,
      model,
      // 1.4.2：结构化压缩模板（借鉴 kiro-cli 的压缩格式）——八段固定结构，
      // 用户原话约束作为一级公民强制保留（长会话压缩最易丢失的部分）
      system: [
        '把以下对话压缩为结构化交接摘要，严格按以下 section 输出（用 markdown 标题）:',
        '【Overview】对话对象与环境（一两句话）。',
        '【Goal】当前目标与约束——用户定下的规矩逐条列出。',
        '【User Intent】用户的原话决定/约束，带引号引用并按时间排列；含被用户否决的方案。',
        '【Decisions】技术决策及理由：做了什么+为什么；明确记录被拒绝的方案及拒绝原因（防止重复踩坑）。',
        '【Technical】精确技术细节：路径/版本号/哈希/ID/命令——保真不模糊，不得泛化。',
        '【Status】Done（已完成）/ Now（正在进行）/ Blocked（阻塞及原因）三段。',
        '【Next】编号的下一步行动计划。',
        '只输出摘要本身，不要评论。内容缺失的 section 写"（无）"，不要省略标题。',
      ].join('\n'),
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: transcript }] }],
      signal: this.abort!.signal,
    })[Symbol.asyncIterator]()
    while (true) {
      const next = await iterator.next()
      if (next.done === true) break
      const chunk = next.value as LlmChunk
      if (chunk.type === 'text-delta') text += chunk.text
    }
    return text.trim()
  }

  /**
   * Project the local history into wire messages (text + tool calls/results).
   *
   * 0.9.20：pi-ai 1.3.0（DSH 0.2.2）要求工具结果是一等 `role: 'tool'` 消息
   * （toolCallId + source.kind 'tool'）——旧的"user 消息里嵌 tool-result 块"
   * 会被 DeepSeek Messages 投影拒绝（"cannot represent user/tool-result
   * content"），回合在第一次工具调用之后必死。此处改为展开成独立的 tool 消息。
   */
  private wireMessages(): unknown[] {
    const out: unknown[] = []
    for (const m of this.history) {
      if (m.role === 'user') {
        for (const result of m.toolResults ?? []) {
          out.push({
            role: 'tool',
            source: { kind: 'tool', callId: result.toolCallId },
            toolCallId: result.toolCallId,
            ...(result.isError ? { isError: true } : {}),
            content: [{ type: 'text', text: result.content }],
          })
        }
        if (m.text !== '') {
          out.push({
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: m.text }],
          })
        }
        continue
      }
      const blocks: unknown[] = []
      if (m.text !== '') blocks.push({ type: 'text', text: m.text })
      for (const call of m.toolCalls ?? []) {
        blocks.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
      }
      out.push({ role: 'assistant', source: { kind: 'assistant' }, content: blocks })
    }
    return out
  }
}


const MENTION_CAP_BYTES = 16 * 1024

/** Replace @path / @"path" mentions with the file's head content (A5). */
function expandMentions(text: string, workspaceRoot: string): string {
  const pattern = /@"([^"]+)"|@(\S+)/gu
  let out: string | undefined
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const raw = match[1] ?? match[2]
    if (raw === undefined || raw === '') continue
    const resolved = resolveWithinRoot(raw, workspaceRoot)
    if (resolved === undefined) continue
    try {
      const stat = statSync(resolved)
      if (!stat.isFile() || stat.size > 512 * 1024) continue
      const body = readFileSync(resolved, 'utf8').slice(0, MENTION_CAP_BYTES)
      const block = `\n\n<file path="${raw}">\n${body}\n</file>`
      out = (out ?? text).replace(match[0], match[0])
      if (out === text) out = text
      text = text + block
      out = text
    } catch {
      // unreadable: leave the mention as-is
    }
  }
  return out ?? text
}

function resolveWithinRoot(raw: string, root: string): string | undefined {
  const cleaned = raw.replace(/^\.\//u, '')
  const candidate = cleaned.startsWith('/')
    ? cleaned
    : join(root, cleaned)
  if (!candidate.startsWith(root)) return undefined
  return candidate
}

/** Durable sidecar: kiro-loop turns also land in .dsh-kiro/loop-log.jsonl so
 *  /chat resume can replay them (A3 — the platform log only records the
 *  platform loop's events). Rotates at SIDECAR_ROTATE_BYTES. */
function sidecarPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.dsh-kiro', 'loop-log.jsonl')
}

function appendSidecar(workspaceRoot: string, record: { at: number; event: unknown }): void {
  try {
    mkdirSync(join(workspaceRoot, '.dsh-kiro'), { recursive: true })
    const path = sidecarPath(workspaceRoot)
    try {
      const stat = statSync(path)
      if (stat.size > SIDECAR_ROTATE_BYTES) {
        renameSync(path, `${path}.1`)
      }
    } catch {
      // not present yet
    }
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // Unwritable workspace: the turn still renders; resume loses it (honest).
  }
}

/** Read the sidecar log's events (oldest first); missing file -> empty. */
export function readSidecarEvents(workspaceRoot: string): unknown[] {
  try {
    const lines = readFileSync(sidecarPath(workspaceRoot), 'utf8').split('\n')
    const out: unknown[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        out.push((JSON.parse(trimmed) as { event: unknown }).event)
      } catch {
        // torn tail line — skip
      }
    }
    return out
  } catch {
    return []
  }
}
