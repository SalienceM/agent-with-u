import type { WalkVersion } from './walkthroughStore';
import { isWalkthroughTestPath } from './walkthroughMainPaths';

interface Hint {
  caller: string; line: number; nearBase: number; target: string; first: number; last: number;
  name: string; method?: string;
}
const callNames = (line: string) => [...line.matchAll(/\b([\w$]+)\s*\.\s*([\w$]+)\s*\(/g)];
// 某些冻结文件没有可用语法树。只输出带源码位置的文本候选，绝不写入静态调用图。
export function sourceHints(base: WalkVersion, head: WalkVersion): Hint[] {
  const old = new Map(base.files.map(f => [f.path, f.text]));
  const classes = new Map<string, typeof head.files>();
  for (const file of head.files.filter(f => !isWalkthroughTestPath(f.path))) {
    const type = file.path.split('/').at(-1)!.replace(/\.java$/, '');
    const bucket = classes.get(type) ?? []; bucket.push(file); classes.set(type, bucket);
  }
  const indexed = new Map<string, typeof head.analysis.methods>();
  for (const m of head.analysis.methods) {
    const key = m.path + '#' + m.name, bucket = indexed.get(key) ?? []; bucket.push(m); indexed.set(key, bucket);
  }
  const located = new Map<string, { first: number; last: number; method?: string } | null>();
  function declaration(path: string, name: string, text: string) {
    const key = path + '#' + name;
    if (located.has(key)) return located.get(key);
    const recorded = indexed.get(key);
    if (recorded?.length === 1 && recorded[0].endLine > recorded[0].line) {
      const m = recorded[0], found = { first: m.line, last: m.endLine, method: m.id };
      located.set(key, found); return found;
    }
    const rows = text.split(/\r\n?|\n/);
    const pattern = new RegExp('^\\s*(?:(?:public|protected|private|static|final|synchronized|default|abstract)\\s+)*[\\w$.<>?,\\[\\] ]+\\s+'
      + name.replace(/\$/g, '\\$') + '\\s*\\(');
    const matches = rows.flatMap((line, i) => pattern.test(line) && !/^[\s]*(?:return|throw|if|else|new)\b/.test(line) ? [i] : []);
    let found = null;
    if (matches.length === 1) {
      const start = matches[0], open = rows.slice(start, start + 5).findIndex(line => line.includes('{'));
      if (open >= 0 && !rows.slice(start, start + open + 1).join(' ').split('{')[0].includes(';')) {
        const indent = rows[start].match(/^\s*/)?.[0] ?? '';
        const end = rows.slice(start + open + 1, start + 151).findIndex(line => line === indent + '}');
        if (end >= 0) found = { first: start + 1, last: start + open + end + 2 };
      }
    }
    located.set(key, found); return found;
  }
  const hints: Hint[] = [], seen = new Set<string>();
  for (const file of head.files) {
    const prior = old.get(file.path);
    if (prior === undefined || prior === file.text || isWalkthroughTestPath(file.path)) continue;
    const fields = new Map<string, Set<string>>();
    for (const m of file.text.matchAll(/\b([A-Z][\w$]*)\s+([a-z_$][\w$]*)\b/g)) {
      if (!classes.has(m[1])) continue;
      const types = fields.get(m[2]) ?? new Set(); types.add(m[1]); fields.set(m[2], types);
    }
    const original = prior.split(/\r\n?|\n/);
    const originalCalls = new Set(original.flatMap(line => callNames(line).map(m => m[1] + '.' + m[2])));
    const positions = new Map<string, number>();
    original.forEach((l, i) => { if (l.trim().length > 8) positions.set(l.trim(), i + 1); });
    const rows = file.text.split(/\r\n?|\n/);
    for (const [i, line] of rows.entries()) {
      if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) continue;
      for (const [, receiver, name] of callNames(line)) {
        if (originalCalls.has(receiver + '.' + name)) continue;
        const types = fields.get(receiver);
        const type = classes.has(receiver) ? receiver : types?.size === 1 ? [...types][0] : undefined;
        const matches = type && classes.get(type);
        if (!matches || matches.length !== 1) continue;
        const target = matches[0], key = [file.path, target.path, name].join('\n');
        if (seen.has(key) || target.path === file.path) continue;
        const decl = declaration(target.path, name, target.text);
        if (!decl) continue;
        const nearby = rows.slice(Math.max(0, i - 12), i + 13).map((s, j) => ({
          at: positions.get(s.trim()), distance: Math.abs(Math.max(0, i - 12) + j - i),
        })).filter(p => p.at !== undefined).sort((a, b) => a.distance - b.distance);
        seen.add(key);
        hints.push({ caller: file.path, line: i + 1, nearBase: nearby[0]?.at ?? Math.min(i + 1, original.length),
          target: target.path, name, ...decl });
      }
    }
  }
  const origins = new Map<string, Set<string>>();
  for (const h of hints) { const set = origins.get(h.target) ?? new Set(); set.add(h.caller); origins.set(h.target, set); }
  return hints.sort((a, b) => origins.get(b.target)!.size - origins.get(a.target)!.size ||
    Number(old.has(a.target)) - Number(old.has(b.target)) || a.line - b.line);
}
