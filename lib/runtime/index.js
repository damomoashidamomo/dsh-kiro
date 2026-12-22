import { jsx as _jsx } from "react/jsx-runtime";
/**
 * kiro-runtime — the Ink render loop. Mounts after the loader settles,
 * creates one Agent through the core registry, binds the SessionController,
 * and renders the App.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime
 */
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { render } from 'ink';
import { brandString, installModelSelection } from "../dsh-adapter/platform.js";
import { createUserMessage } from "../dsh-adapter/platform.js";
import { readFileSync } from 'node:fs';
import { parseCommand } from "../dsh-adapter/platform.js";
import { applyAgentPreset } from "../utils/agent-apply.js";
import { agentDirs, findAgent, getEngineBinding } from "../utils/agent-store.js";
import { App } from "../ui/App.js";
import { SessionController } from "./session-controller.js";
import { createApprovalAnswerer } from "./approval-answerer.js";
import { createQuestionAnswerer } from "./question-answerer.js";
import { composeKiroSystemPrompt } from "./system-prompt.js";
import { ensureKiroSession, listKiroSessions, readKiroEvents, readKiroMeta, updateKiroMeta } from "../utils/kiro-sessions.js";
import { searchWorkspaceFiles } from "../utils/kiro-file-search.js";
import { deriveTitleFromSubmission, summarizeTitleViaLlm } from "./session-title.js";
import { collectNonInteractiveReport, formatNonInteractiveReport, nonInteractiveFailed, nonInteractiveFailureLines, } from "./non-interactive.js";
import { routeTurnInput } from "./turn-input.js";
import { detectEffortHint, detectEffortSetKeyword, nextEffortLevel, resolveAutoEffort, stripEffortSetKeywords } from "./effort-keywords.js";
import { KiroLoopDriver, readSidecarEvents } from "./kiro-loop.js";
import { mergeReplayEvents } from "./session-controller.js";
import { registerLoopTools } from "./loop-tools.js";
import { adapterHealthProbe, createHeadlessLlmPort, createInProcessAdapter, createNativeLlmPort, createRoutedLlmPort, detectPlatformVersion, evaluateGate, fauxLlmFromEnv } from "../dsh-adapter/index.js";
import { readLlmPiAiCatalog } from "../utils/settings-legacy.js";
import { composeSteeringPrompt } from "../steering/index.js";
import { contextWindowOf } from "./model-catalog.js";
import { parseShellCommand, runShell } from "../utils/shell.js";
import { KIRO_KNOWLEDGE, renderKnowledgeContext } from "../knowledge/index.js";
import { filterSessions, listSessions } from "../utils/sessions.js";
/** Stable Cordis plugin name. */
export const name = 'kiro-runtime';
/**
 * Declaring the app services in `inject` makes Cordis withhold this plugin's
 * `apply` until every one of them exists, which is the only reliable ordering
 * signal: `ctx.inject(['loader'], …)` fires as soon as the Loader itself
 * exists — long before the bundle patches have created the dsh-base rows.
 */
