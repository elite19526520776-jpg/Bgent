import { readFileSync } from 'node:fs';
import { comparePaths, editPaths, errorFingerprint, failedTestDigest, operation, readTextDigest, toolResult, workspaceFingerprint } from './tool-evidence.mjs';
import { inspectTestPatch, useTestException } from './patch-guard.mjs';
import { absoluteFile, inside, physicalPath } from './git.mjs';
import { identityField, installationKey, normalizeHook } from './agents.mjs';
import { receiptModel } from './pricing.mjs';
import { taskTier } from './model-choice.mjs';
import { digest, get, logEvent, put, readPolicy, taskId, transaction } from './store.mjs';

export const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreModelRequest',
  'PostModelRequest', 'PreToolUse', 'PostToolUse', 'PreCompact', 'PostCompact', 'SubagentStart',
  'SubagentStop', 'Stop', 'Interrupt'];

const deny = (permissionDecisionReason) => ({
  hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason},
});
const denials = {
  'blocked-repeat': 'Bgent: this file was already read and its contents have not changed. Reuse the prior result.',
  'blocked-test-retry': 'Bgent: this test repeatedly returned the same failure on unchanged files. Diagnose the previous error before retrying.',
  'blocked-scope': 'Bgent: this patch touches a path outside the authorized task scope. Request a scope change from the user.',
  'blocked-test-integrity': 'Bgent: this exact patch removes, suppresses or trivializes a test. Preserve the check or request a scoped exception.',
};
const responseFor = (code) => Object.hasOwn(denials, code) ? deny(denials[code]) : {};
function stillAuthorized(code, policy) {
  if (code === 'blocked-repeat') return policy.mode !== 'observe' && policy.authorizeRepeat;
  if (code === 'blocked-test-retry') return policy.mode === 'strict' && policy.authorizeRetryGuard;
  if (code === 'blocked-scope') return policy.mode === 'strict' && policy.authorizeScope;
  if (code === 'blocked-test-integrity') return policy.mode === 'strict' && policy.authorizeTestIntegrity;
  return false;
}

function withinRepeatLimit(db, context, policy) {
  const {n, last} = db.prepare("SELECT COUNT(*) AS n, MAX(at) AS last FROM events WHERE turn=? " +
    "AND code IN ('blocked-repeat','blocked-test-retry') AND (json_extract(details,'$.owner') IS NULL OR json_extract(details,'$.owner')=?)")
    .get(context.turn, context.session);
  return n < policy.maxInterventions && (!last || Date.now() - last >= policy.cooldownSeconds * 1000);
}

// Reconstruct adjacent receipt pairs, including mismatches. Filtering to just
// matching failures would silently bridge edits, successes and missing receipts.
function repeatedTestFailure(db, attempt, receiptKey, owner, threshold, cutoff) {
  const rows = db.prepare(
    "SELECT at,session,event,ident,fingerprint,state,code,details FROM events WHERE " +
    "(source='hook' AND turn=? AND event IN ('PreToolUse','PostToolUse') " +
    "AND COALESCE(json_extract(details,'$.owner'),session)=?) OR " +
    "(session=? AND event IN ('SessionStart','UserPromptSubmit','PreCompact','PostCompact','Stop','Interrupt')) OR " +
    "(source='local' AND event='policy') ORDER BY id DESC LIMIT ?"
  ).all(attempt.turn, owner, owner, threshold * 2);
  if (rows.length !== threshold * 2 || rows.some((row) => row.at < cutoff || row.session !== attempt.session ||
    row.state !== attempt.state || row.fingerprint !== attempt.fingerprint)) return false;
  const seen = new Set([receiptKey]);
  let failure;
  for (let i = 0; i < rows.length; i += 2) {
    const post = rows[i];
    const pre = rows[i + 1];
    if (post.event !== 'PostToolUse' || pre.event !== 'PreToolUse' || !post.ident ||
      JSON.parse(pre.details).receiptKey !== post.ident || seen.has(post.ident) || Object.hasOwn(denials, pre.code)) return false;
    seen.add(post.ident);
    const {failureDigest} = JSON.parse(post.details);
    if (!failureDigest || (failure && failure !== failureDigest)) return false;
    failure = failureDigest;
  }
  return true;
}

