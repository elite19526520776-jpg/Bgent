import { app, BrowserWindow, dialog } from 'electron';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

async function run() {
  mkdirSync(resolve('work'), {recursive: true});
  const base = mkdtempSync(resolve('work/onboarding-'));
  for (const name of ['userData', 'documents', 'codex', 'existing']) mkdirSync(join(base, name));
  app.setPath('userData', join(base, 'userData'));
  app.setPath('documents', join(base, 'documents'));
  app.setPath('home', base);
  assert.equal(app.getPath('home'), base);
  process.env.CLAUDE_CONFIG_DIR = join(base, 'claude');
  process.env.CODEX_HOME = join(base, 'codex');
  const withCodex = process.argv.includes('--with-codex');
  if (!withCodex) {
    // Simulate a machine with neither CLI. Only this Electron process sees these paths.
    process.env.PATH = base;
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']) process.env[key] = base;
  }
  const existing = join(base, 'existing');
  writeFileSync(join(existing, 'keep.txt'), 'original');
  let cancel = true;
  dialog.showOpenDialog = async () => ({canceled: cancel, filePaths: cancel ? [] : [existing]});
  dialog.showMessageBox = async () => ({response: 1});
  await import('../desktop/main.mjs');
  await app.whenReady();
  const window = BrowserWindow.getAllWindows()[0];
  assert.ok(window);
  const evaluate = code => window.webContents.executeJavaScript(code);
  async function until(check, timeout = 10000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await check()) return;
      await sleep(150);
    }
    throw Error('Onboarding timed out: ' + await evaluate('document.body.innerText'));
  }
  const click = label => evaluate('[...document.querySelectorAll("button")].find(b => !b.disabled && b.innerText.trim() === ' + JSON.stringify(label) + ').click()');
  const visible = label => evaluate('document.body.innerText.includes(' + JSON.stringify(label) + ')');
  const status = () => evaluate('window.bgent.invoke("status").then(r => r.result)');
  await until(() => evaluate('!!window.bgent && !!document.querySelector("nav")'));
  await evaluate('window.bgent.invoke("policy", {language:"zh"})');
  await until(() => visible('直接监测本机 AI 任务'));
  assert.ok(await visible('监测 Claude Code'));
  assert.ok(await visible('监测 Antigravity'));
  assert.equal(await visible('选择项目文件夹'), false);
  async function screenshot(name) {
    if (process.env.CI) return;
    await sleep(450);
    window.webContents.debugger.attach();
    try {
      const image = await window.webContents.debugger.sendCommand('Page.captureScreenshot', {format: 'png'});
      writeFileSync(join(base, name + '.png'), Buffer.from(image.data, 'base64'));
    } finally { window.webContents.debugger.detach(); }
  }
  await screenshot('welcome');
  async function checkExternalMonitors() {
    await click('监测 Claude Code');
    await until(async () => (await status()).claudeHealthy);
    assert.equal((await evaluate('window.bgent.invoke("gravityMonitor")')).result, true);
    const connected = await status();
    assert.equal(connected.gravityHealthy, true);
    assert.equal(connected.claudeInstall.path, join(base, 'claude', 'settings.json'));
    assert.equal(connected.gravityInstall.path, join(base, '.gemini', 'config', 'hooks.json'));
    const claude = JSON.parse(readFileSync(connected.claudeInstall.path, 'utf8')).hooks;
    const gravity = JSON.parse(readFileSync(connected.gravityInstall.path, 'utf8')).Bgent;
    function deliver(handler, payload) {
      const win = process.platform === 'win32';
      const cmd = win && !handler.shell;
      const shell = !win ? '/bin/sh' : cmd ? process.env.ComSpec :
        join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const args = !win ? ['-c', handler.command] : cmd ? ['/d','/s','/c','"' + handler.command + '"'] :
        ['-NoProfile', '-NonInteractive', '-Command', handler.command];
      const result = spawnSync(shell, args, {windowsVerbatimArguments: cmd, windowsHide: true,
        timeout: 12000, input: JSON.stringify(payload), encoding: 'utf8'});
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {});
    }
    for (const event of ['UserPromptSubmit', 'Stop']) {
      deliver(claude[event][0].hooks[0], {hook_event_name: event, session_id: 'fixture', prompt: '翻译 hello', cwd: existing});
    }
    for (const event of ['PreInvocation', 'PostInvocation', 'Stop']) {
      deliver(gravity[event][0], {hookEventName: event, conversationId: 'fixture', lastUserInput: 'Translate hello',
        cwd: '', modelName: 'gemini-flash'});
    }
    await until(() => visible('模型调用'));
    const both = await status();
    assert.equal(both.claudeTasks[0].event, 'Stop');
    assert.equal(both.claudeTasks[0].tier, 'simple');
    assert.equal(both.gravityTasks[0].requests, 1);
    assert.equal(both.gravityTasks[0].event, 'Stop');
    assert.equal(both.checkpoint, null);
    await screenshot('agents');
    assert.equal((await evaluate('window.bgent.invoke("gravityRemove")')).result, true);
    assert.equal((await status()).claudeHealthy, true);
    assert.equal((await evaluate('window.bgent.invoke("claudeRemove")')).result, true);
    await until(() => visible('直接监测本机 AI 任务'));
  }
  await checkExternalMonitors();
  if (withCodex) {
    await click('开始监测 Codex');
    await until(() => visible('等待首个事件'));
    const installed = await status();
    assert.equal(installed.install.tasks, true);
    assert.equal(installed.policy.root, '');
    assert.equal(installed.install.path, join(base, 'codex', 'hooks.json'));
    const discovery = await evaluate('window.bgent.invoke("hookProbe")');
    assert.equal(discovery.result?.found, true, JSON.stringify(discovery));
    const config = JSON.parse(readFileSync(installed.install.path, 'utf8'));
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'PostModelRequest']) {
      const handler = config.hooks[event][0].hooks[0];
      const win = process.platform === 'win32';
      const command = win ? ['-NoProfile', '-NonInteractive', '-Command', handler.commandWindows] : ['-c', handler.command];
      const input = JSON.stringify({session_id: 'fixture', turn_id: 'a', cwd: existing, hook_event_name: event,
        prompt: 'Translate hello', tool_name: 'Bash', tool_use_id: 'tool', tool_input: {command: 'echo hello'},
        token_usage: {total_tokens: 23, input_tokens: 19, cached_input_tokens: 11, output_tokens: 4}});
      const execution = spawnSync(win ? 'powershell.exe' : '/bin/sh', command, {input, timeout: 12000, encoding: 'utf8', windowsHide: true});
      assert.equal(execution.status, 0, execution.stderr);
      assert.deepEqual(JSON.parse(execution.stdout), {});
    }
    await until(() => evaluate('document.querySelector(".task-list tbody")?.innerText.includes("轮次结束")'));
    const tracked = await status();
    assert.equal(tracked.tasks[0].event, 'Stop');
    assert.equal(tracked.tasks[0].tokens, 23);
    assert.equal(tracked.tasks[0].tools, 1);
    assert.equal(tracked.checkpoint, null);
    await until(() => evaluate('document.querySelector(".task-list tbody")?.innerText.includes("23")'));
    assert.equal(tracked.codexUsage.today.uncached, 8);
    assert.equal(tracked.codexUsage.today.total, 23);
    assert.equal(tracked.codexUsage.today.apiCost.usd, 0.0002284);
    await until(() => visible('$0.0002284'));
    const setModel = id => evaluate(`(() => {
      const select = document.querySelector('.signal .cost-line select');
      select.value = ${JSON.stringify(id)};
      select.dispatchEvent(new Event('change', {bubbles: true}));
    })()`);
    await setModel('');
    await until(() => visible('未全部计价'));
    assert.equal((await status()).codexUsage.today.apiCost.usd, null);
    await setModel('gpt-6.2-sol');
    await until(() => visible('$0.0000571'));
    assert.equal((await status()).codexUsage.today.apiCost.assumed, 1);
    await evaluate('document.querySelector(".api-estimate summary").click()');
    await until(() => visible('每百万 Token 美元单价'));
    await evaluate('document.querySelector(".task-toggle").click()');
    await until(() => visible('没有上报总用量的请求'));
    assert.equal(await visible('参考模型'), true);
    assert.deepEqual(await evaluate('[...document.querySelectorAll(".task-detail dd")].map(e => e.innerText)'), ['23','11','8','4']);
    await screenshot('tasks');
    await evaluate('document.querySelector(".task-list input").click()');
    await until(() => visible('最近任务中没有重复或失败记录'));
    await evaluate('document.querySelector(".task-list input").click()');
    await click('自动选模提问');
    await until(() => visible('只读提问'));
    assert.equal(await evaluate('document.querySelector(".form-grid select").value'), 'auto');
    await click('连接 App Server');
    await until(async () => (await status()).managed.connected, 30000);
    await evaluate(`(() => {
      const field = document.querySelector('.form-grid textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '排查并发写入导致的死锁');
      field.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
    await until(() => visible('复杂或高风险任务'));
    await screenshot('auto-model');
    await evaluate(`(() => {
      const field = document.querySelector('.form-grid textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, '什么是死锁？');
      field.dispatchEvent(new Event('input', {bubbles:true}));
    })()`);
    await until(() => visible('简单任务'));
    await until(() => evaluate('!!document.querySelector(".model-option")'));
    await evaluate('document.querySelector(".model-plan summary").click()');
    await screenshot('compare-models');
    const alternative = await evaluate('document.querySelector(".model-option span").textContent');
    await evaluate('document.querySelector(".model-option button").click()');
    await until(() => evaluate('!document.querySelector(".model-plan")'));
    assert.equal(await evaluate('document.querySelector(".form-grid select").value'), alternative);
    assert.equal((await status()).managed.thread, null);
    await click('断开连接');
    await until(async () => !(await status()).managed.connected);
    await click('Claude Code');
    await until(async () => await visible('发送至 Claude Code') || await visible('重新检测'));
    await screenshot('claude');
    await click('总览');
    await until(() => visible('最近的 Codex 任务'));
    const removed = await evaluate('window.bgent.invoke("hookRemove")');
    assert.equal(removed.result, true);
    assert.equal((await status()).install, null);
    // Reproduce the upgrade from a user-level installation restricted to one project.
    cancel = false;
    assert.equal((await evaluate('window.bgent.invoke("workspace")')).result, true);
    assert.equal((await evaluate('window.bgent.invoke("hookInstall","user")')).result, true);
    const prior = await status();
    const trusted = readFileSync(prior.install.path);
    assert.equal(prior.watch, true);
    assert.equal(prior.install.tasks, false);
    await until(() => visible('仅监测 Codex 任务'));
    await click('仅监测 Codex 任务');
    await until(async () => (await status()).install.tasks);
    const upgraded = await status();
    assert.equal(upgraded.policy.root, '');
    assert.equal(upgraded.checkpoint, null);
    assert.equal(upgraded.watch, false);
    assert.equal(upgraded.savedFolder, prior.policy.root);
    assert.deepEqual(readFileSync(prior.install.path), trusted);
    await until(() => visible('最近的 Codex 任务'));
    assert.equal(await visible('更换文件夹'), false);
    await click('工作区');
    await until(() => visible('恢复文件夹检查'));
    await click('恢复文件夹检查');
    await until(async () => !!(await status()).checkpoint);
    assert.deepEqual((await status()).checkpoint, prior.checkpoint);
    assert.equal((await evaluate('window.bgent.invoke("hookRemove")')).result, true);
    assert.deepEqual(readdirSync(join(base, 'documents')), []);
    assert.deepEqual(readdirSync(existing), ['keep.txt']);
    console.log('Task monitoring passed: discovery, hook fixtures, removal, upgrade, restore', base);
    return;
  }
  await click('工作区');
  await until(() => visible('选择文件夹'));
  await click('选择文件夹');
  await until(() => evaluate('!![...document.querySelectorAll("button")].find(b => !b.disabled && b.innerText === "选择文件夹")'));
  assert.equal((await status()).checkpoint, null);
  await click('在“文档”中新建空文件夹');
  await until(async () => !!(await status()).checkpoint);
  await click('总览');
  await until(() => visible('正在检查文件'));
  const initial = await status();
  assert.equal(initial.checkpoint.count, 0);
  assert.equal(initial.watch, true);
  assert.equal(initial.install, null);
  assert.deepEqual(readdirSync(initial.policy.root), []);
  writeFileSync(join(initial.policy.root, 'first.test.js'), 'test.skip("disabled", () => {});');
  await until(() => visible('first.test.js'), 40000);
  assert.ok((await status()).check.findings.some(item => item.code === 'test-disabled'));
  await screenshot('watch');
  cancel = false;
  await click('更换文件夹');
  await until(async () => (await status()).policy.root === realpathSync.native(existing));
  assert.equal((await status()).checkpoint.count, 1);
  writeFileSync(join(existing, 'keep.txt'), 'updated');
  await click('立即检查');
  await until(() => visible('keep.txt'));
  assert.deepEqual(readdirSync(existing), ['keep.txt']);
  assert.deepEqual(readdirSync(process.env.CODEX_HOME), []);
  console.log('Onboarding passed: cancel, create, watch, switch, manual check', base);
}

void run().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
