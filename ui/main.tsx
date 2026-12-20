import { Fragment, useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Act, Language, Mode, Policy, ReceiptUsage, State, Translate, Usage } from './state';
import { codeLabel, Icon, Mark, nameOf, Stream, when } from './visuals';
import { chooseModel, clientModel, planModel, taskTier, type Tier } from '../core/model-choice.mjs';
import './style.css';

type View = 'overview' | 'connections' | 'workspace' | 'policy' | 'managed' | 'activity';
type Props = {state: State; t: Translate; act: Act; locale: string; busy: boolean};
const number = (value: number | null | undefined, locale: string) => value == null ? '—' : new Intl.NumberFormat(locale).format(value);
const modeLabel = (mode: Mode, t: Translate) => ({observe: t('Observe', '观察'), balanced: t('Balanced', '平衡'), strict: t('Strict', '严格')})[mode];

function Panel({title, extra, children, className = ''}: {title: string; extra?: ReactNode; children: ReactNode; className?: string}) {
  return <section className={'panel ' + className}><div className="panel-heading"><h2>{title}</h2>{extra}</div>{children}</section>;
}
function Pill({tone = '', children}: {tone?: string; children: ReactNode}) {
  return <span className={'pill ' + tone}>{children}</span>;
}
function Empty({children}: {children: ReactNode}) {
  return <p className="empty">{children}</p>;
}
function UsageGrid({usage, t, locale}: {usage: Usage | null; t: Translate; locale: string}) {
  const fields = [[t('Total', '总计'), usage?.total], [t('Input', '输入'), usage?.input], [t('Output', '输出'), usage?.output],
    [t('Cached input', '缓存输入'), usage?.cached], [t('Reasoning', '推理'), usage?.reasoning]] as const;
  return <dl className="usage-grid">{fields.map(([label, value]) =>
    <div key={label}><dt>{label}</dt><dd>{number(value, locale)}</dd></div>)}</dl>;
}

function ActivityTable({state, t, locale, act, compact = false}: Pick<Props, 'state' | 't' | 'locale'> & {act?: Act; compact?: boolean}) {
  const [source, setSource] = useState('');
  const rows = state.events.filter((row) => !source || row.source === source).slice(0, compact ? 6 : 100);
  const sourceName = (key: string) => ({hook: 'Hook', 'app-server': 'App Server', client: t('CLI questions', '命令行提问'), local: t('Local', '本地'), log: t('Read-only log', '只读日志')})[key] ?? key;
  return <>
    {!compact && <label className="inline-label">{t('Source', '来源')} <select value={source} onChange={(e) => setSource(e.target.value)}>
      <option value="">{t('All sources', '全部来源')}</option>
      {['hook', 'app-server', 'client', 'local', 'log'].map((item) => <option key={item} value={item}>{sourceName(item)}</option>)}
    </select></label>}
    {rows.length === 0 ? <Empty>{t('No events have been recorded for this source.', '此来源暂无事件。')}</Empty> :
      <div className="table-scroll"><table><thead><tr><th>{t('Event', '事件')}</th><th>{t('Source', '来源')}</th><th>{t('Time', '时间')}</th>
        {!compact && <th>{t('Evidence', '证据')}</th>}</tr></thead><tbody>{rows.map((row) => <tr key={row.id}>
        <td><strong>{row.code && row.code !== 'read-ok' ? codeLabel(row.code, t) : codeLabel(row.event, t)}</strong>
          {row.code && row.code !== 'read-ok' && <small>{row.event}</small>}</td>
        <td>{row.source === 'hook' || row.source === 'client' ? row.details.agent === 'claude-code' ? 'Claude Code' :
          row.details.agent === 'antigravity' ? 'Antigravity' : 'Codex' : sourceName(row.source)}</td><td className="mono">{when(row.at, locale)}</td>
        {!compact && <td>{row.code === 'blocked-test-retry' && typeof row.details.matches === 'number' &&
          <small>{t('Same failure ' + row.details.matches + ' times. Check the previous error before rerunning.',
            '同一测试连续失败 ' + row.details.matches + ' 次，代码未变。请先排查上次的报错。')}</small>}
          {Object.keys(row.details).length > 0 && <details><summary>{t('Details', '详情')}</summary><pre>{JSON.stringify(row.details, null, 2)}</pre></details>}
          {act && row.code === 'blocked-test-integrity' && Date.now() - row.at < 600000 &&
            <button className="secondary" onClick={() => void act('testException', row.id, t('One exact retry approved.', '已批准一次精确重试。'))}>
              {t('Approve exact retry', '批准精确重试')}</button>}</td>}
      </tr>)}</tbody></table></div>}
  </>;
}

function TokenBreakdown({usage, t, locale}: Pick<Props, 't' | 'locale'> & {usage: ReceiptUsage}) {
  const items = [
    [t('Reported tokens', '已上报 Token'), usage.total, usage.measured],
    [t('Cached input', '缓存输入'), usage.cached, usage.fieldsObserved.cached],
    [t('Uncached input', '未缓存输入'), usage.uncached, usage.paired],
    [t('Output', '输出'), usage.output, usage.fieldsObserved.output],
  ] as const;
  return <dl className="token-breakdown">{items.map(([label, value, fields]) =>
    <div key={label}><dt>{label}{fields > 0 && fields < usage.records && <small> · {t('Partial', '部分上报')}</small>}</dt>
      <dd>{number(value, locale)}</dd></div>)}</dl>;
}

const dollars = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD'});
const fractional = new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', maximumFractionDigits: 9});
function usd(value: number | null) {
  if (value == null) return '—';
  return (value < 0.01 ? fractional : dollars).format(value);
}

function ApiEstimate({usage, pricing, t, act, busy}: Pick<Props, 't' | 'act' | 'busy'> & {
  usage: ReceiptUsage; pricing: NonNullable<State['codexUsage']>['pricing'];
}) {
  const cost = usage.apiCost;
  if (!usage.records) return null;
  return <div className="api-estimate">
    <div className="cost-line">
      <span>{t('API equivalent (USD)', 'API 折合估算（美元）')} <strong>{usd(cost.usd)}</strong></span>
      <span>{cost.priced < usage.records ? t('Partial coverage', '未全部计价') : t('Priced requests', '已计价请求')} · {cost.priced} / {usage.records}</span>
      {(cost.assumed > 0 || cost.noModel > 0) && <label>
        {cost.assumed > 0 ? t(cost.assumed + ' assumed', cost.assumed + ' 条按此模型估算') :
          t(cost.noModel + ' without model', cost.noModel + ' 条缺少模型')}
        <select aria-label={t('Assumed model', '估算模型')} value={pricing.fallback} disabled={busy}
          onChange={e => void act('pricingModel', e.target.value)}>
          <option value="">{t('Exclude', '不换算')}</option>
          {pricing.models.map(id => <option key={id} value={id}>{id}</option>)}
        </select></label>}
    </div>
    <details>
      <summary>{t('Calculation details', '换算明细')} · {t('Standard rates, separate from your bill', '按标准价估算，实际费用以账单为准')}</summary>
      {cost.priced > 0 && <>
        <div>{t('Uncached input', '未缓存输入')} {usd(cost.uncachedUsd)} · {t('Cached input', '缓存输入')} {usd(cost.cachedUsd)} · {t('Output', '输出')} {usd(cost.outputUsd)}</div>
        <div>{t('USD per million tokens · uncached / cached / output', '每百万 Token 美元单价 · 未缓存输入 / 缓存输入 / 输出')}</div>
        {cost.groups.map(g => <div key={g.model + g.long}>{g.model} {g.long && t('Long context', '长上下文')} × {g.requests} · {g.inputRate} / {g.cacheRate} / {g.outputRate} · {usd(g.usd)}</div>)}
      </>}
      {cost.unsupported > 0 && <div>{t('Unsupported model', '模型暂无对应价格')} × {cost.unsupported}</div>}
      {cost.incomplete > 0 && <div>{t('Missing or inconsistent token counts', '用量缺失或不一致')} × {cost.incomplete}</div>}
      <div>{t('The assumed model only applies to receipts without a model. Tool fees and special rates are excluded.',
        '估算模型仅用于缺少模型名的记录，不会修改 Codex。未计入工具费和特殊费率。')}</div>
      <button onClick={() => void act('openPricing')}>{t('OpenAI pricing', 'OpenAI 官方定价')} ↗</button> · {t('Rates checked', '价格核对日期')} {pricing.date}
    </details>
  </div>;
}

function tierLabel(tier: Tier, t: Translate) {
  return {simple: t('Simple task', '简单任务'), writing: t('Writing', '文稿处理'),
    coding: t('General coding', '常规开发'), complex: t('Complex or sensitive', '复杂或高风险任务')}[tier];
}

