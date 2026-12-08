/**
 * Slash command registry facade. The actual command registrations live in
 * their own files; this module gathers them, exposes a discoverable catalog
 * for the slash menu, and provides the dispatch entry point.
 *
 * @module @damomoashidamomo/dsh-kiro/commands/registry
 */

import type { CommandDefinition } from '@deepseek-ai/dsh-commands'
import { helpCommand } from './help'
import { clearCommand } from './clear'
import { quitCommand } from './quit'
import { chatCommand } from './chat'
import { delegateCommand } from './delegate'
import { teamCommand } from './team'
import { copyCommand } from './copy'
import { contextCommand } from './context'
import { agentCommand } from './agent'
import { modelCommand } from './model'
import { effortCommand } from './effort'
import { modeCommand } from './mode'
import { editorCommand } from './editor'
import { replyCommand } from './reply'
import { planCommand } from './plan'
import { compactCommand } from './compact'
import { todoCommand } from './todos'
import { toolsCommand } from './tools'
import { engineCommand } from './engine'
import { specCommand } from './spec'
import { undoCommand } from './undo'
import { mcpCommand } from './mcp'
import { checkpointCommand } from './checkpoint'
import { knowledgeCommand } from './knowledge'
import { tangentCommand } from './tangent'
import { promptsCommand } from './prompts'
import { hooksCommand } from './hooks'
import { steeringCommand } from './steering'
import { workspaceCommand } from './workspace'
import { approvalsCommand } from './approvals'
import { usageCommand } from './usage'
import { issueCommand } from './issue'
import { changelogCommand } from './changelog'
import { experimentCommand } from './experiment'
import { codeCommand } from './code'
import { pasteCommand } from './paste'
import { retryCommand } from './retry'
import { doctorCommand } from './doctor'
import { skillsCommand } from './skills'
import { loopCommand } from './loop'

/** Catalog of all slash commands shipped with dsh-kiro. */
export const ALL_COMMANDS: readonly CommandDefinition[] = [
  copyCommand,
  helpCommand,
  clearCommand,
  quitCommand,
  chatCommand,
  delegateCommand,
  teamCommand,
  contextCommand,
  agentCommand,
  modelCommand,
  effortCommand,
  modeCommand,
  editorCommand,
  replyCommand,
  planCommand,
  compactCommand,
  todoCommand,
  toolsCommand,
  engineCommand,
  specCommand,
  undoCommand,
  mcpCommand,
  checkpointCommand,
  knowledgeCommand,
  tangentCommand,
  promptsCommand,
  hooksCommand,
  steeringCommand,
  workspaceCommand,
  approvalsCommand,
  usageCommand,
  issueCommand,
  changelogCommand,
  experimentCommand,
  codeCommand,
  pasteCommand,
  retryCommand,
  doctorCommand,
  skillsCommand,
  loopCommand,
]

/** Grouping for the slash-menu rendering. */
export interface CommandGroup {
  readonly title: string
  readonly items: readonly CommandDefinition[]
}

const CORE_ITEMS = ['help', 'clear', 'quit', 'doctor', 'workspace', 'undo']
const CHAT_ITEMS = ['chat', 'context', 'reply', 'editor', 'paste', 'retry', 'compact']
const AGENT_ITEMS = ['agent', 'model', 'effort', 'mode', 'engine', 'loop']
const WORKFLOW_ITEMS = ['spec', 'plan', 'todos', 'checkpoint', 'tangent']
const INTEGRATIONS_ITEMS = ['tools', 'skills', 'steering', 'approvals', 'mcp', 'code', 'prompts', 'hooks']
const KNOWLEDGE_ITEMS = ['knowledge', 'usage']
const META_ITEMS = ['issue', 'changelog', 'experiment']

/** Group commands by surface for the slash menu. */
export function groupCommands(): readonly CommandGroup[] {
  const byName = new Map(ALL_COMMANDS.map(cmd => [cmd.name, cmd]))
  const make = (names: readonly string[]): CommandDefinition[] =>
    names.map(name => byName.get(name)).filter((cmd): cmd is CommandDefinition => cmd !== undefined)
  return [
    { title: 'Core', items: make(CORE_ITEMS) },
    { title: 'Conversation', items: make(CHAT_ITEMS) },
    { title: 'Agent', items: make(AGENT_ITEMS) },
    { title: 'Workflow', items: make(WORKFLOW_ITEMS) },
    { title: 'Integrations', items: make(INTEGRATIONS_ITEMS) },
    { title: 'Knowledge', items: make(KNOWLEDGE_ITEMS) },
    { title: 'Meta', items: make(META_ITEMS) },
  ]
}

/** Look up a command by name (case-insensitive). */
export function findCommand(name: string): CommandDefinition | undefined {
  const lower = name.toLowerCase()
  return ALL_COMMANDS.find(cmd => cmd.name === lower)
}
