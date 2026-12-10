import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { draftProgress } from './draft-progress.js';
import { executeArticle } from './article-workflow.js';
import { EgoDraftPage, checkChallenge, openListedDraft, readDraftList, verifyEgoIdentity } from './ego-draft-page.js';
import { egoBindingKey, isEgoProfileId, prepareAccount, readAccountMeta, readPrivateJson } from './account-store.js';
import { openOperation, publicationOperationKey } from './operation-store.js';
import { failureResult } from './result.js';
import { fail } from './errors.js';
import { readEgoPublications } from './ego-published.js';
import { confirmEgoPublication, lookupPublications } from './ego-publication.js';
import { assertEgoDraftInput, prepareArticle } from './article-input.js';
import { executeVerifiedPublication } from './publication-workflow.js';
import { readEgoContent } from './ego-content.js';
import { readEgoReport } from './ego-reports.js';

async function openTask(sdk, profileId) {
  if (!isEgoProfileId(profileId)) fail('EGO_PROFILE_REQUIRED', 'Ego 操作须指定有效的独立 Profile ID');
  return sdk.taskSpace(`toutiao-${randomUUID()}`, { profileId });
}

async function endTask(task, result, { closeOnFailure = false } = {}) {
  if (!task) return;
  const keepEditorOpen = !closeOnFailure && result?.diagnostic?.keep_editor_open;
  if (keepEditorOpen) result.editor_handoff = false;
  try {
    if (['inactive', 'unassigned'].includes(task.ownership)) return;
    if (keepEditorOpen || result?.error_code === 'MANUAL_VERIFICATION_REQUIRED') {
      if (task.ownership !== 'user') await task.handOff();
      if (keepEditorOpen) result.editor_handoff = true;
    } else if (task.ownership !== 'user') {
      await task.finish({ keep: [] });
    }
  } catch { /* The browser result is already recorded. */ }
}

async function resolveEgoProfile(sdk, profileId) {
  if (!isEgoProfileId(profileId)) fail('EGO_PROFILE_REQUIRED', 'Ego 操作须指定有效的独立 Profile ID');
  const choices = await sdk.profiles();
  const available = Array.isArray(choices) ? choices : choices?.profiles;
  const matching = Array.isArray(available) ? available.map(profile => isEgoProfileId(profile) ? profile : profile?.id ?? profile?.profileId)
    .filter(id => isEgoProfileId(id) && String(id) === String(profileId)) : [];
  if (matching.length !== 1) fail('EGO_PROFILE_UNAVAILABLE', 'Ego Lite 未找到唯一匹配的 Profile');
  return matching[0];
}

export async function checkProfile(sdk, { profileId, expectedUserId, resolveProfile }) {
  let task;
  let result;
  try {
    if (resolveProfile) profileId = await resolveEgoProfile(sdk, profileId);
    task = await openTask(sdk, profileId);
    const identity = await verifyEgoIdentity(task.page('p1'), expectedUserId);
    result = { success: true, profile_id: profileId, display_name: identity?.username };
  } catch (error) { result = failureResult({}, error); }
  finally { await endTask(task, result); }
  return result;
}

