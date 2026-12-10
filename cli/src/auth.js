import { join } from 'node:path';
import { existsSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BASE_DIR, egoBindingKey, getAccountDir, readAccountMeta, bindAccount, ensurePrivateDir, isEgoProfileId, validateAccount, listAccounts as listLocalAccounts } from './account-store.js';
import { fail, OperationError } from './errors.js';
import { withAccountLock, releaseAccountLock } from './account-lock.js';
import { runEgo, withEgoLock } from './ego-runtime.js';

function requireResult(result) {
  if (!result?.success) throw new OperationError(result?.error_code || 'EGO_RUNTIME_FAILED', result?.message || 'Ego 未返回可核对的结果');
  return result;
}

function checkBindingSnapshot(meta, binding) {
  if (binding !== undefined && (!binding || egoBindingKey(meta) !== binding)) {
    fail('ACCOUNT_BINDING_CHANGED', '账号绑定已变化，请刷新工作台');
  }
}

function checkNewAlias(account, meta) {
  if (!meta?.userId && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(account)) {
    fail('INVALID_ACCOUNT', '新别名须以小写英文字母开头，只用小写字母、数字和单个短横线分词');
  }
}

function checkLoginTarget(account, meta, profileId, expectedUserId, baseDir) {
  if (!isEgoProfileId(profileId)) fail('EGO_PROFILE_REQUIRED', '请指定独立的 Ego Profile ID');
  if (meta?.egoProfileId != null && String(meta.egoProfileId) !== String(profileId)) {
    fail('EGO_PROFILE_CONFLICT', '该别名已绑定另一个 Ego Profile');
  }
  for (const entry of listLocalAccounts(baseDir).accounts) {
    if (!entry.usable || entry.account === account || !entry.ego_profile_bound) continue;
    const other = readAccountMeta(entry.account, baseDir);
    if (String(other.egoProfileId) === String(profileId) || (expectedUserId && other.userId === expectedUserId)) {
      fail('EGO_PROFILE_ALREADY_BOUND', '该 Profile 或头条号已绑定到另一个别名');
    }
  }
}

export async function checkCanary(opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  validateAccount(opts.account);
  return withAccountLock(opts.account, 'auth_canary', async () => {
    const meta = readAccountMeta(opts.account, baseDir);
    checkBindingSnapshot(meta, opts.binding);
    if (!meta?.userId || !isEgoProfileId(meta.egoProfileId)) fail('EGO_ACCOUNT_UNBOUND', '请用 auth bind-ego 绑定已登录的 Ego Profile');
    const raw = await browser('canaryCheck', { profileId: meta.egoProfileId, expectedUserId: meta.userId });
    if (raw && typeof raw === 'object' && raw.canary) {
      return {
        ...raw,
        status: raw.healthy ? 'healthy' : 'failed',
        ...(!raw.healthy && { error_code: raw.error_code || 'CANARY_FAILED' }),
        action: 'auth_canary',
        account: opts.account,
        browser: 'ego',
      };
    }
    const result = requireResult(raw);
    return { ...result, action: 'auth_canary', account: opts.account, browser: 'ego' };
  }, baseDir);
}

export async function checkLogin(opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  if (opts.canary) return checkCanary(opts, { baseDir, browser });
  validateAccount(opts.account);
  return withAccountLock(opts.account, 'auth_check', async () => {
    const meta = readAccountMeta(opts.account, baseDir);
    checkBindingSnapshot(meta, opts.binding);
    if (!meta?.userId || !isEgoProfileId(meta.egoProfileId)) fail('EGO_ACCOUNT_UNBOUND', '请用 auth bind-ego 绑定已登录的 Ego Profile');
    requireResult(await browser('checkProfile', { profileId: meta.egoProfileId, expectedUserId: meta.userId }));
    return { success: true, account: opts.account, logged_in: true, identity_verified: true, browser: 'ego', message: 'Ego Profile 的登录身份与本地绑定一致' };
  }, baseDir);
}

export async function openLogin(opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  const account = validateAccount(opts.account);
  return withEgoLock(() => withAccountLock(account, 'auth_login', async () => {
    const meta = readAccountMeta(account, baseDir);
    checkBindingSnapshot(meta, opts.binding);
    checkNewAlias(account, meta);
    const profileId = opts.profileId ?? meta?.egoProfileId;
    checkLoginTarget(account, meta, profileId, meta?.userId, baseDir);
    const result = requireResult(await browser('openLoginPage', { profileId, expectedUserId: meta?.userId }));
    return { ...result, action: 'auth_login', account, browser: 'ego' };
  }, baseDir), baseDir);
}

export async function bindEgo(opts, { baseDir = BASE_DIR, browser = runEgo } = {}) {
  const account = validateAccount(opts.account);
  if (!isEgoProfileId(opts.profileId)) fail('EGO_PROFILE_REQUIRED', '请用 --profile-id 显式指定已登录的独立 Ego Profile');
  if (opts.expectUserId && !/^\d+$/.test(opts.expectUserId)) fail('INVALID_EXPECTED_ID', '预期账号 ID 必须为数字');
  return withEgoLock(() => withAccountLock(account, 'auth_bind_ego', async () => {
    const meta = readAccountMeta(account, baseDir);
    checkNewAlias(account, meta);
    const expectedUserId = opts.expectUserId || meta?.userId;
    if (!expectedUserId) fail('IDENTITY_CONFIRMATION_REQUIRED', '首次绑定请显式提供 --expect-user-id');
    if (meta?.userId && expectedUserId !== meta.userId) fail('ACCOUNT_MISMATCH', '预期身份与现有别名不一致');
    checkLoginTarget(account, meta, opts.profileId, expectedUserId, baseDir);
    const result = requireResult(await browser('checkProfile', { profileId: opts.profileId, expectedUserId, resolveProfile: true }));
    bindAccount(account, { userId: expectedUserId, username: result.display_name }, expectedUserId, result.profile_id, baseDir);
    return { success: true, account, identity_verified: true, browser: 'ego', message: '已绑定独立 Ego Profile' };
  }, baseDir), baseDir);
}

export async function doLogout(opts) {
  validateAccount(opts.account);
  return withAccountLock(opts.account, 'auth_logout', async () => {
    const dir = getAccountDir(validateAccount(opts.account));
    if (existsSync(dir)) {
      const archive = ensurePrivateDir(join(BASE_DIR, 'archive'));
      renameSync(dir, join(archive, `${opts.account}-${randomUUID()}`));
    }
    return { success: true, account: opts.account, message: '本地账号目录已归档，Ego Profile 仍由浏览器管理' };
  });
}

export function unlockAccount(opts, { baseDir = BASE_DIR } = {}) {
  validateAccount(opts.account);
  const result = releaseAccountLock(opts.account, { force: opts.force }, baseDir);
  return {
    ...result,
    action: 'auth_unlock',
    account: opts.account,
  };
}

export function listAccounts() { return listLocalAccounts(); }
