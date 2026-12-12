/** Public ACP stdio commands, also used by the device setup guide. */
export const acpPresets = [
  { id: 'codex', name: 'Codex', command: 'codex-acp', args: [] },
  { id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [] },
  { id: 'pi', name: 'Pi', command: 'pi-acp', args: [] },
  { id: 'deepseekharness', name: 'DeepSeek Harness', command: 'dsh', args: ['--profile', 'acp'] },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'] },
  { id: 'qwen', name: 'Qwen Code', command: 'qwen', args: ['--acp'] },
  { id: 'kimi', name: 'Kimi CLI', command: 'kimi', args: ['acp'] },
  { id: 'copilot', name: 'GitHub Copilot CLI', command: 'copilot', args: ['--acp', '--stdio'] }
] as const;

export const acpPreset = (agent: string) => acpPresets.find(preset => preset.id === agent);

export function isAdditionalAcpAgent(agent?: string): boolean {
  return Boolean(agent && agent !== 'codex' && agent !== 'claude' && acpPreset(agent));
}