export async function canaryCheck(sdk, { profileId, expectedUserId }) {
  let task;
  let result;
  const waitVisible = async (page, selector, timeout = 15000) => {
    if (typeof page.waitForSelector !== 'function') return;
    await page.waitForSelector(selector, { state: 'visible', timeout }).catch(() => {});
  };
  try {
    task = await openTask(sdk, profileId);
    const page = task.page('p1');
    const canary = {
      identity: { healthy: false },
      draft_box: { healthy: false },
      editor: { healthy: false },
      content_list: { healthy: false },
    };

    try {
      const identity = await verifyEgoIdentity(page, expectedUserId);
      canary.identity = { healthy: true, user_id: identity.userId, username: identity.username };
    } catch (err) {
      canary.identity = { healthy: false, error: err.message };
    }

    try {
      await page.goto('https://mp.toutiao.com/profile_v4/manage/draft');
      await checkChallenge(page);
      await waitVisible(page, '.manage_draft-wrapper main .draft-page', 15000);
      await waitVisible(page, '.manage_draft-wrapper .list-count, .manage_draft-wrapper .byte-empty', 15000);
      const draftState = await page.evaluate(() => {
        const menu = !!document.querySelector('.management_tab .byte-menu-item a[href="/profile_v4/manage/draft"]');
        const scope = !!document.querySelector('.manage_draft-wrapper main .draft-page');
        const count = !!document.querySelector('.manage_draft-wrapper .list-count');
        const empty = !!document.querySelector('.manage_draft-wrapper .byte-empty');
        return { menu, scope, has_list_or_empty: count || empty, pathname: location.pathname };
      });
      canary.draft_box = {
        healthy: !!(draftState?.menu && draftState?.scope && draftState?.has_list_or_empty),
        ...draftState,
      };
    } catch (err) {
      canary.draft_box = { healthy: false, error: err.message };
    }

    try {
      await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish');
      await checkChallenge(page);
      await waitVisible(page, 'textarea[placeholder*="标题"], input[placeholder*="标题"]', 15000);
      await waitVisible(page, '.ProseMirror[contenteditable="true"]', 15000);
      await waitVisible(page, '.footer-draft-save .footer-tip-save', 10000);
      const editorState = await page.evaluate(() => {
        const title = !!document.querySelector('textarea[placeholder*="标题"], input[placeholder*="标题"]');
        const body = !!document.querySelector('.ProseMirror[contenteditable="true"]');
        const footer = !!document.querySelector('.footer-draft-save .footer-tip-save');
        const image_tool = !!document.querySelector('.syl-toolbar-tool.image.static button');
        const cover_radio = !!document.querySelector('.article-cover label.byte-radio');
        return { title, body, footer, image_tool, cover_radio, pathname: location.pathname };
      });
      canary.editor = {
        healthy: !!(editorState?.title && editorState?.body && editorState?.footer && editorState?.image_tool),
        ...editorState,
      };
    } catch (err) {
      canary.editor = { healthy: false, error: err.message };
    }

    try {
      await page.goto('https://mp.toutiao.com/profile_v4/manage/content/all');
      await checkChallenge(page);
      await waitVisible(page, '.all-content, .articles-wrapper', 15000);
      await waitVisible(page, '.work-manage-header .byte-tabs-header-title, .byte-tabs-header, .byte-tabs-nav', 10000);
      const contentState = await page.evaluate(() => {
        const tabs = !!document.querySelector('.work-manage-header .byte-tabs-header-title, .byte-tabs-header, .byte-tabs-nav, .tab-item');
        const container = !!document.querySelector('.all-content, .articles-wrapper, .article-content-manage, .content-manage, .table-container, .byte-table');
        return { tabs, container, pathname: location.pathname };
      });
      canary.content_list = {
        healthy: !!(contentState?.tabs && contentState?.container),
        ...contentState,
      };
    } catch (err) {
      canary.content_list = { healthy: false, error: err.message };
    }

    const failed = Object.entries(canary).filter(([, v]) => !v.healthy).map(([k]) => k);
    const healthy = failed.length === 0;
    result = {
      success: healthy,
      profile_id: profileId,
      healthy,
      canary,
      message: healthy
        ? '所有关键页面选择器检测通过，头条线上环境与本地适配一致'
        : `部分关键页面选择器检测未通过：${failed.join(', ')}`,
    };
  } catch (error) {
    result = failureResult({}, error);
  } finally {
    await endTask(task, result);
  }
  return result;
}

