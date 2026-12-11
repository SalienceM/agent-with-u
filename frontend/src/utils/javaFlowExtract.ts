import type { SyntaxNode } from '@lezer/common';
import type { WalkCall, WalkMethod, WalkSource } from './javaWalkthrough';
import type { FlowKind, IndexedFlowSite, IndexedJavaFlow } from './javaFlowTypes';

interface FileView {
  source: WalkSource;
  text(node: SyntaxNode | null): string;
  position(offset: number): { line: number; column: number };
}
interface Guard { text: string; key: string }
const emptyGuard: Guard = { text: '', key: '' };
const maxSites = 12000;
const clip = (text: string, length: number) => text.length > length ? text.slice(0, length - 1) + '…' : text;
const comment = (node: SyntaxNode) => node.name === 'LineComment' || node.name === 'BlockComment';
function guardKey(parent: string, part: string) {
  let a = 2166136261, b = 5381;
  for (const c of parent + '/' + part) {
    a = Math.imul(a ^ c.charCodeAt(0), 16777619); b = Math.imul(b, 33) ^ c.charCodeAt(0);
  }
  return (a >>> 0) + '.' + (b >>> 0);
}
function* children(node: SyntaxNode) {
  for (let child = node.firstChild; child; child = child.nextSibling) if (!comment(child)) yield child;
}

// 按词法叶子计算指纹。空白和注释不进入比较，字符串字面量内的空格保留。
function fingerprint(file: FileView, node: SyntaxNode): string {
  let a = 2166136261, b = 5381, count = 0;
  const cursor = node.cursor();
  do {
    if (cursor.from >= node.to) break;
    if (cursor.type.name === 'LineComment' || cursor.type.name === 'BlockComment' || cursor.node.firstChild) continue;
    const value = file.source.text;
    for (let i = cursor.from; i < cursor.to; i++) {
      const c = value.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c;
    }
    a = Math.imul(a ^ 0, 16777619); b = Math.imul(b, 33) ^ 0;
    count++;
  } while (cursor.next());
  return [count, a >>> 0, b >>> 0].join('.');
}

function boundary(receiver: string, name: string): { kind: FlowKind; label: string } | undefined {
  if (receiver.length > 160 || !/^[\p{ID_Start}$_][\p{ID_Continue}.$]*$/u.test(receiver)) return;
  if (/(?:mapper|repository|jdbc(?:template)?|entitymanager|sqlsession|statement|dao)$/i.test(receiver)) {
    if (/^(?:select|find|query|fetch|read|count|exists|get)/i.test(name)) return { kind: 'database', label: '数据库读' };
    if (/^(?:insert|save|update|delete|remove|persist|merge|batch|execute)/i.test(name)) return { kind: 'database', label: '数据库写入或执行' };
  }
  if (/(?:queue|deque|executor|pool|kafkatemplate|producer)$/i.test(receiver) &&
    /^(?:put|offer|add|poll|take|drainTo|submit|execute|send|publish)$/.test(name)) return { kind: 'queue', label: '队列交接' };
  if (/(?:httpclient|resttemplate|webclient|http|gateway)$/i.test(receiver) &&
    /^(?:send|sendAsync|exchange|execute|get|post|put|delete|request|getForObject|postForEntity|postForObject|getForEntity)$/.test(name)) {
    return { kind: 'external', label: '外部请求' };
  }
}

function alwaysExits(node?: SyntaxNode): boolean {
  for (let depth = 0; node?.name === 'Block' && depth < 100; depth++) {
    node = [...children(node)].filter(n => n.name !== '}').pop();
  }
  return !!node && ['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'].includes(node.name);
}

/** 与调用索引共享冻结语法树，只记录能定位的语法动作。候选边和名称推测保留不确定性。 */
export class JavaFlowCollector {
  readonly data: IndexedJavaFlow = { schema: 1, sites: [], straight: [], warnings: [] };

  private warn(message: string) {
    if (!this.data.warnings.includes(message)) this.data.warnings.push(message);
  }

