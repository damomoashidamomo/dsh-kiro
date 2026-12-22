/**
 * kiro-system-prompt — assembles the kiro-loop system prompt.
 *
 * Extracted from the runtime mount so the section ORDER is unit-testable:
 * 0.9.10 moved the built-in guardrail (change guardrail + terminal typography
 * ≤90 columns) to the very top of the prompt. Appended at the tail it sat
 * behind persona + skills + steering, and long-prompt attention decay made
 * real models (volcengine ark-code-latest) ignore the ≤90-column rule and
 * emit a 200-column one-liner that the terminal then cut in half.
 *
 * @module @damomoashidamomo/dsh-kiro/runtime/system-prompt
 */

import { GUARDRAIL_TEXT } from '../guardrail'

/** Minimal persona shape the prompt needs. */
export interface SystemPromptPersona {
  readonly name?: string | undefined
  readonly prompt?: string | undefined
}

/** Minimal skill-catalog entry the prompt needs. */
export interface SystemPromptSkill {
  readonly name: string
  readonly description: string
}

/** Inputs assembled by the runtime each turn. */
export interface KiroSystemPromptInput {
  /** Working directory advertised to the model. */
  readonly cwd: string
  /** Active agent persona (custom agents), when any. */
  readonly persona?: SystemPromptPersona | undefined
  /** Enabled skills (the always-visible catalog). */
  readonly skills?: readonly SystemPromptSkill[] | undefined
  /** Composed steering text ('' when no steering files apply). */
  readonly steering?: string | undefined
}

/**
 * Build the kiro-loop system prompt.
 *
 * Order is contractual and pinned by tests: identity → **guardrail** →
 * persona → skills catalog → steering. The guardrail sits second (only after
 * the two identity lines) because everything below it is long and
 * user-controlled, and anything below it tends to lose attention.
 */
export function composeKiroSystemPrompt(input: KiroSystemPromptInput): string {
  const personaPrompt = input.persona !== undefined
    && input.persona.prompt !== undefined
    && input.persona.prompt.trim() !== ''
    ? ['', `## 当前智能体预设：${input.persona.name ?? 'custom'}`, input.persona.prompt.trim()]
    : []
  const skills = input.skills ?? []
  const skillsSection = skills.length > 0
    ? ['', '## 可用技能目录（凡任务/检索匹配时，先用 skill 工具加载对应技能再行动）',
       ...skills.map((skill) => `- ${skill.name}：${skill.description}`)]
    : []
  const steeringText = input.steering ?? ''
  return [
    'You are a coding agent running inside the Kiro TUI for DeepSeek Harness.',
    `Your working directory is ${input.cwd}.`,
    // 0.9.10：护栏提到最前——置于长提示尾部时模型注意力衰减、实测无视
    // 「单行命令 ≤90 列」规则（volcengine ark-code-latest 反复输出超宽单行）。
    '', GUARDRAIL_TEXT,
    // 1.4.7 输出规范：表格一律 GFM 管道表（转录有成熟的 CJK 感知渲染器）；
    // 手绘 box-drawing 字符表在终端必然错位——已加渲染兜底但源头更稳。
    '', [
      '## 输出规范（表格与图）',
      '- 所有表格一律用 GFM 管道表（`| 列 | 列 |` + `|---|---|` 分隔行）。',
      '- 禁止手绘 box-drawing 字符表（│─┼ 等）——终端对齐会被中文宽度破坏。',
      '- 宽表（>6 列）尽量精简列数或拆成多张窄表。',
      '- ASCII 框图/树形图内的节点标签一律用 ASCII/英文缩写（GPU0/CPU1/Net/Mem/SW-A），',
      '  禁止在图框内部使用中文——中文占 2 格宽会破坏边框对齐；中文说明写在图外正文',
      '  （图内英文标签与图外中文注释一一对应）。',
      '- 复杂层级关系优先用嵌套列表表达；ASCII 框图仅用于简单拓扑。',
    ].join('\n'),
    ...personaPrompt,
    ...skillsSection,
    ...(steeringText !== '' ? ['', steeringText] : []),
  ].join('\n')
}
