export type FlowKind = 'call' | 'return' | 'queue' | 'database' | 'external';
export type FlowChange = 'condition' | 'order' | 'expression';

export interface FlowSite {
  methodId: string;
  /** 同一职责内提取简单 helper 后，用原流程步骤归组；源码定位仍使用 methodId。 */
  flowMethodId?: string;
  targetId: string;
  targetMethodId?: string;
  label: string;
  kind: FlowKind;
  /** 队列、持久化或外部操作按名称推断；与调用目标是否可静态绑定分别陈述。 */
  kindInferred?: true;
  certainty: 'direct' | 'candidate';
  path: string;
  line: number;
  column: number;
  expression: string;
  guard: string;
  order: number;
  /** 此侧、此方法中的语句块；仅同一对块中的动作可比较次序。 */
  block?: number;
}

export interface FlowDelta {
  id: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  changes: FlowChange[];
  base?: FlowSite;
  head?: FlowSite;
}
export interface JavaFlowDiff { sites: FlowDelta[]; warnings: string[] }

/** 指纹忽略注释和格式；block 标识只在本方法、本侧有效。 */
export interface IndexedFlowSite extends FlowSite {
  expressionKey: string;
  guardKey: string;
  block: number;
}
export interface StraightMethod { id: string; helper: boolean; sites: number[] }
export interface IndexedJavaFlow {
  schema: 1;
  sites: IndexedFlowSite[];
  straight: StraightMethod[];
  warnings: string[];
}
