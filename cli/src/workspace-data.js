import { BASE_DIR, egoBindingKey, readAccountMeta, validateAccount } from './account-store.js';
import { withAccountLock } from './account-lock.js';
import { createDraftQueue } from './draft-queue.js';
import { createWorkspaceImports } from './workspace-imports.js';
import { runEgo } from './ego-runtime.js';
import { fail } from './errors.js';
import { failureResult } from './result.js';
import { bindEgo, checkLogin, openLogin, unlockAccount } from './auth.js';
import { listContent } from './content.js';
import { readReport } from './reports.js';

function draftRows(rows) {
  const counts = new Map();
  const keyed = rows.map(row => ({ ...row, key: row.id ? `id:${row.id}` : `title:${row.title}` }));
  for (const row of keyed) {
    const keys = [`title:${row.title}`, ...(row.id ? [row.key] : [])];
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return keyed.map(row => ({ ...row, can_open: counts.get(row.key) === 1 }));
}

export function createWorkspaceData({ baseDir = BASE_DIR, browser = runEgo, publish } = {}) {
  const queue = createDraftQueue({ baseDir, publish });
  const currentBinding = account => egoBindingKey(readAccountMeta(validateAccount(account), baseDir));
  const imports = createWorkspaceImports({ baseDir, queue, currentBinding });
  const snapshots = new Map();
  const requests = new Map();

  function overview() {
    return {
      accounts: queue.snapshot().accounts.map(account => {
        const binding = account.ego_profile_bound && egoBindingKey(readAccountMeta(account.account, baseDir));
        const cached = snapshots.get(account.account);
        const current = binding && cached?.binding === binding ? cached : null;
        return {
          ...account,
          binding: binding || null,
          display_name: current?.display_name || account.display_name || null,
          user_id: account.profile_url?.match(/\/user\/(\d+)\/$/)?.[1] || null,
          drafts: current?.drafts || null,
          publications: current?.publications || account.publications || null,
        };
      }),
    };
  }

  function sync(value) {
    const account = validateAccount(value);
    const pending = requests.get(account);
    if (pending) return pending;
    const request = withAccountLock(account, 'workspace_sync', async () => {
      const meta = readAccountMeta(account, baseDir);
      const binding = egoBindingKey(meta);
      if (!binding) fail('EGO_ACCOUNT_UNBOUND', '请先绑定 Ego Profile');
      const previous = overview().accounts.find(group => group.account === account);
      let result;
      const extra = previous?.publications?.articles?.length
        ? { stopAtUrls: previous.publications.articles.map(a => a.url), cachedArticles: previous.publications.articles }
        : {};
      try {
        result = await browser('readWorkspace', {
          profileId: meta.egoProfileId, expectedUserId: meta.userId, ...extra,
        });
      }
      catch (error) { result = failureResult({}, error); }
      const at = new Date().toISOString();
      snapshots.set(account, {
        binding,
        display_name: result.display_name || previous?.display_name,
        drafts: result.drafts?.rows
          ? { rows: draftRows(result.drafts.rows), synced_at: at, sync_error: null }
          : { ...previous?.drafts, sync_error: result.drafts?.error_code || result.error_code || 'LIST_VIEW_UNVERIFIED' },
        publications: result.publications?.articles
          ? { total: result.publications.total, articles: result.publications.articles, synced_at: at, sync_error: null }
          : { ...previous?.publications, sync_error: result.publications?.error_code || result.error_code || 'PUBLISHED_LIST_UNAVAILABLE' },
      });
      return overview().accounts.find(group => group.account === account);
    }, baseDir).finally(() => requests.delete(account));
    requests.set(account, request);
    return request;
  }

  async function openDraft(value, key) {
    const account = validateAccount(value);
    return withAccountLock(account, 'workspace_open_draft', async () => {
      const meta = readAccountMeta(account, baseDir);
      const binding = egoBindingKey(meta);
      if (!binding) fail('EGO_ACCOUNT_UNBOUND', '请先绑定 Ego Profile');
      const cached = snapshots.get(account);
      let draft;
      if (key.startsWith('task:')) {
        const task = queue.snapshot().accounts.find(group => group.account === account)?.tasks
          .find(row => row.id === key.slice(5) && row.verified && row.draft_url);
        if (task) draft = { id: new URL(task.draft_url).searchParams.get('pgc_id'), title: task.title };
      } else if (cached?.binding === binding) {
        draft = cached.drafts?.rows?.find(row => row.key === key && row.can_open);
      }
      if (!draft) fail('DRAFT_LIST_CHANGED', '请先重新同步这个账号的草稿');
      const result = await browser('openWorkspaceDraft', { profileId: meta.egoProfileId, expectedUserId: meta.userId,
        draft: { id: draft.id, title: draft.title } });
      if (!result.success) fail(result.error_code || 'EGO_RUNTIME_FAILED', result.message || '无法在 Ego 打开草稿');
      return { success: true };
    }, baseDir);
  }

  async function runTask(account, { id, binding, reconcileOnly, previewId }) {
    if (typeof id !== 'string' || !id) fail('INVALID_REQUEST', '请选择一篇稿件');
    if (!binding || binding !== currentBinding(account)) fail('DRAFT_BINDING_CHANGED', '账号绑定已变化，请刷新工作台');
    if (reconcileOnly !== true) imports.requireRegistered(account, previewId, id);
    const result = await queue.run({ account, id, expectedBinding: binding, reconcileOnly: reconcileOnly === true });
    return result.tasks[0];
  }

  const context = { baseDir, browser };
  function authCheck({ account, binding }) {
    return checkLogin({ account, binding: binding || null }, context);
  }
  function authLogin({ account, binding, profileId }) {
    return openLogin({ account, binding: binding ?? (profileId ? undefined : null), profileId }, context);
  }
  function authBind({ account, profileId, expectUserId }) {
    if (typeof expectUserId !== 'string' || !/^\d+$/.test(expectUserId)) fail('INVALID_EXPECTED_ID', '请填写头条号数字 ID');
    return bindEgo({ account, profileId, expectUserId }, context);
  }
  function authUnlock({ account, force }) {
    return unlockAccount({ account, force: force === true }, context);
  }
  function contentList(body) {
    return listContent({ ...body, binding: body.binding || null }, context);
  }
  function report(body) {
    return readReport(body.kind, { ...body, binding: body.binding || null }, context);
  }
  return { overview, sync, openDraft, imports, runTask, authCheck, authLogin, authBind, authUnlock, contentList, report };
}