function RecentTasks({state, t, locale, act, busy}: Props) {
  const [selected, setSelected] = useState('');
  const [issues, setIssues] = useState(false);
  const updated = (task: State['tasks'][number]) => state.codexUsage?.turns[task.id]?.end?.at ?? task.at;
  const rows = state.tasks.filter(item => !issues || item.failures || item.repeats).sort((a, b) => updated(b) - updated(a));
  return <Panel className="task-list" title={t('Recent Codex tasks', '最近的 Codex 任务')}
    extra={<label className="check-label"><input type="checkbox" checked={issues} onChange={e => setIssues(e.target.checked)}/>
      {t('Only repeats or failures', '只看重复或失败')}</label>}>
    {!rows.length ? <Empty>{issues ? t('No repeats or failures in recent tasks.', '最近任务中没有重复或失败记录。') :
      t('Waiting for Codex to report a task.', '等待 Codex 上报任务。')}</Empty> :
      <div className="table-scroll"><table><thead><tr>
        {[t('Task', '任务'), t('Status', '状态'), t('Tools', '工具调用'), t('Repeats', '重复'), t('Failures', '失败'), 'Token', t('Updated', '更新时间')].map(label => <th key={label}>{label}</th>)}
      </tr></thead><tbody>{rows.map(task => {
        const item = state.codexUsage?.turns[task.id];
        const usage = item && item.usage.records === task.requests && item.usage.total === task.tokens ? item.usage : null;
        const expanded = selected === task.id;
        const suggestion = task.tier && chooseModel(task.tier, state.managed.connected ? state.managed.models : undefined);
        return <Fragment key={task.id}><tr className={expanded ? 'selected-task' : ''}>
          <td><button className="task-toggle mono" aria-expanded={expanded} onClick={() => setSelected(expanded ? '' : task.id)}>
            {expanded ? '−' : '+'} #{task.id.slice(0, 6)}</button>
            {task.tier && <small>{tierLabel(task.tier, t)}</small>}</td>
          <td>{codeLabel(item?.end?.event ?? task.event, t)}
            {!item?.end && task.tool && <small>{task.tool}</small>}
            {!item?.end && task.status && <small>{codeLabel(task.status, t)}</small>}</td>
          <td>{task.tools}</td><td className={task.repeats ? 'flagged' : ''}>{task.repeats}</td>
          <td className={task.failures ? 'flagged' : ''}>{task.failures}</td>
          <td>{number(task.tokens, locale)}{task.missingUsage > 0 && task.tokens != null && <small>{t('Partial', '部分上报')}</small>}
            {usage && usage.apiCost.usd != null && <small>≈ {usd(usage.apiCost.usd)} {usage.apiCost.priced < usage.records && t('(partial)', '（部分）')}</small>}</td>
          <td>{when(updated(task), locale)}</td>
        </tr>
        {expanded && <tr className="task-detail"><td colSpan={7}>
          <strong>{t('Model requests', '模型请求')} · {task.requests}</strong>
          {task.tier && <p>{state.managed.connected ? t('Suggested model', '建议模型') : t('Example model (availability unchecked)', '参考模型（未确认账号可用性）')}
            {' · '}{suggestion?.id ?? t('Codex default', 'Codex 默认')}
            {task.lastModel && task.lastModel !== 'unsupported' && <> · {t('Last reported', '最近上报')} {task.lastModel}</>}
            <small>{t('External Codex sessions keep their own model. Use Managed Codex for automatic selection.',
              '外部 Codex 会话自行决定模型。要自动选模，请从「受管理 Codex」发起任务。')}</small></p>}
          {usage && state.codexUsage ? <>
            <TokenBreakdown usage={usage} t={t} locale={locale}/>
            <ApiEstimate usage={usage} pricing={state.codexUsage.pricing} t={t} act={act} busy={busy}/></> :
            <p>{t('The retained events do not cover this entire task.', '留存事件不足以还原本轮完整用量。')}</p>}
          <small>{t('Requests without a reported total', '没有上报总用量的请求')} · {task.missingUsage}</small>
        </td></tr>}</Fragment>;
      })}</tbody></table></div>}
    <p className="fine">{t('Select a task for token details. A stopped turn still needs review. Missing usage appears as —.',
      '点击任务编号查看用量明细。轮次结束不代表验收通过。未上报的用量显示为 —。')}</p>
  </Panel>;
}

function OtherAgents({state, act, t, locale, busy, setup = false}: Props & {setup?: boolean}) {
  return <>{(['claude', 'gravity'] as const).map(key => {
    const claude = key === 'claude';
    const name = claude ? 'Claude Code' : 'Antigravity';
    const install = state[`${key}Install`];
    const listener = state[`${key}Listener`];
    const tasks = state[`${key}Tasks`];
    const healthy = state[`${key}Healthy`];
    if (!setup && !install) return null;
    return <Panel key={key} title={name} extra={<Pill tone={healthy && listener && !state.policy.paused ? 'positive' : ''}>
      {!install ? t('Not connected', '未连接') : !healthy ? t('Check configuration', '请检查配置') :
        state.policy.paused ? t('Paused', '已暂停') : listener ? t('Event received', '已收到事件') : t('Waiting for first event', '等待首个事件')}</Pill>}>
      {install && !install.tasks ? <p>{t('Project hooks only. Remove this connection first to monitor all projects.',
        '当前只保护所选项目。如需跨项目监测，请先移除此连接。')}</p> :
        <p>{claude ? t('Monitor all local Claude Code projects. Review with /hooks and start a new session.',
          '跨项目监测本机 Claude Code。连接后用 /hooks 审核并开启新会话。') :
          t('Monitor Antigravity App, IDE and CLI from their shared user hooks. Start a new conversation after connecting.',
            '通过共享的用户 Hooks 监测 Antigravity 桌面应用、IDE 和 CLI。连接后请新建对话。')}</p>}
      {setup && install && <p className="path">{install.path}</p>}
      {listener && <p className="fine">{codeLabel(listener.event, t)} · {when(listener.at, locale)}</p>}
      {setup ? <div className="actions">{install ?
        <button className="secondary" disabled={busy} onClick={() => void act(key + 'Remove')}>{t('Disconnect ', '断开 ') + name}</button> :
        <><button className="primary" disabled={busy} onClick={() => void act(key + 'Monitor')}>{t('Monitor ', '监测 ') + name}</button>
          {claude && state.policy.root && <button className="secondary" disabled={busy} onClick={() => void act('claudeInstall')}>
            {t('Protect selected project only', '仅保护所选项目')}</button>}</>}</div> :
        install?.tasks && tasks.length > 0 && <>
          <div className="table-scroll"><table><thead><tr>
            {[t('Task', '任务'), t('Status', '状态'), t('Tools', '工具调用'), t('Repeats', '重复'), t('Failures', '失败'),
              ...(claude ? [] : [t('Model calls', '模型调用')]), t('Updated', '更新时间')].map(title => <th key={title}>{title}</th>)}
          </tr></thead><tbody>{tasks.map(task => <tr key={task.id}>
            <td>#{task.id.slice(0,6)}{task.tier && <small>{tierLabel(task.tier,t)}</small>}</td>
            <td>{codeLabel(task.event,t)}<small>{task.tool ?? task.lastModel}</small></td>
            <td>{task.tools}</td><td>{task.repeats}</td><td>{task.failures}</td>
            {!claude && <td>{task.requests}</td>}<td>{when(task.at,locale)}</td>
          </tr>)}</tbody></table></div>
          <p className="fine">{t('These hooks do not report token totals or cost.', '这些 Hooks 未提供 Token 总量或费用。')}</p>
        </>}
    </Panel>;
  })}</>;
}

