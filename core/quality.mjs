import { Parser, Language } from 'web-tree-sitter';
import { createRequire } from 'node:module';
import { extname } from 'node:path';
import { digest } from './store.mjs';

const resolveModule = createRequire(import.meta.url).resolve;
const languages = {
  '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'javascript',
  '.mjs': 'javascript', '.cjs': 'javascript', '.rs': 'rust', '.py': 'python',
};
const functionNodes = new Set(['function_declaration', 'function_expression', 'arrow_function',
  'generator_function_declaration', 'function_definition', 'function_item', 'method_definition', 'closure_expression']);
const branchNodes = new Set(['if_statement', 'if_expression', 'elif_clause', 'for_statement', 'for_expression',
  'while_statement', 'while_expression', 'catch_clause', 'except_clause', 'case_clause', 'match_arm',
  'ternary_expression', 'conditional_expression']);
const nesting = new Set(['if_statement', 'if_expression', 'for_statement', 'for_expression',
  'while_statement', 'while_expression', 'try_statement', 'match_expression', 'match_statement']);
const identifier = new Set(['identifier', 'type_identifier', 'property_identifier', 'shorthand_property_identifier',
  'field_identifier', 'shorthand_property_identifier_pattern']);
const secret = /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|password|client[_-]?secret)\s*[:=]\s*['"][^'"\r\n]{12,}['"]/i;

const grammar = new Map();
let ready;
async function parserFor(lang) {
  ready ??= Parser.init();
  await ready;
  if (!grammar.has(lang)) {
    grammar.set(lang, Language.load(resolveModule('tree-sitter-wasms/out/tree-sitter-' + lang + '.wasm')));
  }
  const parser = new Parser();
  parser.setLanguage(await grammar.get(lang));
  return parser;
}

export const isTest = (path) => /(?:^|\/)(?:tests?\/|test_[^/]+\.py$)|(?:[._-](?:test|spec)\.[^/]+|_test\.py)$/i.test(path);
export const supported = (path) => Boolean(languages[extname(path).toLowerCase()]);
const normalized = (value) => value.replace(/\s+/g, '');
const lineAt = (node) => node.startPosition.row + 1;

