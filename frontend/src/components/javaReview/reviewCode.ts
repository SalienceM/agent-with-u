import { useEffect, useMemo, useState } from 'react';
import { countColumn, EditorState, Text } from '@codemirror/state';
import { ensureSyntaxTree, foldable, getIndentation, IndentContext, indentNodeProp, indentUnit, syntaxTree } from '@codemirror/language';
import { javaLanguage } from '@codemirror/lang-java';
import { xmlLanguage } from '@codemirror/lang-xml';
import { StandardSQL } from '@codemirror/lang-sql';
import { jsonLanguage } from '@codemirror/lang-json';
import { yamlLanguage } from '@codemirror/lang-yaml';
import { parseMixed } from '@lezer/common';
import { highlightTree, tagHighlighter, tags as t } from '@lezer/highlight';

// Java 声明与其注解同级，避免把 @Mapper 后的接口和 @Select 后的方法当作续行。
const java = javaLanguage.configure({ props: [indentNodeProp.add({
  'Modifiers ClassDeclaration InterfaceDeclaration RecordDeclaration EnumDeclaration MethodDeclaration ConstructorDeclaration FieldDeclaration':
    context => context.baseIndent,
  BlockComment: context => /^\s*\*/.test(context.textAfter) ? context.baseIndent + 1 : null,
  TextBlock: () => null,
})] });
const mapper = xmlLanguage.configure({
  wrap: parseMixed(node => node.name === 'Text' || node.name === 'Cdata' ? { parser: StandardSQL.language.parser } : null),
});
const colors = tagHighlighter([
  { tag: [t.keyword, t.bool, t.null, t.self, t.standard(t.typeName)], class: 'keyword' },
  { tag: [t.string, t.character], class: 'string' },
  { tag: t.number, class: 'number' },
  { tag: t.comment, class: 'comment' },
  { tag: [t.typeName, t.className], class: 'type' },
  { tag: t.propertyName, class: 'property' },
  { tag: t.tagName, class: 'tag' },
  { tag: t.variableName, class: 'name' },
  { tag: t.definition(t.variableName), class: 'definition' },
]);

export function canReindent(file: string) { return /\.(java|xml|json)$/i.test(file); }
function languageFor(file: string, text: string[]) {
  if (/\.(java|kts?|gradle|groovy)$/i.test(file)) return java;
  if (/\.xml$/i.test(file)) return /mapper\.xml$/i.test(file) || text.some(line => /<mapper\b/i.test(line)) ? mapper : xmlLanguage;
  if (/\.sql$/i.test(file)) return StandardSQL.language;
  if (/\.json$/i.test(file)) return jsonLanguage;
  if (/\.ya?ml$/i.test(file)) return yamlLanguage;
}

export interface ReviewCode {
  state?: EditorState;
  tab: number;
  guide: number;
  indents?: Map<number, number>;
  properties: boolean;
  bindings: boolean;
}

// 由 CodeMirror 解析未插补空行的单侧原文。两侧 Diff 只共享显示行，绝不共用语法位置。
function initialCode(file: string, text: string[], indent: number): ReviewCode {
  const tab = indent || 4;
  const guide = indent || (text.some(line => /^  \S/.test(line)) ? 2 : 4);
  const code = { tab, guide, properties: /\.(properties|toml|conf|config|ini)$/i.test(file), bindings: /\.(xml|sql)$/i.test(file) };
  if (!text.length || text.length > 20_000 || text.some(line => line.length > 16_384)) return code;
  const language = languageFor(file, text);
  if (!language) return code;
  const doc = Text.of(text);
  if (doc.length > 2 * 1024 * 1024) return code;
  try {
    const state = EditorState.create({ doc, extensions: [
      EditorState.readOnly.of(true), EditorState.tabSize.of(tab), indentUnit.of(' '.repeat(tab)), language,
    ] });
    return { ...code, state };
  } catch { return code; }
}