function Overview({state, t, locale, go, act, busy}: Props & {go: (view: View) => void}) {
  const blocked = busy || state.busy || state.managed.active || state.managed.connecting;
  const {checkpoint, check, policy} = state;
  const others = state.claudeInstall || state.gravityInstall;
  if (!checkpoint && !state.install && !others) return <div className="stack">
    <section className="signal welcome">
      <Icon name="activity" size={32}/>
      <h2>{t('Monitor local agent tasks', '直接监测本机 AI 任务')}</h2>
      <p>{t('Follow Codex, Claude Code and Antigravity across projects. No folder setup required.',
        '跨项目监测 Codex、Claude Code 和 Antigravity 的工具调用、重复操作和失败，无需指定文件夹。')}</p>
      <div className="actions">
        <button className="signal-button" disabled={blocked} onClick={() => state.cli.version ? void act('hookInstall', 'tasks') : go('connections')}>
          {state.cli.version ? t('Start monitoring Codex', '开始监测 Codex') : t('Find Codex', '查找 Codex')}</button>
        <button className="signal-button" disabled={busy} onClick={() => void act('claudeMonitor')}>{t('Monitor Claude Code', '监测 Claude Code')}</button>
        <button className="signal-button" disabled={busy} onClick={() => void act('gravityMonitor')}>{t('Monitor Antigravity', '监测 Antigravity')}</button>
      </div>
    </section>
    <Panel title={t('After connecting', '连接后怎么用')} extra={
      <button className="secondary" onClick={() => go('managed')}>{t('Ask with auto model', '自动选模提问')}</button>}>
      <p>{t('Review Bgent in Codex Settings → Hooks or Claude Code /hooks. In Antigravity, start a new conversation in the app, IDE or CLI.',
        '在 Codex 的「设置 → Hooks」或 Claude Code 的 /hooks 中审核 Bgent。使用 Antigravity 时，在桌面应用、IDE 或命令行中新建对话即可。')}</p>
      <p>{t('Open Connections to add more agents. You can monitor all three at once.',
        '在「接入管理」里可继续添加助手，三者可以同时监测。')}</p>
      <p className="fine">{t('Activity stays on this computer. Monitoring alone does not read project files or block actions.',
        '任务记录保存在本机。单独开启任务监测不会读取项目文件或拦截操作。')}</p>
    </Panel>
  </div>;
  const hookCount = state.totals.filter((row) => row.source === 'hook').reduce((sum, row) => sum + row.count, 0);
  const blockCount = state.totals.filter((row) => row.code.startsWith('blocked-')).reduce((sum, row) => sum + row.count, 0);
  const live = state.listener && Date.now() - state.listener.at < 20 * 60_000;
  const folderOnly = state.install && !state.install.tasks;
  const switchable = state.userHooks && state.healthy && (folderOnly || policy.root);
  const today = state.codexUsage?.today;
  return <>
    {checkpoint && !state.install && <Panel title={nameOf(policy.root)} className="folder-status" extra={<Pill tone={policy.paused || !state.watch || state.scanError ? 'caution' : 'positive'}>
      {state.scanError ? t('Check failed', '检查失败') : policy.paused ? t('Paused', '已暂停') : state.watch ? t('Watching files', '正在检查文件') : t('Manual checks', '手动检查')}</Pill>}>
      <p className="path">{policy.root}</p>
      {state.scanError ? <p role="alert" className="error-text">{state.scanError}</p> :
        <p>{check ? t(check.changed.length + ' files changed · ' + check.count + ' new findings', check.changed.length + ' 个文件有变化 · ' + check.count + ' 个新增问题') :
          t('Recorded ' + checkpoint.count + ' files. Open this folder in your editor or Codex and save a change.',
            '已记录 ' + checkpoint.count + ' 个文件。用编辑器或 Codex 打开这个文件夹，试着保存一次修改。')}
          {check && <span className="fine"> · {when(check.at, locale)}</span>}</p>}
      {!!check?.changed.length && !state.scanError && <ul className="files">{check.changed.slice(0, 5).map(path => <li key={path}>{path}</li>)}</ul>}
      {!!check?.findings.length && !state.scanError && <p className="note">{codeLabel(check.findings[0].code, t)}
        {check.findings[0].path && <> · {check.findings[0].path}</>}</p>}
      {(checkpoint.partial || check?.partial) && <p className="note">{t('Some files could only be checked in part.', '部分文件未能完整检查。')}</p>}
      <div className="actions">
        <button className="primary" disabled={blocked} onClick={() => void act('scan')}>{state.busy ? t('Checking…', '检查中…') : t('Check now', '立即检查')}</button>
        <button className="secondary" onClick={() => void act('openFolder')}>{t('Open folder', '打开文件夹')}</button>
        <button className="secondary" disabled={blocked} onClick={() => void act('workspace')}>{t('Switch folder', '更换文件夹')}</button>
        <button className="text-button" onClick={() => go('workspace')}>{t('Details and settings', '查看详情与设置')} <Icon name="arrow" size={15}/></button>
      </div>
    </Panel>}
    {(!others || state.install) && <section className="signal">
      <div className="signal-top"><span>{state.install?.tasks ? t('All local Codex projects', '本机所有 Codex 项目') : t('Codex connection', 'Codex 连接')}</span>
        <span className={'signal-state ' + (live && !policy.paused ? 'is-live' : '')}><i/>{policy.paused ? t('Paused', '已暂停') :
          live ? t('Receiving events', '近期收到事件') : state.listener ? t('No recent events', '近期暂无操作') :
            state.install ? (state.healthy ? t('Awaiting first event', '等待首个事件') : t('Check connection', '需要检查连接')) : t('Not connected', '未连接')}</span></div>
      {state.codexUsage && today && today.records > 0 ? <>
        <h2 className="daily-title">{t('Codex usage today', '今日 Codex 用量')}</h2>
        <TokenBreakdown usage={today} t={t} locale={locale}/>
        <ApiEstimate usage={today} pricing={state.codexUsage.pricing} t={t} act={act} busy={busy}/>
        <p className="coverage">{t('Requests with totals', '已上报总用量的请求')} · {today.measured} / {today.records}
          {t(' · Retained local events only. Subscription quota is separate.', ' · 仅统计本机留存的事件，订阅剩余额度请单独查看。')}</p>
        {!state.healthy && <p>{t('Connection changed. Check Connections to resume monitoring.', '连接配置已变化，请在接入管理中检查。')}</p>}
      </> : <><h2>{folderOnly && state.healthy ? t('Monitoring one project', '当前仅监测一个项目') :
        state.listener ? t('Codex task activity', 'Codex 任务动态') : state.healthy ? t('Waiting for Codex', '等待 Codex 任务') : t('Connect Codex', '连接 Codex')}</h2>
      <p>{folderOnly && state.healthy ? (state.userHooks ?
          t('Your previous connection filters out other projects. Switch to follow all local tasks and stop file checks.', '旧设置会过滤其他项目的任务。切换后将直接监测所有本地 Codex 任务，停止文件扫描，保留原检查点。') :
          t('Remove the project connection in Connections, then select All local Codex tasks.', '请在接入管理里移除项目连接，再选择“所有本地 Codex 任务”。')) :
        state.listener ? codeLabel(state.listener.event, t) + ' · ' + when(state.listener.at, locale) :
        state.otherProject ? t('Remove the old project connection in Connections first.', '请在接入管理中移除旧项目的连接。') :
        state.install && !state.healthy ? t('The configuration changed. Check Connections.', '连接配置已变化，请在接入管理中检查。') :
        state.install ? t('Start a local task. If no events arrive, review Bgent in Codex Settings → Hooks or CLI /hooks.', '在任意本地项目发起任务即可。如果没有收到事件，请在 Codex 的“设置 → Hooks”或命令行 /hooks 中审核 Bgent。') :
        state.cli.version ? t('Monitor task events from local Codex sessions across projects.', '直接查看本机不同项目的 Codex 任务动态。') :
        t('Codex was not detected. Local file checks work on their own.', '未检测到 Codex，文件检查仍可独立使用。')}</p></>}
      <div className="signal-bottom"><Stream events={state.events} t={t}/>
        {state.install?.tasks && <button className="signal-button" onClick={() => go('managed')}>{t('Ask with auto model', '自动选模提问')} <Icon name="arrow" size={16}/></button>}
        {switchable && <button className="signal-button" disabled={blocked} onClick={() => void act('hookInstall', 'tasks')}>{t('Switch to task monitoring only', '仅监测 Codex 任务')}</button>}
        {!state.install && state.cli.version && <button className="signal-button" disabled={blocked} onClick={() => void act('hookInstall', 'tasks')}>{t('Start monitoring Codex', '开始监测 Codex')}</button>}
        <button className="signal-button" onClick={() => go('connections')}>{t('Connections', '接入管理')} <Icon name="arrow" size={16}/></button></div>
    </section>}
    <div className="actions"><button className="text-button" onClick={() => go('connections')}>
      {t('Manage Codex, Claude Code and Antigravity', '管理 Codex、Claude Code 和 Antigravity')} <Icon name="arrow" size={16}/></button></div>
    {others && <div className="stack"><OtherAgents state={state} act={act} t={t} locale={locale} busy={busy}/></div>}
    {state.install?.tasks && <RecentTasks state={state} t={t} locale={locale} act={act} busy={busy}/>}
    <div className="metrics">
      <div><span>{t('Retained hook events', '已留存 Hook 事件')}</span><strong>{number(hookCount, locale)}</strong></div>
      <div><span>{t('Audited denials', '已审计的拦截')}</span><strong>{number(blockCount, locale)}</strong></div>
      <div><span>{t('New quality findings', '新增质量发现')}</span><strong>{number(state.check?.count, locale)}</strong></div>
      <div><span>{t('Protection mode', '保护模式')}</span><strong className="mode-text">{modeLabel(state.policy.mode, t)}</strong></div>
    </div>
    <Panel title={t('Recent activity', '近期活动')} extra={<button className="text-button" onClick={() => go('activity')}>{t('View activity', '查看活动')} <Icon name="arrow" size={16}/></button>}>
      <ActivityTable state={state} t={t} locale={locale} compact/>
    </Panel>
  </>;
}

