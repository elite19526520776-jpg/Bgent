import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const choices = {
  scope: ['修改前确认任务范围，保留用户现有修改。范围扩大前先说明理由并征求同意。', 'Confirm task scope before editing and preserve existing user changes. Ask before expanding it.'],
  reuse: ['优先复用已有实现和依赖。新增模块、依赖或重构前说明与任务的关系。', 'Reuse existing code and dependencies. Justify new modules, dependencies, and refactors against the task.'],
  retry: ['重复命令或测试前，说明发生了什么变化。连续出现同一错误时，先保留证据并重新诊断。', 'Identify what changed before retrying a command or test. Capture evidence and diagnose recurring failures.'],
  verify: ['按验收标准运行适用的测试和构建，报告实际退出码、失败和未验证部分。保留已有测试及安全检查。', 'Run applicable checks against the acceptance criteria. Report actual exit codes, failures, and verification gaps. Preserve tests and security checks.'],
  privacy: ['命令输出、测试证据和日志中保留定位所需的最少信息，避免记录凭据或私有内容。', 'Retain the minimum diagnostic evidence. Keep credentials and private content out of logs and reports.'],
};

export function renderRules({language, selections}) {
  if (!Array.isArray(selections)) throw Error('Choose the rules to generate.');
  const items = [...new Set(selections)].filter((key) => Object.hasOwn(choices, key));
  if (!items.length) throw Error('Choose at least one rule.');
  return '# AGENTS.md\n\n' + items.map((key) => '- ' + choices[key][language === 'zh' ? 0 : 1]).join('\n') + '\n';
}

export function generateRules(root, options) {
  const path = join(root, 'AGENTS.md');
  writeFileSync(path, renderRules(options), {flag: 'wx'});
  return path;
}