export const inject = ['kiroStartup', 'agents', 'agentDefaultModel', 'sessions', 'commands', 'llm', 'tools'];
/** Mount the Ink render loop once every required service is live. */
export function apply(ctx) {
    const startup = ctx.get('kiroStartup');
    if (startup === undefined) {
        throw new Error('kiro-runtime: the launcher must provide ctx.kiroStartup before the tree mounts');
    }
    // Fire-and-forget exactly like the shipped headless runner: `apply` returns
    // synchronously so the Loader can keep activating rows, and the awaited
    // body resolves once the tree has settled.
    void mount(ctx, startup).catch((error) => {
        process.stderr.write(`dsh-kiro: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(1);
    });
}
async function mount(ctx, startup) {
    // Belt and braces: `inject` already guarantees the services, but the loader
    // await also drains any rows that activate behind us.
    await ctx.get('loader')?.await();
    const agents = ctx.get('agents');
    const defaultModel = ctx.get('agentDefaultModel');
    const sessions = ctx.get('sessions');
    const commands = ctx.get('commands');
    if (agents === undefined || defaultModel === undefined || sessions === undefined) {
        const loader = ctx.get('loader');
        const entryIds = loader !== undefined
            ? [...loader.entries()].map((e) => e.options.id).filter((id) => id !== undefined)
            : [];
        process.stderr.write(`dsh-kiro: required services are not available after inject resolved `
            + `(agents=${String(agents !== undefined)}, agentDefaultModel=${String(defaultModel !== undefined)}, `
            + `sessions=${String(sessions !== undefined)}); loader entries: ${entryIds.slice(0, 20).join(', ')}\n`);
        process.exit(1);
        return;
    }
    const selection = defaultModel.currentSelection();
    const sessionId = brandString(`session-${randomUUID()}`);
    // The controller is created BEFORE the agent so the agent-scoped listeners
    // registered in `setup` can drive its approval panel immediately.
    const controller = new SessionController();
    // 0.9.24-fix：user-questions 应答器注册在 ROOT ctx（host SDK 桥同款模式）。
    // 0.2.2 的 scoped waterfall（scopeTarget(agent, agent)）到不了 setup 瞬态
    // 作用域上的监听器——ask_user 因此 batch 失败。过滤：只应答当前 agent /
    // 无 agent 的请求；其余放行 next()。
    ctx.on('user-questions/request', (request, next) => {
        if (process.env.DSH_KIRO_DEBUG_APPEND === '1') {
            const same = request.agent !== undefined && request.agent === agentRef.current;
            process.stderr.write(`[dbg] root listener fired: hasAgent=${request.agent !== undefined} sameAsCurrent=${same}\n`);
        }
        if (request.agent !== undefined && request.agent !== agentRef.current)
            return next();
        return createQuestionAnswerer(controller)(request);
    });
    // Model selection + reasoning-effort state live in mount scope so both
    // the agent-scoped setup and the TUI submit path share one source.
    // 0.9.19：host 0.2.2 移除 ModelSelectionRef（装配通知改为投影 install 自己做），
    // 我们只需要自己的选择引用供 kiro-loop / 关键词升档使用。
    const selected = { current: selection };
    let agentCtxRef;
    // Reasoning-effort control (habits analysis B-plan): /effort sets a
    // manual level (persisted via agentDefaultModel); prompts with
    // escalation keywords auto-raise for THAT turn unless the user pinned
    // a manual level. Models whose settings entry declares no
    // reasoningEfforts are skipped gracefully — the dial does not exist
    // for them.
    const effortControl = {
        manual: undefined,
        lastAuto: undefined,
        capabilityWarned: new Set(),
        declaredLevels(providerName, modelId) {
            // 0.9.20：host 0.2.2 的 settings 服务迁移后，settings.yaml 的声明读不到
            // （get('llm-pi-ai') → undefined）——回退读 legacy 文件里的 providers 段。
            try {
                const settings = ctx.get('settings');
                const piAi = settings?.get?.('llm-pi-ai');
                const entry = piAi?.providers?.[providerName]?.models?.find((m) => m.id === modelId);
                if (entry?.reasoningEfforts !== undefined && typeof entry.reasoningEfforts === 'object') {
                    return Object.keys(entry.reasoningEfforts);
                }
            }
            catch {
                // settings unavailable: fall through to the legacy document reader
            }
            const legacy = readLlmPiAiCatalog()?.providers?.[providerName]?.models?.find((m) => m.id === modelId);
            return legacy?.reasoningEfforts;
        },
        setManual(level) {
            this.manual = level;
            this.lastAuto = undefined;
            this.onChange?.(level);
        },
        // 0.9.16：补上缺失的 clearManual——`/effort auto` 原先是静默无效的
        clearManual() {
            this.manual = undefined;
            this.lastAuto = undefined;
            this.onChange?.(undefined);
        },
        /** 0.9.16：档位变化广播（状态栏 pin + 系统提示由挂载侧接） */
        onChange: undefined,
        current() {
            return this.manual ?? this.lastAuto;
        },
    };
    // 0.9.16：任何档位 pin 变化（/effort、设定关键词、` 快捷键）→ 状态栏常驻
    // 显示 + 回合结束不再丢显（controller 侧 pinnedEffort 承接）
    effortControl.onChange = (level) => {
        controller.ingestEvent({ type: 'effort/pinned', seq: 0, data: { effort: level } });
    };
    // 0.9.19：host 0.2.2 里 settings 不再能从 agent 作用域 get（agentDefaultModel
    // 是通过 ownerContext.inject 注入的）——运行时把 settings 转发为 kiroSettings，
    // 命令层（/model /effort /doctor）从 agent 作用域即可解析。
    ctx.inject(['settings'], (settingsService) => {
        const typed = settingsService;
        ctx.provide('kiroSettings', {
            get: (ns) => typed.get?.(ns),
        });
    });
    // The live agent behind the TUI. Session switching (/chat resume, /chat new)
    // swaps it WITHOUT unmounting Ink — every closure below reads the ref so
    // submissions, cancels, flushes, and steering always target the CURRENT agent.
    const agentRef = { current: undefined };
    let agentHandle;
    const agentOptions = {
        provider: startup.model !== undefined ? startup.model.split('/')[0] ?? selection.provider : selection.provider,
        model: startup.model !== undefined ? startup.model.split('/')[1] ?? selection.model : selection.model,
    };
    /**
     * Agent-scoped wiring shared by create AND resume: approval answerer, plan
     * review, model/effort services. Defined once so a switched-to session gets
     * the exact same world.
     */
    // Agent-independent services, provided ONCE at the runtime scope: setup
    // runs again on every session switch, and re-providing would throw
    // "already registered". All of these reach the CURRENT agent via agentRef.
    ctx.provide('kiroEffortControl', effortControl);
    ctx.provide('kiroInterrupt', {
        cancel() {
            loopDriver.cancel();
            try {
                agentRef.current?.cancel({ kind: 'user' });
            }
            catch {
                // already idle or already cancelled — no-op
            }
        },
    });
    ctx.provide('kiroModelSwitch', {
        apply(next) {
            selected.current = next;
        },
    });
    const setupAgent = (agentCtx) => {
        agentCtxRef = agentCtx;
        installModelSelection(agentCtx);
        // kiro-style tool-permission panel: answer the platform's
        // `approval/request` waterfall (dsh-user-approval). Registered on the
        // agent scope so only this agent's questions reach the TUI. The event's
        // cordis type augmentation ships with dsh-user-approval, which this
        // bundle does not type-depend on — hence the structural cast.
        const onApprovalRequest = agentCtx.on;
        onApprovalRequest('approval/request', async (req) => {
            return createApprovalAnswerer(controller, {
                inject: (text) => {
                    agentRef.current?.inject(createUserMessage({
                        content: [{ type: 'text', text }],
                        source: { kind: 'user' },
                    }));
                },
            })(req);
        });
        // kiro-style plan review: answer the platform's `user-questions/request`
        // waterfall (dsh-user-questions) so `exit_plan_mode` (dsh-plan-mode) can
        // put its review to the human instead of failing with NO_PROVIDER.
        // The user-questions answerer moved to the ROOT ctx in 0.9.24-fix
        // (scoped waterfalls never reached setup-scope listeners).
    };
    // --resume-id <id> resumes that persisted session; bare --resume picks the
    // most recent one for this cwd. agents.resume loads the persisted log so
    // the model continues with full history; the transcript is replayed after
    // bind via sessionQuery.readSession.
    const bootResumeId = startup.resumeId !== undefined
        ? startup.resumeId
        : startup.resume === true
            ? filterSessions(listSessions(), { cwd: process.cwd() }).at(0)?.id
            : undefined;
    if (bootResumeId !== undefined) {
        agentHandle = await agents.resume({
            resumeSessionId: brandString(bootResumeId),
            agentOptions,
            setup: setupAgent,
        });
    }
    else {
        agentHandle = await agents.create({ sessionId, meta: { cwd: process.cwd() }, agentOptions, setup: setupAgent });
    }
    agentRef.current = agentHandle.agent;
    const agent = agentHandle.agent;
    /**
     * Replay a persisted session's events into the transcript (resume). The
     * tail is kept (300 events) — the transcript is a viewport, not an archive.
     */
    // 0.9.11：会话恢复/切换后必须同步 kiro-loop 的模型对话记忆。seedHistory
    // 在 mount 早期（boot --resume）就可能被调，而 loopDriver 声明在后 —— 用
    // 晚绑定 hook，声明后回填。
    let seedLoopFromTranscript;
    let resetLoopHistory;
    const seedHistory = async (id) => {
        try {
            const query = ctx.get?.('sessionQuery');
            if (query?.readSession === undefined)
                return 0;
            const snapshot = await query.readSession(brandString(id));
            const events = (snapshot.events ?? []);
            // A3: kiro-loop turns live in the workspace sidecar (the platform log
            // only carries the platform loop's events) — merge them in so resume
            // replays BOTH drivers' turns.
            const sidecar = readSidecarEvents(process.cwd());
            // 0.9.12：两个事件源的 seq 各自从 0 计数，直接拼接会撞出重复渲染 id
            // （恢复 + 中断回合 → live 区 React 重复 key 警告刷屏）。统一错开。
            const merged = mergeReplayEvents(events, sidecar);
            controller.replayEvents(merged.slice(-300));
            // 0.9.11 修「恢复会话后模型失忆」：回放只进了界面转录，kiro-loop 的
            // history 仍是空/旧会话的——模型看到的对话没有恢复。把回放后的转录
            // 灌进驱动（boot --resume 与 /chat resume 共用此路径）。
            seedLoopFromTranscript?.();
            return merged.length;
        }
        catch {
            return 0;
        }
    };
    controller.bindAgent(ctx, agent);
    // activeModel is the bare model id (slice after the first slash, matching
    // /model's parseModel); StatusBar renders provider/model once.
    const bootModel = startup.model ?? `${selection.provider}/${selection.model}`;
    const bootModelId = bootModel.includes('/') ? bootModel.slice(bootModel.indexOf('/') + 1) : bootModel;
    // Read the model catalog for the boot model's declared context window.
    const settingsCtx = ctx;
    const piAiBoot = typeof settingsCtx.get === 'function'
        ? settingsCtx.get('settings')
        : undefined;
    const piAi = piAiBoot?.get !== undefined ? piAiBoot.get('llm-pi-ai') : undefined;
    const bootModelWindow = contextWindowOf(piAi, selection.provider, bootModelId);
    controller.patchAgent({
        activeAgent: startup.agent,
        activeModel: bootModelId,
        activeProvider: selection.provider,
        // The catalog's declared window for the BOOT model — no invented
        // default: models without a contextWindow show bare token usage.
        contextLimitTokens: bootModelWindow ?? undefined,
    });
    // The settings catalog only lists a window when the user annotated the
    // model (`contextWindow:` in llm-pi-ai). Pi-ai can still resolve one from a
    // provider/request default, and the request declares it — ask the adapter
    // so the prompt's usage gutter (`0% >`) is there from the first frame
    // instead of only after the first turn.
    const llmSvc = ctx.get?.('llm');
    const resolveModelInfo = llmSvc?.resolveModelInfo;
    if (llmSvc !== undefined && typeof resolveModelInfo === 'function') {
        // `call(llmSvc, …)`: the service reached through the context proxy would
        // otherwise run detached from its receiver.
        void resolveModelInfo
            .call(llmSvc, selection.provider, bootModelId)
            .then((info) => {
            const window = info?.context?.contextWindow;
            if (window !== undefined && window > 0)
                controller.patchAgent({ contextLimitTokens: window });
        })
            .catch(() => {
            // Adapter without model metadata (or an unregistered provider): the
            // contextPressure projection still delivers the window on the first
            // request, and without either the gutter falls back to `> `.
        });
    }
    // Transcript replay must run AFTER bindAgent (bind resets state).
    if (bootResumeId !== undefined)
        await seedHistory(bootResumeId);
    // Expose the controller as a Cordis service so slash commands can update
    // the status bar (e.g. /model <provider>/<model> after persisting the new
    // selection) without needing a back-reference to this closure.
    ctx.provide('kiroController', controller);
    // P2.5 版本门禁：已知不兼容 → fail-closed（阻塞新回合，如实说明原因）。
    const gate = evaluateGate(detectPlatformVersion());
    if (!gate.ok) {
        controller.pushSystem(`⛔ DSH 版本不兼容：${gate.reason}。回合已阻塞——请升级/降级 DSH 或更新 dsh-kiro（/doctor 可看版本）。`);
    }
    // P1.2: dsh-adapter —— 内核与 DSH 的唯一接触面。
    const fauxLlm = fauxLlmFromEnv();
    const platformLLm = ctx.llm;
    const adapter = createInProcessAdapter({
        llm: platformLLm,
        tools: ctx.tools,
        userQuestions: { ask: (request) => createQuestionAnswerer(controller)(request) },
        approval: (request) => loopApprovalGate({ toolName: request.toolName, reason: request.reason ?? 'kiro-loop 工具执行确认', signal: request.signal }),
        onSessionEvent: (handler) => ctx.on('session/event', ((_session, event) => { handler(event); })),
        onCommand: (command) => { void command; throw new Error('commands registration goes through createCommandPort'); },
    });
    // faux 供应商产的是**内核块**（LlmPort 契约），必须绕过翻译层——否则
    // tool-call 会被当未知块吃掉（双重翻译 bug）。faux 直接顶替整个 llmPort。
    // A3 自动降级：平台 llm 缺失时整机切 headless 子进程通道（无流式/无审批
    // 面板，如实提示）；递归护栏：headless 子进程内禁止再次降级。
    const platformLlmMissing = platformLLm === undefined;
    const headlessSuppressed = process.env.DSH_KIRO_HEADLESS_ACTIVE === '1';
    const headlessLlm = platformLlmMissing && !headlessSuppressed ? createHeadlessLlmPort() : undefined;
    if (headlessLlm !== undefined) {
        controller.pushSystem('⚠ 平台 llm 服务不可用——已自动降级为 headless 子进程通道（无流式输出、无审批面板交互；修复平台后重启恢复完整模式）。');
    }
    // 0.9.25 Phase B：原生 LLM 端口（openai-completions 直连）优先于平台端口；
    // 不可路由的 provider（如 deepseek-official）回落平台 llm 服务。
    const routedLlm = createRoutedLlmPort(createNativeLlmPort({ catalog: () => readLlmPiAiCatalog() }), adapter.llm);
    const llmPort = fauxLlm ?? headlessLlm ?? routedLlm;
    // P3.2 启动契约探针：适配器不健康时如实降级提示（不静默）。
    {
        const probe = adapterHealthProbe({ llm: fauxLlm ?? ctx.llm, tools: ctx.tools });
        if (!probe.ok) {
            controller.pushSystem(`⚠ DSH 适配器健康检查未通过：${probe.problems.join('；')}。模型回合可能失败——可先跑 /doctor；应急通道：scripts/headless-fallback.mjs。`);
        }
    }
    // kiro-loop: dsh-kiro's own turn driver, selectable per session with
    // /loop kiro|dsh. Text-only for now; the platform ctx.tools seam verified
    // by the P0 probe lands in P2/P3 behind the same driver.
    // A1/A2: the kiro-loop approval gate — the same answerer the platform
    // waterfall reaches, called directly so both tool engines are gated.
    const loopApprovalGate = createApprovalAnswerer(controller, {
        inject: (text) => { controller.pushSystem(text); },
    });
    const loopDriver = new KiroLoopDriver({
        ctx,
        questionUi: controller,
        llmPort,
        toolsPort: adapter.tools,
        controller: { ingestEvent: (event) => controller.ingestEvent(event) },
        systemPrompt: () => {
            const steering = ctx.get?.('kiroSteering');
            const steeringText = composeSteeringPrompt(steering?.applicable ?? []);
            // 启用技能目录常驻系统提示（业界标准做法）：模型每回合都看得到有哪些
            // 技能、何时加载；正文仍按需经 skill 工具加载；禁用技能不出现。
            const skillsCatalog = ctx.get?.('kiroSkillSelection');
            const enabledSkills = (skillsCatalog?.list?.() ?? []).filter((skill) => skill.enabled);
            // 0.9.10：装配与顺序抽到 composeKiroSystemPrompt（顺序由单测钉死）：
            // 身份两行 → 内置护栏 → persona → 技能目录 → steering。
            return composeKiroSystemPrompt({
                cwd: process.cwd(),
                persona: personaRef.current,
                skills: enabledSkills,
                steering: steeringText,
            });
        },
        selection: () => ({
            provider: selected.current?.provider ?? 'deepseek',
            model: selected.current?.model ?? 'deepseek-chat',
            reasoningEffort: effortControl.current(),
        }),
        agent: () => agentRef.current,
        agentCtx: () => agentCtxRef,
        persona: () => personaRef.current,
        approvalGate: (req) => loopApprovalGate({ toolName: req.toolName, reason: 'kiro-loop 工具执行确认', signal: req.signal }),
        permissionPreset: () => controller.getState().agent.permissionPreset,
        contextWindow: () => {
            const provider = selected.current?.provider;
            const model = selected.current?.model;
            if (provider === undefined || model === undefined)
                return undefined;
            try {
                const settingsCtx = ctx;
                const piAi = settingsCtx.get?.('settings');
                return contextWindowOf(piAi?.get?.('llm-pi-ai'), provider, model);
            }
            catch {
                return undefined;
            }
        },
    });
    let loopMode = 'dsh';
    // 0.9.11：晚绑定 hook 回填（见 seedHistory 上方的说明）。boot --resume 在
    // loopDriver 声明前就已 await seedHistory，那时只能跳过；默认 kiro 引擎的
    // boot 切换（kiroEngineSwitch）随后会补 seed，路径仍然完整。
    seedLoopFromTranscript = () => {
        loopDriver.seed(controller.getState().messages.map((m) => ({ kind: m.kind, text: m.text })));
    };
    resetLoopHistory = () => { loopDriver.reset(); };
    // 0.9.2: 当前会话是否已写入自动标题（会话切换时重置）
    let titleEmitted = false;
    // 0.9.18：两段式标题——首回合结束后用模型生成语义摘要标题（覆盖首条消息快照）
    let aiTitleAttempted = false;
    let sessionFirstUser;
    let sessionFirstTitle;
    /** faux/headless 通道不产真实文本，AI 标题只会是噪音——跳过 */
    const llmIsRealForTitles = fauxLlm === undefined && headlessLlm === undefined;
    if (startup.engine === 'kiro') {
        // Boot-time whole-unit switch (--engine kiro): applied after the driver
        // and services exist — see the post-mount block below.
    }
    // P3: kiro-loop owned tools (todo checklist + thinking scratchpad), wired
    // straight into the controller so BOTH loops get the kiro-cli tool surface.
    const disposeLoopTools = registerLoopTools(ctx, {
        dialogPort: adapter.dialog,
        controller: { ingestEvent: (event) => controller.ingestEvent(event) },
    });
    ctx.on('dispose', (() => disposeLoopTools()));
    // C1: auto-checkpoint after each turn end (both drivers — the kiro-loop
    // emits the same synthetic turn/end). Only when the shadow repo is inited.
    controller.turnEndHook = () => {
        try {
            const cp = globalThis.__kiroCheckpointManager;
            if (cp?.isInitialized?.() === true) {
                cp.snapshot?.('auto: turn end');
            }
        }
        catch {
            // checkpoint optional — never break the turn
        }
        // 0.9.18 stage 2：首回合结束后用模型生成语义标题，覆盖"首条消息 30 字"
        // 快照（/chat 列表的 reader 取最后一条 session/title）。绝不打断回合收尾。
        try {
            if (aiTitleAttempted || loopMode !== 'kiro' || !llmIsRealForTitles)
                return;
            if (sessionFirstUser === undefined || sessionFirstTitle === undefined)
                return;
            if (!gate.ok)
                return;
            const lastReply = [...controller.getState().messages].reverse()
                .find((m) => m.kind === 'assistant' && !m.streaming && m.text.trim() !== '');
            if (lastReply === undefined)
                return;
            aiTitleAttempted = true;
            const appendSession = agentRef.current?.session?.append;
            if (appendSession === undefined)
                return;
            void summarizeTitleViaLlm(llmPort, sessionFirstUser, lastReply.text).then((title) => {
                if (title === undefined || title === sessionFirstTitle)
                    return;
                try {
                    appendSession('session/title', { title });
                }
                catch {
                    // 标题是锦上添花
                }
                // 0.9.25/1.2.0：同步更新自有存储 meta——/chat 列表读的是 meta.title，
                // 不写的话自有会话永远停留在首条消息快照
                try {
                    updateKiroMeta(process.cwd(), loopDriver.kiroSessionId, { title });
                }
                catch {
                    // 同上
                }
            }).catch(() => {
                // 同上
            });
        }
        catch {
            // titling optional — never break the turn
        }
    };
    // Agent-parity persona state: /agent swap writes prompt/tools/allowedTools;
    // the kiro-loop reads it per request (system prompt + schema filter).
    const personaRef = { current: undefined };
    ctx.provide('kiroPersona', {
        get: () => personaRef.current,
        set(next) {
            personaRef.current = next;
        },
    });
    globalThis.__kiroPersonaSet =
        (next) => { personaRef.current = next; };
    globalThis.__kiroLoopMode = () => loopMode;
    globalThis.__kiroAgentInject = (text) => {
        agentRef.current?.inject(createUserMessage({
            content: [{ type: 'text', text }],
            source: { kind: 'system-prompt' },
        }));
    };
    // Option-menu data bridges (agent presets + recent sessions).
    {
        const agentMod = await import("../commands/agent.js");
        globalThis.__kiroAgentList =
            () => agentMod.agentListBridge();
        const chatMod = await import("../commands/chat.js");
        globalThis.__kiroChatList = () => chatMod.chatListBridge(process.cwd(), loopDriver.kiroSessionId);
        globalThis.__kiroChatTitles = (ids) => chatMod.chatTitlesBridge(ctx, ids);
    }
    // Controller-state bridge for menu titles (current agent/engine).
    ;
    globalThis.__kiroControllerState =
        () => controller.getState();
    ctx.provide('kiroLoopTrace', {
        recent: () => loopDriver.trace(),
    });
    ctx.provide('kiroEngineSwitch', {
        /** One-shot whole-unit switch: loop + tool engine together. */
        async set(unit, opts) {
            const rust = opts?.rust ?? unit === 'kiro';
            if (unit === 'kiro') {
                const modeMsg = ctx.get?.('kiroLoopMode');
                const switchMsg = modeMsg?.set?.('kiro') ?? '';
                loopDriver.seed(controller.getState().messages.map((m) => ({ kind: m.kind, text: m.text })));
                let engineNote = '';
                if (rust && loopDriver.engineAvailable()) {
                    loopDriver.engine = 'rust';
                    loopDriver.workspaceRoot = process.cwd();
                    engineNote = ' + Rust 工具引擎（Landlock）';
                }
                else {
                    loopDriver.engine = 'dsh';
                    engineNote = ' + ⚠ Rust 引擎不可用（未构建），已回落 DSH 工具管线';
                }
                controller.patchAgent({ loopDriver: 'kiro', toolEngine: loopDriver.engine });
                return `${switchMsg}${engineNote}`;
            }
            const modeSvc = ctx.get?.('kiroLoopMode');
            const back = modeSvc?.set?.('dsh') ?? '已切换回 DSH 平台 loop。';
            loopDriver.engine = 'dsh';
            controller.patchAgent({ loopDriver: 'dsh', toolEngine: 'dsh' });
            return back;
        },
    });
    // 0.7.7 FIX: this provide MUST precede the boot --engine switch below.
    // The switch reads ctx.get('kiroLoopMode') synchronously; registered
    // after it (the old order) the get returned undefined, set('kiro') was
    // silently skipped, and turns ran on the PLATFORM loop while the status
    // bar still claimed [kiro/rust] — approvals never fired.
    ctx.provide('kiroLoopMode', {
        get() { return loopMode; },
        set(next) {
            if (next === loopMode)
                return `当前已是 ${next} loop。`;
            loopMode = next;
            if (next === 'kiro') {
                // Continue the conversation: seed the driver from the transcript.
                loopDriver.seed(controller.getState().messages.map((m) => ({ kind: m.kind, text: m.text })));
            }
            return next === 'kiro'
                ? '已切换到 kiro-loop（dsh-kiro 自研驱动，完整工具循环）。'
                : '已切换回 DSH 平台 loop。';
        },
    });
    // 0.8.0: kiro/rust is the DEFAULT engine. The switch always runs at boot;
    // `--engine dsh` is the explicit override, and a missing Rust binary makes
    // kiroEngineSwitch fall back to the platform pipeline with an honest note.
    {
        const unit = startup.engine ?? 'kiro';
        const svc = { set: async (u, opts) => {
                const engineSvc = ctx.get?.('kiroEngineSwitch');
                return engineSvc?.set?.(u, opts) ?? '';
            } };
        void svc.set(unit, { rust: unit === 'kiro' }).then((msg) => { if (msg !== '')
            controller.pushSystem(`◇ ${msg}`); });
        // 0.9.25 Phase A2：boot 会话立即在自有存储登记（meta + session 头事件）——
        // /chat save|list 在首条消息之前就可用（懒创建会导致空会话不可保存）。
        try {
            ensureKiroSession(process.cwd(), loopDriver.kiroSessionId, process.cwd());
        }
        catch {
            // 自有存储不可写不致命——后续 append 仍会尝试
        }
    }
    // Boot-time agent preset: --agent / set-default used to set a LABEL only —
    // the preset's engine/toolEngine/prompt/model never applied. Apply the full
    // preset here, after the loop driver and services exist. An explicit
    // --engine flag keeps precedence over the preset's engine.
    if (startup.agent !== undefined && startup.agent.trim() !== '') {
        const presetName = startup.agent.trim();
        void (async () => {
            const match = findAgent(agentDirs(), presetName);
            if (match === undefined) {
                controller.pushSystem(`◇ 注意：agent「${presetName}」不存在（.dsh-kiro/agents/ 下没有同名定义），按默认配置启动。`);
                return;
            }
            let preset = {};
            try {
                const parsed = JSON.parse(readFileSync(match.path, 'utf8'));
                if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    controller.pushSystem(`✗ agent「${presetName}」的定义不是有效对象，按默认配置启动。`);
                    return;
                }
                preset = parsed;
            }
            catch {
                controller.pushSystem(`✗ agent「${presetName}」的定义不是合法 JSON，按默认配置启动。`);
                return;
            }
            // The preset must not fight an explicit --engine flag.
            const effective = { ...preset };
            if (startup.engine !== undefined)
                delete effective.engine;
            // 引擎绑定（.dsh-kiro/agent-engines.json）叠加到 preset 上。
            const binding = getEngineBinding(process.cwd(), presetName);
            if (binding !== undefined) {
                effective['engine'] = binding.engine;
                if (binding.toolEngine !== undefined)
                    effective['toolEngine'] = binding.toolEngine;
            }
            const applied = await applyAgentPreset(ctx, presetName, effective, {
                // setTimeout(0): `submit` is declared later in the module body — a
                // synchronous call from this mount-time IIFE would hit its TDZ.
                injectTurn: (text) => {
                    setTimeout(() => {
                        try {
                            submit(text);
                        }
                        catch (error) {
                            controller.pushSystem(`✗ 启动人设指令发送失败：${error instanceof Error ? error.message : String(error)}`);
                        }
                    }, 0);
                },
            });
            controller.pushSystem(`◇ 已按 agent「${presetName}」（${match.source} 级）应用启动配置：\n  ${applied.join(' · ')}`);
        })();
    }
    ctx.provide('kiroToolEngine', {
        get() { return loopDriver.engine; },
        set(next) {
            if (next === 'rust' && !loopDriver.engineAvailable()) {
                return 'Rust 引擎未构建：先在仓库执行 pnpm build:engine（engine/target/release/kiro-toold）。';
            }
            loopDriver.engine = next;
            loopDriver.workspaceRoot = process.cwd();
            return next === 'rust'
                ? '工具引擎已切到 Rust（Landlock 沙箱，bash/read/write 走引擎，其余走平台）。'
                : '工具引擎已切回 DSH 平台管线。';
        },
        available() { return loopDriver.engineAvailable(); },
    });
    // Bridge to sessionQuery.readSession for slash commands: calling the
    // engine through an agent-scoped ctx.get goes through a cordis shadow
    // proxy that swaps `this`, so the engine's private fields vanish
    // (TypeError reading '_corpus'). The service captured HERE — the runtime
    // mount scope — calls with the right receiver.
    const sessionQueryService = ctx.get?.('sessionQuery');
    // /retry: resubmit the last user prompt after a failed turn (B-9). The
    // command reads the transcript's last user message and calls submit —
    // the same path as a fresh keystroke, so steering/escalation all apply.
    // /effort probe bridge: calling ctx.llm.stream through an agent-scope
    // ctx.get hits the cordis shadow proxy (receiver lost — the same trap as
    // sessionQuery.readSession). The runtime-scope capture calls cleanly.
    ctx.provide('kiroEffortProbe', {
        async probe(provider, model) {
            // A2: probe 走适配器 Port（内核块形状；faux 时也天然可用）。
            const runtime = llmPort;
            const attempt = async (effort) => {
                const messages = [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })];
                try {
                    for await (const _chunk of runtime.stream({
                        provider, model, system: 'probe', messages,
                        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
                        signal: AbortSignal.timeout(30000),
                    }))
                        break;
                    return 'ok';
                }
                catch (error) {
                    return error instanceof Error ? error.message : String(error);
                }
            };
            const baseline = await attempt(undefined);
            if (baseline !== 'ok') {
                return [`/effort probe：基线请求就失败了（未带档位字段）——先解决模型可达性：`, `  ${baseline.slice(0, 160)}`].join('\n');
            }
            const withEffort = await attempt('low');
            if (withEffort === 'ok') {
                return '/effort probe: ok';
            }
            return `/effort probe: rejected: ${withEffort.slice(0, 160)}`;
        },
    });
    ctx.provide('kiroRetry', {
        lastUserPrompt() {
            for (let i = controller.state.messages.length - 1; i >= 0; i -= 1) {
                const m = controller.state.messages[i];
                if (m?.kind === 'user' && m.text.trim() !== '')
                    return m.text;
            }
            return undefined;
        },
        submit(text) {
            submit(text);
        },
    });
    // Facts `/chat save` needs: which session is live, and a flush so the log on
    // disk matches the transcript before it is exported.
    ctx.provide('kiroSessionInfo', {
        currentId() {
            const agent = agentRef.current;
            return agent === undefined ? undefined : String(agent.session.id);
        },
        async flush() {
            const agent = agentRef.current;
            if (agent === undefined)
                return;
            try {
                await sessions.flush(agent.session);
            }
            catch {
                // Best-effort: an export of a stale-by-one-write log still works.
            }
        },
    });
    ctx.provide('kiroSessionReader', {
        readSession: (id) => sessionQueryService?.readSession?.(brandString(id)),
    });
    // In-TUI session switching (/chat resume <id>, /chat new): swap the live
    // agent without unmounting Ink. flush + dispose the old agent, resume (or
    // create) through the registry with the SAME setup, rebind, replay history.
    // 0.9.26 S1：/delegate 命令的委派通道（用户亲手输入 = 天然授权）
    // S3a：/team 编排服务——顺序链，每步报告注入下一步任务；进度实时推送
    ctx.provide('kiroTeam', {
        runChain: async (steps, task, labels) => {
            const reports = [];
            const notes = [];
            let carried = task;
            for (let i = 0; i < steps.length; i += 1) {
                const step = steps[i] ?? {};
                const stepTask = [step.task ?? '', carried !== '' ? `\n\n【上一步产出（作为你的输入上下文）】\n${carried}` : ''].join('');
                controller.pushSystem(`⚙ team 步骤 ${i + 1}/${steps.length}（${labels[i] ?? '?'}）启动…`);
                try {
                    const { report, meta } = await loopDriver.delegateSub({
                        task: stepTask.trim() === '' ? '继续处理上一步产出' : stepTask.trim(),
                        agent: step.agent,
                        model: step.model,
                        max_turns: 12,
                    });
                    reports.push(report);
                    notes.push(`步骤 ${i + 1}（${meta.agent} · ${meta.turns} 回合）完成`);
                    controller.pushSystem(`⚙ team 步骤 ${i + 1}/${steps.length} 完成（${meta.turns} 回合）`);
                    carried = report;
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    notes.push(`步骤 ${i + 1} 失败：${message}`);
                    controller.pushSystem(`⚙ team 步骤 ${i + 1}/${steps.length} 失败：${message}`);
                    break;
                }
            }
            controller.pushSystem(`⚙ team 完成：${notes.length}/${steps.length} 步\n${notes.join('\n')}`);
            return { reports, notes };
        },
    });
    ctx.provide('kiroDelegate', {
        delegate: (args) => loopDriver.delegateSub(args),
        /** 1.2.1：改自有会话标题（/chat rename） */
        rename: (id, title) => {
            const meta = readKiroMeta(process.cwd(), id);
            if (meta === undefined)
                return false;
            updateKiroMeta(process.cwd(), id, { title });
            return true;
        },
        /** 1.2.1：批量补语义标题（对自有存储里标题仍为首条消息快照的会话） */
        retitlesAll: async () => {
            const rows = listKiroSessions(process.cwd());
            const notes = [];
            let done = 0;
            let failed = 0;
            for (const row of rows) {
                const events = readKiroEvents(process.cwd(), row.id);
                let firstUser = '';
                let lastReply = '';
                for (const event of events) {
                    if (event.type === 'user/message' && firstUser === '') {
                        const data = event.data;
                        for (const part of data?.content ?? []) {
                            if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') {
                                firstUser = part.text;
                                break;
                            }
                        }
                    }
                    if (event.type === 'assistant/message') {
                        const data = event.data;
                        for (const part of data?.message?.content ?? []) {
                            if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '')
                                lastReply = part.text;
                        }
                    }
                }
                if (firstUser === '' || lastReply === '') {
                    notes.push(`${row.id.slice(0, 13)} 跳过（无对话内容）`);
                    continue;
                }
                controller.pushSystem(`⚙ 语义标题 ${done + failed + 1}/${rows.length}：${row.id.slice(0, 13)} 生成中…`);
                try {
                    const title = await summarizeTitleViaLlm(llmPort, firstUser.slice(0, 200), lastReply.slice(0, 300));
                    if (title === undefined || title === '') {
                        failed += 1;
                        continue;
                    }
                    updateKiroMeta(process.cwd(), row.id, { title });
                    notes.push(`${row.id.slice(0, 13)} → ${title}`);
                    controller.pushSystem(`⚙ 语义标题：${row.id.slice(0, 13)} → 「${title}」`);
                    done += 1;
                }
                catch (error) {
                    failed += 1;
                    notes.push(`${row.id.slice(0, 13)} 失败：${error instanceof Error ? error.message : String(error)}`);
                }
            }
            return { done, failed, notes };
        },
    });
    ctx.provide('kiroSessionSwitch', {
        /** 0.9.25：自有存储——当前 kiro 会话 id。 */
        ownCurrent() {
            return loopDriver.kiroSessionId;
        },
        /** 0.9.25：自有存储——开新会话（重置驱动/转录，生成新 id；不经 host store）。 */
        ownNew() {
            loopDriver.reset();
            const id = `session-${randomUUID()}`;
            loopDriver.kiroSessionId = id;
            ensureKiroSession(process.cwd(), id, process.cwd());
            controller.clearTranscript();
            return id;
        },
        /** 0.9.25：自有存储——按 id 恢复（回放事件 + 驱动种子 + 切换 id）。 */
        ownResume(id) {
            const events = readKiroEvents(process.cwd(), id);
            const meta = readKiroMeta(process.cwd(), id);
            if (meta === undefined || events.length === 0) {
                return { ok: false, message: `自有存储中没有 ${id}`, total: 0 };
            }
            controller.replayEvents(events);
            loopDriver.reset();
            loopDriver.seed(controller.getState().messages.map((m) => ({ kind: m.kind, text: m.text })));
            loopDriver.kiroSessionId = id;
            return { ok: true, message: `已恢复会话 ${id}（自有存储，回放 ${events.length} 条）。`, total: events.length };
        },
        async switchTo(target) {
            try {
                const current = agentRef.current;
                if (current !== undefined) {
                    try {
                        await sessions.flush(current.session);
                    }
                    catch {
                        // Best-effort: switching must not strand the user on a flush bug.
                    }
                }
                controller.unbind();
                try {
                    await agentHandle?.dispose();
                }
                catch {
                    // Best-effort teardown; the registry refuses double-dispose.
                }
                agentHandle = target === undefined
                    ? await agents.create({
                        sessionId: brandString(`session-${randomUUID()}`),
                        meta: { cwd: process.cwd() },
                        agentOptions,
                        setup: setupAgent,
                    })
                    : await agents.resume({
                        resumeSessionId: brandString(target),
                        agentOptions,
                        setup: setupAgent,
                    });
                agentRef.current = agentHandle.agent;
                // bindAgent resets the transcript; re-apply the status-bar model facts
                // (they live in agent state, which the reset clears).
                controller.bindAgent(ctx, agentHandle.agent);
                controller.patchAgent({
                    activeAgent: startup.agent,
                    activeModel: bootModelId,
                    activeProvider: selection.provider,
                    contextLimitTokens: bootModelWindow ?? undefined,
                });
                titleEmitted = false;
                if (target === undefined) {
                    // 0.9.11：新会话必须清掉上一段对话的记忆，否则首回合把旧上下文发给模型。
                    resetLoopHistory?.();
                    controller.pushSystem('◇ 已开启新会话（原会话已存盘）。');
                    return { ok: true, message: '已开启新会话。' };
                }
                const total = await seedHistory(target);
                controller.pushSystem(`◇ 已恢复会话 ${target}（回放最近 ${Math.min(total, 300)}/${total} 条事件）。`);
                return { ok: true, message: `已恢复会话 ${target}。` };
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                // The old agent was already disposed above — leaving it dead makes the
                // TUI a zombie (every submit crashes on the disposed handle). Recover
                // by creating a FRESH session so the app stays usable.
                try {
                    agentHandle = await agents.create({
                        sessionId: brandString(`session-${randomUUID()}`),
                        meta: { cwd: process.cwd() },
                        agentOptions,
                        setup: setupAgent,
                    });
                    agentRef.current = agentHandle.agent;
                    // bindAgent already ran inside setupAgent — calling it again here
                    // would subscribe the stream channel TWICE (every streaming chunk
                    // rendered doubled). Just re-apply the status-bar model facts.
                    controller.patchAgent({
                        activeAgent: startup.agent,
                        activeModel: bootModelId,
                        activeProvider: selection.provider,
                        contextLimitTokens: bootModelWindow ?? undefined,
                    });
                    titleEmitted = false;
                    resetLoopHistory?.();
                    controller.pushSystem(`✗ 会话切换失败：${message}\n◇ 已开启新会话保底，TUI 保持可用。`);
                    return { ok: false, message: `切换失败（已开新会话保底）：${message}` };
                }
                catch (recoveryError) {
                    const rMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
                    controller.pushSystem(`✗ 会话切换失败：${message}；保底新会话也失败：${rMessage}`);
                    return { ok: false, message: `切换失败：${message}（保底也失败：${rMessage}）` };
                }
            }
        },
    });
    // 0.9.10：非交互模式需要"等回合真的跑完"。kiro 循环不走平台 agent loop，
    // 所以 agent.whenIdle() 会立刻返回、什么都还没产出——回合 promise 在这里留一手。
    // 0.9.16：` 快捷键（空输入框）循环 关→low→medium→high→max→关
    const cycleEffort = () => {
        const agentState = controller.getState().agent;
        const declared = agentState.activeProvider !== undefined && agentState.activeModel !== undefined
            ? effortControl.declaredLevels(agentState.activeProvider, agentState.activeModel)
            : undefined;
        const { level, skipped } = nextEffortLevel(effortControl.manual, declared);
        const skippedNote = skipped.length > 0 ? `（跳过本模型未声明的：${skipped.join('/')}）` : '';
        if (level === undefined) {
            effortControl.clearManual();
            controller.pushSystem(`◆ 思考档位：默认（跟随关键词升档/模型默认）${skippedNote}`);
            return;
        }
        effortControl.setManual(level);
        controller.pushSystem(`◆ 思考档位：${level}（持续生效，按 \` 再次循环）${skippedNote}`);
    };
    let pendingTurn;
    // Slash command dispatch: every text submission routes through the parser.
    const submit = (text) => {
        let trimmed = text.trim();
        if (trimmed === '')
            return;
        // Shell escape: `!cmd` runs a host shell command and reports the result
        // as a system message instead of going to the model.
        const shellCommand = parseShellCommand(trimmed);
        if (shellCommand !== undefined) {
            controller.pushSystem(`$ ${shellCommand}`);
            controller.patchAgent({ status: 'running' });
            void runShell(shellCommand)
                .then((result) => {
                const header = result.exitCode === 0 ? '✓' : result.exitCode === null ? '!' : '✗';
                const line1 = `${header} exit=${result.exitCode ?? '?'}  duration=${result.durationMs}ms${result.truncated ? '  truncated' : ''}`;
                const body = result.output === '' ? '(no output)' : result.output;
                controller.pushSystem([line1, body].join('\n'));
            })
                .catch((error) => {
                controller.pushSystem(`shell error: ${error instanceof Error ? error.message : String(error)}`);
            })
                .finally(() => {
                controller.patchAgent({ status: 'idle' });
            });
            return;
        }
        // Slash command dispatch. parseCommand only matches [a-z] names — an
        // uppercase variant (/Help) would fall through and reach the MODEL as a
        // prompt. Normalize the command word before parsing.
        const normalized = trimmed.replace(/^\/([^\s]+)/u, (word) => word.toLowerCase());
        const parsed = parseCommand(normalized);
        if (parsed !== undefined && commands !== undefined) {
            commands.execute(agent, normalized, [], new AbortController().signal)
                .then((outcome) => {
                if (outcome === undefined) {
                    controller.pushSystem(`Unknown command: /${parsed.name}`);
                    return;
                }
                // /clear additionally wipes the visible transcript.
                if (parsed.name === 'clear') {
                    controller.clearTranscript();
                    // 0.9.11：界面清了，模型记忆也要清——否则下一回合旧对话仍随请求发出。
                    resetLoopHistory?.();
                }
                if (outcome.result.kind === 'success' && outcome.result.text !== undefined) {
                    controller.pushSystem(outcome.result.text);
                }
                else if (outcome.result.kind === 'error') {
                    controller.pushSystem(outcome.result.text);
                }
            })
                .catch((error) => {
                controller.pushSystem(`/${parsed.name} failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
        }
        // 0.9.15：档位设定关键词（低思考/中思考/高思考/最高思考）——固定手动档位，
        // 后续回合持续生效；与任务同句时本回合立即生效。
        {
            const setHit = detectEffortSetKeyword(trimmed);
            if (setHit !== undefined) {
                const agentState = controller.getState().agent;
                const providerName = agentState.activeProvider;
                const modelId = agentState.activeModel;
                const declared = providerName !== undefined && modelId !== undefined
                    ? effortControl.declaredLevels(providerName, modelId)
                    : undefined;
                const stripped = stripEffortSetKeywords(trimmed).trim();
                if (declared !== undefined && !declared.includes(setHit.level)) {
                    controller.pushSystem(`⚠ 本模型（${modelId ?? '?'}）未声明 ${setHit.level} 档，档位未更改。可用档位：${declared.join('/')}`);
                }
                else if (declared === undefined) {
                    controller.pushSystem(`ℹ 本模型（${modelId ?? '?'}）未声明思考档位，低/中/高/最高思考关键词对本模型不生效。`);
                }
                else {
                    effortControl.setManual(setHit.level);
                    controller.patchAgent({ effort: setHit.level });
                    if (stripped === '') {
                        controller.pushSystem(`◆ 思考档位已设为 ${setHit.level}（持续生效，下一回合起；/effort 可更改）`);
                        return;
                    }
                    controller.pushSystem(`◆ 思考档位已设为 ${setHit.level}（持续生效；本回合已按此档执行）`);
                    trimmed = stripped;
                }
            }
        }
        // Plain text → agent followup.
        // Keyword escalation (B-plan): '深入分析'/'ultrathink' style phrases
        // raise the effort for THIS turn; a manual /effort wins and is never
        // overridden. Applied only when the current model declares the level.
        {
            const hinted = detectEffortHint(trimmed);
            const agentState = controller.getState().agent;
            const providerName = agentState.activeProvider;
            const modelId = agentState.activeModel;
            if (hinted !== undefined && effortControl.manual === undefined && providerName !== undefined && modelId !== undefined) {
                const declared = effortControl.declaredLevels(providerName, modelId);
                const effective = resolveAutoEffort(hinted, undefined, declared);
                if (effective !== undefined && effortControl.lastAuto !== effective) {
                    effortControl.lastAuto = effective;
                    // ReasoningEffortId is a branded string; the keyword table only
                    // produces the pi-ai level spellings, so the cast is sound.
                    selected.current = { ...selected.current, reasoningEffort: effective };
                    controller.pushSystem(`◆ 本回合思考档位：${effective}（关键词触发；/effort <level> 可固定）`);
                }
                else if (declared !== undefined && !effortControl.capabilityWarned.has(modelId)) {
                    effortControl.capabilityWarned.add(modelId);
                    controller.pushSystem(`ℹ ${modelId} 未声明思考档位，关键词升档对本模型不生效。`);
                }
            }
        }
        const knowledge = ctx.get(KIRO_KNOWLEDGE);
        if (knowledge !== undefined && knowledge.size() > 0) {
            // RAG: inject the top BM25 hits as model-facing context (does not wake
            // the driver and is not rendered into the transcript).
            const hits = knowledge.query(trimmed, 2);
            const block = renderKnowledgeContext(hits);
            if (block !== '') {
                agentRef.current?.inject(createUserMessage({
                    content: [{ type: 'text', text: block }],
                    source: { kind: 'system-prompt' },
                }));
            }
        }
        // P2.5 版本门禁 fail-closed：不兼容版本上不允许开新回合。
        if (!gate.ok) {
            controller.pushSystem(`⛔ 已阻塞：${gate.reason}`);
            return;
        }
        // 0.9.3: kiro 会话内容落平台库——每条真实用户消息 + 首条自动标题。
        // kiro 循环不经过平台 agent loop，没有这一步，/chat list 永远看不到
        // 对话缩略（0.9.2 只补了标题且仅对新会话首个回合生效）。
        if (loopMode === 'kiro' && !trimmed.startsWith('/')) {
            const session = agentRef.current?.session;
            if (session?.append !== undefined) {
                // ① 用户消息（firstUser 缩略与 dsh 引擎回放的共同来源）
                try {
                    session.append('user/message', {
                        content: [{ type: 'text', text: trimmed }],
                        source: { kind: 'user' },
                        role: 'user',
                        id: `kiro-u-${Date.now()}`,
                    }, { surfaceOp: 'append' });
                }
                catch (appendError) {
                    if (process.env.DSH_KIRO_DEBUG_APPEND === '1') {
                        process.stderr.write(`[dbg] user/message append failed: ${appendError instanceof Error ? appendError.message : String(appendError)}\n`);
                    }
                    // 形状被平台校验拒绝（协议演进）→ 降级为只有标题，绝不挡回合
                }
                // ② 首条自动标题（会话切换后重置）。0.9.18：粘贴开头的提交从
                // spill 文件取内容做标题——"[粘贴 8KB → @.dsh-kiro/paste/pas"这种
                // 标题让 difyaas 部署会话在 /chat 列表里根本找不到。
                if (!titleEmitted) {
                    const derived = deriveTitleFromSubmission(trimmed) ?? trimmed.replace(/\s+/gu, ' ').trim().slice(0, 30);
                    try {
                        session.append('session/title', { title: derived });
                        titleEmitted = true;
                        sessionFirstUser = trimmed;
                        sessionFirstTitle = derived;
                        // 0.9.25 Phase A2：自有存储 meta 记录标题/首条消息（/chat 列表数据源）
                        updateKiroMeta(process.cwd(), loopDriver.kiroSessionId, {
                            title: derived,
                            firstUser: trimmed.slice(0, 120),
                        });
                    }
                    catch {
                        // 标题是锦上添花
                    }
                }
            }
        }
        // kiro-loop mode: the turn runs through our own driver (P1 text-only).
        if (loopMode === 'kiro') {
            if (loopDriver.busy) {
                const preview = trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed;
                controller.noteSteered(trimmed);
                controller.pushSystem(`↪ 已插话（下一步生效）：${preview}`);
                loopDriver.steer(trimmed);
                return;
            }
            pendingTurn = loopDriver.runTurn(trimmed);
            return;
        }
        const message = createUserMessage({
            content: [{ type: 'text', text: trimmed }],
            source: { kind: 'user' },
        });
        // A running turn turns this submission into mid-flight steering — the
        // live turn's next step boundary consumes it (kiro-style interjection,
        // no cancel needed). Idle (or cancelling — platform rule: input after an
        // active cancellation queues for the next turn) opens/queues a new turn.
        const live = agentRef.current;
        if (live !== undefined && routeTurnInput(live, message) === 'steer') {
            const preview = trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed;
            // 1.4.3：delegate 运行期间插话实时转发给运行中的子 agent
            const forwarding = live.isSteeringForwarding?.() === true;
            controller.noteSteered(trimmed);
            controller.pushSystem(forwarding
                ? `↪ 已转发给运行中的子agent：${preview}`
                : `↪ 已插话（下一步生效）：${preview}`);
        }
    };
    // Non-TTY mode: process the task and exit without booting Ink.
    if (startup.noInteractive === true) {
        if (startup.task === undefined) {
            process.stderr.write('dsh-kiro: --no-interactive requires a positional task\n');
            process.exit(2);
        }
        submit(startup.task);
        if (pendingTurn !== undefined)
            await pendingTurn;
        else
            await agentRef.current?.whenIdle();
        // 0.9.10：非交互模式原先直接 exit(0)、什么都不打印——`-f plain` 永远是
        // 空输出，A3 headless 兜底（靠 stdout 取回答）因此完全不可用。现在把
        // 助手回答按格式写到 stdout；失败回合写 stderr 并以非零码退出。
        const report = collectNonInteractiveReport(controller.getState().messages, loopDriver.lastTurnFailure);
        const formatted = formatNonInteractiveReport(report, startup.format ?? 'plain');
        if (formatted !== '')
            process.stdout.write(formatted);
        const failed = nonInteractiveFailed(report);
        if (failed) {
            const lines = nonInteractiveFailureLines(report);
            process.stderr.write(`${lines.length > 0 ? lines.join('\n') : 'non-interactive turn produced no answer'}\n`);
        }
        // stdout 是管道时 exit() 会丢数据：回调里再退出。
        process.stdout.write('', () => { process.exit(failed ? 1 : 0); });
        return;
    }
    // @-mention search: the platform's fileReferences service (loaded by the
    // file-reference-local patch row) walks the workspace with sensible
    // excludes; candidates map into the TUI autocomplete items.
    // The base service type lacks `list` (it ships with the local provider);
    // narrow to the local class the file-reference-local patch row mounts.
    // 0.9.25 Phase C2：@ 补全改用自有扫描器（不再依赖 file-reference-local
    // 插件行——0.2.2 曾因版本声明禁用它）。同步扫描有界（深度 7/上限 30）。
    const fileSearch = (query) => {
        const items = searchWorkspaceFiles(process.cwd(), query);
        return Promise.resolve(items.map((item) => ({
            insert: item.insert,
            label: item.label,
            hint: item.hint === 'file' ? undefined : item.hint,
        })));
    };
    const app = render(_jsx(App, { controller: controller, onCycleEffort: cycleEffort, seedTask: startup.task, activeAgentName: startup.agent, onSubmit: submit, fileSearch: fileSearch }), { exitOnCtrlC: false, patchConsole: false });
    await app.waitUntilExit();
    // Hand control to the launcher's bounded shutdown (`appExit` →
    // `shutdown.shutdown(0)` → tree disposal → natural exit). The dsh boot
    // keeps handles alive after the TUI unmounts (patch-watch timers from
    // `patchReload: "live"`, hmr watchers, LLM keepalives, …), and the
    // shutdown controller knows how to tear those down — and force-exit
    // within its grace period if disposal stalls.
    const appExit = ctx.get('appExit');
    if (appExit !== undefined) {
        // Fire the session flush in the background and DO NOT await it: in some
        // boots `sessions.flush` never settles, and blocking the exit on it
        // would turn every quit into a multi-second stall. The tree disposal
        // persists the session through its own lifecycle hooks.
        const exitSession = agentRef.current?.session;
        if (exitSession !== undefined) {
            void sessions.flush(exitSession).catch((error) => {
                ctx.logger('kiro-runtime').warn('session flush failed: %s', String(error));
            });
        }
        appExit(0);
        // Last-resort failsafe: a tiny unref'd worker thread that SIGKILLs the
        // process if it is somehow still alive after the shutdown's 5s grace.
        // A main-thread timer would be defeated by a busy-loop stall in tree
        // disposal (which also blocks the forceExit), but the worker runs on its
        // own thread. Unref'd, so the normal fast exit path is unaffected.
        try {
            const killer = new Worker('setTimeout(() => process.kill(process.pid, "SIGKILL"), 8000)', { eval: true });
            killer.unref();
        }
        catch {
            // Failsafe is best-effort; the bounded shutdown still covers us.
        }
        return;
    }
    // No launcher exit hook (bare tests / direct boots): exit directly.
    process.exit(0);
    void commands; // referenced via ctx; keep the binding for type narrowing.
}
//# sourceMappingURL=index.js.map