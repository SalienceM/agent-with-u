import { parseCodexCatalogResult } from './codexCatalogSync';

export interface CodexReasoningCapability {
  model: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
}

export interface CodexServiceTierCapability {
  model: string;
  isDefault: boolean;
  serviceTiers: { id: string; name: string; description: string }[];
  defaultServiceTier: string | null;
}

export interface CodexRuntimeCatalog {
  rows: CodexReasoningCapability[];
  serviceTierCapabilities: CodexServiceTierCapability[];
  resolvedServiceTierModel?: string;
}

// 只校验可安全传给 CLI 的 token；不是支持档位列表。
export function normalizeReasoningEffort(value: unknown): string {
  const effort = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z][a-z0-9_-]{0,63}$/.test(effort) ? effort : '';
}

export function isServiceTierId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

export function serviceTierLabel(id?: string, name?: string): string {
  if (!id) return '跟随 Codex 配置';
  if (id === 'priority' || id === 'fast') return '快速';
  if (id === 'default' || id === 'standard') return '标准';
  return name || id;
}

function parseReasoningRows(raw: unknown, models: Set<string>): CodexReasoningCapability[] {
  const value = (raw as Record<string, unknown>).reasoningCapabilities;
  // 旧节点没有此字段：未知，不使用写死档位补齐。
  if (value === undefined) return [];
  const invalid = () => new Error('Codex 推理档位响应无效；未使用本地固定列表。');
  if (!Array.isArray(value) || value.length > 100) throw invalid();
  const seen = new Set<string>();
  return value.map(item => {
    if (!item || !models.has(item.model) || seen.has(item.model)
      || !Array.isArray(item.supportedReasoningEfforts) || item.supportedReasoningEfforts.length > 32
      || !normalizeReasoningEffort(item.defaultReasoningEffort)
      || normalizeReasoningEffort(item.defaultReasoningEffort) !== item.defaultReasoningEffort) throw invalid();
    seen.add(item.model);
    const efforts = new Set<string>();
    const options = item.supportedReasoningEfforts.map((option: any) => {
      if (!option || !normalizeReasoningEffort(option.reasoningEffort)
        || normalizeReasoningEffort(option.reasoningEffort) !== option.reasoningEffort
        || efforts.has(option.reasoningEffort) || typeof option.description !== 'string'
        || option.description.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(option.description)) throw invalid();
      efforts.add(option.reasoningEffort);
      return { reasoningEffort: option.reasoningEffort, description: option.description };
    });
    if (options.length && !efforts.has(item.defaultReasoningEffort)) throw invalid();
    return { model: item.model, supportedReasoningEfforts: options, defaultReasoningEffort: item.defaultReasoningEffort };
  });
}

export function parseCodexRuntimeCatalog(raw: unknown): CodexRuntimeCatalog {
  const catalog = parseCodexCatalogResult(raw);
  const models = new Set(catalog.modelOptions.map(item => item.id));
  const rows = parseReasoningRows(raw, models);
  const value = (raw as Record<string, unknown>).serviceTierCapabilities;
  const byModel = new Map<string, CodexServiceTierCapability>();
  if (Array.isArray(value) && value.length <= 100) {
    const seen = new Set<string>();
    for (const item of value) {
      // 旧节点和无效速度目录仍可使用独立的推理强度设置。
      if (!item || !models.has(item.model)) continue;
      if (seen.has(item.model)) {
        byModel.delete(item.model);
        continue;
      }
      seen.add(item.model);
      if (typeof item.isDefault !== 'boolean' || !Array.isArray(item.serviceTiers) || item.serviceTiers.length > 33) continue;
      const ids = new Set<string>();
      const tiers: CodexServiceTierCapability['serviceTiers'] = [];
      for (const tier of item.serviceTiers) {
        if (!tier || !isServiceTierId(tier.id) || ids.has(tier.id)
          || typeof tier.name !== 'string' || !tier.name.trim() || tier.name.length > 120 || /[\u0000-\u001f]/.test(tier.name)
          || typeof tier.description !== 'string' || tier.description.length > 2000
          || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(tier.description)) break;
        ids.add(tier.id);
        tiers.push({ id: tier.id, name: tier.name, description: tier.description });
      }
      if (tiers.length === item.serviceTiers.length) byModel.set(item.model, {
        model: item.model, isDefault: item.isDefault, serviceTiers: tiers,
        defaultServiceTier: ids.has(item.defaultServiceTier) ? item.defaultServiceTier : null,
      });
    }
  }
  const resolved = (raw as Record<string, unknown>).resolvedServiceTierModel;
  const resolvedServiceTierModel = typeof resolved === 'string' && models.has(resolved) ? resolved : undefined;
  return { rows, serviceTierCapabilities: Array.from(byModel.values()), resolvedServiceTierModel };
}

// 同一设置面板中的 LOOP 角色合并在途只读查询，完成后不保留跨会话缓存。
const pending = new Map<string, Promise<CodexRuntimeCatalog>>();
export function readCodexRuntimeCatalog(key: string, read: () => Promise<unknown>): Promise<CodexRuntimeCatalog> {
  const existing = pending.get(key);
  if (existing) return existing;
  if (pending.size >= 16) return Promise.reject(new Error('Codex 目录读取繁忙，请稍后重试。'));
  const request = Promise.resolve().then(read).then(parseCodexRuntimeCatalog)
    .finally(() => { if (pending.get(key) === request) pending.delete(key); });
  pending.set(key, request);
  return request;
}