function adaptiveThreshold(policy, progress) {
  const complex = progress && (progress.partial || progress.changed > 8 || progress.dirty > 5);
  const advancing = progress && progress.changed > 0 && Date.now() - progress.lastChange < 120_000;
  return {threshold: Math.min(12, policy.repeat + (complex || advancing ? 1 : 0)),
    reason: advancing ? 'active-progress' : complex ? 'complex-task' : 'standard'};
}

const key = (value) => typeof value === 'string' && value ? digest(value) : '';
const number = (object, a, b) => {
  const value = object?.[a] ?? object?.[b];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

export function tokenCounts(data) {
  return {
    total: number(data, 'totalTokens', 'total_tokens'),
    input: number(data, 'inputTokens', 'input_tokens'),
    cached: number(data, 'cachedInputTokens', 'cached_input_tokens'),
    output: number(data, 'outputTokens', 'output_tokens'),
    reasoning: number(data, 'reasoningOutputTokens', 'reasoning_output_tokens'),
  };
}

// A bounded local summary per Codex turn. Never retain prompt text, commands or output here.
function recordTurn(db, context, summary, result, repeat) {
  const {event, session, turn} = context;
  if (!turn) return;
  const id = taskId(session, turn);
  const taskKey = summary.agent + '-tasks';
  const tasks = get(db, taskKey, []);
  const previous = tasks.find(item => item.id === id);
  // Older summaries can have their terminal event overwritten by a late receipt.
  if (!previous?.firstSeen) {
    const end = db.prepare("SELECT event,at FROM events WHERE session=? AND turn=? AND source='hook' " +
      "AND event IN ('Stop','Interrupt') ORDER BY id LIMIT 1").get(session, turn);
    if (end && !previous) return; // Never resurrect an evicted turn with partial counters.
    if (end) Object.assign(previous, end, {tool: undefined, status: undefined});
  }
  const task = previous ?? {
    id, firstSeen: Date.now(), tools: 0, failures: 0, repeats: 0, requests: 0, tokens: null, missingUsage: 0,
  };
  if (event === 'PreToolUse') task.tools++;
  if (summary.tier) task.tier = summary.tier;
  if (summary.model) task.lastModel = summary.model;
  if ((event === 'PostToolUse' && result?.code > 0) || summary.failed) task.failures++;
  if (event === 'PostInvocation') task.requests++;
  if (repeat) task.repeats++;
  if (event === 'PostModelRequest') {
    task.requests++;
    if (summary.status === 'failed') task.failures++;
    if (summary.usage?.total == null) task.missingUsage++;
    else task.tokens = (task.tokens ?? 0) + summary.usage.total;
  }
  // A model or tool receipt can arrive after its turn has already stopped.
  if (task.event === 'Stop' || task.event === 'Interrupt') {
    put(db, taskKey, tasks);
    return;
  }
  task.at = Date.now();
  task.event = event;
  task.tool = summary.tool;
  task.status = summary.status;
  put(db, taskKey, [task, ...tasks.filter(item => item.id !== id)].slice(0, 12));
}

// Neither external client guarantees a turn ID. Group receipts under the
// write lock, using Claude's prompt or Antigravity's completed loop boundary.
function externalTurn(db, session, event, agent) {
  const last = db.prepare("SELECT id,event,turn FROM events WHERE source='hook' AND session=? ORDER BY id DESC LIMIT 1").get(session);
  if (event === 'SessionStart') return '';
  const restart = agent === 'antigravity' && event === 'PreInvocation' && last?.turn &&
    db.prepare("SELECT 1 FROM events WHERE session=? AND turn=? AND source='hook' AND event IN ('Stop','Interrupt') LIMIT 1")
      .get(session, last.turn);
  if (event === 'UserPromptSubmit' || !last?.turn || restart) {
    return digest(session + ':' + (last?.id ?? 0));
  }
  return last.turn;
}

export function processHook(db, payload, installId = '', agent = 'codex') {
  const value = normalizeHook(payload, agent);
  const event = value?.hook_event_name;
  if ((!HOOK_EVENTS.includes(event) && !(agent === 'antigravity' && ['PreInvocation', 'PostInvocation'].includes(event))) ||
      typeof value?.cwd !== 'string' || typeof value.session_id !== 'string' || !value.session_id) return {};
  const policy = readPolicy(db);
  if (installId && policy[identityField(agent)] !== installId) return {};
  const monitor = !!installId && get(db, installationKey(agent))?.tasks === true;
  if (agent === 'antigravity' && !monitor) return {};
  const external = monitor && agent !== 'codex';
  const root = physicalPath(policy.root);
  const cwd = root && physicalPath(value.cwd);
  const passive = external || !root || !cwd || !inside(root, cwd);
  if (passive && !monitor) return {};
  const session = key(agent === 'codex' ? value.session_id : agent + '\0' + value.session_id);
  const prompt = !external && agent === 'claude-code' && db.prepare("SELECT id FROM events WHERE session=? AND event='UserPromptSubmit' ORDER BY id DESC LIMIT 1").get(session);
  const context = {event, source: 'hook', session, turn: key(value.turn_id) || (prompt ? key(session + ':' + prompt.id) : '')};
  const argumentsDigest = value.tool_input ? digest(JSON.stringify([value.tool_name, value.tool_input])) : '';
  const isTool = event === 'PreToolUse' || event === 'PostToolUse';
  const op = isTool && !passive ? operation(value, root, cwd, agent) : null;
  let state = '';
  let contents = null;
  try {
    if (op?.kind === 'read') {
      const bytes = readFileSync(op.target);
      if (bytes.length <= 64 * 1024) {
        const decoded = bytes.toString('utf8');
        if (!decoded.includes('\uFFFD') && !decoded.includes('\0')) {
          contents = decoded;
          state = digest(bytes);
        }
      }
    }
    else if ((op?.kind === 'test' || op?.kind === 'local') && get(db, 'task-progress')?.kind !== 'folder') {
      state = workspaceFingerprint(root);
    }
  } catch {}
  const pre = event === 'PreToolUse';
  const toolId = key(value.tool_use_id);
  const result = event === 'PostToolUse' ? toolResult(value.tool_response) : null;
  let edits = pre && !passive && value.tool_name === 'apply_patch'
    ? editPaths(value.tool_input?.command, root, cwd) : [];
  if (!passive && pre && agent === 'claude-code' && typeof value.edit_path === 'string') {
    const edit = absoluteFile(root, cwd, value.edit_path);
    edits = edit ? [edit.path, edit.canonicalPath] : ['[outside workspace]'];
  }
  let protectedTest = null;
  if (edits.length && value.tool_name === 'apply_patch') {
    try { protectedTest = inspectTestPatch(value.tool_input.command, root, cwd); }
    catch { protectedTest = {uncertain: true}; }
  }
  const modelUsage = event === 'PostModelRequest' && value.token_usage ? tokenCounts(value.token_usage) : null;
  const status = ['completed', 'failed', 'cancelled'].includes(value.status) ? value.status : null;
  const summary = { agent, tool: isTool ? (['Bash', 'apply_patch', 'Read', 'Edit', 'Write', 'NotebookEdit'].includes(value.tool_name) ? value.tool_name : 'other') : undefined,
    model: event === 'PostModelRequest' ? receiptModel(value.model) : undefined,
    operation: op?.kind, status: status ?? undefined, usage: modelUsage ?? undefined };
  const fingerprint = op?.fingerprint ?? argumentsDigest;

  return transaction(db, () => {
    const current = readPolicy(db);
    if (installId && current[identityField(agent)] !== installId) return {};
    if (current.root !== policy.root) return {};
    const managed = agent === 'codex' && installId && get(db, 'managed-threads', []).some((item) => item.id === value.session_id);
    if (managed) summary.managed = true;
    if (current.paused) return {};
    if (external) {
      context.turn = externalTurn(db, session, event, agent);
      if (agent === 'antigravity' && value.background) context.event = 'Background';
      if (value.failed) summary.failed = true;
      if (typeof value.model === 'string' && /^(?:claude|gemini|gpt)-[a-z0-9.-]{1,72}$/i.test(value.model)) summary.model = value.model;
      if (agent === 'antigravity' && isTool && ['run_command', 'view_file', 'read_file', 'write_file', 'edit_file', 'write_to_file',
        'replace_file_content', 'multi_replace_file_content', 'grep_search', 'list_dir'].includes(value.tool_name)) summary.tool = value.tool_name;
    }
    if (monitor && !managed && (event === 'UserPromptSubmit' || event === 'PreInvocation') && typeof value.prompt === 'string' && value.prompt.trim()) {
      summary.tier = taskTier(value.prompt.slice(0, 24_000));
    }
    if (installId && !managed) put(db, 'hook-seen-' + installId, {at: Date.now(), event, agent});
    if (modelUsage) put(db, 'hook-usage', {usage: modelUsage, at: Date.now()});
    if (passive) {
      const ident = isTool && toolId ? digest(JSON.stringify([toolId, value.agent_id, installId])) : '';
      if (ident && db.prepare('SELECT 1 FROM events WHERE session=? AND turn=? AND event=? AND ident=?')
        .get(session, context.turn, event, ident)) return {};
      const fingerprint = isTool && argumentsDigest ? digest(JSON.stringify([installId, value.cwd, value.agent_id, argumentsDigest])) : '';
      const repeated = event === 'PostToolUse' && !!context.turn && !!fingerprint &&
        db.prepare("SELECT COUNT(*) AS n FROM events WHERE session=? AND turn=? AND event='PostToolUse' AND fingerprint=?")
          .get(session, context.turn, fingerprint).n >= current.repeat - 1;
      const code = repeated ? 'repeat-operation' : result?.code > 0 || summary.failed ? 'tool-failure' : '';
      if (!managed) recordTurn(db, context, summary, result, repeated);
      logEvent(db, {...context, ident, fingerprint, code, details: {...summary, passive: true, exitCode: result?.code}});
      return {};
    }
    const progress = isTool ? get(db, 'task-progress') : null;
    const epoch = progress?.at ?? null;
    const scopedSession = digest(JSON.stringify([context.session, key(value.agent_id), root, cwd, epoch]));
    const task = edits.length ? get(db, 'checkpoint-scope') : null;
    const policyScope = edits.find((path) => !comparePaths(path, current) || (task && !comparePaths(path, task)));
    // A redelivered hook is equivalent only while its decision inputs still match.
    const receiptKey = toolId && digest(JSON.stringify([toolId, scopedSession, value.tool_name, argumentsDigest, state]));
    const adaptive = adaptiveThreshold(current, progress);
    const ident = pre && toolId ? digest(JSON.stringify([
      receiptKey, edits, policyScope, protectedTest?.state, protectedTest?.reason, protectedTest?.uncertain,
      current.mode, current.authorizeScope, current.authorizeTestIntegrity, current.authorizeRepeat,
      adaptive.threshold, current.authorizeRetryGuard, current.failures, current.maxInterventions, current.cooldownSeconds,
    ])) : receiptKey;
    const cutoff = Date.now() - 20 * 60_000;
    const hasEvidence = op && state && context.turn;
    const seen = ident && db.prepare('SELECT code,details FROM events WHERE session=? AND turn=? AND event=? AND ident=? AND at>=? ORDER BY id DESC LIMIT 1')
      .get(hasEvidence ? scopedSession : context.session, context.turn, event, ident, cutoff);
    if (seen && (seen.code !== 'test-exception-used' || JSON.parse(seen.details).expires > Date.now())) {
      return stillAuthorized(seen.code, current) ? responseFor(seen.code) : {};
    }
    if (monitor && !managed && !hasEvidence) recordTurn(db, context, summary, result, false);
    if (policyScope && stillAuthorized('blocked-scope', current)) {
      logEvent(db, {...context, ident, code: 'blocked-scope', details: {agent, path: policyScope}});
      return responseFor('blocked-scope');
    }
    if (protectedTest?.reason) {
      const workspace = digest(root);
      const taskEpoch = progress?.at ?? null;
      const enabled = current.mode === 'strict' && current.authorizeTestIntegrity;
      const expires = enabled && useTestException(db, context, protectedTest, workspace, taskEpoch);
      const code = expires ? 'test-exception-used' : enabled ? 'blocked-test-integrity' : 'review-test-integrity';
      logEvent(db, {...context, ident, code, state: protectedTest.state, fingerprint: protectedTest.fingerprint,
        details: {agent, path: protectedTest.path, reason: protectedTest.reason, workspace, task: taskEpoch,
          scopePath: policyScope, expires: expires || undefined}});
      return responseFor(code);
    }
    if (policyScope) {
      logEvent(db, {...context, ident, code: 'scope', details: {agent, path: policyScope}});
      return {};
    }
    if (protectedTest?.uncertain && current.mode === 'strict' && current.authorizeTestIntegrity) {
      logEvent(db, {...context, ident, code: 'patch-unverified', details: {reason: 'ambiguous-test-patch'}});
      return {};
    }
    if (!hasEvidence) {
      const promptKey = event === 'UserPromptSubmit' ? key(value.prompt) : '';
      const duplicate = promptKey && db.prepare('SELECT 1 FROM events WHERE session=? AND event=? AND fingerprint=? LIMIT 1')
        .get(context.session, event, promptKey);
      logEvent(db, {...context, ident, code: duplicate ? 'repeat-prompt' : '', fingerprint: promptKey, details: summary});
      return {};
    }
    const evidenceContext = {...context, session: scopedSession, ident, fingerprint, state};
    // Preserve the owning session for ordering when evidence is scoped to a directory.
    summary.owner = context.session;
    if (pre && (op.kind === 'read' || op.standalone)) summary.receiptKey = receiptKey;
    const acrossTurns = op.kind === 'test' && epoch !== null;
    const history = acrossTurns
      ? db.prepare("SELECT code,details FROM events WHERE session=? AND event='PostToolUse' AND fingerprint=? AND state=? AND at>=? ORDER BY id DESC LIMIT 12")
        .all(scopedSession, fingerprint, state, cutoff)
      : db.prepare("SELECT code,details FROM events WHERE session=? AND turn=? AND event='PostToolUse' AND fingerprint=? AND state=? AND at>=? ORDER BY id DESC LIMIT 12")
        .all(scopedSession, context.turn, fingerprint, state, cutoff);
    const successfulReads = history.filter((row) => row.code === 'read-ok' && JSON.parse(row.details).verified === true).length;
    let code = '';
    if (pre && op.kind === 'read' && successfulReads >= adaptive.threshold) {
      const authorized = stillAuthorized('blocked-repeat', current) && withinRepeatLimit(db, context, current);
      code = authorized ? 'blocked-repeat' : 'repeat-read';
    } else if (pre && op.standalone && ident && stillAuthorized('blocked-test-retry', current) &&
      history.length >= current.failures && withinRepeatLimit(db, context, current) &&
      repeatedTestFailure(db, evidenceContext, receiptKey, context.session, current.failures, cutoff)) {
      code = 'blocked-test-retry';
      summary.matches = current.failures;
      summary.threshold = current.failures;
    } else if (pre && op.kind !== 'read' && history.length >= adaptive.threshold) {
      code = 'repeat-operation';
    } else if (!pre && op.kind === 'read' && ident && contents != null && (!result || result.code === 0)) {
      const receipt = db.prepare("SELECT code FROM events WHERE session=? AND turn=? AND event='PreToolUse' AND fingerprint=? AND state=? AND at>=? AND json_extract(details,'$.receiptKey')=? ORDER BY id DESC LIMIT 1")
        .get(scopedSession, context.turn, fingerprint, state, cutoff, receiptKey);
      // Codex unified_exec can deliver the model-facing stdout without an exit
      // code. Full matching bytes prove delivery while the exit stays unknown.
      const output = result?.code === 0 ? result.output
        : (!result && agent === 'codex' && typeof value.tool_response === 'string' && contents.length ? value.tool_response : null);
      if (receipt && !Object.hasOwn(denials, receipt.code) && output != null && readTextDigest(output) === readTextDigest(contents)) {
        code = 'read-ok';
        summary.verified = true;
        summary.exitCode = result?.code ?? null;
      }
    } else if (!pre && result?.code > 0) {
      const error = errorFingerprint(result.output);
      const failures = error ? history.findIndex((row) => JSON.parse(row.details).error !== error) : 0;
      const consecutive = failures < 0 ? history.length + 1 : failures + 1;
      code = consecutive === current.failures ? 'repeat-error' : 'tool-failure';
      summary.error = error;
      summary.failures = consecutive;
      summary.checkpointScoped = acrossTurns;
      if (op.standalone && error) {
        summary.exitCode = value.tool_response?.inferredExit ? null : result.code;
        summary.failureDigest = failedTestDigest(value, result);
      }
    }
    if (code === 'repeat-read' || code === 'repeat-operation' || code === 'blocked-repeat') {
      summary.matches = op.kind === 'read' ? successfulReads : history.length;
      summary.threshold = adaptive.threshold;
      summary.adaptiveReason = adaptive.reason;
    }
    if (monitor && !managed) recordTurn(db, context, summary, result,
      ['repeat-read', 'repeat-operation', 'blocked-repeat', 'blocked-test-retry'].includes(code));
    logEvent(db, {...evidenceContext, code, details: summary});
    return responseFor(code);
  });
}

