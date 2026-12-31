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
import type { Context } from '@deepseek-ai/cordis';
/** Minimal chat message the driver keeps. */
export interface LoopMessage {
    readonly role: 'user' | 'assistant';
    readonly text: string;
    readonly toolCalls?: readonly {
        id: string;
        name: string;
        arguments: string;
    }[];
    readonly toolResults?: readonly {
        toolCallId: string;
        content: string;
        isError: boolean;
    }[];
}
import type { LlmPort, ToolsPort } from '../dsh-adapter/ports';
export interface LoopDriverDeps {
    readonly ctx: Context;
    /** P1.2: kernel-owned LLM port (adapter translates platform chunks). */
    readonly llmPort: LlmPort;
    /** P1.2: kernel-owned tools port for schema listing + platform execution. */
    readonly toolsPort?: ToolsPort;
    readonly controller: {
        ingestEvent(event: unknown): void;
    };
    readonly systemPrompt: () => string;
    readonly selection: () => {
        provider: string;
        model: string;
        reasoningEffort?: string;
    };
    /** Declared context window of the current model (tokens), when known. */
    readonly contextWindow?: () => number | undefined;
    /** The platform agent on whose behalf tools run (A1: approvals are
     *  agent-scoped; without this the platform approval waterfall never fires
     *  and tools execute unapproved). */
    readonly agent?: () => unknown;
    /** 0.9.26 S1：delegate 派生实例传入的子工作区根（与主 driver 同值）。 */
    readonly workspaceRootOverride?: string | undefined;
    /**
     * The agent-scoped context (A1): the platform loop dispatches tools from
     * the agent scope, and the SCOPED tools view is what routes the approval
     * waterfall to agent-scoped listeners — our answerer. Taking ctx.tools
     * from the runtime scope left approval requests undeliverable.
     */
    readonly agentCtx?: () => unknown;
    /** 0.9.25 Phase A1：内核自有 ask_user 的面板通道（直驱 QuestionPanel，
     *  不经 host user-questions scoped waterfall——0.2.2 交付不到 bundle 监听器）。 */
    readonly questionUi?: {
        openQuestion(request: {
            readonly id: string;
            readonly header: string | undefined;
            readonly question: string;
            readonly detail: string | undefined;
            readonly options: readonly {
                readonly label: string;
                readonly description: string | undefined;
            }[];
            readonly approveLabel: string | undefined;
        }, signal?: AbortSignal): Promise<{
            kind: 'answer';
            selected: readonly string[];
            custom: string | undefined;
        } | {
            kind: 'dismissed';
        }>;
    };
    /**
     * A1/A2: kiro-loop's OWN approval gate — the same panel, trust store, and
     * scope semantics the platform loop reaches through its waterfall, called
     * directly so BOTH tool engines (platform pipeline and Rust) are gated
     * identically. Returns 'allowed-once' | 'rejected' | 'cancelled'.
     */
    readonly approvalGate?: (req: {
        toolName: string;
        signal: AbortSignal;
    }) => Promise<string>;
    /** Permission preset: 'danger-full-access' auto-allows the gate. */
    readonly permissionPreset?: () => string | undefined;
    /** Active agent persona (agent-parity): prompt rides the system prompt,
     *  tools filters the model-visible schema list. */
    readonly persona?: () => {
        prompt?: string;
        tools?: readonly string[];
        name?: string;
    } | undefined;
}
/**
 * Stream-stall watchdog timeout (0.9.13: 25s -> 60s, tunable without a
 * rebuild via DSH_KIRO_STALL_MS, clamped to 1s..5min).
 *
 * Why 60s: congested gateways (observed on glm-codingplan during the
 * quota-window stampede) buffer silently well past 25s while the request is
 * still alive — killing at 25s aborted turns the server would have resumed.
 * The cost of a truly dead stream is now a 60s wait instead of 25s.
 */
