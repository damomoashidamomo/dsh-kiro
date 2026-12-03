/**
 * 0.9.22 — the /model picker catalog must survive the settings.yaml removal.
 *
 * DSH 0.2.2's dsh-settings renamed settings.yaml → settings.yaml.imported and
 * migrated only SOME sections into the profile patch (agent-default-model
 * moved; the llm-pi-ai providers block did not). The picker therefore went
 * empty even though the user's providers still work (pi-ai 1.3.0 ships those
 * coding-plan routes in its catalog).
 */

import { describe, it, expect } from 'vitest'
import { parseLlmPiAiSection } from '../src/utils/settings-legacy'

const SAMPLE = `
# commented header
llm-pi-ai:
  providers:
    volcengine-agent-plan:
      models:
        - id: ark-code-latest
          name: ark-code-latest
    glm-codingplan:
      displayName: 智谱 Coding Plan
      models:
        - id: glm-5.3
          name: glm-5.3
        - id: glm-4.7
agent-default-model:
  provider: glm-codingplan
  model: glm-5.3
`

describe('parseLlmPiAiSection (0.9.22 legacy settings reader)', () => {
  it('parses providers, models, ids and names from the real section shape', () => {
    const parsed = parseLlmPiAiSection(SAMPLE)
    expect(parsed).not.toBeUndefined()
    const routes = Object.keys(parsed?.providers ?? {})
    expect(routes).toEqual(['volcengine-agent-plan', 'glm-codingplan'])
    expect(parsed?.providers['volcengine-agent-plan']?.models).toEqual([
      { id: 'ark-code-latest', name: 'ark-code-latest' },
    ])
    expect(parsed?.providers['glm-codingplan']?.displayName).toBe('智谱 Coding Plan')
    expect(parsed?.providers['glm-codingplan']?.models[0]).toEqual({ id: 'glm-5.3', name: 'glm-5.3' })
    // A model without a name still parses with bare id
    expect(parsed?.providers['glm-codingplan']?.models[1]?.id).toBe('glm-4.7')
  })

  it('ignores sibling top-level sections (agent-default-model)', () => {
    const parsed = parseLlmPiAiSection(SAMPLE)
    expect(JSON.stringify(parsed)).not.toContain('agent-default-model')
  })

  it('tolerates comments, blank lines and inline trailing comments', () => {
    const yaml = [
      'other: 1',
      'llm-pi-ai:',
      '  providers:',
      '    p1:  # the only provider',
      '      models:',
      '        - id: m1 # trailing comment',
      '',
      'next-section:',
    ].join('\n')
    const parsed = parseLlmPiAiSection(yaml)
    expect(parsed?.providers['p1']?.models).toEqual([{ id: 'm1' }])
  })

  it('returns undefined without the section', () => {
    expect(parseLlmPiAiSection('other:\n  key: value')).toBeUndefined()
    expect(parseLlmPiAiSection('')).toBeUndefined()
  })
})

describe('reasoningEfforts declaration capture (0.9.20 effort dial)', () => {
  it('collects the declared effort keys per model', () => {
    const yaml = [
      'llm-pi-ai:',
      '  providers:',
      '    glm-codingplan:',
      '      models:',
      '        - id: glm-5.3-flash',
      '          reasoningEfforts:',
      '            low: low',
      '            high: high',
      '            max: max',
      '          name: glm-5.3-flash',
      '        - id: glm-4.5',
      '          reasoningEfforts:',
      '            high: high',
    ].join('\n')
    const parsed = parseLlmPiAiSection(yaml)
    const models = parsed?.providers['glm-codingplan']?.models ?? []
    expect(models[0]?.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(models[0]?.name).toBe('glm-5.3-flash')
    expect(models[1]?.reasoningEfforts).toEqual(['high'])
  })
})
