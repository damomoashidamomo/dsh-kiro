/**
 * `/tools` — choose the tool EXECUTION engine for the kiro-loop:
 *   dsh  — the platform pipeline (default; sandbox + approvals inside ctx.tools)
 *   rust — the kiro-toold Rust engine: one freshly Landlock-sandboxed
 *          process per call (bash / fs_read / fs_write; everything else
 *          still goes through the platform pipeline).
 *
 * @module @damomoashidamomo/dsh-kiro/commands/tools
 */
import { loadToolsSettings, saveToolsSettings } from "../runtime/tool-settings.js";
export const toolsCommand = {
    name: 'tools',
    description: 'Tool engine for kiro-loop: dsh | rust; autoreview on|off (auto reviewer after writes)',
    input: { hint: '<dsh|rust|autoreview [on|off]>' },
    handler: async ({ agent, rawInput }) => {
        const ctx = agent.ctx;
        const get = ctx?.get;
        const service = typeof get === 'function'
            ? get.call(ctx, 'kiroToolEngine')
            : undefined;
        if (service?.set === undefined) {
            return { kind: 'error', text: '/tools: 引擎切换服务不可用' };
        }
        const arg = rawInput.trim().toLowerCase();
        if (arg === '') {
            return {
                kind: 'success',
                text: [
                    `当前工具引擎：${service.get?.() ?? '?'}（rust 可用：${service.available?.() === true ? '是' : '否——先 pnpm build:engine'}）`,
                    '  /tools dsh  — DSH 平台工具管线',
                    '  /tools rust — Rust 引擎（Landlock 内核级沙箱；bash/read/write 走引擎）',
                    '  仅对 /loop kiro 生效；/loop dsh 始终走平台管线。',
                ].join('\n'),
            };
        }
        if (arg === 'autoreview' || arg.startsWith('autoreview ')) {
            // S2c：自动审查门开关（tools.json autoReview；默认关）
            const sub = arg.split(/\s+/)[1];
            const current = loadToolsSettings();
            if (sub !== 'on' && sub !== 'off') {
                return { kind: 'success', text: `自动审查门当前：${current.autoReview === true ? '开' : '关'}\n  /tools autoreview on|off — 写类操作后自动派 reviewer 审查改动` };
            }
            const next = { ...current, autoReview: sub === 'on' };
            saveToolsSettings(next);
            return { kind: 'success', text: `✔ 自动审查门已${sub === 'on' ? '开启' : '关闭'}（写类操作后自动派 reviewer 审查改动；子 agent 不触发）` };
        }
        if (arg !== 'dsh' && arg !== 'rust') {
            return { kind: 'error', text: 'usage: /tools <dsh|rust|autoreview [on|off]>' };
        }
        const message = service.set(arg);
        const ok = !message.includes('未构建');
        return { kind: ok ? 'success' : 'error', text: message };
    },
};
//# sourceMappingURL=tools.js.map