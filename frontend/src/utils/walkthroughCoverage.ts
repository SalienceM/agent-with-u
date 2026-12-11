import { compareJava, type WalkCallDelta, type WalkMethod } from './javaWalkthrough';
import type { FlowDelta, JavaFlowDiff } from './javaFlowTypes';
import type { WalkReport, WalkVersion } from './walkthroughStore';

type Side = 'base' | 'head';
const other = (side: Side) => side === 'base' ? 'head' : 'base';

function index(version: WalkVersion) {
  return {
    files: new Map(version.files.map(file => [file.path, file.text])),
    methods: new Map(version.analysis.methods.map(method => [method.id, method])),
    // 新协议只接受本侧明确的缺失证据。旧报告只有完整采集时才能推断文件缺失。
    missing: version.absentPaths ? new Set(version.absentPaths) : undefined,
    complete: version.complete,
  };
}

/** 只在读取时解释冻结数据，历史版本和用户的分组不受影响。 */
export function walkthroughCoverage(report: WalkReport, rawFlow: JavaFlowDiff | null) {
  const sides = { base: index(report.base), head: index(report.head) };
  function comparable(side: Side, path: string) {
    const opposite = sides[other(side)];
    return opposite.files.has(path) || (opposite.missing?.has(path) ?? opposite.complete);
  }
  function unresolvedDefinition(side: Side, method: WalkMethod) {
    const opposite = sides[other(side)];
    if (opposite.methods.has(method.id)) return false;
    return !comparable(side, method.path) || sides[side].files.get(method.path) === opposite.files.get(method.path);
  }
  function uncertainPoint(side: Side, path: string, callerId: string, calleeId?: string) {
    const version = sides[side];
    const caller = version.methods.get(callerId);
    if (!comparable(side, path) || (caller && unresolvedDefinition(side, caller))) return true;
    // 调用语句没改，依赖声明的加入或脱离样本也会改变静态绑定。保留现场，勿解释为新增调用语句。
    const oppositeCaller = sides[other(side)].methods.get(callerId);
    if (caller && oppositeCaller && (caller.sourceHash && caller.sourceHash === oppositeCaller.sourceHash ||
      version.files.get(path) === sides[other(side)].files.get(oppositeCaller.path))) return true;
    const callee = calleeId ? version.methods.get(calleeId) : undefined;
    return !!callee && unresolvedDefinition(side, callee);
  }
  const unknownFlow: FlowDelta[] = [];
  const sites = rawFlow?.sites.filter(delta => {
    if (delta.base && delta.head) return true;
    const site = (delta.head ?? delta.base)!;
    if (!uncertainPoint(delta.head ? 'head' : 'base', site.path, site.methodId, site.targetMethodId)) return true;
    unknownFlow.push(delta);
    return false;
  });
  const methods = compareJava(report.base.analysis, report.head.analysis).map(method => {
    const sampleOnly = !method.base || !method.head
      ? unresolvedDefinition(method.head ? 'head' : 'base', (method.head ?? method.base)!) : false;
    const incoming = method.incoming.map((delta): WalkCallDelta => {
      if (delta.base && delta.head) return delta;
      const call = (delta.head ?? delta.base)!;
      return uncertainPoint(delta.head ? 'head' : 'base', call.path, call.callerId, call.calleeId)
        ? { ...delta, status: 'unverified' } : delta;
    });
    const changed = !sampleOnly && (!method.base || !method.head || method.base.path !== method.head.path ||
      method.base.sourceHash !== method.head.sourceHash || incoming.some(c => c.status !== 'unverified' && c.status !== 'unchanged'));
    return { ...method, incoming, changed, sampleOnly };
  });
  const unknownPaths: string[] = [];
  const changedPaths: string[] = [];
  let shared = 0;
  for (const [path, text] of sides.base.files) {
    if (sides.head.files.has(path)) {
      shared++;
      if (sides.head.files.get(path) !== text) changedPaths.push(path);
    } else if (!comparable('base', path)) unknownPaths.push(path);
  }
  for (const path of sides.head.files.keys()) {
    if (!sides.base.files.has(path) && !comparable('head', path)) unknownPaths.push(path);
  }
  return { flow: rawFlow && { ...rawFlow, sites: sites! }, unknownFlow, methods, shared, changedPaths, unknownPaths };
}
