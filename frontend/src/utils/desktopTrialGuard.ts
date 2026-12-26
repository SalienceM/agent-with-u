import { composerSubmissions, getCurrentUserProfile, getPreviewIdentity, harnessImageScope, harnessImageSubmissions } from '../api';
import { readNavigation } from './clientNavigation';
import { composerDrafts, validateComposerMeta, type ComposerDraft } from './composerDrafts';
import { documentStore } from './documentStore';
import { fileTransfers } from './fileTransfers';
import { imageSnapshot } from './harnessImageSubmission';
import { inputHistoryKey } from './inputHistory';
import { scopedWorkbenchStorageKey } from './workbench';
import { windowTransport } from './workbenchWindows';
import { languageResources } from './workspaceLanguages';
import { terminalResources } from './workspaceTerminals';

const limit = 16 * 1024 * 1024;
const tooLarge = '草稿与附件合计超过 16 MiB，请先另存并移除部分内容再切换。';
const invalid = '无法安全交接输入草稿，请检查草稿和附件。';

// 只核对已有导航标识。不能把内存回退生成的临时窗口 ID 当作刷新后仍可用的身份。
function windowScope(restoring = false): string {
  try {
    const profile = getCurrentUserProfile(), nav = windowTransport.identity;
    const saved = getPreviewIdentity();
    if (nav && saved.mode === profile.mode && saved.owner === profile.userId
      && (profile.mode === 'local' || saved.realm === profile.realm)
      && localStorage.getItem(`awu-window-client-v1:${profile.userId}`) === nav.clientId
      && sessionStorage.getItem(`awu-window-id-v1:${profile.userId}`) === nav.windowId) {
      // 刷新后旧页面的内存副本已消失，不能再用落后的 localStorage 覆盖窗口快照。
      const key = scopedWorkbenchStorageKey(profile), latest = restoring ? null : readNavigation(key);
      if (latest === null || latest === (sessionStorage.getItem(key) ?? localStorage.getItem(key))) {
        return JSON.stringify([location.origin, saved.mode, saved.realm, saved.owner, saved.epoch, nav.clientId, nav.windowId]);
      }
    }
  } catch { /* 存储不可用或身份已变，保留当前窗口。 */ }
  throw new Error('无法确认当前账号和窗口的导航记录，请检查本机存储后再切换。');
}

function checkWork(): void {
  const docs = documentStore.all();
  if (docs.some(doc => doc.save && !['succeeded', 'failed'].includes(doc.save.receipt?.status || '')))
    throw new Error('文件保存结果尚未确认，请先核对保存状态。');
  if (docs.some(doc => doc.dirty)) throw new Error('还有未保存的文件，请先保存或放弃修改。');
  if (documentStore.projectLocks().length) throw new Error('项目正在汇合，请先核对汇合结果。');
  if (windowTransport.hasPendingHandoff()) throw new Error('会话窗口正在交接，请先完成或取消交接。');
  if (terminalResources.liveCount()) throw new Error('还有运行中的终端，请先停止并确认退出。');
  if (languageResources.liveCount()) throw new Error('语言服务仍在运行，请先停止并确认退出。');
  if (fileTransfers.getSnapshot().some(job => ['preparing', 'running', 'unresolved'].includes(job.status)
    && (!job.ownerId || job.ownerId === getCurrentUserProfile().userId)))
    throw new Error('文件传输尚未结束，请先核对传输状态。');
  if (composerSubmissions.hasUnconfirmed() || harnessImageSubmissions.hasUnconfirmed())
    throw new Error('有消息或图片尚未确认接收，请先核对发送结果。');
}

interface Route { executor: string; session: string; history: boolean }
function draftKey({ executor, session, history }: Route): string {
  if (typeof executor !== 'string' || typeof session !== 'string' || typeof history !== 'boolean') throw new Error(invalid);
  const prefix = history ? inputHistoryKey(getCurrentUserProfile(), executor, session) : 'composer';
  if (!prefix) throw new Error(invalid);
  return `${prefix}:${harnessImageScope(session, executor).key}`;
}

function parse(value: string) {
  // JSON.parse 的原生异常可能包含草稿原文。
  try { return JSON.parse(value); } catch { throw new Error(invalid); }
}