function Connections({state, act, t, locale, busy}: Props) {
  const [scope, setScope] = useState('tasks');
  const [result, setResult] = useState('');
  const [pid, setPid] = useState('');
  async function probe() {
    const payload = await act<{found: boolean}>('hookProbe');
    if (payload) setResult(payload.found ?
      t('Codex discovered Bgent’s configuration. Verify receipt by starting or resuming a local Codex session.',
        'Codex 已发现 Bgent 配置。请启动或恢复本地 Codex 会话，验证事件接收。') :
      t('Codex did not discover Bgent’s hooks for this directory. Check project trust and hook settings.',
        'Codex 未发现此目录的 Bgent Hooks。请检查项目的信任状态和 Hooks 设置。'));
  }
  return <div className="stack">
    <Panel title={t('Codex executable', 'Codex 可执行文件')} extra={<Pill tone={state.cli.version ? 'positive' : ''}>{state.cli.version || t('Version unavailable', '版本未知')}</Pill>}>
      <p className="path">{state.cli.path || t('No Codex executable detected. Select the installed CLI.', '未检测到 Codex 可执行文件。请选择已安装的 CLI。')}</p>
      <button className="secondary" disabled={busy || state.managed.connected} onClick={() => void act('cliChoose')}>{t('Choose executable', '选择可执行文件')}</button>
    </Panel>
    <Panel title={t('Official Hooks', '官方 Hooks')} extra={<Pill tone={state.listener ? 'positive' : ''}>
      {state.listener ? t('Receipt verified', '已收到事件') : state.install ? (state.healthy ? t('Awaiting event', '等待事件') : t('Configuration changed', '配置已变化')) : t('Unconfigured', '未配置')}</Pill>}>
      <p>{state.install && !state.install.tasks ? (state.userHooks && state.healthy ?
          t('Choose Switch to task monitoring only in Overview to keep your existing user hooks.', '在总览点击“仅监测 Codex 任务”即可沿用现有连接。') :
          t('Only your selected folder is monitored. Remove this connection to enable all local tasks.', '目前只监测所选文件夹。移除此连接后可改为监测所有本地任务。')) :
        t('Monitor local Codex tasks across projects without choosing a folder. File checks and blocking require a separate workspace.', '直接监测跨项目的本机 Codex 任务，无需选择文件夹。文件检查和拦截需要单独设置工作区。')}</p>
      <p>{t('CLI: review with /hooks. Desktop: select Review hooks or Settings → Hooks. Start or resume a local session after reviewing.', 'CLI 使用 /hooks 审核。桌面端选择“审核 Hooks”或“设置 → Hooks”。审核后启动或恢复本地会话。')}</p>
      {state.install && <><div className="path">{state.install.path}</div>
        {state.install.backup && <p className="fine">{t('Latest backup', '最近备份')} <code>{state.install.backup}</code></p>}
        <p className="fine">{state.install.events.join(' · ')}</p></>}
      {state.listener && <p>{t('Latest verified receipt', '最近一次已验证收件')} <strong>{state.listener.event}</strong> <time>{when(state.listener.at, locale)}</time></p>}
      <div className="actions">
        {!state.install && <label className="inline-label">{t('Install scope', '安装范围')} <select value={scope} onChange={(e) => setScope(e.target.value)}>
          <option value="tasks">{t('All local Codex tasks', '所有本地 Codex 任务')}</option>
          <option disabled={!state.policy.root} value="project">{t('Selected project only', '仅所选项目')}</option><option disabled={!state.policy.root} value="user">{t('User hooks for selected folder', '用户配置，仅所选文件夹')}</option>
        </select></label>}
        {!state.install && <button className="primary" disabled={busy || !state.cli.version} onClick={() => void act('hookInstall', scope, t('Review Bgent in Codex.', '请在 Codex 中审核 Bgent。'))}>{t('Connect Codex', '连接 Codex')}</button>}
        {state.install && <><button className="secondary" disabled={busy} onClick={() => void probe()}>{t('Check discovery', '检测配置发现')}</button>
          <button className="secondary danger" disabled={busy} onClick={() => void act('hookRemove', undefined, t('Bgent hooks removed.', '已移除 Bgent Hooks。'))}>{t('Remove hooks', '移除 Hooks')}</button></>}
      </div>
      {result && <p role="status" className="note">{result}</p>}
    </Panel>
    <OtherAgents state={state} act={act} t={t} locale={locale} busy={busy} setup/>
    <Panel title={t('Limited compatibility', '有限兼容')} extra={<Pill>{t('Read-only', '只读')}</Pill>}>
      <p>{t('Watch new event metadata in a local Codex JSONL log you select. File monitoring is available in Workspace.', '增量读取你选定的本地 Codex JSONL 日志事件元数据。文件监控在工作区页面开启。')}</p>
      {state.log.path && <p className="path">{state.log.path}</p>}
      {state.log.error && <p role="alert" className="error-text">{state.log.error}</p>}
      <div className="actions"><button className="secondary" disabled={busy} onClick={() => void act('logChoose')}>{t('Choose JSONL log', '选择 JSONL 日志')}</button>
        {state.log.path && <button className="secondary" disabled={busy} onClick={() => void act('logStop')}>{t('Stop reading log', '停止读取日志')}</button>}</div>
      {state.log.counts && <UsageGrid usage={state.log.counts} locale={locale} t={t}/>}
      <form className="steer" onSubmit={(event) => {event.preventDefault(); void act('resourceStart', Number(pid));}}>
        <label>{t('Codex process ID', 'Codex 进程 ID')}<input type="number" required min={1} max={2147483647} value={pid} onChange={(event) => setPid(event.target.value)}/></label>
        <button className="secondary" disabled={busy}>{t('Monitor process memory', '监控进程内存')}</button>
      </form>
      {state.resource.pid && <div className="actions"><Pill>{t('Resident memory', '常驻内存')} {number(Math.round((state.resource.memory ?? 0) / 1048576), locale)} MiB</Pill>
        <span className="fine">PID {state.resource.pid} · {when(state.resource.at, locale)}</span>
        <button className="secondary" onClick={() => void act('resourceStop')}>{t('Stop process monitoring', '停止进程监控')}</button></div>}
      {state.resource.error && <p className="error-text" role="alert">{state.resource.error}</p>}
    </Panel>
  </div>;
}

