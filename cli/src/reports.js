import { BASE_DIR, egoBindingKey, isEgoProfileId, readAccountMeta, validateAccount } from './account-store.js';
import { withAccountLock } from './account-lock.js';
import { runEgo } from './ego-runtime.js';
import { fail } from './errors.js';
import { redact } from './result.js';

const TYPES = { works: ['all', 'article', 'weitoutiao', 'video'], income: ['all', 'article', 'video'], inspiration: ['activity', 'hotspot'] };

export function reportQuery(kind, opts) {
  if (kind === 'fans') return { kind };
  if (kind === 'content-detail') {
    const { contentId, contentType = '2' } = opts;
    if (typeof contentId !== 'string' || !/^[1-9]\d{0,23}$/.test(contentId)) fail('REPORT_WORK_REQUIRED', '请明确指定数字作品 ID');
    if (!['2', '3'].includes(contentType)) fail('REPORT_FILTER_INVALID', '作品类型编号须为 2（文章或微头条）或 3（视频）');
    return { kind, contentId, contentType };
  }
  if (typeof kind !== 'string' || !Object.hasOwn(TYPES, kind)) fail('REPORT_FILTER_INVALID', '请选择支持的数据查询');
  const { type = kind === 'inspiration' ? 'activity' : 'all', period = '7d' } = opts;
  if (!TYPES[kind].includes(type)) fail('REPORT_FILTER_INVALID', '请选择支持的类型');
  if (kind === 'inspiration') return { kind, type };
  if (!['7d', '30d'].includes(period)) fail('REPORT_FILTER_INVALID', '时间范围须为 7d 或 30d');
  return { kind, type, period };
}

export async function readReport(kind, opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  if (!opts.account) fail('ACCOUNT_REQUIRED', '请显式指定要查询的账号');
  const account = validateAccount(opts.account);
  const query = reportQuery(kind, opts);
  return withAccountLock(account, 'read_report', async () => {
    const meta = readAccountMeta(account, baseDir);
    const binding = egoBindingKey(meta);
    if (!binding || !isEgoProfileId(meta.egoProfileId)) fail('EGO_ACCOUNT_UNBOUND', '请先绑定 Ego Profile');
    if (opts.binding !== undefined && binding !== opts.binding) fail('ACCOUNT_BINDING_CHANGED', '账号绑定已变化，请刷新工作台');
    const result = await browser('readReport', { profileId: meta.egoProfileId, expectedUserId: meta.userId, query });
    if (!result?.success || !['ready', 'empty'].includes(result.report?.state)) {
      fail(result?.error_code || 'REPORT_UNVERIFIED', result?.message || '未取得可核对的头条数据');
    }
    return redact({ success: true, account, ...query, ...result.report, synced_at: new Date().toISOString() });
  }, baseDir);
}