function routeOf(key: string): Route {
  // ChatInput 用转义的历史键拼接 JSON 身份。旧页面的内存 epoch 不可跨刷新复用。
  const index = key.indexOf(':['), scope = parse(key.slice(index + 1));
  if (index < 0 || !Array.isArray(scope)) throw new Error(invalid);
  const route = { executor: scope[2], session: scope[3], history: key.slice(0, index) !== 'composer' };
  if (draftKey(route) !== key) throw new Error('草稿所属的账号或会话已变化，未切换版本。');
  return route;
}

const size = (n: number) => Number.isFinite(n) && n >= 0;
function checkedDraft(row: ComposerDraft): ComposerDraft {
  if (!row || typeof row.text !== 'string' || !Number.isSafeInteger(row.revision) || row.revision < 1
    || !Array.isArray(row.textAttachments) || row.textAttachments.some(item => !item || typeof item.id !== 'string'
      || typeof item.content !== 'string' || typeof item.name !== 'string' || !size(item.size)
      || item.source !== undefined && !['paste', 'input', 'voice', 'file'].includes(item.source))
    || !Array.isArray(row.images) || row.images.some(image => !image || typeof image.id !== 'string'
      || typeof image.base64 !== 'string' || !/^[A-Za-z0-9+/=]*$/.test(image.base64)
      || typeof image.mime_type !== 'string' || !/^image\/[\w.+-]+$/.test(image.mime_type) || !size(image.size)
      || image.width !== undefined && !size(image.width) || image.height !== undefined && !size(image.height))
    || !row.review) throw new Error(invalid);
  if (row.review.receipt) throw new Error('评议提交尚未确认，请先核对评议结果。');
  const { text, revision, selections, activeBlock, keepLongText, references } = row;
  const { roles, targetIds, newContext } = row.review;
  const meta = { selections, activeBlock, keepLongText, references, review: { roles, targetIds, newContext } };
  validateComposerMeta(meta, row.textAttachments);
  // 使用发送快照的白名单，排除工具授权、附加字段、请求回执及撤销历史。
  const { images, textAttachments } = imageSnapshot({ content: text, images: row.images, textAttachments: row.textAttachments }, revision);
  return { text, revision, images, textAttachments, ...meta };
}

function bounded(payload: string): string {
  if (payload.length > limit || new TextEncoder().encode(payload).byteLength > limit) throw new Error(tooLarge);
  return payload;
}

/** 在切换前的最后一步读取；不清空原页面，切换失败可继续编辑。仅交给原生一次性内存槽。 */
export function takeDesktopDrafts(): string {
  checkWork();
  const identity = windowScope(), rows = [];
  let length = 0;
  for (const [key, draft] of composerDrafts.activeDrafts()) {
    const route = routeOf(key), scope = harnessImageScope(route.session, route.executor);
    const slot = harnessImageSubmissions.get(scope);
    // 后台标签可能还未挂载清稿效果，已接收的同一修订不再作为未发草稿迁移。
    if (composerSubmissions.list(scope).some(item => composerSubmissions.shouldClear(item, draft.revision))
      || [slot?.current, slot?.recovery].some(item => item && harnessImageSubmissions.shouldClear(item, draft.revision))) continue;
    length += draft.text.length;
    for (const block of draft.textAttachments) length += block.content.length;
    for (const image of draft.images) length += image.base64.length;
    for (const reference of draft.references) length += reference.content.length;
    if (length > limit) throw new Error(tooLarge);
    rows.push({ ...route, draft: checkedDraft(draft) });
  }
  return rows.length ? bounded(JSON.stringify({ version: 1, identity, rows })) : '';
}

export function desktopSwitchBlocker(): string | null {
  try { takeDesktopDrafts(); return null; }
  catch (error) { return error instanceof Error ? error.message : invalid; }
}

/** api 初始化身份后、首次渲染前调用。整批先验证，再一次写入内存，不改变私密可见性。 */
export function restoreDesktopDrafts(payload: string): void {
  if (payload === '') return;
  const packet = parse(bounded(payload));
  if (packet?.version !== 1 || !Array.isArray(packet.rows)) throw new Error(invalid);
  if (packet.identity !== windowScope(true)) throw new Error('账号或窗口已变化，未载入其他窗口的草稿。');
  const rows = new Map<string, ComposerDraft>();
  for (const row of packet.rows) {
    if (!row) throw new Error(invalid);
    const key = draftKey(row);
    if (rows.has(key)) throw new Error(invalid);
    rows.set(key, checkedDraft(row.draft));
  }
  composerDrafts.restoreDrafts(rows);
}