export async function openLoginPage(sdk, { profileId, expectedUserId }) {
  let task;
  let result;
  let handedOff = false;
  try {
    task = await openTask(sdk, await resolveEgoProfile(sdk, profileId));
    const page = task.page('p1');
    if (expectedUserId) {
      try {
        await verifyEgoIdentity(page, expectedUserId);
        result = { success: true, status: 'already_logged_in', logged_in: true, identity_verified: true,
          message: '当前 Ego Profile 已登录绑定的头条号' };
      } catch (error) { if (error.code !== 'AUTH_REQUIRED') throw error; }
      if (result) return result;
    }
    await page.goto('https://mp.toutiao.com/auth/page/login');
    const url = new URL(await page.url());
    const loginPage = (url.origin === 'https://mp.toutiao.com' && url.pathname.startsWith('/auth/')) || url.origin === 'https://sso.toutiao.com';
    const dashboard = url.origin === 'https://mp.toutiao.com' && url.pathname.startsWith('/profile_v4/');
    if (!loginPage && !dashboard) fail('LOGIN_PAGE_UNVERIFIED', '无法确认打开的是头条登录页或创作者后台');
    if (['inactive', 'unassigned'].includes(task.ownership)) fail('EGO_RUNTIME_FAILED', 'Ego 登录页控制权已失效');
    if (task.ownership !== 'user') await task.handOff();
    handedOff = true;
    result = { success: true, status: loginPage ? 'login_opened' : 'profile_opened', logged_in: loginPage ? false : null,
      identity_verified: false, message: loginPage ? '请在指定的 Ego Profile 完成扫码，再检查登录或绑定账号'
        : '已在指定的 Ego Profile 打开创作者后台，请核对当前头条号' };
  } catch (error) { result = failureResult({}, error); }
  finally { if (!handedOff) await endTask(task, result); }
  return result;
}

export async function listContent(sdk, { profileId, expectedUserId, query }) {
  let task;
  let result;
  try {
    task = await openTask(sdk, profileId);
    const data = await readEgoContent(task.page('p1'), expectedUserId, query);
    result = { success: true, ...data };
  } catch (error) { result = failureResult({}, error); }
  finally { await endTask(task, result); }
  return result;
}

export async function listPublications(sdk, { profileId, expectedUserId, maxPages, stopAtUrls, cachedArticles }) {
  let task;
  let result;
  try {
    task = await openTask(sdk, profileId);
    const data = await readEgoPublications(task.page('p1'), expectedUserId, { maxPages, stopAtUrls, cachedArticles });
    result = { success: !data.error_code, ...data };
  } catch (error) { result = failureResult({}, error); }
  finally { await endTask(task, result); }
  return result;
}

export async function readReport(sdk, { profileId, expectedUserId, query }) {
  let task;
  let result;
  try {
    task = await openTask(sdk, profileId);
    result = { success: true, report: await readEgoReport(task.page('p1'), expectedUserId, query) };
  } catch (error) { result = failureResult({}, error); }
  finally { await endTask(task, result); }
  return result;
}

export async function publishVerifiedDraft(sdk, { action, opts, job }) {
  let task;
  let store;
  let result;
  try {
    const id = String(job.result.article_id);
    if (!/^[1-9]\d+$/.test(id) || !['submit', 'reconcile'].includes(action)) {
      fail('PUBLICATION_ARGUMENT_INVALID', '正式发表需要有效的保存草稿编号及动作');
    }
    store = openOperation(opts.account, publicationOperationKey(id));
    const meta = readAccountMeta(opts.account);
    if (!meta?.userId || egoBindingKey(meta) !== job.binding || job.account !== opts.account) {
      fail('DRAFT_BINDING_CHANGED', '当前账号绑定无法匹配登记时的目标');
    }
    task = await openTask(sdk, meta.egoProfileId);
    const lookup = () => lookupPublications(task.page('p1'), meta.userId, opts.expectName);
    const lookupStatus = status => readEgoContent(task.page('p1'), meta.userId, { type: 'article', status, page: 1 });
    const send = async beforeClick => {
      const input = prepareArticle({ account: opts.account, contentFile: job.contentFile,
        title: job.titleOverride, format: job.format, draft: true });
      assertEgoDraftInput(input);
      if (input.signature !== job.signature) fail('DRAFT_SOURCE_CHANGED', '源稿或配图已改变，请重新核对');
      const proof = readPrivateJson(join(prepareAccount(opts.account), 'operations', `${input.signature}.json`));
      if (proof?.state !== 'verified' || String(proof.article_id) !== id || proof.manifest?.schema_version !== 2) {
        fail('DRAFT_NOT_VERIFIED', '找不到同一草稿的正文与媒体核对记录');
      }
      const driver = new EgoDraftPage(task, meta.userId);
      await driver.assertIdentity();
      const current = await driver.findRecord(input, proof);
      if (!current?.contentMatches || current.id !== id || !driver.reopenedPage) {
        fail('DRAFT_CONTENT_CHANGED', '头条草稿编号、正文或媒体与定稿不符');
      }
      if (['user', 'inactive', 'unassigned'].includes(task.ownership)) {
        fail('EGO_RUNTIME_FAILED', '编辑器控制权已变更');
      }
      const submit = () => {
        if (['user', 'inactive', 'unassigned'].includes(task.ownership)) fail('EGO_RUNTIME_FAILED', '编辑器控制权已变更');
        beforeClick();
      };
      return confirmEgoPublication(driver.reopenedPage, { id, title: input.title, beforeClick: submit, aiAssisted: opts.aiAssisted });
    };
    result = await executeVerifiedPublication({ action, opts, job, store, lookup, send, lookupStatus });
  } catch (error) {
    result = failureResult(opts, error, { task_id: job.id });
  } finally {
    try { await endTask(task, result, { closeOnFailure: Boolean(opts.closeOnFailure) }); }
    finally { store?.close(); }
  }
  return result;
}