function Workspace({state, act, t, locale, busy}: Props) {
  const [goal, setGoal] = useState(state.checkpoint?.goal ?? '');
  const [criteria, setCriteria] = useState(state.checkpoint?.criteria ?? '');
  const [taskAllowed, setTaskAllowed] = useState(state.checkpoint?.scope?.allowed.join('\n') ?? '');
  const [taskForbidden, setTaskForbidden] = useState(state.checkpoint?.scope?.forbidden.join('\n') ?? '');
  const [taskFiles, setTaskFiles] = useState(state.checkpoint?.scope?.maxFiles ?? 0);
  const [taskDeps, setTaskDeps] = useState(state.checkpoint?.scope?.maxDeps ?? 1000);
  const [includeRecovery, setIncludeRecovery] = useState(false);
  const [recoveryPath, setRecoveryPath] = useState('');
  const [executable, setExecutable] = useState('');
  const [args, setArgs] = useState('[]');
  const [invalid, setInvalid] = useState('');
  const [rules, setRules] = useState(['scope', 'reuse', 'retry', 'verify', 'privacy']);
  const [rulesPreview, setRulesPreview] = useState('');
  const blocked = busy || state.busy;
  const hasRoot = !!state.policy.root;
  const options = {language: locale.startsWith('zh') ? 'zh' : 'en', selections: rules};
  const check = state.check;
  const verification = state.verification;
  return <div className="stack">
    <Panel title={t('Project folder', '项目文件夹')} extra={<button className="secondary" disabled={blocked || state.managed.active} onClick={() => void act('workspace')}>{t('Choose folder', '选择文件夹')}</button>}>
      {!hasRoot && state.savedFolder && <>
        <p>{t('File checks are off. Your previous checkpoint is saved.', '文件检查已关闭，原检查点已保留。')}</p>
        <p className="path">{state.savedFolder}</p>
        <button className="secondary" disabled={blocked || state.managed.active} onClick={() => void act('workspace', 'resume')}>
          {t('Resume folder checks', '恢复文件夹检查')}</button>
      </>}
      {!hasRoot && !state.savedFolder && <button className="secondary" disabled={blocked || state.managed.active} onClick={() => void act('workspace', 'new')}>
        {t('Create empty folder in Documents', '在“文档”中新建空文件夹')}</button>}
      {hasRoot && <p className="path">{state.policy.root}</p>}
      {hasRoot && state.install?.tasks && <button className="secondary" disabled={blocked || state.managed.active} onClick={() => void act('hookInstall', 'tasks')}>
        {t('Switch to task monitoring only', '仅监测 Codex 任务')}</button>}
      {state.scanError && <p role="alert" className="error-text">{state.scanError}</p>}
      <label className="check-label"><input type="checkbox" checked={state.watch} disabled={!state.checkpoint || busy}
        onChange={(event) => void act('watch', event.target.checked)}/>{t('Check files automatically in the background', '在后台自动检查文件变化')}</label>
      {state.checkpoint?.kind === 'folder' && <p className="fine">{t('Folder checks skip dotfiles, links, common build and dependency folders, and some credentials. Git-based retry blocking is unavailable.',
        '普通文件夹会跳过点号开头的文件和目录、链接、常见构建和依赖目录以及部分凭据文件。依赖 Git 的测试重试拦截不可用。')}</p>}
    </Panel>
    <Panel title={t('Task checkpoint', '任务检查点')} extra={state.checkpoint && <Pill tone="positive">{when(state.checkpoint.at, locale)}</Pill>}>
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        const paths = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
        const scope = {allowed: paths(taskAllowed), forbidden: paths(taskForbidden), maxFiles: taskFiles, maxDeps: taskDeps};
        void act('checkpoint', {goal, criteria, scope, includeRecovery}, t('Task checkpoint saved.', '已保存任务检查点。'));
      }}>
        <label>{t('Task goal', '任务目标')}<textarea value={goal} onChange={(event) => setGoal(event.target.value)} maxLength={4000} rows={2} required/></label>
        <label>{t('Acceptance criteria', '验收标准')}<textarea value={criteria} onChange={(event) => setCriteria(event.target.value)} maxLength={4000} rows={2} required/></label>
        <details className="span-all"><summary>{t('Task-specific scope and budgets', '任务级范围与预算')}</summary>
          <p className="fine">{t('Task rules apply together with the workspace rules. Enter one relative path per line.', '任务级规则与工作区规则同时生效。每行输入一个相对路径。')}</p>
          <div className="form-grid">
            <label>{t('Task allowed paths', '任务允许路径')}<textarea rows={2} value={taskAllowed} onChange={(e) => setTaskAllowed(e.target.value)}/></label>
            <label>{t('Task forbidden paths', '任务禁止路径')}<textarea rows={2} value={taskForbidden} onChange={(e) => setTaskForbidden(e.target.value)}/></label>
            <label>{t('Task file limit (0 inherits)', '任务文件上限（0 为沿用）')}<input type="number" min={0} max={10000} value={taskFiles} onChange={(e) => setTaskFiles(Number(e.target.value))}/></label>
            <label>{t('Task dependency limit', '任务新增依赖上限')}<input type="number" min={0} max={1000} value={taskDeps} onChange={(e) => setTaskDeps(Number(e.target.value))}/></label>
          </div>
        </details>
        <label className="check-label span-all"><input type="checkbox" checked={includeRecovery} onChange={(event) => setIncludeRecovery(event.target.checked)}/>
          {t('Keep a local recovery copy of eligible files (up to 8 MiB)', '保留符合条件的文件恢复副本（最多 8 MiB）')}</label>
        <div className="actions span-all"><button className="primary" disabled={!hasRoot || blocked || state.managed.active}>
          {state.checkpoint ? t('Replace checkpoint', '重新建立检查点') : t('Capture checkpoint', '建立检查点')}</button>
          {state.checkpoint && <span className="fine">{state.checkpoint.count} {t('indexed files', '个已索引文件')}
            {state.checkpoint.kind === 'git' && <> · {state.checkpoint.dirty.length} {t('existing local changes', '个初始本地变更')}</>}</span>}</div>
      </form>
      {state.recovery && <div className="actions"><Pill>{state.recovery.files} {t('files captured', '个文件已保存')}</Pill>
        {!!state.recovery.omitted && <Pill tone="caution">{state.recovery.omitted} {t('omitted', '个文件未保存')}</Pill>}
        <button className="secondary" disabled={blocked || !state.recovery.files} onClick={async () => {
          const exported = await act<{directory: string} | false>('recovery', undefined, t('Recovery copy exported to a new folder.', '恢复副本已导出到新文件夹。'));
          if (exported) setRecoveryPath(exported.directory);
        }}>{t('Export recovery copy', '导出恢复副本')}</button></div>}
      {recoveryPath && <p className="path">{recoveryPath}</p>}
      {!!state.checkpoint?.dirty.length && <details><summary>{t('Existing local changes', '已有本地变更')}</summary><ul className="files">{state.checkpoint.dirty.map((path) => <li key={path}>{path}</li>)}</ul></details>}
    </Panel>
    <Panel title={t('Incremental quality and scope', '增量质量与范围')} extra={<button className="secondary" disabled={blocked || !state.checkpoint}
      onClick={() => void act('scan', undefined, t('Workspace scan completed.', '工作区扫描完成。'))}><Icon name="refresh" size={16}/>{t('Scan changes', '扫描变更')}</button>}>
      <p className="fine">{t('Basic AST analysis for TypeScript, JavaScript, Python and Rust. Findings may require review.', '支持 TypeScript、JavaScript、Python 和 Rust 的基础 AST 分析。发现项可能需要人工复查。')}</p>
      {!check ? <Empty>{t('Capture a checkpoint and scan to compare changes against it.', '建立检查点并扫描，查看相对基线的变更。')}</Empty> :
        <><div className="actions"><Pill>{check.changed.length} {t('changed files', '个文件变更')}</Pill>
          <Pill tone={check.count ? 'caution' : 'positive'}>{check.count} {t('new findings', '项新增发现')}</Pill>
          <Pill>{when(check.at, locale)}</Pill>{check.partial && <Pill tone="caution">{t('Partial scan', '部分扫描')}</Pill>}</div>
          {!!check.changed.length && <details><summary>{t('Changed files', '变更文件')}</summary><ul className="files">{check.changed.slice(0, 300).map((path) => <li key={path}>{path}</li>)}</ul></details>}
          {!!check.addedDependencies.length && <details><summary>{t('Added dependencies', '新增依赖')}</summary><ul className="files">{check.addedDependencies.slice(0, 300).map((path) => <li key={path}>{path}</li>)}</ul></details>}
          {!!check.skipped.length && <details><summary>{t('Analysis skipped these paths', '以下文件未能分析')}</summary><ul className="files">{check.skipped.map((path) => <li key={path}>{path}</li>)}</ul></details>}
          {!!check.findings.length && <ul className="findings">{check.findings.map((item, index) => <li key={index}>
            <strong>{codeLabel(item.code, t)}</strong><span>{item.related?.join(' ↔ ') || item.path}{item.line ? ':' + item.line : ''}{item.value != null ? ' · ' + item.value : ''}</span>
          </li>)}</ul>}</>}
    </Panel>
    <Panel title={t('Run a project check', '运行项目检查')}>
      <p>{t('Run an existing project test, linter or compiler with explicit arguments. The exit status and bounded output are saved locally.', '使用明确的参数运行项目已有测试、Linter 或编译器。本地保存退出状态和有界输出。')}</p>
      <form className="form-grid" onSubmit={(event) => {
        event.preventDefault();
        let parsed: unknown;
        try { parsed = JSON.parse(args); } catch { setInvalid(t('Arguments must be a valid JSON array.', '参数必须是有效的 JSON 数组。')); return; }
        setInvalid('');
        void act('verify', {executable, args: parsed}, t('Check evidence saved.', '已保存检查证据。'));
      }}>
        <label>{t('Absolute executable path', '可执行文件绝对路径')}<input value={executable} onChange={(e) => setExecutable(e.target.value)} required/></label>
        <label>{t('Arguments as a JSON array', '参数（JSON 数组）')}<input value={args} onChange={(e) => setArgs(e.target.value)} required/></label>
        <div className="span-all actions"><button className="primary" disabled={blocked || !state.checkpoint || state.managed.active}>{t('Run check', '运行检查')}</button>
          {invalid && <span role="alert" className="error-text">{invalid}</span>}</div>
      </form>
      {verification && <div className="verification">
        <div className="actions"><Pill tone={verification.code === 0 && !verification.timedOut ? 'positive' : 'caution'}>
          {verification.timedOut ? t('Timed out', '超时') : t('Exit', '退出码') + ' ' + (verification.code ?? verification.signal ?? '—')}</Pill>
          <time>{when(verification.at, locale)}</time>{(!verification.stable || check?.revision !== verification.revision) &&
            <Pill tone="caution">{t('Latest scan has no matching check', '最近扫描没有匹配的检查')}</Pill>}</div>
        <details><summary>{t('Captured output', '已捕获输出')}{verification.truncated && t(' (truncated)', '（已截断）')}</summary>
          <pre>{verification.failure || verification.output || '—'}</pre></details>
      </div>}
    </Panel>
    {state.checkpoint && <Panel title={t('Task acceptance', '任务验收')} extra={<Pill tone={state.evidence.status === 'ready-for-review' ? 'positive' : ''}>
      {codeLabel(state.evidence.status, t)}</Pill>}>
      <p>{state.checkpoint.criteria}</p>
      {state.acceptance && <div className="actions"><Pill tone="positive">{t('User accepted', '用户已验收')}</Pill>
        <time>{when(state.acceptance.at, locale)}</time>
        <Pill>{state.acceptance.verified ? t('Matching passing check', '有匹配的通过证据') : t('Passing check unavailable', '无匹配的通过证据')}</Pill></div>}
      <div className="actions">{state.acceptance ?
        <button className="secondary" disabled={blocked} onClick={() => void act('reopen')}>{t('Reopen acceptance', '重新进入验收')}</button> :
        <button className="secondary" disabled={blocked || state.managed.active} onClick={() => void act('accept', undefined, t('Acceptance recorded.', '已记录验收。'))}>{t('Record acceptance', '记录验收')}</button>}</div>
    </Panel>}
    <Panel title={t('Project rules', '项目规则')} extra={<Pill>AGENTS.md</Pill>}>
      <div className="rule-grid">{[['scope', t('Scope', '任务范围')], ['reuse', t('Reuse', '复用优先')], ['retry', t('Retries', '重试依据')],
        ['verify', t('Verification', '测试验收')], ['privacy', t('Privacy', '数据隐私')]].map(([key, label]) =>
        <label className="check-label" key={key}><input type="checkbox" checked={rules.includes(key)} onChange={(event) => {
          setRules((items) => event.target.checked ? [...items, key] : items.filter((item) => item !== key)); setRulesPreview('');
        }}/>{label}</label>)}</div>
      <div className="actions"><button className="secondary" disabled={busy || !rules.length}
        onClick={async () => {const preview = await act<string>('rulesPreview', options); if (preview) setRulesPreview(preview);}}>{t('Preview rules', '预览规则')}</button>
        <button className="secondary" disabled={blocked || !hasRoot || !rules.length}
          onClick={() => void act('rulesWrite', options, t('Created AGENTS.md.', '已创建 AGENTS.md。'))}>{t('Create AGENTS.md', '创建 AGENTS.md')}</button></div>
      {rulesPreview && <pre>{rulesPreview}</pre>}
    </Panel>
  </div>;
}

