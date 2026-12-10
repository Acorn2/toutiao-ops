import { BASE_DIR, egoBindingKey, isEgoProfileId, readAccountMeta, validateAccount } from './account-store.js';
import { withAccountLock } from './account-lock.js';
import { runEgo } from './ego-runtime.js';
import { fail } from './errors.js';

export const CONTENT_TYPES = { all: ['全部', '全部作品', '全部内容'], article: ['文章', '图文'], weitoutiao: ['微头条'], video: ['视频'] };
export const CONTENT_STATUSES = { published: ['已发布'], reviewing: ['审核中'], rejected: ['审核未通过', '未通过'] };

export function contentQuery({ type = 'all', status = 'published', page = 1, limit = 20 } = {}) {
  if (typeof type !== 'string' || !Object.hasOwn(CONTENT_TYPES, type) || typeof status !== 'string' || !Object.hasOwn(CONTENT_STATUSES, status)) {
    fail('CONTENT_FILTER_INVALID', '请选择支持的作品类型和审核状态');
  }
  const integer = value => ['string', 'number'].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value));
  if (!integer(page) || !integer(limit) || Number(limit) > 50) fail('CONTENT_PAGINATION_INVALID', '页码须为正整数，每页数量为 1–50');
  return { type, status, page: Number(page), limit: Number(limit) };
}

export async function listContent(opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  if (!opts.account) fail('ACCOUNT_REQUIRED', '请显式指定要查询的账号');
  const account = validateAccount(opts.account);
  const query = contentQuery(opts);
  return withAccountLock(account, 'content_list', async () => {
    const meta = readAccountMeta(account, baseDir);
    const binding = egoBindingKey(meta);
    if (!binding || !isEgoProfileId(meta.egoProfileId)) fail('EGO_ACCOUNT_UNBOUND', '请先绑定 Ego Profile');
    if (opts.binding !== undefined && binding !== opts.binding) fail('ACCOUNT_BINDING_CHANGED', '账号绑定已变化，请刷新工作台');
    const result = await browser('listContent', { profileId: meta.egoProfileId, expectedUserId: meta.userId, query });
    if (!result?.success || !Array.isArray(result.items) || !Number.isSafeInteger(result.total) || result.total < result.items.length) {
      fail(result?.error_code || 'CONTENT_LIST_UNVERIFIED', result?.message || '未取得可核对的头条作品列表');
    }
    return { success: true, action: 'content_list', account, ...query, total: result.total,
      count: result.items.length, items: result.items, synced_at: new Date().toISOString() };
  }, baseDir);
}
