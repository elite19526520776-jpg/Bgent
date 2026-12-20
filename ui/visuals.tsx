import type { ReactNode } from 'react';
import type { Activity, Translate } from './state';

const icons: Record<string, ReactNode> = {
  home: <><rect x="3.5" y="3.5" width="7" height="7" rx="1"/><rect x="13.5" y="3.5" width="7" height="7" rx="1"/><rect x="3.5" y="13.5" width="7" height="7" rx="1"/><rect x="13.5" y="13.5" width="7" height="7" rx="1"/></>,
  plug: <><path d="M7 3v5m10-5v5M5 8h14v4a7 7 0 0 1-7 7v3m-7-10a7 7 0 0 0 7 7"/></>,
  folder: <path d="M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>,
  shield: <><path d="M12 2.8 20 6v5.5c0 4.2-2.7 7.5-8 10-5.3-2.5-8-5.8-8-10V6l8-3.2Z"/><path d="m9 12 2 2 4-4"/></>,
  activity: <path d="M2 12h5l3-7 4 14 3-7h5"/>,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/></>,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6"/>,
  pause: <path d="M9 5v14m6-14v14"/>,
  play: <path d="m8 5 11 7-11 7Z"/>,
  refresh: <><path d="M20 8a8 8 0 0 0-14-2L3 9m0-5v5h5m-4 7a8 8 0 0 0 14 2l3-3m0 5v-5h-5"/></>,
  check: <path d="m5 12 4 4L19 6"/>,
  close: <path d="m6 6 12 12M6 18 18 6"/>,
};
export function Icon({name, size = 19}: {name: string; size?: number}) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">{icons[name]}</svg>;
}
export function Mark() {
  return <svg aria-hidden="true" viewBox="0 0 40 40" width="36" height="36"><rect width="40" height="40" rx="10" fill="currentColor"/>
    <path d="M16 10.5h-5v19h5m8-19h5v19h-5m-7-10 2.4 2.4 4.9-5.3" stroke="#fff" fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>;
}
export function when(at: number | null | undefined, locale: string) {
  return at ? new Intl.DateTimeFormat(locale, {dateStyle: 'medium', timeStyle: 'short'}).format(at) : '—';
}
export function nameOf(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function Stream({events, t}: {events: Activity[]; t: Translate}) {
  const hook = events.filter((row) => row.source === 'hook' && row.details.agent !== 'claude-code').slice(0, 48).reverse();
  const count = hook.length;
  // The strip is a chronological event sequence. Empty cells represent unused slots.
  const cells = Array.from({length: 48}, (_, index) => hook[index - 48 + count]);
  return <div className="stream" role="img" aria-label={t('Latest received Codex hook events: ', '最近收到的 Codex Hook 事件：') + count}>
    {cells.map((row, index) => <i key={index} className={row ? (row.code.startsWith('blocked-') ? 'interrupt' : 'received') : ''}/>)}
  </div>;
}

const messages: Record<string, [string, string]> = {
  SessionStart: ['Session started', '会话已启动'],
  SessionEnd: ['Session ended', '会话已结束'],
  UserPromptSubmit: ['Task submitted', '任务已提交'],
  PreModelRequest: ['Model requested', '已请求模型'],
  PostModelRequest: ['Model response', '模型请求结束'],
  PreInvocation: ['Model requested', '已请求模型'],
  PostInvocation: ['Model response', '模型请求结束'],
  Background: ['Background work', '后台任务进行中'],
  question: ['Question answered', '已收到回答'],
  PreToolUse: ['Tool requested', '请求调用工具'],
  PostToolUse: ['Tool returned', '工具已返回'],
  PreCompact: ['Compaction started', '开始压缩上下文'],
  PostCompact: ['Compaction ended', '上下文压缩结束'],
  SubagentStart: ['Subagent started', '子任务开始'],
  SubagentStop: ['Subagent stopped', '子任务结束'],
  Stop: ['Turn ended', '轮次结束'],
  Interrupt: ['Turn interrupted', '轮次已中断'],
  cancelled: ['Cancelled', '已取消'],
  'repeat-read': ['Repeated read of unchanged content', '重复读取未变更的内容'],
  'blocked-repeat': ['Redundant read declined', '已拦截重复读取'],
  'blocked-test-retry': ['Repeated failing test declined', '已拦截重复失败的测试'],
  'repeat-operation': ['Repeated local operation', '重复的本地操作'],
  'repeat-error': ['Same failure on unchanged inputs', '输入未变更时重复失败'],
  'tool-failure': ['Tool reported failure', '工具报告失败'],
  'repeat-prompt': ['Repeated task description', '重复的任务描述'],
  'scope': ['Outside the configured scope', '超出配置的修改范围'],
  'blocked-scope': ['Out-of-scope patch declined', '已拦截超出范围的补丁'],
  'possible-secret': ['Possible hardcoded secret', '疑似硬编码密钥'],
  'test-disabled': ['Disabled or skipped test', '禁用或跳过测试'],
  'check-suppression': ['Suppressed check', '抑制了检查'],
  'debug-trace': ['Debug statement', '调试语句'],
  'parse-error': ['Syntax analysis reported errors', '语法分析报告错误'],
  'wide-type': ['Broad type annotation', '宽泛类型标注'],
  'empty-handler': ['Empty exception handler', '空异常处理'],
  'high-complexity': ['High cyclomatic complexity', '较高的圈复杂度'],
  'deep-nesting': ['Deep nesting', '深层嵌套'],
  'review-large-function': ['Review complex, long function', '复查较长且复杂的函数'],
  'many-parameters': ['Many function parameters', '函数参数较多'],
  'duplicate-definition': ['Duplicate definition', '重复定义'],
  'possibly-unused-import': ['Possibly unused import', '疑似未使用的导入'],
  'possibly-unused-local': ['Possibly unused local variable', '疑似未使用的局部变量'],
  'review-abstraction': ['Review apparently unused abstraction', '复查疑似无调用的抽象'],
  'duplicate-body': ['Duplicate function body', '重复函数体'],
  'dependency-cycle': ['Circular import', '循环导入'],
  'existing-user-change': ['Touches a file with prior local edits', '涉及任务开始前已修改的文件'],
  'test-file-removed': ['Test file removed', '测试文件被删除'],
  'review-removed-test': ['Review removed or renamed test', '复查移除或重命名的测试'],
  'review-assertion-change': ['Review changed or removed assertion', '复查改动或移除的断言'],
  'blocked-test-integrity': ['Test integrity denial', '已拦截损害测试完整性的补丁'],
  'review-test-integrity': ['Review test integrity', '复查测试完整性'],
  'patch-unverified': ['Test patch needs review', '测试补丁需要人工复查'],
  'test-exception-used': ['Exact retry approval used', '已使用单次精确重试授权'],
  'test-exception-granted': ['Exact retry approved', '已批准一次精确重试'],
  'review-format-churn': ['Review widespread formatting changes', '复查范围较大的格式变更'],
  'recovery-exported': ['Recovery copy exported', '已导出恢复副本'],
  'budget-near-limit': ['Approaching managed budget', '接近受管理任务预算'],
  'ready-for-review': ['Evidence ready for review', '验收证据已就绪'],
  'check-failed': ['Matching project check failed', '匹配的项目检查失败'],
  'changed': ['Changes are being reviewed', '有待验收的变更'],
  'checkpoint': ['Checkpoint captured', '已建立检查点'],
  'no-checkpoint': ['No task checkpoint', '暂无任务检查点'],
  'review-sensitive-change': ['Review sensitive project change', '复查关键项目文件变更'],
  'file-budget': ['File change budget exceeded', '超出文件变更预算'],
  'dependency-budget': ['Dependency budget exceeded', '超出新增依赖预算'],
  'quota-reserve': ['Official quota reserve reached', '达到官方额度保留阈值'],
  'quota-unknown': ['Current official quota unavailable', '无法获取当前官方额度'],
  'task-token-budget': ['Task token budget reached', '达到任务 Token 预算'],
  'task-time-budget': ['Task duration budget reached', '达到任务时长预算'],
  'task-request-budget': ['Request budget reached', '达到请求次数预算'],
  'daily-token-budget': ['24-hour token budget reached', '达到 24 小时 Token 预算'],
  'weekly-token-budget': ['7-day token budget reached', '达到 7 天 Token 预算'],
  'repeated-scope-denials': ['Repeated out-of-scope denials', '重复拦截越界操作'],
  'observe': ['Observation policy saved', '已保存观察策略'],
  'balanced': ['Balanced policy saved', '已保存平衡策略'],
  'strict': ['Strict policy saved', '已保存严格策略'],
  'selected': ['Workspace selected', '已选择工作区'],
  'baseline': ['Task checkpoint captured', '已建立任务检查点'],
  'findings': ['Scan recorded findings', '扫描已记录发现'],
  'scan-completed': ['Scan completed', '扫描完成'],
  'scan-error': ['Background scan failed', '后台扫描失败'],
  'installed': ['Hooks merged', '已合并 Hooks'],
  'removed': ['Bgent hooks removed', '已移除 Bgent Hooks'],
  'passed': ['Check passed', '检查通过'],
  'failed': ['Failed', '失败'],
  'timed-out': ['Check timed out', '检查超时'],
  'completed': ['Completed', '已完成'],
  'interrupted': ['Interrupted', '已中断'],
  'accepted': ['Task acceptance recorded', '已记录任务验收'],
  'reopened': ['Task acceptance reopened', '已重新进入任务验收'],
};
export function codeLabel(code: string, t: Translate) {
  return messages[code] ? t(...messages[code]) : code;
}

