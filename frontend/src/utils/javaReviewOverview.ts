import { affected, indexMethods, pendingChange, sides, type Method, type Origin, type Review, type Side } from './javaReview';

export type Location = Origin & { method: string };

// 与逐行 Diff 对齐，空文件与一个空行不同。缺少一侧的新增、删除文件始终保留。
export function sameReviewLines(base: string | null, head: string | null): boolean {
  if (base === null || head === null) return false;
  if (base === head) return true;
  const normalize = (raw: string) => {
    const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    return text && !text.endsWith('\n') ? text + '\n' : text;
  };
  return normalize(base) === normalize(head);
}

export type Directory = {
  path: string;
  folders: Map<string, Directory>;
  files: string[];
  changed: boolean;
};
const folder = (path: string): Directory => ({ path, folders: new Map(), files: [], changed: false });

function indexSide(review: Review, side: Side) {
  const snapshot = review[side];
  const index = indexMethods(snapshot);
  const methodsByFile = new Map<string, Method[]>();
  const paths = new Set(snapshot.files);
  for (const method of snapshot.methods) {
    const methods = methodsByFile.get(method.file) || [];
    methods.push(method);
    methodsByFile.set(method.file, methods);
    if (!snapshot.files) {
      paths.add(method.file);
      for (const feature of method.features) if (feature.file) paths.add(feature.file);
    }
  }
  for (const methods of methodsByFile.values()) methods.sort((a, b) => a.line - b.line);
  return { ...index, methodsByFile, paths };
}

// 目录只取报告的冻结清单。旧执行端缺少清单时，只能展示已知路径，不能混入此刻工作区的文件。
export function reviewProject(review: Review) {
  const base = indexSide(review, 'base'), head = indexSide(review, 'head');
  const partial = !review.base.files || !review.head.files;
  const gaps = new Map<string, Origin>();
  for (const gap of review.lineGaps || []) if (!gaps.has(gap.file)) gaps.set(gap.file, gap);
  const changed = new Set([...review.changedFiles, ...review.unmappedFiles, ...gaps.keys()]);
  // 先合并原始证据再过滤，避免同一文件被方法外改动重新带回。新增、删除不按正文折叠。
  const formatOnly = new Set<string>();
  for (const path of review.formatOnly || []) {
    if (base.paths.has(path) && head.paths.has(path) && changed.delete(path)) {
      formatOnly.add(path);
      gaps.delete(path);
    }
  }
  const files = [...new Set([...base.paths, ...head.paths, ...(partial ? changed : [])])].sort();
  // 两侧清单拼齐后只按完整相对路径计数，未映射到方法的文件也在列表中。
  const changes = files.filter(file => changed.has(file));
  const tree = folder('');
  for (const file of files) {
    let parent = tree;
    const parts = file.split('/');
    for (const name of parts.slice(0, -1)) {
      const path = parent.path ? parent.path + '/' + name : name;
      if (!parent.folders.has(name)) parent.folders.set(name, folder(path));
      parent = parent.folders.get(name)!;
      if (changed.has(file)) parent.changed = true;
    }
    parent.files.push(file);
  }
  const entries = [...review.entries.filter(affected), ...review.entries.filter(pendingChange)];
  const methods = new Set(entries.flatMap(e => e.changes).concat(review.unreachedMethods || []));
  // 默认定位一处真实改动。没有可定位的方法时按文件打开，不拿无关入口补齐路径。
  const preferred = new Map<string, Location>();
  for (const id of methods) {
    for (const side of ['head', 'base'] as const) {
      const index = side === 'head' ? head : base;
      const method = index.methods.get(id);
      if (method && changed.has(method.file) && index.paths.has(method.file) && !preferred.has(method.file)) {
        preferred.set(method.file, { method: id, side, file: method.file, line: method.line });
      }
    }
  }
  const project = { base, head, files, tree, changed, changes, formatOnly, partial, preferred, gaps, deleted: new Set(review.head.workspace?.deleted) };
  const first = preferred.keys().next().value || changes[0]
    || (!formatOnly.size && (files.find(file => head.methodsByFile.has(file)) || files[0]));
  return { ...project, initial: first ? fileLocation(project, first) : undefined };
}
export type Project = ReturnType<typeof reviewProject>;