  method(file: FileView, method: WalkMethod, body: SyntaxNode, calls: WalkCall[], helper: boolean): void {
    if (this.data.sites.length >= maxSites) { this.warn('流程动作达到采集上限，仅展示部分分支。'); return; }
    const keys = new Map<number, string>();
    const keyOf = (node: SyntaxNode) => {
      // 同起点的嵌套调用可有不同终点；仅缓存同一节点的完整范围。
      const str = keys.get(node.from);
      const prefix = node.to + ':';
      if (str?.startsWith(prefix)) return str.slice(prefix.length);
      const key = fingerprint(file, node);
      keys.set(node.from, prefix + key);
      return key;
    };
    const guarded = (g: Guard, label: string, test: SyntaxNode): Guard => ({
      text: clip([g.text, label + ' ' + clip(file.text(test), 160)].filter(Boolean).join(' → '), 350),
      key: guardKey(g.key, label + keyOf(test)),
    });
    const sitesAt = new Map<string, WalkCall[]>();
    for (const c of calls) {
      const key = c.line + ':' + c.column;
      const bucket = sitesAt.get(key);
      if (bucket) bucket.push(c); else sitesAt.set(key, [c]);
    }
    let order = 0, blockCount = 0;
    const straight: number[] = [];
    const statements = [...children(body)].filter(n => n.name !== '{' && n.name !== '}');
    let isStraight = statements.length > 0 && statements.length <= 256 && statements.every(n =>
      n.name === 'ExpressionStatement' && n.firstChild?.name === 'MethodInvocation');
    const capture = (node: SyntaxNode, g: Guard, block: number, target: Pick<IndexedFlowSite,
      'kind' | 'kindInferred' | 'certainty' | 'label' | 'targetId' | 'targetMethodId'>) => {
      if (this.data.sites.length >= maxSites) { this.warn('流程动作达到采集上限，仅展示部分分支。'); return; }
      const position = file.position(node.from);
      const site: IndexedFlowSite = {
        ...target, path: method.path, methodId: method.id, ...position, order: ++order, block,
        guard: g.text, guardKey: g.key, expression: clip(file.text(node), 600),
        expressionKey: (node.parent?.name === 'ReturnStatement' ? 'return:' : '') + keyOf(node),
      };
      if (isStraight) {
        if (site.kind === 'call' && site.certainty === 'direct' && node.parent?.parent?.from === body.from &&
            node.parent.name === 'ExpressionStatement' &&
            /^(?:this\s*\.\s*)?[\p{ID_Start}$_][\p{ID_Continue}$]*\s*\(\s*\)$/u.test(site.expression)) {
          straight.push(this.data.sites.length);
        } else isStraight = false;
      }
      this.data.sites.push(site);
    };

    const scan = (node: SyntaxNode, g: Guard, block: number, depth: number): void => {
      if (this.data.sites.length >= maxSites) { this.warn('流程动作达到采集上限，仅展示部分分支。'); return; }
      if (depth > 100) { this.warn('语法嵌套超过流程分析上限。'); return; }
      if (['LambdaExpression', 'MethodReference', 'ClassBody', 'ClassDeclaration', 'InterfaceDeclaration', 'EnumDeclaration'].includes(node.name)) return;
      const descend = (n: SyntaxNode, guard = g, id = block) => scan(n, guard, id, depth + 1);
      if (node.name === 'Block' || node.name === 'ConstructorBody') {
        const id = ++blockCount;
        let current = g;
        for (const n of children(node)) {
          descend(n, current, id);
          // 一支直接离开此块，后续同块语句只在另一支可达。
          if (n.name === 'IfStatement') {
            const condition = n.getChild('ParenthesizedExpression');
            if (condition) {
              const arms = [...children(n)].filter(c => c.from >= condition.to && c.name !== 'else');
              const exitsThen = alwaysExits(arms[0]), exitsElse = alwaysExits(arms[1]);
              if (exitsThen && exitsElse) break;
              if (exitsThen || exitsElse) current = guarded(current, exitsThen ? 'if 不成立' : 'if 成立', condition);
            }
          }
          if (['ReturnStatement', 'ThrowStatement', 'BreakStatement', 'ContinueStatement'].includes(n.name)) break;
        }
        return;
      }
      if (['IfStatement', 'WhileStatement', 'ForStatement', 'EnhancedForStatement', 'SynchronizedStatement', 'CatchClause'].includes(node.name)) {
        const cond = node.getChild('ParenthesizedExpression') ?? node.getChild('ForSpec') ?? node.getChild('CatchFormalParameter');
        let otherwise = false;
        for (const n of children(node)) {
          if (n.name === 'else') otherwise = true;
          const label = node.name === 'IfStatement' ? (otherwise ? 'if 不成立' : 'if 成立') : file.text(node.firstChild);
          if (cond && n.from >= cond.to) descend(n, guarded(g, label, cond), ++blockCount);
          else descend(n, g, ++blockCount);
        }
        return;
      }
      if (node.name === 'TernaryExpression' || node.name === 'BinaryExpression') {
        const parts = [...children(node)], op = file.text(parts[1]);
        if (parts[0] && ['?', '&&', '||'].includes(op)) {
          descend(parts[0]);
          if (parts[2]) descend(parts[2], guarded(g, op === '||' ? '条件为假' : '条件为真', parts[0]), ++blockCount);
          if (op === '?' && parts[4]) descend(parts[4], guarded(g, '条件为假', parts[0]), ++blockCount);
          return;
        }
      }
      if (node.name === 'DoStatement' || node.name === 'SwitchStatement') {
        const cond = node.getChild('ParenthesizedExpression');
        for (const n of children(node)) {
          if (cond && (n.name === 'SwitchBlock' || (node.name === 'DoStatement' && n.to <= cond.from && n.name !== 'do'))) {
            descend(n, guarded(g, node.name === 'DoStatement' ? '先执行，重复条件' : 'switch', cond), ++blockCount);
          } else descend(n, g, ++blockCount);
        }
        return;
      }
      if (node.name === 'TryStatement' || node.name === 'TryWithResourcesStatement' || node.name === 'FinallyClause') {
        for (const n of children(node)) {
          if (n.name === 'Block' && node.firstChild) {
            descend(n, guarded(g, node.name === 'FinallyClause' ? '收尾' : '尝试执行', node.firstChild), ++blockCount);
          } else descend(n, g, ++blockCount);
        }
        return;
      }
      if (node.name === 'SwitchBlock') {
        let current = g, id = ++blockCount;
        for (const n of children(node)) {
          if (n.name === 'SwitchLabel') {
            current = guarded(g, 'switch 标签（可能穿透）', n); id = ++blockCount;
          } else if (n.name === 'SwitchRule' && n.firstChild) {
            descend(n, guarded(g, 'switch 分支', n.firstChild), ++blockCount); continue;
          }
          descend(n, current, id);
        }
        return;
      }
      for (const n of children(node)) descend(n);
      if (node.name === 'ReturnStatement') {
        const value = [...children(node)].find(n => !['return', ';'].includes(n.name));
        if (value && /^(?:BooleanLiteral|IntegerLiteral|FloatingPointLiteral|StringLiteral|CharacterLiteral|null|NullLiteral)$/.test(value.name)) {
          const literal = file.text(value);
          capture(node, g, block, { kind: 'return', certainty: 'direct', label: '返回 ' + clip(literal, 64),
            targetId: 'return:' + method.id + ':' + keyOf(value) });
        }
      } else if (node.name === 'MethodInvocation') {
        const pos = file.position(node.from);
        const matches = (sitesAt.get(pos.line + ':' + pos.column) ?? []).filter(c => c.expression === clip(file.text(node), 600));
        const name = file.text(node.getChild('MethodName'));
        const receiver = node.getChild('.') ? file.text(node.firstChild) : '';
        if (matches.length) {
          for (const c of matches) {
            const decl = c.calleeId.split('#')[0];
            const hint = boundary(decl, name);
            capture(node, g, block, { kind: hint?.kind ?? 'call', kindInferred: hint && true, label: hint ? hint.label + '线索 · ' + name : name,
              targetId: c.calleeId, targetMethodId: c.calleeId, certainty: c.certainty });
          }
        } else {
          const b = boundary(receiver, name);
          if (b) {
            const target = clip(receiver + '.' + name, 120);
            capture(node, g, block, { kind: b.kind, kindInferred: true, label: b.label + '线索 · ' + target,
              targetId: 'api:' + method.id + ':' + receiver + '.' + name, certainty: 'candidate' });
          } else isStraight = false;
        }
      }
    };
    scan(body, emptyGuard, 0, 0);
    if (isStraight && straight.length === statements.length) this.data.straight.push({ id: method.id, helper, sites: straight });
  }
}