export function useReviewCode(file: string, text: string[], indent: number): ReviewCode {
  const initial = useMemo(() => initialCode(file, text, indent), [file, text, indent]);
  const [ready, setReady] = useState<{ initial: ReviewCode; code: ReviewCode }>();
  useEffect(() => {
    if (!initial.state) return;
    let state = initial.state;
    const format = indent && canReindent(file);
    if (!format && syntaxTree(state).length === state.doc.length) return;
    const indents = new Map<number, number>();
    let context: IndentContext | undefined, number = 1, timer: number;
    // 大文件解析和重新缩进分片执行，切换文件时取消。缩进只影响显示，不改原始行或引用。
    const step = () => {
      try {
        if (!context) {
          if (!ensureSyntaxTree(state, state.doc.length, 5)) { timer = window.setTimeout(step, 8); return; }
          state = state.update({}).state;
          context = new IndentContext(state, { overrideIndentation: start => indents.get(start) ?? -1 });
        }
        if (format) {
          const deadline = performance.now() + 5;
          while (number <= state.doc.lines) {
            const line = state.doc.line(number++);
            const width = line.length <= 4096 ? getIndentation(context, line.from) : null;
            if (width != null && width <= 256) indents.set(line.from, width);
            if (performance.now() >= deadline) { timer = window.setTimeout(step, 8); return; }
          }
        }
        setReady({ initial, code: { ...initial, state, indents: format ? indents : undefined } });
      } catch { /* 语法服务不可用时保留原始缩进和已解析的部分。 */ }
    };
    timer = window.setTimeout(step, 0);
    return () => window.clearTimeout(timer);
  }, [initial, file, indent]);
  return ready?.initial === initial ? ready.code : initial;
}

interface Token { start: number; end: number; kind: string }
function properties(text: string): Token[] {
  if (/^\s*[#!;]/.test(text)) return [{ start: 0, end: text.length, kind: 'comment' }];
  const pair = /^\s*([^\s=:]+)\s*[:=]\s*/.exec(text);
  if (!pair) return [];
  const start = pair[0].length;
  return [
    { start: text.indexOf(pair[1]), end: text.indexOf(pair[1]) + pair[1].length, kind: 'property' },
    { start, end: text.length, kind: /^[-+]?\d+(\.\d+)?$/.test(text.slice(start)) ? 'number' : 'string' },
  ];
}

function lineTokens(state: EditorState, from: number, text: string, bindings: boolean) {
  const tree = syntaxTree(state);
  const tokens: Token[] = [];
  highlightTree(tree, colors, (a, b, kind) => {
    let start = Math.max(0, a - from);
    const end = Math.min(text.length, b - from);
    if (kind === 'definition') {
      const parent = tree.resolveInner(a, 1).parent?.name || '';
      kind = /^(Method|Constructor)Declaration$/.test(parent) ? 'method'
        : /^(Class|Interface|Enum|Record)Declaration$/.test(parent) ? 'type' : 'name';
    }
    if (kind === 'name') {
      if (text[start - 1] === '@') { start--; kind = 'annotation'; }
      else if (/^[A-Z][A-Z0-9_]+$/.test(text.slice(start, end))) kind = 'constant';
      else return;
    }
    tokens.push({ start, end, kind });
  }, from, from + text.length);
  if (!bindings || !/[#$]\{/.test(text)) return tokens;
  // MyBatis 参数作为整体着色，注释和字符串中的同形文本仍按其宿主显示。
  const result: Token[] = [];
  let i = 0;
  for (const match of text.matchAll(/[#$]\{[^{}]*\}/g)) {
    const start = match.index!, end = start + match[0].length;
    while (i < tokens.length && tokens[i].end <= start) result.push(tokens[i++]);
    if (i < tokens.length && tokens[i].start <= start && tokens[i].end >= end) continue;
    while (i < tokens.length && tokens[i].start < end) i++;
    result.push({ start, end, kind: 'constant' });
  }
  return result.concat(tokens.slice(i));
}

export function reviewLine(code: ReviewCode, num: number, text: string) {
  const leading = /^[ \t]*/.exec(text)![0];
  let width = countColumn(leading, code.tab);
  let tokens: Token[] = [], foldEnd = 0;
  try {
    const { state } = code;
    if (state && text.length <= 4096) {
      const { from, to } = state.doc.line(num + 1);
      width = code.indents?.get(from) ?? width;
      tokens = lineTokens(state, from, text, code.bindings);
      const fold = foldable(state, from, to);
      if (fold) foldEnd = state.doc.lineAt(fold.to).number - 1;
    } else if (code.properties && text.length <= 4096) tokens = properties(text);
  } catch { /* 单行异常不阻止阅读或定位。 */ }
  return { leading, width, tokens: tokens.length <= 256 ? tokens : [], foldEnd };
}
