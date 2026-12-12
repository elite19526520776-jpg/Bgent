import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { absoluteFile, physicalPath, regularFile } from './git.mjs';
import { digest, get, logEvent, put, readPolicy, transaction } from './store.mjs';

const FILE_CAP = 64 * 1024;
const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/;
const javascript = /\.[cm]?[jt]sx?$/i;

export function isTestSource(path) {
  return !/(?:^|\/)(?:fixtures|__fixtures__|testdata|snapshots|__snapshots__)\//i.test(path)
    && /\.(?:[cm]?[jt]sx?|py|rs)$/i.test(path)
    && /(?:^|\/)(?:__tests__|tests?)\/|(?:^|\/)test_[^/]+\.py$|[._-](?:spec|test)\.[^.]+$/i.test(path);
}

function patchSections(command) {
  if (typeof command !== 'string' || command.length > 96 * 1024) return null;
  const lines = command.trim().split(/\r?\n/);
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return null;
  const result = [];
  for (let i = 1; i < lines.length - 1;) {
    const match = header.exec(lines[i++]);
    if (!match || result.length >= 32) return null;
    let destination;
    if (match[1] === 'Update' && lines[i]?.startsWith('*** Move to: ')) destination = lines[i++].slice(13);
    const body = [];
    while (i < lines.length - 1 && !header.test(lines[i])) body.push(lines[i++]);
    result.push({kind: match[1], path: match[2], destination, body});
  }
  return result;
}

function linePatch(before, lines) {
  const source = before.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const result = [];
  let cursor = 0;
  let comparisons = 0;
  for (let index = 0; index < lines.length;) {
    const heading = lines[index++];
    if (!/^@@(?: |$)/.test(heading)) return null;
    const anchor = heading.slice(2).trimEnd().replace(/^ /, '');
    let start = cursor;
    if (anchor) {
      const occurrences = [];
      for (let i = cursor; i < source.length; i++) {
        if (++comparisons > 130_000) return null;
        if (source[i] === anchor) occurrences.push(i);
      }
      if (occurrences.length !== 1) return null;
      start = occurrences[0] + 1;
    }
    const oldLines = [];
    const newLines = [];
    let eof = false;
    while (index < lines.length && !/^@@(?: |$)/.test(lines[index])) {
      const line = lines[index++];
      if (line === '*** End of File' && index === lines.length) { eof = true; break; }
      if (!/^[ +\-]/.test(line)) return null;
      if (line[0] !== '+') oldLines.push(line.slice(1));
      if (line[0] !== '-') newLines.push(line.slice(1));
    }
    // Only model exact, uniquely located replacements. Codex can apply fuzzy hunks;
    // the integrity guard leaves ambiguous proposals for the incremental scanner.
    if (!oldLines.length) return null;
    const end = source.length - oldLines.length;
    let match = -1;
    for (let i = eof ? end : start; i <= end; i++) {
      if (i < start) continue;
      let offset = 0;
      while (offset < oldLines.length) {
        if (++comparisons > 130_000) return null;
        if (source[i + offset] !== oldLines[offset]) break;
        offset++;
      }
      if (offset === oldLines.length) {
        if (match >= 0) return null;
        match = i;
      }
    }
    if (match < 0) return null;
    result.push(...source.slice(cursor, match), ...newLines);
    cursor = match + oldLines.length;
  }
  return [...result, ...source.slice(cursor)].join('\n');
}