export declare function stallTimeoutMs(): number;
/** One turn driver instance per mode switch. */
/**
 * 0.9.26 S2a：内置角色卡——delegate 的 agent 参数未命中用户预设
 * （.dsh-kiro/agents）时使用。用户 create 同名卡可覆盖内置。
 */
export declare const BUILTIN_AGENT_CARDS: Record<string, {
    description: string;
    prompt: string;
    tools?: readonly string[];
}>;
/**
 * 0.9.26 C3 完全体：核心文件工具的模型可见 schema 自有定义——不再依赖
 * 宿主工具注册表的形状（宿主升级改工具名/形状不再影响我们的工具面）。
 * 入参形状 = 已验证用法（与引擎 toEngineCall 映射一一对应）。
 */
export declare const CORE_TOOL_SCHEMAS: ReadonlyArray<{
    name: string;
    description: string;
    parameters: {
        type: string;
        properties: Record<string, unknown>;
        required?: readonly string[];
    };
}>;
/** 我们接管的核心工具名（宿主注册表里的同名 schema 被自有定义替换）。 */
export declare const CORE_TOOL_NAMES: Set<string>;
export declare function assembleToolFace(base: ReadonlyArray<{
    name: string;
}>, isSub: boolean, disabledServers?: readonly string[]): Array<{
    name: string;
    [key: string]: unknown;
}>;
export declare class KiroLoopDriver {
    private readonly deps;
    private history;
    private abort;
    private settings;
    /** Tool engine preference (/tools rust|dsh); rust needs engineBinary(). */
    engine: 'dsh' | 'rust';
    workspaceRoot: string;
    /**
     * 0.9.25 Phase A2：自有会话存储的会话 id（`.dsh-kiro/sessions/<id>/`）。
     * 启动/`/chat new` 生成新 id；`/chat resume <id>`（自有）切换；host 会话
     * id 与其解耦（平台 store 仅 /loop dsh 模式使用）。
     */
    kiroSessionId: string;
    /**
     * 0.9.26 S1：delegate 派生的子 driver 回合上限（防失控；主循环不受影响）。
     */
    maxTurnsOverride: number | undefined;
    /**
     * 0.9.26 S1：本 driver 是否为 delegate 派生的子 agent。子 agent：
     * ① 工具面排除 delegate（S1 单层委派——防递归死循环）；
     * ② 不写 workspace sidecar（子事件只落自己的自有会话存储）。
     */
    isSubAgent: boolean;
    /** 1.3.2：web_search 连续失败计数（连续 3 次失败后提示模型放弃联网检索）。 */
    private webSearchFailStreak;
    /** S2c：本回合是否发生过成功的写类工具执行（自动审查门触发条件）。 */
    private turnHadWrites;
    /** S2c：本回合写过的文件/命令摘要（审查门的 task 素材）。 */
    private turnWriteTrail;
    constructor(deps: LoopDriverDeps);
    /** Reload `.dsh-kiro/tools.json` (after the user edits the matrix). */
    reloadSettings(): void;
    /** Whether the Rust engine binary is available right now. */
    engineAvailable(): boolean;
    /** Conversation depth the model sees (user+assistant entries), for tests and /loop trace. */
    get memoryDepth(): number;
    /** Seed the chat history from already-rendered transcript messages. */
    seed(messages: readonly {
        kind: string;
        text: string;
    }[]): void;
    private steering;
    private traceLog;
    /**
     * 0.9.11: wipe conversation memory. `/chat new` swaps the live session but
     * used to leave `history` (and pending steering) holding the PREVIOUS
     * session's conversation — the fresh session's first turn sent that stale
     * context to the model.
     */
    reset(): void;
    /**
     * 0.9.10: failure text from the most recent turn (`undefined` when it
     * completed). The turn-enclosed catch used to swallow the reason into a
     * system notice only — scripted (`--no-interactive`) callers then saw an
     * empty answer with exit code 0, so `headless-llm`'s stdout contract looked
     * like "the model said nothing" instead of "the provider refused".
     */
    lastTurnFailure: string | undefined;
    /** T1: recent loop trace entries (newest last), for /loop trace. */
    trace(limit?: number): readonly {
        at: number;
        text: string;
    }[];
    private traced;
    get busy(): boolean;
    /**
     * 1.4.3：插话转发目标——delegateSub 运行期间指向运行中的子 driver，
     * 用户插话实时转发给子 agent（如审查中的纠偏），不再排队等下一步。
     */
    private steeringForward;
    /** A4: queue a mid-turn interjection; consumed at the next step boundary. */
    steer(text: string): void;
    /** 1.4.3：是否正在把插话转发给运行中的子 agent（TUI 提示文案用）。 */
    isSteeringForwarding(): boolean;
    cancel(): void;
    private get llm();
    private get tools();
    /** Schemas read from the RUNTIME scope: the agent-scoped view's schemas()
     *  rides the shadow proxy and glm rejects its tool shapes with an EMPTY
     *  response (usage+finish, no content) — A1's regression, isolated here. */
    private get schemaSource();
    /** Run one full turn (inner tool loop until the model stops calling tools). */
    runTurn(userText: string): Promise<void>;
    /** One model request with backoff retry and stalled-stream protection. */
    private streamWithRetry;
    /** One streaming pass; a silent stream for STALL_MS aborts as a timeout. */
    private streamOnce;
    /**
     * 0.9.25 C3 变体：内核自有 skill 工具——从自有扫描根加载技能正文。
     * name 对应 <root>/<name>/SKILL.md（与 kiro-skills provider 同根）。
     */
    private executeSkillTool;
    /**
     * 0.9.25 Phase C1：内核自有 web_fetch / web_search。web_fetch 抓取 URL 并
     * 剥离 HTML 标签（截断 8000 字）；web_search 走 DuckDuckGo HTML 端点
     * （免 key，best-effort）解析前 8 条结果。
     */
    private executeWebTool;
    /**
     * 0.9.25 Phase A1：内核自有 ask_user——模型提问 → 直驱 QuestionPanel →
     * 结构化答案返回。不经 host user-questions scoped waterfall（0.2.2 交付
     * 不到 bundle 监听器，L1 根因）。
     */
    private executeAskUser;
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
    private maybeAutoReview;
    delegateSub(args: {
        task: string;
        agent?: string | undefined;
        model?: string | undefined;
        max_turns?: number | undefined;
    }): Promise<{
        report: string;
        meta: {
            turns: number;
            events: number;
            agent: string;
            model: string;
        };
    }>;
    private executeTool;
    /**
     * Execute one round's tool calls. When every call is read-only-safe
     * (P3 parallel dispatch, capped at 4 in flight) the round overlaps —
     * matches how Claude Code / kiro-cli fan out independent reads. Any
     * mutating call (bash / write / edit...) forces the whole round sequential.
     */
    private executeCalls;
    /** Compact history when usage exceeds COMPACT_AT of the declared window. */
    private maybeCompact;
    /** One extra LLM call that summarizes the head of the history. */
    private summarize;
    /**
     * Project the local history into wire messages (text + tool calls/results).
     *
     * 0.9.20：pi-ai 1.3.0（DSH 0.2.2）要求工具结果是一等 `role: 'tool'` 消息
     * （toolCallId + source.kind 'tool'）——旧的"user 消息里嵌 tool-result 块"
     * 会被 DeepSeek Messages 投影拒绝（"cannot represent user/tool-result
     * content"），回合在第一次工具调用之后必死。此处改为展开成独立的 tool 消息。
     */
    private wireMessages;
}
/** Read the sidecar log's events (oldest first); missing file -> empty. */
export declare function readSidecarEvents(workspaceRoot: string): unknown[];
