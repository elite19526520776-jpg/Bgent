export const CLAUDE_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse',
  'PostToolUse', 'PostToolUseFailure', 'PreCompact', 'SubagentStart', 'SubagentStop', 'Stop'];

export const ANTIGRAVITY_EVENTS = ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'];
const edits = new Set(['Edit', 'Write', 'NotebookEdit']);
export const identityField = agent => ({codex: 'hookId', 'claude-code': 'claudeHookId', antigravity: 'antigravityHookId'})[agent];
export const installationKey = agent => ({codex: 'installation', 'claude-code': 'claude-installation', antigravity: 'antigravity-installation'})[agent];

function antigravityHook(data) {
  if (!ANTIGRAVITY_EVENTS.includes(data.hookEventName) || typeof data.conversationId !== 'string') return null;
  const event = data.hookEventName;
  const tool = data.toolCall;
  if ((event === 'PreToolUse' || event === 'PostToolUse') && typeof tool?.name !== 'string') return null;
  const cancelled = data.terminationReason === 'USER_CANCELED';
  const failed = data.terminationReason === 'ERROR' || Boolean(data.error);
  return {
    session_id: data.conversationId, cwd: typeof data.cwd === 'string' ? data.cwd : '',
    hook_event_name: event === 'Stop' && cancelled ? 'Interrupt' : event,
    prompt: data.lastUserInput, model: data.modelName, tool_name: tool?.name, tool_use_id: tool?.id,
    tool_input: tool?.args, failed: failed && !cancelled,
    background: event === 'Stop' && data.fullyIdle === false && !failed && !cancelled,
  };
}

export function normalizeHook(payload, agent = 'codex') {
  if (!payload || typeof payload !== 'object') return null;
  if (agent === 'codex') return payload;
  if (agent === 'antigravity') return antigravityHook(payload);
  if (agent !== 'claude-code' || !CLAUDE_EVENTS.includes(payload.hook_event_name)) return null;
  const mapped = {...payload};
  if (mapped.tool_name === 'PowerShell') mapped.tool_name = 'Bash';
  if (edits.has(mapped.tool_name)) {
    mapped.edit_path = mapped.tool_input?.file_path ?? mapped.tool_input?.notebook_path;
  }
  if (mapped.hook_event_name === 'PostToolUseFailure') {
    mapped.failed = !payload.is_interrupt;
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