function markers(path, source) {
  const enabled = [];
  const suites = [];
  const disabled = [];
  const focused = [];
  let empty = 0;
  let assertions = 0;
  let trivial = 0;
  const ext = extname(path);
  const tolerant = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/'''[\s\S]*?'''|"""[\s\S]*?"""/g, '')
    .replace(/^[ \t]*\/\/[^\r\n]*/gm, '');
  if (javascript.test(ext)) {
    for (const m of tolerant.matchAll(/^\s*(test|it|describe)\s*(?:\.(skip|todo|only))?\(\s*(["'])([^"'\\\n]+)\3\s*,/gm)) {
      const key = m[1] + ':' + m[4];
      if (m[2] === 'skip' || m[2] === 'todo') disabled.push(key);
      else if (m[2] === 'only') focused.push(key);
      else if (m[1] === 'describe') suites.push(key);
      else enabled.push(key);
    }
    for (const m of tolerant.matchAll(/\b(?:assert\.(?:equal|strictEqual|deepEqual)|expect)\s*\(([^\r\n]*)/g)) {
      if (/^\s*(true|false|null|undefined|\d+)\s*,\s*\1\s*\)|^\s*true\s*\)\s*\.\s*toBeTruthy\(\)/.test(m[1])) trivial++;
      else assertions++;
    }
    empty = [...tolerant.matchAll(/^\s*(?:test|it)\(\s*["'][^"'\\\n]+["']\s*,\s*(?:async\s+)?\(\s*\)\s*=>\s*\{\s*\}\s*\)/gm)].length;
  } else if (ext === '.py') {
    for (const m of tolerant.matchAll(/^([ \t]*)(?:async )?def (test_\w+)\s*\(/gm)) {
      const before = tolerant.slice(0, m.index).split('\n');
      const decorators = before.slice(-6).join('\n');
      if (/@(?:pytest\.mark\.skip|unittest\.skip)[\w.]*\([^)\r\n]*\)\s*$/.test(decorators)) disabled.push(m[2]);
      else enabled.push(m[2]);
    }
    for (const m of tolerant.matchAll(/^[ \t]*assert\s+([^\n#]+)/gm)) {
      if (/^True\s*$/.test(m[1])) trivial++; else assertions++;
    }
  } else {
    for (const m of tolerant.matchAll(/#\[\s*(?:\w+::)?test\s*\]\s*(#\[\s*ignore(?:\s*=\s*"[^"\n]*")?\s*\]\s*)?(?:async\s+)?fn\s+(\w+)\s*\(/g)) {
      (m[1] ? disabled : enabled).push(m[2]);
    }
    for (const m of tolerant.matchAll(/\bassert(?:_eq|_ne)?!\(\s*([^\r\n]*)/g)) {
      if (/^true\s*\)/.test(m[1])) trivial++; else assertions++;
    }
  }
  return {enabled, suites, disabled, focused, assertions, trivial, empty};
}

export function inspectTestPatch(command, root, cwd) {
  const sections = patchSections(command);
  if (!sections) return null;
  const before = {enabled: [], suites: [], disabled: [], focused: [], assertions: 0, trivial: 0, empty: 0};
  const after = {enabled: [], suites: [], disabled: [], focused: [], assertions: 0, trivial: 0, empty: 0};
  const names = [];
  const inputs = [];
  const seen = new Set();
  function count(destination, signatures) {
    for (const key of ['enabled', 'suites', 'disabled', 'focused']) destination[key].push(...signatures[key]);
    destination.assertions += signatures.assertions;
    destination.trivial += signatures.trivial;
    destination.empty += signatures.empty;
  }
  let inspected = false;
  for (const section of sections) {
    const from = absoluteFile(root, cwd, section.path);
    const dest = section.destination ? absoluteFile(root, cwd, section.destination) : from;
    const fromTest = from && isTestSource(from.canonicalPath);
    const toTest = dest && isTestSource(dest.canonicalPath);
    if (!fromTest && !toTest) continue;
    inspected = true;
    if (!from || !dest || seen.has(from.canonicalPath) || seen.has(dest.canonicalPath) || seen.size >= 12) return {uncertain: true};
    seen.add(from.canonicalPath);
    seen.add(dest.canonicalPath);
    if (fromTest) names.push(from.path);
    else if (toTest) names.push(dest.path);
    let input = '';
    if (section.kind !== 'Add') {
      const file = regularFile(root, cwd, section.path, FILE_CAP);
      if (!file) return {uncertain: true};
      input = readFileSync(file.target, 'utf8');
      if (input.includes('\ufffd') || input.includes('\0')) return {uncertain: true};
    }
    inputs.push([from.canonicalPath, digest(input)]);
    if (section.kind === 'Delete' && section.body.length) return {uncertain: true};
    let output = section.kind === 'Delete' ? '' : input;
    if (section.kind === 'Add') {
      if (section.body.some((line) => !line.startsWith('+'))) return {uncertain: true};
      output = section.body.map((line) => line.slice(1)).join('\n');
    } else if (section.kind === 'Update' && section.body.length) {
      output = linePatch(input, section.body);
      if (output === null) return {uncertain: true};
    }
    // Multiline template strings can contain runnable-looking examples.
    if ([input, output].some((text) => /\x60[^\x60]*\r?\n[^\x60]*\x60/.test(text)) &&
      (javascript.test(from.path) || javascript.test(dest.path))) return {uncertain: true};
    if (fromTest) count(before, markers(from.path, input));
    if (toTest) count(after, markers(dest.path, output));
  }
  if (!inspected) return null;
  const newSkip = after.disabled.some((id) => !before.disabled.includes(id)
    && (before.enabled.includes(id) || before.suites.includes(id) || before.enabled.length > after.enabled.length));
  let reason;
  if (newSkip) reason = 'disabled-test';
  else if (after.focused.some((id) => !before.focused.includes(id))) reason = 'focused-test';
  else if (before.enabled.length > after.enabled.length) reason = 'removed-test';
  else if (before.assertions > after.assertions && after.trivial > before.trivial) reason = 'literal-assertion';
  else if (before.assertions > after.assertions && after.empty > before.empty &&
    before.enabled.some((id) => !after.enabled.includes(id))) reason = 'empty-replacement-test';
  return reason ? {reason, path: names[0], state: digest(JSON.stringify(inputs)), fingerprint: digest(command)} : null;
}

export function grantTestException(db, id) {
  return transaction(db, () => {
    const event = db.prepare("SELECT session,turn,at,fingerprint,state,details FROM events WHERE id=? AND code='blocked-test-integrity'").get(id);
    const policy = readPolicy(db);
    const details = event && JSON.parse(event.details);
    const now = Date.now();
    const root = physicalPath(policy.root);
    if (!event || !root || !event.fingerprint || !event.state || now - event.at > 10 * 60_000 ||
      details.workspace !== digest(root) || details.task !== (get(db, 'task-progress')?.at ?? null) ||
      !policy.authorizeTestIntegrity || policy.mode !== 'strict' || policy.paused) {
      throw Error('The test-integrity denial is no longer eligible for an exact retry approval.');
    }
    put(db, 'test-exception', {session: event.session, turn: event.turn, fingerprint: event.fingerprint,
      state: event.state, workspace: details.workspace, task: details.task, expires: now + 5 * 60_000});
    logEvent(db, {event: 'test-integrity', code: 'test-exception-granted', details: {eventId: id, path: details.path}});
    return true;
  });
}

export function useTestException(db, context, evidence, workspace, task) {
  const grant = get(db, 'test-exception');
  if (!grant || !(grant.expires > Date.now()) || grant.workspace !== workspace || grant.task !== task ||
    grant.session !== context.session || grant.turn !== context.turn ||
    grant.fingerprint !== evidence.fingerprint || grant.state !== evidence.state) return false;
  put(db, 'test-exception', null);
  return grant.expires;
}