function Protection({state, act, t, busy}: Props) {
  const [draft, setDraft] = useState<Policy>(state.policy);
  const [allowed, setAllowed] = useState(draft.allowed.join('\n'));
  const [forbidden, setForbidden] = useState(draft.forbidden.join('\n'));
  const numberKeys = ['repeat', 'failures', 'maxInterventions', 'cooldownSeconds', 'maxFiles', 'maxDeps',
    'reserve', 'maxTokens', 'maxRequests', 'maxMinutes', 'dailyTokens', 'weeklyTokens'] as const;
  const labels = [t('Repeat threshold', '重复次数阈值'), t('Identical failure threshold', '同类失败次数阈值'),
    t('Interventions per turn', '每轮干预次数'), t('Feedback cooldown (seconds)', '干预冷却（秒）'),
    t('Changed file budget', '变更文件预算'), t('New dependency budget', '新增依赖预算'),
    t('Official quota reserve (%)', '官方额度保留比例（%）'), t('Tokens per managed turn', '受管理任务 Token 预算'),
    t('Model attempts per turn (Hooks)', '每轮模型请求数（Hooks）'), t('Minutes per managed turn', '受管理任务时长（分钟）'),
    t('Managed tokens per 24 hours', '24 小时受管理 Token'), t('Managed tokens per 7 days', '7 天受管理 Token')];
  const bounds = [[2,12], [2,12], [0,5], [15,3600], [0,10000], [0,1000], [0,99], [0,100000000], [0,10000], [0,1440],
    [0,100000000], [0,500000000]];
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const {root: _root, paused: _paused, ...settings} = draft;
    void act('policy', {...settings, allowed: allowed.split('\n').map((line) => line.trim()).filter(Boolean),
      forbidden: forbidden.split('\n').map((line) => line.trim()).filter(Boolean)}, t('Protection settings saved.', '已保存保护设置。'));
  }}>
    <Panel title={t('Protection level', '保护等级')}>
      <div className="mode-options">{(['observe','balanced','strict'] as const).map((mode, index) => <label key={mode} className={draft.mode === mode ? 'selected' : ''}>
        <input name="mode" type="radio" checked={draft.mode === mode} onChange={() => setDraft({...draft, mode})}/>
        <strong>{modeLabel(mode, t)}</strong><span>{[t('Record events and findings.', '记录事件和发现。'),
          t('Notify and allow authorized repeat protection.', '发出提醒，并启用已授权的重复读取拦截。'),
          t('Apply authorized scope and managed budget actions.', '执行已授权的范围与受管理预算策略。')][index]}</span>
      </label>)}</div>
      <div className="authorization">{([
        ['authorizeRepeat', t('Authorize denial of confirmed redundant file reads', '授权拦截已确认的重复文件读取')],
        ['authorizeRetryGuard', t('In Strict, block retries of repeatedly failing tests on unchanged files', '严格模式下，拦截代码未变时连续报同一错误的测试重试')],
        ['authorizeScope', t('Authorize denial of out-of-scope apply_patch edits in Strict', '授权严格模式下拦截越界 apply_patch 改动')],
        ['authorizeTestIntegrity', t('Authorize denial of confirmed test weakening in Strict', '授权严格模式下拦截已确认的测试弱化')],
        ['authorizeInterrupt', t('Authorize interruption of managed turns at configured limits in Strict', '授权严格模式下中断达到预算的受管理任务')],
      ] as const).map(([key, label]) => <label className="check-label" key={key}><input type="checkbox" checked={draft[key]}
        onChange={(event) => setDraft({...draft, [key]: event.target.checked})}/>{label}</label>)}</div>
      {draft.authorizeRetryGuard && <p className="fine">{t(
        'Strict can decline the next standalone test command after ' + draft.failures + ' identical failures in one turn. Test and read denials share the turn limit and cooldown.',
        '严格模式下，单独执行的测试命令在同一轮连续失败 ' + draft.failures + ' 次且报错一致时，可拦截下一次重试。与重复读取共用每轮干预次数和冷却时间。')}</p>}
    </Panel>
    <Panel title={t('Workspace scope', '工作区范围')}>
      <p>{t('Use one project-relative directory or file per line. Empty allowed paths permit the workspace, subject to forbidden paths.', '每行一个相对项目的目录或文件。允许列表为空时，工作区内除禁止路径外均可修改。')}</p>
      <div className="form-grid"><label>{t('Allowed paths', '允许路径')}<textarea rows={3} value={allowed} onChange={(e) => setAllowed(e.target.value)}/></label>
        <label>{t('Forbidden paths', '禁止路径')}<textarea rows={3} value={forbidden} onChange={(e) => setForbidden(e.target.value)}/></label></div>
    </Panel>
    <Panel title={t('Thresholds and budgets', '阈值与预算')}>
      <p>{t('Zero disables optional usage, time and file limits. A dependency budget of zero flags any new dependency.', '可选用量、时长和文件限制设为零时关闭。新增依赖预算设为零会标记所有新增依赖。')}</p>
      <div className="budget-grid">{numberKeys.map((key, index) => <label key={key}>{labels[index]}<input type="number" value={draft[key]}
        min={bounds[index][0]} max={bounds[index][1]} required onChange={(event) => setDraft({...draft, [key]: Number(event.target.value)})}/></label>)}</div>
    </Panel>
    <div className="actions"><button className="primary" disabled={busy}>{t('Save protection settings', '保存保护设置')}</button></div>
  </form>;
}

type Client = 'claude-code' | 'antigravity';
type ClientAnswer = {answer: string; models: string[]; total: number | null; cached: number | null; output: number | null; usd: number | null};

function AskAgent(props: Props) {
  const {t, act, locale, busy} = props;
  const [agent, setAgent] = useState<Client | 'codex'>('codex');
  const [info, setInfo] = useState<{found: boolean; signIn?: boolean; models: string[]}>();
  const [model, setModel] = useState('auto');
  const [text, setText] = useState('');
  const [answer, setAnswer] = useState<ClientAnswer>();
  const [sending, setSending] = useState(false);
  const selected = agent === 'codex' || !info ? '' : model === 'auto' ? clientModel(agent, text, info.models) : model;
  const claude = agent === 'claude-code';
  const name = claude ? 'Claude Code' : 'Antigravity CLI';
  async function select(next: Client | 'codex') {
    setAgent(next);
    setInfo(undefined);
    setAnswer(undefined);
    setText('');
    setModel('auto');
    if (next !== 'codex') setInfo(await act('clientInfo', next));
  }
  return <div className="stack">
    <div className="agent-picker" role="group" aria-label={t('Choose agent', '选择助手')}>
      {(['codex','claude-code','antigravity'] as const).map((id,index) =>
        <button key={id} className={agent === id ? 'primary' : 'secondary'} aria-pressed={agent === id}
          disabled={busy || sending || props.state.managed.active} onClick={() => {if (agent !== id) void select(id);}}>
          {['Codex','Claude Code','Antigravity'][index]}</button>)}
    </div>
    {agent === 'codex' ? <Managed {...props}/> : <Panel title={name}>
      {!info ? <p>{t('Checking the local CLI…', '正在检查本机命令行客户端…')}</p> :
        !info.found || info.signIn ? <><p>{info.signIn ? t('Open agy in a terminal and sign in, then check again.',
          '请在终端运行 agy 完成登录，再点击重新检测。') : t('Install and sign in to ', '请安装并登录 ') + name +
          t(' for direct questions. You can still monitor installed editors from Connections.', ' 后即可提问。监测已有编辑器任务请使用「接入管理」。')}</p>
          <button className="secondary" disabled={busy} onClick={() => void select(agent)}>{t('Check again', '重新检测')}</button></> :
        <form className="form-grid" onSubmit={async event => {
          event.preventDefault();
          if (sending || busy || !text.trim()) return;
          setSending(true);
          setAnswer(undefined);
          try { setAnswer(await act<ClientAnswer>('askClient', {agent, text, model: selected})); }
          finally { setSending(false); }
        }}>
          <p className="span-all">{claude ? t('One question with tools disabled. Uses your Claude Code account.',
            '单次提问，关闭工具调用，使用你的 Claude Code 账号。') :
            t('Runs agy in Plan mode in a temporary folder using your Antigravity account and CLI permissions.',
              '在临时目录使用 agy 的计划模式，沿用你的 Antigravity 账号和 CLI 权限。')}</p>
          <label className="span-all">{t('Model', '模型')}<select value={model} disabled={sending} onChange={e => setModel(e.target.value)}>
            <option value="auto">{t('Auto by task type', '按任务类型自动选择')}</option>
            <option value="">{t('Client default', '客户端默认')}</option>
            {info.models.map(id => <option key={id} value={id}>{id}</option>)}
          </select></label>
          <label className="span-all">{t('Question', '问题')}<textarea rows={4} disabled={sending} required maxLength={24000}
            value={text} onChange={e => setText(e.target.value)}/></label>
          {model === 'auto' && <div className="model-plan span-all">
            {text.trim() && <strong>{tierLabel(taskTier(text), t)} · {selected || t('Client default', '客户端默认')}<br/></strong>}
            {claude ? t('Uses Claude model aliases. Availability depends on your account.', '按难度选用 Haiku、Sonnet 或 Opus，实际权限由账号决定。') :
              t('Uses listed Gemini Flash or Pro models when available. Otherwise uses the CLI default.',
                '从 agy 返回的列表中匹配 Gemini Flash 或 Pro，找不到时使用客户端默认模型。')}
          </div>}
          <div className="actions span-all">{sending ?
            <button type="button" className="secondary" onClick={() => void act('cancelClient')}>{t('Cancel question', '取消提问')}</button> :
            <button type="submit" className="primary" disabled={busy || !text.trim()}>{t('Send to ', '发送至 ') + name}</button>}
            <span className="fine">{t('Uses this provider’s allowance. Codex limits do not apply.', '消耗所选助手额度，Codex 预算规则仅适用于 Codex。')}</span></div>
        </form>}
      {answer && <><pre className="agent-output">{answer.answer}</pre>
        <p>{answer.models.length > 0 && answer.models.join(', ') + ' · '}Token {number(answer.total,locale)} · {t('Cached', '缓存')} {number(answer.cached,locale)} · {t('Output', '输出')} {number(answer.output,locale)}
          {answer.usd != null && <> · {t('Client estimate', '客户端估算')} {usd(answer.usd)}</>}</p></>}
    </Panel>}
  </div>;
}

