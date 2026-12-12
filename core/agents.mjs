export const CLAUDE_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse',
  'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'SubagentStart', 'SubagentStop', 'Stop'];

const edits = new Set(['Edit', 'Write', 'NotebookEdit']);
export const identityField = (agent) => agent === 'claude-code' ? 'claudeHookId' : 'hookId';

export function normalizeHook(payload, agent = 'codex') {
  if (!payload || typeof payload !== 'object') return null;
  if (agent === 'codex') return payload;
  if (agent !== 'claude-code' || !CLAUDE_EVENTS.includes(payload.hook_event_name)) return null;
  const mapped = {...payload};
  if (mapped.tool_name === 'PowerShell') mapped.tool_name = 'Bash';
  if (edits.has(mapped.tool_name)) {
    mapped.edit_path = mapped.tool_input?.file_path ?? mapped.tool_input?.notebook_path;
  }
  if (mapped.hook_event_name === 'PostToolUseFailure') {
    mapped.hook_event_name = 'PostToolUse';
    const error = payload.error;
    if (typeof error === 'string' && !payload.is_interrupt) {
      const code = Number(/^Exit code (-?\d+)(?:\r?\n|$)/.exec(error)?.[1]);
      mapped.tool_response = {exit_code: code > 0 ? code : 1, inferredExit: !(code > 0),
        output: error.replace(/^Exit code -?\d+\r?\n/, '')};
    } else mapped.tool_response = undefined;
  } else if (mapped.hook_event_name === 'PostToolUse') {
    const response = payload.tool_response;
    if (mapped.tool_name === 'Read' && response?.type === 'text' &&
      response.file?.startLine === 1 && response.file.numLines === response.file.totalLines &&
      typeof response.file?.content === 'string') {
      mapped.tool_response = {exit_code: 0, output: response.file.content};
    } else if (mapped.tool_name === 'Bash' && typeof response?.stdout === 'string' && !response.interrupted) {
      mapped.tool_response = {exit_code: 0, output: response.stdout};
    }
  }
  return mapped;
}

