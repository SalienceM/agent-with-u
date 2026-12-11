import type { WalkReport } from './walkthroughStore';
import type { WalkFlowGroup, WalkFlowMember } from './walkFlowGroups';
import { IncrementalSha256 } from './sha256';
import { uuid } from './uuid';

export interface FlowSuggestionPacket {
  review: string;
  entries: { ref: string; memberId: string; action: string; origin: string; group: string }[];
  base: string; head: string; directory: string;
  relations: { change: string; base?: SuggestionSite; head?: SuggestionSite }[];
  total: number;
}
interface SuggestionSite { from: string; to: string; at: string; condition?: string; order: number; certainty: string }

// 返回短引用以便模型引用；校验键绑定工作区、版本以及当时的成员顺序和分组。
export function flowSuggestionPacket(report: WalkReport, contextKey: string, draft: WalkFlowGroup[],
  members: Map<string, WalkFlowMember>, groupId: string): FlowSuggestionPacket {
  const groupOf = new Map(draft.flatMap(g => g.memberIds.map(id => [id, g] as const)));
  const changed = new Set<string>();
  for (const site of report.flow?.sites ?? []) {
    if (site.status === 'unchanged') continue;
    for (const point of [site.base, site.head]) {
      if (point) { changed.add(point.flowMethodId ?? point.methodId); changed.add(point.targetId); }
    }
  }
  const selected = [...members.values()].filter(m => !groupId || groupOf.get(m.id)?.id === groupId)
    .sort((a, b) => Number(changed.has(b.id)) - Number(changed.has(a.id)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const entries = selected.slice(0, 80).map((m, i) => ({
    ref: 'm' + (i + 1), memberId: m.id, action: m.label.slice(0, 100),
    origin: m.origin.slice(0, 220), group: groupOf.get(m.id)?.label ?? '',
  }));
  const refs = new Map(entries.map(e => [e.memberId, e.ref]));
  function summarize(site?: NonNullable<WalkReport['flow']>['sites'][number]['head']): SuggestionSite | undefined {
    if (!site) return;
    const from = refs.get(site.flowMethodId ?? site.methodId), to = refs.get(site.targetId);
    if (!(from || to)) return;
    return { from: from ?? '范围外', to: to ?? '范围外', at: site.path.slice(-150) + ':' + site.line,
      condition: site.guard.slice(0, 100) || undefined, order: site.order, certainty: site.certainty };
  }
  const relations: FlowSuggestionPacket['relations'] = [];
  // 优先给出发生变化的联系，剩余额度用于保留的上下游。
  for (const includeUnchanged of [false, true]) {
    for (const delta of report.flow?.sites ?? []) {
      if (relations.length >= 60) break;
      if ((delta.status === 'unchanged') !== includeUnchanged) continue;
      const base = summarize(delta.base), head = summarize(delta.head);
      if (base || head) relations.push({ change: [delta.status, ...delta.changes].join('/'), base, head });
    }
  }
  const digest = new IncrementalSha256();
  digest.update(new TextEncoder().encode(JSON.stringify([contextKey, report.savedId, report.base.version,
    report.head.version, report.scopePath, groupId, entries.map(e => [e.memberId, groupOf.get(e.memberId)?.id, e.group])])));
  return { review: digest.digestHex().slice(0, 24), entries, relations, total: selected.length,
    base: report.base.version, head: report.head.version, directory: report.scopePath || '.' };
}

export function flowSuggestionPrompt(packet: FlowSuggestionPacket): string {
  const rows = packet.entries.map(({ ref, action, origin, group }) => ({ ref, action, origin, group }));
  return ['请帮我走查这对 Java 版本。下面是两版共用的流程成员及现有分组。按业务动作给出分组建议，保留有意义的分支边界。',
    '每个建议组给一个简短中文名。仅列出建议改名或移动的成员，每个引用最多使用一次。拿不准的成员保留原组。请用 JSON 回答，格式如下（members 填下表里的 ref）。',
    JSON.stringify({ review: packet.review, groups: [{ label: '业务动作名称', members: ['m1'] }] }),
    '冻结版本和分析目录', JSON.stringify({ base: packet.base, head: packet.head, directory: packet.directory }),
    '走查材料', JSON.stringify(rows), '相关流程证据（candidate 表示静态候选）', JSON.stringify(packet.relations), ''].join('\n');
}

export function previewFlowSuggestion(text: string, packet: FlowSuggestionPacket, draft: WalkFlowGroup[]) {
  if (text.length > 64_000) throw new Error('建议过长，请只粘贴分组 JSON。');
  let data: unknown;
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try { data = JSON.parse(fenced ? fenced[1] : trimmed); }
  catch { throw new Error('请粘贴模型返回的完整 JSON。'); }
  if (!data || typeof data !== 'object' || !('review' in data) || data.review !== packet.review) {
    throw new Error('这份建议与当前版本、范围或分组草案不匹配。');
  }
  if (!('groups' in data) || !Array.isArray(data.groups) || data.groups.length > packet.entries.length) {
    throw new Error('建议中缺少有效的分组列表。');
  }
  const byRef = new Map(packet.entries.map(e => [e.ref, e]));
  const assigned = new Set<string>();
  const proposed: WalkFlowGroup[] = data.groups.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || !('label' in raw) || typeof raw.label !== 'string'
      || !raw.label.trim() || raw.label.trim().length > 48 || !('members' in raw) || !Array.isArray(raw.members)
      || !raw.members.length || raw.members.length > packet.entries.length) {
      throw new Error('每个建议组需要 1 至 48 字的名称和有效的成员列表。');
    }
    const memberIds = raw.members.map((ref: unknown) => {
      const member = typeof ref === 'string' ? byRef.get(ref) : null;
      if (!member || assigned.has(member.memberId)) throw new Error('建议中含有未知或重复的成员。');
      assigned.add(member.memberId);
      return member.memberId;
    });
    return { id: 'user:' + uuid(), label: raw.label.trim(), memberIds };
  });
  const remaining = draft.map(g => ({ ...g, memberIds: g.memberIds.filter(id => !assigned.has(id)) }))
    .filter(g => g.memberIds.length);
  return { proposed, next: [...remaining, ...proposed] };
}
