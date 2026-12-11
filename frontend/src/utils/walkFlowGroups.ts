import type { JavaFlowDiff } from './javaFlowTypes';
import type { WalkMethod } from './javaWalkthrough';
import type { WalkReport } from './walkthroughStore';

export interface WalkFlowMember { id: string; label: string; origin: string; groupReason?: string }
export interface WalkFlowGroup { id: string; label: string; memberIds: string[] }
export interface WalkFlowGrouping {
  groups: WalkFlowGroup[];
  byMember: Map<string, WalkFlowGroup>;
  members: Map<string, WalkFlowMember>;
}

const verbs: Record<string, string> = {
  process: '处理', handle: '处理', run: '执行', retry: '重试', validate: '校验', verify: '核验',
  has: '检查', is: '判断', can: '判断', check: '检查', read: '读取', get: '获取', find: '查找',
  query: '查询', fetch: '获取', load: '加载', write: '写入', save: '保存', persist: '持久化',
  create: '创建', update: '更新', insert: '插入', delete: '删除', remove: '移除', clean: '清理',
  clear: '清除', merge: '合并', parse: '解析', convert: '转换', transform: '转换', publish: '发布',
  consume: '消费', enqueue: '入队', dispatch: '分发', schedule: '调度', send: '发送', submit: '提交',
  lock: '锁定', unlock: '解锁', commit: '提交', rollback: '回滚',
};
const nouns: Record<string, string> = {
  order: '订单', orders: '订单', retry: '重试', queue: '队列', ledger: '账本', conflict: '冲突',
  file: '文件', files: '文件', record: '记录', records: '记录', result: '结果', results: '结果',
  message: '消息', task: '任务', user: '用户', batch: '批次', data: '数据', database: '数据库',
  report: '报告', status: '状态', request: '请求', policy: '策略', permission: '权限', lock: '锁',
  item: '明细', items: '明细', header: '头部', headers: '头部',
};
const technical = new Set(['service', 'manager', 'handler', 'controller', 'repository', 'mapper', 'impl', 'processor', 'validator', 'util', 'utils']);
function words(name: string): string[] {
  return name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').split(/[\s_$]+/).filter(Boolean);
}
function noun(words: string[]): string {
  return words.map(word => Object.hasOwn(nouns, word.toLowerCase()) ? nouns[word.toLowerCase()] : word).join('');
}
function methodLabel(method: WalkMethod): string {
  const parts = words(method.name);
  const verb = parts[0]?.toLowerCase();
  if (!Object.hasOwn(verbs, verb)) return method.name;
  const action = verbs[verb];
  const owner = words(method.owner.split('.').at(-1)!).filter(part => !technical.has(part.toLowerCase()));
  // 通用动词借用声明的领域名。显式宾语优先，不凭类名给方法补业务结果。
  const objects = parts.slice(1);
  const knownOwner = owner.length && owner.every(part => Object.hasOwn(nouns, part.toLowerCase()));
  const ownerSuppliesObject = !objects.length || (verb === 'has' &&
    !objects.some(word => owner.some(o => o.toLowerCase() === word.toLowerCase())));
  const prefix = knownOwner && ownerSuppliesObject ? noun(owner) : '';
  return action + prefix + noun(objects);
}

function indexGrouping(members: Map<string, WalkFlowMember>, groups: WalkFlowGroup[]): WalkFlowGrouping {
  const byMember = new Map<string, WalkFlowGroup>();
  for (const group of groups) for (const id of group.memberIds) byMember.set(id, group);
  return { members, groups, byMember };
}

const refinementVerbs = new Set(['validate', 'verify', 'check', 'parse', 'convert', 'transform']);
const independentSteps = new Set(['and', 'or', 'after', 'before', 'without', 'if', 'async', 'queue', 'database', 'remote', 'http',
  'sql', 'transaction', 'callback', 'future', 'event', 'cache', 'thread', 'parallel']);

