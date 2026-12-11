import type { SyntaxNode } from '@lezer/common';
import { parser } from '@lezer/java';
import { JavaFlowCollector } from './javaFlowExtract';
import type { IndexedJavaFlow } from './javaFlowTypes';

export interface WalkSource { path: string; text: string }
export interface WalkMethod {
  id: string; name: string; owner: string; path: string;
  line: number; endLine: number; signature: string; sourceHash?: string;
}
export interface WalkCall {
  callerId: string; calleeId: string; path: string; line: number; column: number;
  expression: string; certainty: 'direct' | 'candidate'; guard?: string;
  expressionHash?: string; guardHash?: string; relativeLine?: number; siteContext?: string;
}
export interface JavaAnalysis { methods: WalkMethod[]; calls: WalkCall[]; warnings: string[]; flow?: IndexedJavaFlow }
export interface WalkCallDelta { status: 'added' | 'removed' | 'unchanged' | 'modified' | 'unverified'; base?: WalkCall; head?: WalkCall }
export interface WalkMethodDelta { id: string; base?: WalkMethod; head?: WalkMethod; incoming: WalkCallDelta[]; changed: boolean; sampleOnly?: boolean }

const limits = { files: 256, fileChars: 512 * 1024, totalChars: 2 * 1024 * 1024, methods: 3000, calls: 10000, depth: 100 };
const typeDeclarations = new Set(['ClassDeclaration', 'InterfaceDeclaration', 'EnumDeclaration']);
const valueTypes = new Set(['PrimitiveType', 'TypeName', 'ScopedTypeName', 'ArrayType', 'GenericType', 'AnnotatedType', 'CatchType', 'var']);
const newScopes = new Set(['Block', 'ConstructorBody', 'ForStatement', 'EnhancedForStatement', 'CatchClause', 'TryWithResourcesStatement', 'SwitchBlock']);

function* children(node: SyntaxNode): Iterable<SyntaxNode> {
  for (let child = node.firstChild; child; child = child.nextSibling) yield child;
}

function firstType(node: SyntaxNode): SyntaxNode | null {
  for (const child of children(node)) if (valueTypes.has(child.name)) return child;
  return null;
}

function digest(value: string): string {
  // 双散列只用于识别冻结文本的变化，源位置始终来自该侧语法树。
  let a = 2166136261, b = 5381;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ value.charCodeAt(i);
  }
  return [value.length, a >>> 0, b >>> 0].join('.');
}

const excerpt = (s: string, size: number) => s.length > size ? s.slice(0, size - 1) + '…' : s;
const qualified = (prefix: string, name: string) => prefix ? prefix + '.' + name : name;

class JavaFile {
  readonly lines = [0];
  readonly imports = new Map<string, string>();
  readonly wildcards: string[] = [];
  readonly staticImports: string[] = [];
  readonly tree: SyntaxNode;
  pkg = '';

  constructor(readonly source: WalkSource) {
    for (let i = 0; i < source.text.length; i++) {
      const code = source.text.charCodeAt(i);
      if (code === 10 || (code === 13 && source.text.charCodeAt(i + 1) !== 10)) this.lines.push(i + 1);
    }
    this.tree = parser.parse(source.text).topNode;
    for (const decl of children(this.tree)) {
      if (decl.name !== 'PackageDeclaration' && decl.name !== 'ImportDeclaration') continue;
      const name = this.text(decl.getChild('ScopedIdentifier') ?? decl.getChild('Identifier')).replace(/\s/g, '');
      if (decl.name === 'PackageDeclaration') this.pkg = name;
      else if (decl.getChild('static')) this.staticImports.push(name + (decl.getChild('Asterisk') ? '.*' : ''));
      else if (decl.getChild('Asterisk')) this.wildcards.push(name);
      else this.imports.set(name.split('.').pop()!, name);
    }
  }

  text(node: SyntaxNode | null): string { return node ? this.source.text.slice(node.from, node.to) : ''; }
  position(offset: number): {line: number; column: number} {
    let lo = 0, hi = this.lines.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.lines[mid] > offset) hi = mid; else lo = mid;
    }
    return { line: lo + 1, column: offset - this.lines[lo] + 1 };
  }
}

