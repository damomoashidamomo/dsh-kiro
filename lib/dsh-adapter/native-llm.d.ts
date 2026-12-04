/**
 * native-llm — 原生 openai-completions LLM 端口（0.9.25 Phase B）。
 *
 * 直连 openai 兼容端点（glm-codingplan / volcengine-agent-plan / scnet 等），
 * 不经 host llm 服务（pi-ai）——pi-ai 版本演进对我们零影响。产出内部
 * LlmChunk 词汇（text-delta / reasoning-delta / tool-call / usage / finish），
 * 与平台端口形状一致，kiro-loop 无感切换（DSH_KIRO_LLM=platform 可回退）。
 *
 * 路由规则：provider 在 llm-pi-ai 配置里且 api=openai-completions → native；
 * 其余（如 deepseek-official）→ 回退平台端口（deepseek 有专用插件通道）。
 *
 * @module @damomoashidamomo/dsh-kiro/dsh-adapter/native-llm
 */
import type { LlmPort } from './ports';
import type { LegacyLlmPiAi } from '../utils/settings-legacy';
/** 单个 provider 的路由配置（llm-pi-ai 段形状）。 */
export interface NativeRouteConfig {
    readonly baseURL: string;
    readonly api?: string;
    readonly apiKeyEnv?: string;
    readonly compat?: Record<string, unknown>;
}
/** 解析后的运行配置。 */
export interface NativeRouteResolved {
    readonly baseURL: string;
    readonly apiKey: string;
}
/** 从 ~/.dsh/.credentials.yaml 的 refs 段解析凭据（平铺 key: value）。 */
export declare function readCredentialRefs(dshRoot?: string): Record<string, string>;
/** 解析一个 provider 的运行配置；不可用时返回 undefined。 */
export declare function resolveNativeRoute(provider: string, catalog: LegacyLlmPiAi | undefined, refs?: Record<string, string>): NativeRouteResolved | undefined;
/** OpenAI chat 消息（wire 格式转换后）。 */
interface OpenAiMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    tool_calls?: Array<{
        id: string;
        type: 'function';
        function: {
            name: string;
            arguments: string;
        };
    }>;
    tool_call_id?: string;
}
/** 把 kiro-loop 的 wire 消息（user/assistant/tool + content 块）转成 openai chat 消息。 */
export declare function toOpenAiMessages(system: string, messages: readonly unknown[]): OpenAiMessage[];
/** 请求 tools（schema 列表）→ openai tools 数组。 */
export declare function toOpenAiTools(tools: readonly {
    name: string;
}[] | undefined): unknown[] | undefined;
export type Fetcher = typeof fetch;
export interface NativeLlmOptions {
    /** llm-pi-ai 目录（settings-legacy 解析结果），惰性读取。 */
    readonly catalog: () => LegacyLlmPiAi | undefined;
    /** 测试注入用 fetch；缺省 global fetch。 */
    readonly fetcher?: Fetcher;
    /** 凭据 refs 覆盖（测试注入用）。 */
    readonly credentialRefs?: Record<string, string>;
}
/**
 * 原生 openai-completions 端口。handles(provider) 判定可路由性（provider
 * 在 llm-pi-ai 配置中且 key 可解析）；不可路由的 provider 由上层回落平台端口。
 */
export declare function createNativeLlmPort(options: NativeLlmOptions): LlmPort & {
    handles(provider: string): boolean;
};
/** 路由复合端口：native 可路由的 provider 走原生，其余回落平台端口。 */
export declare function createRoutedLlmPort(native: LlmPort & {
    handles(provider: string): boolean;
}, fallback: LlmPort): LlmPort;
export {};