export async function readWorkspace(sdk, { profileId, expectedUserId, maxPages, stopAtUrls, cachedArticles }) {
  let task;
  let result;
  try {
    task = await openTask(sdk, profileId);
    const page = task.page('p1');
    const identity = await verifyEgoIdentity(page, expectedUserId);
    let drafts;
    try { drafts = { rows: await readDraftList(page) }; }
    catch (error) {
      drafts = { error_code: failureResult({}, error).error_code };
      if (drafts.error_code === 'MANUAL_VERIFICATION_REQUIRED') throw error;
    }
    let publications;
    try { publications = await readEgoPublications(page, expectedUserId, { maxPages, stopAtUrls, cachedArticles }); }
    catch (error) { publications = { error_code: failureResult({}, error).error_code }; }
    result = { success: true, display_name: identity?.username, drafts, publications, error_code: publications.error_code };
  } catch (error) { result = failureResult({}, error); }
  finally { await endTask(task, result); }
  return result;
}

export async function openWorkspaceDraft(sdk, { profileId, expectedUserId, draft }) {
  let task;
  let result;
  try {
    task = await openTask(sdk, profileId);
    const page = task.page('p1');
    await verifyEgoIdentity(page, expectedUserId);
    const editor = await openListedDraft(task, page, draft);
    if (['user', 'inactive', 'unassigned'].includes(task.ownership)) fail('EGO_RUNTIME_FAILED', 'Ego 任务页控制权已变更');
    await task.finish({ keep: [editor.label] });
    return { success: true };
  } catch (error) {
    result = failureResult({}, error);
    await endTask(task, result);
    return result;
  }
}

export async function saveDraft(sdk, { opts, input }) {
  let task;
  let stage = 'account';
  let driver;
  let store;
  let result;
  try {
    store = openOperation(opts.account, input.signature);
    const meta = readAccountMeta(opts.account);
    if (!meta?.userId || !isEgoProfileId(meta.egoProfileId)) fail('EGO_ACCOUNT_UNBOUND', '请先用 auth bind-ego 将该别名绑定到指定 Ego Profile');
    if (opts.expectedBinding && egoBindingKey(meta) !== opts.expectedBinding) fail('DRAFT_BINDING_CHANGED', '账号绑定和登记时不一致，初始化浏览器前已停止');
    stage = 'session';
    task = await openTask(sdk, meta.egoProfileId);
    driver = new EgoDraftPage(task, meta.userId, { plainOfficialLink: opts.plainOfficialLink });
    result = await executeArticle(opts, input, driver, store);
  } catch (error) {
    let uncertain = false;
    let entry;
    try { entry = store?.read(); uncertain = !!entry; } catch { uncertain = true; }
    result = failureResult(opts, error, { ...(uncertain && { status: 'unverified' }), progress: draftProgress(stage, entry) });
  }
  finally {
    try { await endTask(task, result, { closeOnFailure: Boolean(opts.closeOnFailure) }); }
    finally { store?.close(); }
  }
  return { ...result, browser: 'ego', warnings: input.warnings,
    ...(driver?.draftReopens && { draft_reopens: driver.draftReopens }),
    ...(driver?.recoveryReasons?.length && { recovery_reasons: driver.recoveryReasons }),
    ...(driver?.rejectedAutosave && { rejected_autosave: driver.rejectedAutosave }),
  };
}