interface Owner {
  name: string; file: JavaFile; body: SyntaxNode; fields: Map<string, string>;
  parent?: Owner; hasBase: boolean; typeParams: Set<string>; methods: Map<string, Decl[]>;
}
interface Decl {
  method: WalkMethod; owner: Owner; body: SyntaxNode | null; params: Map<string, string>;
  arity: number; spread: boolean; isStatic: boolean; typeParams: Set<string>;
}

function typeParameters(file: JavaFile, decl: SyntaxNode): Set<string> {
  return new Set(decl.getChild('TypeParameters')?.getChildren('TypeParameter').map(p => file.text(p.getChild('Definition'))));
}

// 只保留声明中的类型。无类型、数组和 var 都遮蔽同名字段或类。
function binding(file: JavaFile, node: SyntaxNode): string {
  const type = firstType(node);
  if (!type || type.name === 'ArrayType' || type.name === 'var' || node.getChild('Dimension')) return '';
  return file.text(type).split('<')[0].replace(/\s/g, '');
}

function variables(file: JavaFile, declaration: SyntaxNode, scope: Map<string, string>): void {
  const type = binding(file, declaration);
  for (const item of declaration.getChildren('VariableDeclarator')) {
    const name = file.text(item.getChild('Definition'));
    if (name) scope.set(name, item.getChild('Dimension') ? '' : type);
  }
}

function targets(raw: string, owner: Owner, owners: Map<string, Owner>): Owner[] {
  if (!raw) return [];
  const { file } = owner;
  const parts = raw.split('.');
  for (let enclosing: Owner | undefined = owner; enclosing; enclosing = enclosing.parent) {
    if (enclosing.typeParams.has(parts[0])) return [];
    const match = owners.get(qualified(enclosing.name, raw));
    if (match) return [match];
  }
  const imported = file.imports.get(parts[0]);
  if (imported) {
    const match = owners.get([imported, ...parts.slice(1)].join('.'));
    return match ? [match] : [];
  }
  const samePackage = owners.get(qualified(file.pkg, raw));
  if (samePackage) return [samePackage];
  if (parts.length > 1 && owners.has(raw)) return [owners.get(raw)!];
  return file.wildcards.flatMap(pkg => owners.get(qualified(pkg, raw)) ?? []);
}

function methodDecl(owner: Owner, node: SyntaxNode, owners: Map<string, Owner>): Decl | null {
  const file = owner.file;
  const definition = node.getChild('Definition');
  const name = file.text(definition);
  const formals = node.getChild('FormalParameters');
  if (!definition || !name || !formals) return null;
  const params = new Map<string, string>();
  const types: string[] = [], identityTypes: string[] = [];
  const typeParams = typeParameters(file, node);
  const genericNames = new Set(typeParams);
  for (let scope: Owner | undefined = owner; scope; scope = scope.parent) {
    for (const n of scope.typeParams) genericNames.add(n);
  }
  function identityType(arg: string): string {
    return arg.replace(/[\p{ID_Start}$_][\p{ID_Continue}$]*(?:\.[\p{ID_Start}$_][\p{ID_Continue}$]*)*/gu, ref => {
      const [first, ...rest] = ref.split('.');
      if (genericNames.has(first)) return ref;
      const known = targets(ref, owner, owners);
      if (known.length === 1) return known[0].name;
      const imported = file.imports.get(first);
      if (imported) return [imported, ...rest].join('.');
      return ref;
    }).replace(/\s+/g, '');
  }
  let spread = false;
  for (const arg of children(formals)) {
    if (arg.name !== 'FormalParameter' && arg.name !== 'SpreadParameter') continue;
    const rest = arg.name === 'SpreadParameter';
    const raw = file.text(firstType(arg)).trim().replace(/\s+/g, ' ');
    const dimensions = arg.getChildren('Dimension').length;
    types.push(raw + '[]'.repeat(dimensions) + (rest ? '...' : ''));
    identityTypes.push(identityType(raw) + '[]'.repeat(dimensions + Number(rest)));
    const param = arg.getChild('Definition') ?? arg.getChild('VariableDeclarator')?.getChild('Definition') ?? null;
    params.set(file.text(param), rest ? '' : binding(file, arg));
    spread ||= rest;
  }
  const signature = name + '(' + types.join(', ') + ')';
  const constructor = node.name === 'ConstructorDeclaration';
  const method: WalkMethod = {
    id: owner.name + '#' + (constructor ? '<init>' : name) + '(' + identityTypes.join(',') + ')',
    name, owner: owner.name, path: file.source.path, signature,
    line: file.position(definition.from).line, endLine: file.position(Math.max(node.from, node.to - 1)).line,
    sourceHash: digest(file.text(node).replace(/\r\n?/g, '\n')),
  };
  return { method, owner, arity: types.length, params, spread, typeParams,
    body: node.getChild('Block') ?? node.getChild('ConstructorBody'),
    isStatic: !!node.getChild('Modifiers')?.getChild('static') };
}