/** 仅折叠两版均稳定的职责细分；候选、多入口、条件/顺序变化及跨系统边界保持可见。 */
function refinedMethods(report: WalkReport, flow: JavaFlowDiff, methods: Map<string, WalkMethod>): Map<string, string> {
  const result = new Map<string, string>();
  if (!report.base.complete || !report.head.complete) return result;
  const soleCaller = new Map<string, string | null>();
  for (const analysis of [report.base.analysis, report.head.analysis]) {
    for (const call of analysis.calls) {
      const seen = soleCaller.get(call.calleeId);
      soleCaller.set(call.calleeId, call.certainty === 'direct' && (seen === undefined || seen === call.callerId) ? call.callerId : null);
    }
  }
  const independent = new Set<string>();
  for (const delta of flow.sites) {
    for (const site of [delta.base, delta.head]) {
      if (!site) continue;
      if (site.kind !== 'call' && site.kind !== 'return' || site.certainty === 'candidate' || delta.changes.includes('condition') || delta.changes.includes('order')) {
        independent.add(site.methodId);
      }
      if (site.targetMethodId && (site.kind !== 'call' || site.guard || delta.status !== 'unchanged')) independent.add(site.targetMethodId);
    }
  }
  for (const delta of flow.sites) {
    const site = delta.head;
    if (!site?.targetMethodId || !delta.base || delta.status !== 'unchanged' || independent.has(site.targetMethodId)) continue;
    if (soleCaller.get(site.targetMethodId) !== site.methodId) continue;
    const parent = methods.get(site.methodId), child = methods.get(site.targetMethodId);
    if (!parent || !child || child.owner !== parent.owner) continue;
    const prefix = words(parent.name).map(s => s.toLowerCase()), detail = words(child.name).map(s => s.toLowerCase());
    if (!refinementVerbs.has(prefix[0]) || prefix.length < 2 || detail.length <= prefix.length ||
      !prefix.every((token, i) => detail[i] === token)) continue;
    if (detail.slice(prefix.length).some(token => Object.hasOwn(verbs, token) || independentSteps.has(token))) continue;
    result.set(child.id, parent.id);
  }
  return result;
}