function Managed({state, act, t, locale, busy}: Props) {
  const agent = state.managed;
  const [text, setText] = useState('');
  const [model, setModel] = useState('auto');
  const [resume, setResume] = useState('');
  const [steer, setSteer] = useState('');
  const question = !state.policy.root && !state.checkpoint;
  const autoModel = model === 'auto';
  const previous = agent.sessions.find(row => row.id === resume);
  const plan = autoModel && text.trim() ? planModel(text, agent.models, previous?.model) : null;
  return <div className="stack">
    <Panel title={t('Local Codex App Server', '本地 Codex App Server')} extra={<Pill tone={agent.connected ? 'positive' : ''}>{agent.connected ?
      t('Connected', '已连接') : agent.connecting ? t('Connecting', '连接中') : t('Disconnected', '未连接')}</Pill>}>
      <p>{t('Start or resume sessions created by Bgent using your existing Codex sign-in. Starting a turn uses your Codex allowance.', '使用已有的 Codex 登录身份，启动或恢复由 Bgent 创建的会话。启动任务会使用 Codex 额度。')}</p>
      <div className="actions">{agent.connected ?
        <button className="secondary" disabled={busy || agent.active} onClick={() => void act('disconnect')}>{t('Disconnect', '断开连接')}</button> :
        <button className="primary" disabled={busy || !state.cli.version} onClick={() => void act('connect')}>{t('Connect App Server', '连接 App Server')}</button>}</div>
      {agent.failure && <p role="alert" className="error-text">{agent.failure}</p>}
    </Panel>
    <Panel className="managed-allowance" title={t('Official allowance', '官方额度')} extra={<button className="secondary" disabled={busy || !agent.connected} onClick={() => void act('quota')}>
      <Icon name="refresh" size={16}/>{t('Refresh', '刷新')}</button>}>
      {agent.windows.length ? <div className="quota-list">{agent.windows.map((row) => <div className="quota" key={row.poolId + row.kind}>
        <span><strong>{row.pool}</strong> · {row.minutes == null ? row.kind : row.minutes + ' ' + t('min window', '分钟窗口')}</span>
        <strong>{Math.max(0, 100 - row.used).toLocaleString(locale, {maximumFractionDigits: 1})}% {t('remaining', '剩余')}</strong>
        <progress max={100} value={Math.max(0, Math.min(100, row.used))} aria-label={t('Allowance used', '额度用量')}/>
        <small>{row.reset ? t('Resets', '重置时间') + ' ' + when(row.reset * 1000, locale) : t('Reset time unavailable', '重置时间未知')}</small>
        {row.forecast && <small>{t('Estimated quota use', '估算额度消耗')} {number(row.forecast.percentPerHour, locale)} {t('percentage points/hour', '百分点/小时')}
          {row.forecast.minutesToReserve != null && ' · ' + row.forecast.minutesToReserve + t(' min to reserve threshold', ' 分钟达到保留阈值')}</small>}
      </div>)}</div> : <Empty>{t('Official quota unavailable. Connect and sign in through Codex to retrieve account windows.', '官方额度未知。请在 Codex 中登录并连接，以读取账号额度窗口。')}</Empty>}
      {agent.quotaError && <p className="error-text">{agent.quotaError}</p>}
      {agent.quotaAt && <p className="fine">{t('Last synchronized', '上次同步')} {when(agent.quotaAt, locale)} · {t('Account-wide use', '账号级用量')}</p>}
    </Panel>
    <Panel title={question ? t('Read-only question', '只读提问') : t('Managed task', '受管理任务')} extra={agent.active && <Pill tone="positive">{t('Running', '运行中')}</Pill>}>
      <form className="form-grid" onSubmit={(event) => {event.preventDefault();
        void act('run', {text, model: autoModel ? '' : model, autoModel, resume, question}, t('Managed turn submitted.', '受管理任务已提交。'));
      }}>
        {question ? <p className="fine">{t('Each question opens a temporary read-only session. To edit files, create a workspace checkpoint.',
          '每次提问都会新建临时只读会话，无需选文件夹。需要修改项目时，请先建立工作区检查点。')}</p> :
        <label>{t('Session', '会话')}<select value={resume} onChange={(e) => setResume(e.target.value)}><option value="">{t('New session', '新会话')}</option>
          {agent.sessions.map((row) => <option key={row.id} value={row.id}>{when(row.at, locale)} {row.model ?? ''} · {row.id.slice(0, 8)}</option>)}</select></label>}
        <label>{t('Model', '模型')}<select value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="auto">{t('Auto · task and price', '自动选择 · 按难度和价格')}</option>
          <option value="">{t('Codex default', 'Codex 默认')}</option>
          {agent.models.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}</select></label>
        <label className="span-all">{t('Task prompt', '任务提示词')}<textarea required rows={3} value={text} onChange={(e) => setText(e.target.value)} maxLength={24000}/></label>
        {autoModel && <div className="model-plan span-all" role="status">
          {!agent.connected ? t('Connect to see the models available to your account.', '连接后可按账号可用模型自动选择。') :
            !plan ? t('Type a task to preview the model before sending.', '输入任务后，这里会预览将使用的模型。') :
            <><strong>{plan.id ?? t('Codex default', 'Codex 默认')}</strong> · {plan.reason === 'continue' ?
              t('Continue with the previous model', '沿用上轮模型') : tierLabel(plan.tier, t)}
              <div>{plan.reason === 'default' ? t('No matching priced model. Codex will choose.', '未找到匹配且有定价的模型，将由 Codex 选择。') :
                plan.sampleUsd != null && t('Lowest API price for a sample of 1k fresh, 4k cached and 500 output tokens among matching models · ' + fractional.format(plan.sampleUsd),
                '匹配模型中样例 API 费用最低 · ' + fractional.format(plan.sampleUsd) + '（按 1,000 未缓存输入、4,000 缓存输入和 500 输出 Token 比较）')}</div>
              {!!plan.alternatives?.length && <details>
                <summary>{t('Compare other eligible models', '比较其他可用模型')} · {plan.alternatives.length}</summary>
                {plan.alternatives.map(option => <div className="model-option" key={option.id}>
                  <span>{option.id}</span><strong>{fractional.format(option.sampleUsd)}</strong>
                  <button type="button" className="text-button" onClick={() => setModel(option.id)}
                    aria-label={t('Use ', '选用 ') + option.id}>{t('Use model', '选用')}</button>
                </div>)}
                <small>{t('Sample API prices only. Actual usage and subscription costs vary.',
                  '按同一组样例 Token 比价，实际用量与订阅扣费可能不同。')}</small>
              </details>}</>}
        </div>}
        <div className="actions span-all"><button className="primary" disabled={busy || !agent.connected || agent.active || (!question && !state.checkpoint) || !text.trim()}>
          <Icon name="play" size={16}/>{question ? t('Send question', '发送问题') : t('Start managed turn', '启动受管理任务')}</button>
          {agent.active && <button className="secondary danger" type="button" disabled={!agent.turn} onClick={() => void act('interrupt')}>{t('Interrupt turn', '中断任务')}</button>}
          {!question && <button className="secondary" type="button" disabled={busy || !state.checkpoint} onClick={async () => {
            const brief = await act<string>('brief', text);
            if (brief) setText((current) => (current.trim() + '\n\n' + brief).trim().slice(0, 24000));
          }}>{t('Add checkpoint brief', '加入检查点摘要')}</button>}
          {!question && !state.checkpoint && <span className="fine">{t('Create a workspace checkpoint to start.', '先建立工作区检查点。')}</span>}</div>
      </form>
      {agent.selection?.model && <p className="fine">{t('Latest session model', '最近会话模型')} · {agent.selection.model}</p>}
      {agent.active && <form className="steer" onSubmit={async (event) => {
        event.preventDefault();
        await act('steer', steer, t('Feedback sent to the managed turn.', '已向受管理任务发送纠偏。'));
      }}>
        <label>{t('Short corrective message', '简短纠偏消息')}<input required value={steer} maxLength={500} onChange={(e) => setSteer(e.target.value)}/></label>
        <button className="secondary" disabled={busy || !agent.turn}>{t('Send feedback', '发送纠偏')}</button>
      </form>}
      {agent.approvals.map((approval) => <div className="approval" key={approval.id}>
        <strong>{t('Codex requests an approval', 'Codex 请求人工审批')}</strong><p>{approval.reason || approval.method}</p>
        {approval.command && <pre>{approval.command}</pre>}
        {approval.cwd && <p className="path">{approval.cwd}</p>}
        <div className="actions"><button className="secondary" onClick={() => void act('approve', {id: approval.id, accept: false})}>{t('Decline', '拒绝')}</button>
          {approval.acceptable && <button className="primary" onClick={() => void act('approve', {id: approval.id, accept: true})}>{t('Approve once', '仅批准这一次')}</button>}</div>
      </div>)}
      {agent.message && <pre className="agent-output">{agent.message}</pre>}
      <h3>{t('Official tokens for this managed turn', '本轮受管理任务的官方 Token')}</h3>
      <UsageGrid usage={agent.usage} t={t} locale={locale}/>
    </Panel>
    <Panel title={t('Recent managed usage', '近期受管理用量')}>
      {state.history.length ? <div className="history">{state.history.map((row) => <div key={row.turn}><time>{when(row.at, locale)}</time><strong>{number(row.tokens, locale)} tokens</strong></div>)}</div> :
        <Empty>{t('Official token updates will appear here as they arrive.', '收到官方 Token 更新后会显示在这里。')}</Empty>}
      {state.latestHookUsage && <><h3>{t('Most recent model receipt from Hooks', '最近一次 Hook 模型回执')}</h3>
        <UsageGrid usage={state.latestHookUsage.usage} t={t} locale={locale}/></>}
    </Panel>
  </div>;
}