export function analyzeJava(sources: WalkSource[]): JavaAnalysis {
  const methods: WalkMethod[] = [], calls: WalkCall[] = [];
  const notices = new Set<string>();
  const owners = new Map<string, Owner>(), duplicates = new Set<string>();
  const truncatedOwners = new Set<Owner>();
  const declarations: Decl[] = [];
  let total = 0, parseFailures = 0, skipped = 0, unresolved = 0, ambiguous = 0, omittedScopes = 0;
  let unresolvedExample = '';
  function warn(s: string) { if (notices.size < 8) notices.add(s); }

  function collect(file: JavaFile, node: SyntaxNode, parent?: Owner, depth = 0): void {
    if (depth > limits.depth) { warn('嵌套层数超过上限，已跳过更深的类型。'); return; }
    const simple = file.text(node.getChild('Definition'));
    const body = node.getChild('ClassBody') ?? node.getChild('InterfaceBody') ?? node.getChild('EnumBody');
    if (!simple || !body) return;
    const name = qualified(parent?.name ?? file.pkg, simple);
    const owner: Owner = { name, body, file, parent, fields: new Map(), methods: new Map(), typeParams: typeParameters(file, node),
      hasBase: !!(node.getChild('Superclass') ?? node.getChild('SuperInterfaces') ?? node.getChild('ExtendsInterfaces')) };
    if (owners.has(name)) duplicates.add(name);
    else owners.set(name, owner);
    for (const member of children(body)) if (typeDeclarations.has(member.name)) collect(file, member, owner, depth + 1);
  }

  for (const source of sources.slice(0, limits.files)) {
    if (!source.path.endsWith('.java') || source.text.length > limits.fileChars || total + source.text.length > limits.totalChars) {
      skipped++; continue;
    }
    total += source.text.length;
    let file: JavaFile;
    try { file = new JavaFile(source); }
    catch { parseFailures++; warn('解析失败，已跳过 ' + source.path); continue; }
    const cursor = file.tree.cursor();
    let valid = true;
    do { if (cursor.type.isError) { valid = false; break; } } while (cursor.next());
    if (!valid) {
      parseFailures++;
      warn('语法无法完整解析，已跳过 ' + source.path + ':' + file.position(cursor.from).line);
      continue;
    }
    for (const node of children(file.tree)) if (typeDeclarations.has(node.name)) collect(file, node);
  }
  for (const name of duplicates) owners.delete(name);
  if (duplicates.size) warn('有 ' + duplicates.size + ' 个重复的限定类型名，已跳过这些类型。');

  function addMembers(owner: Owner, body: SyntaxNode): void {
    for (const node of children(body)) {
      if (node.name === 'EnumBodyDeclarations') { addMembers(owner, node); continue; }
      if (node.name === 'FieldDeclaration' || node.name === 'ConstantDeclaration') {
        variables(owner.file, node, owner.fields);
        if (node.getChildren('VariableDeclarator').some(v => v.getChild('AssignOp'))) omittedScopes++;
      } else if (node.name === 'MethodDeclaration' || node.name === 'ConstructorDeclaration') {
        if (declarations.length >= limits.methods) {
          truncatedOwners.add(owner); warn('方法达到 ' + limits.methods + ' 个上限，索引为部分结果。'); continue;
        }
        const decl = methodDecl(owner, node, owners);
        if (!decl) continue;
        declarations.push(decl);
        methods.push(decl.method);
        if (node.name === 'MethodDeclaration') {
          const overloads = owner.methods.get(decl.method.name) ?? [];
          overloads.push(decl);
          owner.methods.set(decl.method.name, overloads);
        }
      } else if (['Block', 'StaticInitializer', 'EnumConstant'].includes(node.name)) omittedScopes++;
    }
  }
  for (const owner of owners.values()) addMembers(owner, owner.body);
  let visitedCalls = 0;
  const flow = new JavaFlowCollector();
  function scan(decl: Decl): void {
    if (!decl.body) return;
    const owner = decl.owner, file = owner.file;
    const scopes = [decl.params];
    function resolveType(raw: string): Owner[] {
      return decl.typeParams.has(raw.split('.')[0]) ? [] : targets(raw, owner, owners);
    }
    function lookup(name: string): Owner[] | undefined {
      for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(name)) return resolveType(scopes[i].get(name)!);
      for (let outer: Owner | undefined = owner; outer; outer = outer.parent) {
        if (outer.fields.has(name)) return targets(outer.fields.get(name)!, outer, owners);
      }
      return undefined;
    }
    function receiverTypes(receiver: SyntaxNode | null): { possible: Owner[]; staticOnly: boolean } {
      if (!receiver) return { possible: [owner], staticOnly: false };
      let node: SyntaxNode = receiver;
      while (node.name === 'ParenthesizedExpression') {
        const inner = [...children(node)].find(n => !['(', ')', 'LineComment', 'BlockComment'].includes(n.name));
        if (!inner) return { possible: [], staticOnly: false };
        node = inner;
      }
      if (node.name === 'CastExpression') {
        const close = node.getChild(')');
        const types = [...children(node)].filter(n => close && n.to <= close.from && valueTypes.has(n.name));
        return { possible: types.length === 1 ? resolveType(binding(file, node)) : [], staticOnly: false };
      }
      if (node.name === 'ObjectCreationExpression' && !node.getChild('ClassBody')) {
        return { possible: resolveType(binding(file, node)), staticOnly: false };
      }
      if (!['Identifier', 'this', 'FieldAccess'].includes(node.name)) return { possible: [], staticOnly: false };
      const path = file.text(node).replace(/\s/g, '').split('.');
      if (path.length > 32 || !path.every(p => /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(p))) {
        return { possible: [], staticOnly: false };
      }
      const value = path[0] === 'this' ? [owner] : lookup(path[0]);
      let staticOnly = value === undefined, consumed = 1;
      let possible: Owner[] = value ?? [];
      // 先按变量/字段查找。只有开头未绑定时，才允许包名或类型名作为静态限定符。
      if (value === undefined) {
        possible = resolveType(path[0]);
        while (!possible.length && consumed < path.length) possible = resolveType(path.slice(0, ++consumed).join('.'));
      }
      for (const part of path.slice(consumed)) {
        const fields = possible.filter(o => o.fields.has(part));
        if (fields.length) {
          possible = fields.flatMap(o => targets(o.fields.get(part)!, o, owners));
          staticOnly = false;
        } else {
          possible = staticOnly ? possible.flatMap(o => owners.get(qualified(o.name, part)) ?? []) : [];
        }
      }
      return { possible: [...new Set(possible)], staticOnly };
    }
    function invocation(node: SyntaxNode, guard: string, guardHash: string): void {
      const methodName = node.getChild('MethodName'), args = node.getChild('ArgumentList');
      if (!args || !methodName) return;
      const n = file.text(methodName);
      const argumentNodes = [...children(args)].filter(c => !['(', ')', ',', 'LineComment', 'BlockComment'].includes(c.name));
      const count = argumentNodes.length;
      const dot = node.getChild('.');
      const receiver = dot ? node.firstChild : null;
      let { possible, staticOnly } = receiverTypes(receiver);
      if (!receiver && !owner.hasBase && !owner.methods.has(n)) {
        const imports = file.staticImports.filter(s => s.endsWith('.' + n) || s.endsWith('.*'));
        if (imports.length) {
          possible = [...new Set(imports.flatMap(s => owners.get(s.slice(0, s.lastIndexOf('.'))) ?? []))];
          staticOnly = true;
        }
      }
      const matches = possible.flatMap(o => o.methods.get(n) ?? []).filter(m =>
        (!staticOnly || m.isStatic) && (m.spread ? count >= m.arity - 1 : m.arity === count));
      if (!matches.length) {
        unresolved++;
        if (!unresolvedExample) unresolvedExample = file.source.path + ':' + file.position(methodName.from).line;
        return;
      }
      const certainty = matches.length === 1 && possible.length === 1 && !matches[0].owner.hasBase &&
        !truncatedOwners.has(matches[0].owner) ? 'direct' : 'candidate';
      if (certainty === 'candidate') ambiguous++;
      const expression = file.text(node);
      const expressionHash = digest(expression.replace(/\r\n?/g, '\n'));
      const position = file.position(node.from);
      const parent = node.parent;
      const context = parent ? parent.name + ':' + file.source.text.slice(Math.max(parent.from, node.from - 128), node.from)
        + '()' + file.source.text.slice(node.to, Math.min(node.to + 128, parent.to)) : '';
      for (const match of matches) {
        if (calls.length >= limits.calls) { warn('调用点达到 ' + limits.calls + ' 个上限，索引为部分结果。'); break; }
        calls.push({ callerId: decl.method.id, calleeId: match.method.id, path: file.source.path, ...position,
          certainty, expression: excerpt(expression, 600), expressionHash,
          guard: guard || undefined, guardHash,
          relativeLine: position.line - decl.method.line, siteContext: digest(context.trim() + ':' + file.text(receiver)) });
      }
    }
    function visit(node: SyntaxNode, guard: string, guardHash: string, depth: number): void {
      if (depth > limits.depth) { warn('语法嵌套超过上限，已跳过更深的表达式。'); return; }
      if (typeDeclarations.has(node.name) || ['ClassBody', 'LambdaExpression', 'MethodReference'].includes(node.name)) {
        omittedScopes++; return;
      }
      if (node.name === 'ExplicitConstructorInvocation' || node.name === 'ObjectCreationExpression') {
        warn('构造器调用未计入入边；构造器体中的普通方法调用仍可定位。');
      }
      const scope = newScopes.has(node.name);
      if (scope) scopes.push(new Map());
      const local = scopes[scopes.length - 1];
      if (node.name === 'LocalVariableDeclaration') variables(file, node, local);
      if (['CatchFormalParameter', 'ForSpec', 'Resource'].includes(node.name)) {
        const name = node.getChild('Definition');
        if (name) local.set(file.text(name), binding(file, node));
      }
      if (node.name === 'MethodInvocation') {
        if (++visitedCalls > limits.calls || calls.length >= limits.calls) {
          warn('调用点达到 ' + limits.calls + ' 个上限，索引为部分结果。'); return;
        }
        invocation(node, guard, guardHash);
      }
      const control = ['IfStatement', 'WhileStatement', 'ForStatement', 'EnhancedForStatement'].includes(node.name)
        ? node.getChild('ParenthesizedExpression') ?? node.getChild('ForSpec') : null;
      let otherwise = false;
      for (const child of children(node)) {
        if (child.name === 'else') otherwise = true;
        let nextGuard = guard, nextHash = guardHash;
        if (control && child.from >= control.to && child.name !== 'else') {
          const condition = (otherwise ? 'else ' : '') + file.text(node.firstChild) + ' ' + file.text(control);
          nextGuard = excerpt([guard, condition].filter(Boolean).join(' → '), 300);
          nextHash = digest(guardHash + ':' + condition);
        }
        visit(child, nextGuard, nextHash, depth + 1);
      }
      if (scope) scopes.pop();
    }
    const start = calls.length;
    visit(decl.body, '', '', 0);
    const modifiers = decl.body.parent?.getChild('Modifiers');
    // 仅允许同类的 private void 零参数、无注解和无同步语义的方法参与提取折叠。
    const helper = !!modifiers && [...children(modifiers)].every(n => n.name === 'private') &&
      file.text(decl.body.parent?.getChild('void') ?? decl.body.parent?.getChild('VoidType') ?? null) === 'void' &&
      decl.arity === 0;
    flow.method(file, decl.method, decl.body, calls.slice(start), helper);
  }
  for (const decl of declarations) scan(decl);
  const warnings = [...notices];
  skipped += Math.max(0, sources.length - limits.files);
  if (skipped) warnings.push('有 ' + skipped + ' 份文件超出 Java 分析范围或大小上限。');
  if (parseFailures) warnings.push('当前 Java 语法解析器未覆盖 ' + parseFailures + ' 份文件。');
  if (unresolved) warnings.push(unresolved + ' 处调用无法绑定到所选源码中的声明，首处位于 ' + unresolvedExample + '。');
  if (ambiguous) warnings.push(ambiguous + ' 处调用存在重载、继承或接收类型歧义，列为候选。');
  if (omittedScopes) warnings.push('已略过 ' + omittedScopes + ' 处初始化、延迟执行或局部类型等范围。');
  return { methods, calls, warnings, flow: flow.data };
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const existing = groups.get(id);
    if (existing) existing.push(item); else groups.set(id, [item]);
  }
  return groups;
}

