/** Agent Bridge upstream 5560e065f5aa7d7d5155cd17a28baa231208b7ed worker catalog. */
export interface HarnessDefinition {
  id: string
  agent: string
  name: string
  protocol: 'dsh' | 'acp' | 'codex' | 'agy'
  command: readonly string[]
  fallbackCommands?: readonly (readonly string[])[]
  /** Command-line protocols have fixed choices; ACP discovers them per model. */
  effortValues?: readonly string[]
  /** Arguments that print the CLI version, default ['--version']. */
  versionArgs?: readonly string[]
}

export const DEFAULT_HARNESS_ID = 'dsh-acp-0.1.7'
export const CLI_ADAPTER_VERSION = '1'
export const HARNESSES: readonly HarnessDefinition[] = [
  { id: DEFAULT_HARNESS_ID, agent: 'dsh', name: 'DeepSeek Harness', protocol: 'dsh', command: [] },
  { id: 'grok-acp', agent: 'grok', name: 'Grok Build', protocol: 'acp', command: ['grok', '--no-auto-update', 'agent', '--no-leader', 'stdio'],
    versionArgs: ['--no-auto-update', '--version'] },
  { id: 'kimi-acp', agent: 'kimi', name: 'Kimi Code', protocol: 'acp', command: ['kimi', 'acp'] },
  { id: 'cursor-acp', agent: 'cursor', name: 'Cursor', protocol: 'acp', command: ['cursor-agent', 'acp'], fallbackCommands: [['agent', 'acp']] },
  { id: 'claude-acp', agent: 'claude', name: 'Claude Code', protocol: 'acp', command: ['claude-agent-acp'], fallbackCommands: [['claude-code-acp']] },
  { id: 'opencode-acp', agent: 'opencode', name: 'OpenCode', protocol: 'acp', command: ['opencode', 'acp'] },
  { id: 'devin-acp', agent: 'devin', name: 'Devin CLI', protocol: 'acp', command: ['devin', 'acp'] },
  { id: 'zcode-acp', agent: 'zcode', name: 'ZCode', protocol: 'acp', command: ['zcode-acp-server'], fallbackCommands: [['zcode-acp', 'server']] },
  { id: 'minimax-acp', agent: 'minimax', name: 'MiniMax Code', protocol: 'acp', command: ['mcode', 'acp'] },
  { id: 'antigravity-cli', agent: 'antigravity', name: 'Antigravity', protocol: 'agy', command: ['agy'], effortValues: ['low', 'medium', 'high'] },
  { id: 'codex-cli', agent: 'codex', name: 'Codex CLI', protocol: 'codex', command: ['codex'], effortValues: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
]

export function getHarness(id: string): HarnessDefinition | undefined {
  return HARNESSES.find((harness) => harness.id === id)
}

export interface ProfileCapabilities {
  harnessId?: string
  providerRef: string
  modelId: string
  reasoningOptions: Array<{ value: string; name: string }>
}