// 处理流和俺寻思共用同一版本的直接调用，不按名称推测未解析的目标。
export function directCalls(project: Project, point: Location) {
  const index = project[point.side], method = index.methods.get(point.method);
  if (!method) return;
  const known = (id: string) => {
    const target = index.methods.get(id);
    return target && index.paths.has(target.file);
  };
  const incoming = index.callers.get(method.id) || [];
  const callers = incoming.filter(c => known(c.id)).map(c => ({ ...c, entry: index.methods.get(c.id)?.entry }));
  const calls = method.calls.filter(c => known(c.target)).map(c => ({ ...c, id: c.target }));
  const partial = !!method.unknowns?.length || calls.length !== method.calls.length || callers.length !== incoming.length;
  return { callers, calls, partial };
}

export function fileChange(project: Project, file: string) {
  if (!project.changed.has(file)) return;
  const before = project.base.paths.has(file), after = project.head.paths.has(file);
  if (before && after) return 'M';
  // 旧报告可能只给出方法所在的路径，单侧没有方法并不能证明文件已删除或新增。
  if (project.partial) return '?';
  if (before) return 'D';
  if (after) return 'A';
}

type FileIndex = Record<Side, ReturnType<typeof indexSide>> & {
  preferred: Map<string, Location>; gaps: Map<string, Origin>; deleted: Set<string>;
};

export function fileLocation(project: FileIndex, file: string, version?: Side): Location {
  const preferred = project.preferred.get(file);
  if (preferred && (!version || version === preferred.side)) return preferred;
  const gap = project.gaps.get(file);
  const side = version ?? gap?.side ?? (project.deleted.has(file) || project.base.paths.has(file) && !project.head.paths.has(file)
    ? 'base' : 'head');
  if (gap?.side === side) return { file, line: gap.line, side, method: '' };
  const method = project[side].methodsByFile.get(file)?.[0];
  return { file, side, method: method?.id || '', line: method?.line || 1 };
}

// 选行之后重新确定所属的方法，不能带着上一个文件或同名重载的上下文提问。
export function lineLocation(project: Project, point: Origin, previous = ''): Location {
  const index = project[point.side];
  const includes = (line: number, end = line) => line <= point.line && point.line <= end;
  const matches = (index.methodsByFile.get(point.file) || []).filter(m => includes(m.line, m.end));
  if (!matches.length && !point.file.endsWith('.java')) {
    for (const method of index.methods.values()) {
      if (method.features.some(f => f.file === point.file && includes(f.line, f.end))) matches.push(method);
    }
  }
  const method = matches.find(m => m.id === previous) || (matches.length === 1 ? matches[0] : undefined);
  return { ...point, method: method?.id || '' };
}

export function methodChoices(project: Project, file: string, side?: Side) {
  const found = new Map<string, Location>();
  for (const key of side ? [side] : [...sides].reverse()) {
    for (const method of project[key].methodsByFile.get(file) || []) {
      if (!found.has(method.id)) found.set(method.id, { file, method: method.id, side: key, line: method.line });
    }
  }
  return [...found.values()];
}

// 路径永远沿同一版的 caller → callee。换分支只替换相应半边，递归回到已有节点。
export function followCall(project: Project, current: Location, path: string[], next: string, upstream: boolean) {
  const index = project[current.side];
  const from = upstream ? next : current.method, to = upstream ? current.method : next;
  if (!index.methods.has(next) || !index.methods.get(from)?.calls.some(call => call.target === to)) return;
  const i = path.indexOf(current.method);
  if (i < 0) return;
  const prior = path.indexOf(next);
  // 路径首项向上查找时，未出现的调用方也会得到 -1，不能当作已有的相邻节点。
  if (prior >= 0 && (upstream ? prior >= i - 1 : prior <= i + 1)) return path;
  return upstream ? [next, ...path.slice(i)] : [...path.slice(0, i + 1), next];
}