function compareIncoming(base: WalkCall[], head: WalkCall[]): WalkCallDelta[] {
  const pairs = new Map<WalkCall, WalkCallDelta>();
  const used = new Set<WalkCall>();
  const expr = (call: WalkCall) => call.expressionHash ?? call.expression;
  const guard = (call: WalkCall) => call.guardHash ?? call.guard ?? '';
  function pairBy(key: (call: WalkCall) => string, status: 'unchanged' | 'modified', unique: boolean,
    eligible: (call: WalkCall) => boolean = () => true): void {
    const old = groupBy(base.filter(c => !used.has(c) && eligible(c)), key);
    const next = groupBy(head.filter(c => !pairs.has(c) && eligible(c)), key);
    for (const [k, after] of next) {
      const before = old.get(k);
      if (!before || (unique && (after.length !== 1 || before.length !== 1))) continue;
      for (let i = 0; i < Math.min(before.length, after.length); i++) {
        used.add(before[i]);
        pairs.set(after[i], { status, base: before[i], head: after[i] });
      }
    }
  }
  const exact = (c: WalkCall) => JSON.stringify([c.callerId, expr(c), guard(c), c.certainty]);
  const positioned = (c: WalkCall) => c.siteContext !== undefined && c.relativeLine !== undefined;
  pairBy(c => JSON.stringify([exact(c), c.relativeLine, c.column]), 'unchanged', false, positioned);
  pairBy(exact, 'unchanged', false);
  // 守卫变化要求表达式在剩余项中唯一。实参变化还须同一语句形状及方法内行号。
  pairBy(c => JSON.stringify([c.callerId, c.relativeLine, c.siteContext, expr(c)]), 'modified', true, positioned);
  pairBy(c => JSON.stringify([c.callerId, expr(c)]), 'modified', true);
  pairBy(c => JSON.stringify([c.callerId, c.relativeLine, c.siteContext, guard(c)]), 'modified', true,
    positioned);
  return [
    ...head.map(c => pairs.get(c) ?? { status: 'added' as const, head: c }),
    ...base.filter(c => !used.has(c)).map(c => ({ status: 'removed' as const, base: c })),
  ];
}

export function compareJava(base: JavaAnalysis, head: JavaAnalysis): WalkMethodDelta[] {
  const oldMethods = new Map(base.methods.map(m => [m.id, m]));
  const newMethods = new Map(head.methods.map(m => [m.id, m]));
  const oldCalls = groupBy(base.calls, c => c.calleeId);
  const newCalls = groupBy(head.calls, c => c.calleeId);
  return [...new Set([...newMethods.keys(), ...oldMethods.keys()])].map(id => {
    const before = oldMethods.get(id), after = newMethods.get(id);
    const incoming = compareIncoming(oldCalls.get(id) ?? [], newCalls.get(id) ?? []);
    return { id, base: before, head: after, incoming, changed: !before || !after || before.path !== after.path ||
      before.sourceHash !== after.sourceHash || incoming.some(c => c.status !== 'unchanged') };
  });
}