function App() {
  const [state, setState] = useState<State>();
  const [view, setView] = useState<View>('overview');
  const [pending, setPending] = useState(0);
  const [notice, setNotice] = useState<{text: string; error: boolean}>();
  const refresh = useCallback(async () => {
    if (!window.bgent) return;
    const voice = await window.bgent.invoke('status');
    if (voice.ok) setState(voice.result as State);
    else setNotice({text: voice.error, error: true});
  }, []);
  useEffect(() => {
    void refresh();
    const id = window.setInterval(() => void refresh(), 2500);
    return () => window.clearInterval(id);
  }, [refresh]);
  const zh = state?.policy.language === 'zh' ||
    (state?.policy.language === 'system' && state.locale.toLowerCase().startsWith('zh'));
  const t: Translate = (en, chinese) => zh ? chinese : en;
  const locale = zh ? 'zh-CN' : 'en';
  useEffect(() => {document.documentElement.lang = locale;}, [locale]);
  const act: Act = async <T,>(name: string, input?: unknown, success?: string) => {
    setPending((value) => value + 1);
    setNotice(undefined);
    try {
      const response = await window.bgent.invoke(name, input);
      if (!response.ok) throw Error(response.error);
      if (success && response.result !== false) setNotice({text: success, error: false});
      await refresh();
      return response.result as T;
    } catch (error) {
      setNotice({text: error instanceof Error ? error.message : String(error), error: true});
      return undefined;
    } finally {
      setPending((value) => value - 1);
    }
  };
  const tabs: {id: View; icon: string; name: string; title: string; subtitle: string}[] = [
    {id: 'overview', icon: 'home', name: t('Overview', '总览'), title: t('Supervision overview', '监督总览'), subtitle: t('Follow local tasks and reported usage across agents.', '查看各个 AI 助手的本机任务进展和已上报的用量。')},
    {id: 'connections', icon: 'plug', name: t('Connections', '接入管理'), title: t('Agent connections', '助手接入'), subtitle: t('Install official Hooks and check that events arrive.', '安装官方 Hooks 并验证事件接收。')},
    {id: 'workspace', icon: 'folder', name: t('Workspace', '工作区'), title: t('Workspace checks', '工作区检查'), subtitle: t('Compare new work with your checkpoint and acceptance criteria.', '用检查点和验收标准核对本次变更。')},
    {id: 'policy', icon: 'shield', name: t('Protection', '保护策略'), title: t('Protection rules', '保护策略'), subtitle: t('Set the limits and decide which actions Bgent can take.', '设置阈值并决定 Bgent 可执行的干预。')},
    {id: 'managed', icon: 'terminal', name: t('Ask an agent', '智能提问'), title: t('Ask an agent', '智能提问'), subtitle: t('Choose a local client and preview your model.', '选择本机助手，发送前预览模型。')},
    {id: 'activity', icon: 'activity', name: t('Activity', '活动'), title: t('Supervision activity', '监督活动'), subtitle: t('Review retained events, decisions, and their evidence.', '查看已留存的事件、决策和证据。')},
  ];
  const active = tabs.find((tab) => tab.id === view)!;
  const props = state ? {state, act, t, locale, busy: pending > 0} : undefined;
  return <div className="shell">
    <aside className="rail">
      <div className="brand"><Mark/><div><strong>Bgent</strong><span>Budget Guard Agent</span></div></div>
      <nav aria-label={t('Main navigation', '主导航')}>{tabs.map((tab) => <button key={tab.id} aria-current={view === tab.id ? 'page' : undefined}
        className={view === tab.id ? 'current' : ''} onClick={() => setView(tab.id)}><Icon name={tab.icon}/>{tab.name}</button>)}</nav>
      <div className="rail-footer"><span className="rail-caption"><i/>{t('Local supervision', '本地监督')}</span><strong>Less waste.<br/>Better code.</strong><span className="version">{state ? 'v' + state.version : ''}</span></div>
    </aside>
    <main>
      <header className="topbar"><div className="breadcrumb"><Icon name={active.icon} size={16}/><span>{active.name}</span></div>
        {state && <div className="top-tools">
          <select aria-label={t('Language', '语言')} value={state.policy.language}
            onChange={(event) => void act('policy', {language: event.target.value as Language})}>
            <option value="system">{t('System language', '跟随系统')}</option><option value="en">English</option><option value="zh">简体中文</option>
          </select>
          <button className={'secondary hold ' + (state.policy.paused ? 'paused' : '')} onClick={() => void act('policy', {paused: !state.policy.paused})}>
            <Icon name={state.policy.paused ? 'play' : 'pause'} size={16}/>{state.policy.paused ? t('Resume', '恢复监督') : t('Pause', '暂停监督')}</button>
        </div>}
      </header>
      <div className="body">
        <div className="page-heading"><h1>{active.title}</h1><p>{active.subtitle}</p></div>
        {!props && <Empty>{window.bgent ? t('Opening the local database…', '正在打开本地数据库…') : t('Open Bgent in its desktop window.', '请使用 Bgent 桌面程序打开。')}</Empty>}
        {props && view === 'overview' && <Overview {...props} go={setView}/>}
        {props && view === 'connections' && <Connections {...props}/>}
        {props && view === 'workspace' && <Workspace key={state?.policy.root} {...props}/>}
        {props && view === 'policy' && <Protection key={state?.policy.root + ':' + state?.policy.language} {...props}/>}
        {props && <div hidden={view !== 'managed'}><AskAgent {...props}/></div>}
        {props && view === 'activity' && <Panel title={t('Audit log', '审计日志')} extra={<button className="secondary" disabled={pending > 0}
          onClick={() => void act('report', undefined, t('Efficiency report exported.', '已导出效率报告。'))}>{t('Export efficiency report', '导出效率报告')}</button>}>
          <ActivityTable {...props}/></Panel>}
      </div>
    </main>
    {notice && <div className={'toast ' + (notice.error ? 'toast-error' : '')} role={notice.error ? 'alert' : 'status'}>
      <Icon name={notice.error ? 'activity' : 'check'}/><span>{notice.text}</span><button aria-label={t('Dismiss', '关闭提示')} onClick={() => setNotice(undefined)}><Icon name="close" size={17}/></button>
    </div>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);