export async function analyzeFile(path, source) {
  const lang = languages[extname(path).toLowerCase()];
  if (!lang) return {findings: [], functions: [], imports: [], tests: [], assertions: []};
  const findings = [];
  const functions = [];
  const imports = [];
  const tests = [];
  const assertions = [];
  const report = (code, line, sample, value) => {
    findings.push({code, line, evidence: digest(normalized(sample)).slice(0, 24), value});
  };

  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (secret.test(line)) report('possible-secret', index + 1, line.replace(/(['"]).*\1/, '<redacted>'));
    if (/\b(?:test|it|describe)\s*\.\s*(?:skip|todo)\b|\b(?:pytest\.mark\.skip\w*|pytest\.skip|unittest\.skip\w*)\b|#\s*\[\s*ignore\b/.test(line)) {
      report('test-disabled', index + 1, line);
    }
    if (/eslint-disable|@ts-nocheck|\bnoqa\b|#\s*type:\s*ignore|#!?\[\s*allow\s*\(/.test(line)) {
      report('check-suppression', index + 1, line);
    }
    if (/\b(?:debugger\s*;|console\.debug\s*\(|dbg!\s*\(|breakpoint\s*\()/.test(line)) {
      report('debug-trace', index + 1, line);
    }
  }

  const parser = await parserFor(lang);
  const tree = parser.parse(source);
  if (!tree) {
    parser.delete();
    throw Error('Parser did not return a tree.');
  }
  try {
    if (tree.rootNode.hasError) report('parse-error', 1, 'parse');
    const pending = [{node: tree.rootNode, current: null, depth: 0}];
    const imported = [];
    const counts = new Map();
    const seenDefinitions = new Set();
    const interfaces = new Map();
    while (pending.length) {
      const {node, current, depth} = pending.pop();
      let scope = current;
      let level = depth;
      if (functionNodes.has(node.type)) {
        const name = node.childForFieldName('name')?.text ??
          node.parent?.childForFieldName('name')?.text ?? 'anonymous';
        const body = node.childForFieldName('body');
        scope = {name, line: lineAt(node), complexity: 1, level: 0, size: node.endPosition.row - node.startPosition.row + 1};
        functions.push(scope);
        level = 0;
        const parameters = node.childForFieldName('parameters');
        if (parameters?.namedChildCount > 6) report('many-parameters', scope.line, name, parameters.namedChildCount);
        if (body && body.namedChildCount >= 4 && body.text.length >= 100) scope.signature = digest(normalized(body.text));
        if (/^(?:test_|test[A-Z])/.test(name) || /#\s*\[\s*test\s*\]\s*$/.test(source.slice(Math.max(0, node.startIndex - 100), node.startIndex))) tests.push(name);
        if (name !== 'anonymous' && node.parent?.type === tree.rootNode.type) {
          if (seenDefinitions.has(name)) report('duplicate-definition', scope.line, name);
          seenDefinitions.add(name);
        }
      }
      if (scope && (branchNodes.has(node.type) || ['&&', '||', '??'].includes(node.type))) scope.complexity++;
      if (scope && nesting.has(node.type)) scope.level = Math.max(scope.level, ++level);
      if (identifier.has(node.type)) counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
      if (node.type === 'predefined_type' && node.text === 'any') {
        report('wide-type', lineAt(node), node.parent?.text ?? node.text);
      }
      if (node.type === 'catch_clause' || node.type === 'except_clause') {
        const body = node.childForFieldName('body') ?? node.namedChildren.find((child) => child.type === 'block');
        if (body && body.namedChildren.every((child) => ['comment', 'pass_statement'].includes(child.type))) {
          report('empty-handler', lineAt(node), node.text);
        }
      }
      if (node.type === 'interface_declaration' || node.type === 'trait_item') {
        const name = node.childForFieldName('name')?.text;
        if (name) interfaces.set(name, lineAt(node));
      }
      if (node.type === 'import_statement' || node.type === 'import_from_statement' || node.type === 'use_declaration') {
        const from = node.childForFieldName('source')?.text?.slice(1, -1);
        if (from?.startsWith('.')) imports.push(from);
        if (lang === 'python' && node.type === 'import_from_statement') {
          const name = node.childForFieldName('module_name')?.text;
          if (name?.startsWith('.')) imports.push(name);
        }
        if (lang === 'rust' && /^use crate::/.test(node.text)) {
          const module = /^use crate::((?:\w+::)*\w+)/.exec(node.text)?.[1];
          if (module?.includes('::')) imports.push('crate::' + module.split('::').slice(0, -1).join('::'));
        }
      }
      if (node.type === 'import_specifier') {
        const name = (node.childForFieldName('alias') ?? node.childForFieldName('name'))?.text;
        if (name) imported.push([name, lineAt(node)]);
      }
      if (node.type === 'import_clause') {
        const name = node.namedChildren.find((child) => child.type === 'identifier')?.text;
        if (name) imported.push([name, lineAt(node)]);
      }
      if (node.type === 'variable_declarator') {
        const name = node.childForFieldName('name');
        if (name?.type === 'identifier' && ['statement_block', 'block'].includes(node.parent?.parent?.type) &&
          !name.text.startsWith('_')) imported.push([name.text, lineAt(node), 'possibly-unused-local']);
      }
      if (node.type === 'call_expression') {
        const callee = node.childForFieldName('function')?.text;
        if (/^(?:expect|assert(?:\.[\w.]+)?|self\.assert\w+)$/.test(callee ?? '')) {
          const enclosing = callee === 'expect' ? node.parent?.parent : node;
          assertions.push(digest(normalized(enclosing?.text ?? node.text)));
        }
        if (/^(?:test|it)(?:\.(?:skip|todo|only))?$/.test(callee ?? '')) {
          const title = node.childForFieldName('arguments')?.namedChild(0);
          if (title?.type === 'string') tests.push(digest(title.text));
        }
      }
      if (node.type === 'assert_statement' || (node.type === 'macro_invocation' && /^assert(?:_eq|_ne)?!/.test(node.text))) {
        assertions.push(digest(normalized(node.text)));
      }
      for (let index = node.childCount - 1; index >= 0; index--) {
        const child = node.child(index);
        if (child && (child.isNamed || ['&&', '||', '??'].includes(child.type))) pending.push({node: child, current: scope, depth: level});
      }
    }
    for (const [name, line, code] of imported) {
      if (counts.get(name) === 1) report(code ?? 'possibly-unused-import', line, name);
    }
    for (const [name, line] of interfaces) {
      if (counts.get(name) === 1) report('review-abstraction', line, name);
    }
    for (const fn of functions) {
      if (fn.complexity >= 12) report('high-complexity', fn.line, fn.name + fn.complexity, fn.complexity);
      if (fn.level >= 5) report('deep-nesting', fn.line, fn.name + fn.level, fn.level);
      if (fn.size >= 100 && fn.complexity >= 6) report('review-large-function', fn.line, fn.name, fn.size);
    }
    return {findings, functions, imports, tests, assertions};
  } finally {
    tree.delete();
    parser.delete();
  }
}