/** 两侧共同归纳声明重载、可定位的同名委托以及稳定的职责细分。 */
export function suggestWalkFlowGroups(report: WalkReport, flow: JavaFlowDiff): WalkFlowGrouping {
  const methods = new Map<string, WalkMethod>();
  for (const method of [...report.base.analysis.methods, ...report.head.analysis.methods]) methods.set(method.id, method);
  const members = new Map<string, WalkFlowMember>();
  const locations = new Map<string, string>();
  const parents = new Map<string, string>();
  const overloads = new Map<string, string>();
  const root = (id: string): string => {
    let result = id;
    while (parents.has(result)) result = parents.get(result)!;
    while (parents.has(id)) { const next = parents.get(id)!; parents.set(id, result); id = next; }
    return result;
  };
  const merge = (first: string, second: string) => {
    const a = root(first), b = root(second);
    if (a !== b) parents.set(a < b ? b : a, a < b ? a : b);
  };
  const addMethod = (id: string) => {
    if (members.has(id)) return;
    const method = methods.get(id);
    if (!method) { members.set(id, { id, label: id, origin: '调用目标待核实' }); return; }
    members.set(id, { id, label: methodLabel(method), origin: method.path + ':' + method.line + ' · ' + method.owner + '.' + method.signature });
    locations.set(id, method.owner);
    const key = JSON.stringify([method.owner, method.name]);
    const overloaded = overloads.get(key);
    if (overloaded) merge(id, overloaded); else overloads.set(key, id);
  };
  for (const delta of flow.sites) {
    for (const site of [delta.head, delta.base]) {
      if (!site) continue;
      const source = site.flowMethodId ?? site.methodId;
      addMethod(source);
      if (site.targetMethodId) {
        addMethod(site.targetId);
        if (site.certainty === 'direct' && source !== site.targetId && members.get(source)!.label === members.get(site.targetId)!.label) {
          merge(source, site.targetId);
        }
      } else if (!members.has(site.targetId)) {
        members.set(site.targetId, { id: site.targetId, label: site.label, origin: site.path + ':' + site.line + ' · ' + site.expression });
        const host = methods.get(source);
        locations.set(site.targetId, host ? methodLabel(host) : site.path + ':' + site.line);
      }
    }
  }
  for (const [child, parent] of refinedMethods(report, flow, methods)) {
    if (!members.has(child) || !members.has(parent)) continue;
    merge(parent, child);
    members.get(child)!.groupReason = '建议并入「' + members.get(parent)!.label +
      '」：两版已识别的调用均来自 ' + methods.get(parent)!.name + '，动作与业务对象相同，此方法细化处理其中一部分。';
  }
  const grouped = new Map<string, WalkFlowGroup>();
  const counts = new Map<string, number>();
  for (const id of [...members.keys()].sort()) {
    const groupId = root(id);
    let group = grouped.get(groupId);
    if (!group) {
      const label = members.get(groupId)!.label;
      group = { id: 'g:' + groupId, label, memberIds: [] };
      grouped.set(groupId, group);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    group.memberIds.push(id);
  }
  const groups = [...grouped.values()];
  const usedLabels = new Set<string>();
  for (const group of groups) {
    if (counts.get(group.label)! <= 1) continue;
    const id = group.memberIds[0];
    const detail = locations.get(id) || members.get(id)!.origin;
    const label = group.label + '（' + detail + '）';
    group.label = usedLabels.has(label) ? label + ' · ' + members.get(id)!.origin : label;
    usedLabels.add(label);
  }
  return indexGrouping(members, groups);
}

/** 人工编辑与 AI 草案共用完整划分校验，避免部分模型回复静默吞掉步骤。 */
export function applyWalkFlowGroups(model: WalkFlowGrouping, draft: WalkFlowGroup[]): WalkFlowGrouping {
  const groupIds = new Set<string>(), memberIds = new Set<string>();
  if (!Array.isArray(draft) || draft.length > model.members.size) throw new Error('分组数量与当前流程不匹配。');
  const normalized = draft.map(group => {
    if (!group || typeof group.id !== 'string' || !group.id.trim() || groupIds.has(group.id)) throw new Error('模块标识缺失或重复。');
    groupIds.add(group.id);
    if (typeof group.label !== 'string' || !group.label.trim() || !Array.isArray(group.memberIds) || !group.memberIds.length) {
      throw new Error('每个模块需要名称和至少一个步骤。');
    }
    for (const id of group.memberIds) {
      if (!model.members.has(id) || memberIds.has(id)) throw new Error('草案中有重复步骤或其他流程的步骤。');
      memberIds.add(id);
    }
    return { id: group.id, label: group.label.trim(), memberIds: [...group.memberIds] };
  });
  if (memberIds.size !== model.members.size) throw new Error('请为当前流程的每个步骤保留一个模块。');
  return indexGrouping(model.members, normalized);
}

/** 重新分析同一对源码后，只继承身份仍然存在的步骤。新识别的步骤采用当前建议，等待人工保存。 */
export function restoreWalkFlowGroups(model: WalkFlowGrouping, saved: WalkFlowGroup[]): { grouping: WalkFlowGrouping; adjusted: boolean } {
  const known = new Set<string>();
  const retained: WalkFlowGroup[] = [];
  let adjusted = false;
  for (const group of saved) {
    const memberIds = group.memberIds.filter(id => model.members.has(id));
    if (memberIds.length !== group.memberIds.length) adjusted = true;
    memberIds.forEach(id => known.add(id));
    if (memberIds.length) retained.push({ ...group, memberIds });
  }
  const retainedIds = new Set(retained.map(group => group.id));
  for (const suggested of model.groups) {
    const ids = suggested.memberIds.filter(id => !known.has(id));
    if (!ids.length) continue;
    adjusted = true;
    // 已确认的旧组即便改过名字也不能被新成员无声扩展。
    let id = suggested.id;
    while (retainedIds.has(id)) id = 'new:' + id;
    retainedIds.add(id);
    retained.push({ ...suggested, id, memberIds: ids });
  }
  return { grouping: applyWalkFlowGroups(model, retained), adjusted };
}

export function moveWalkMembers(groups: WalkFlowGroup[], selected: string[], destination: Pick<WalkFlowGroup, 'id' | 'label'>): WalkFlowGroup[] {
  const moving = new Set(selected);
  if (!moving.size || !destination.label.trim()) throw new Error('请先选择步骤并填写模块名。');
  const next = groups.map(group => ({ ...group, memberIds: group.memberIds.filter(id => !moving.has(id)) }));
  let target = next.find(group => group.id === destination.id);
  if (!target) { target = { ...destination, memberIds: [] }; next.push(target); }
  target.memberIds.push(...moving);
  return next.filter(group => group.memberIds.length);
}
