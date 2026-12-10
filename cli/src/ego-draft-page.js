import { setTimeout as pause } from 'node:timers/promises';
import { MP_HOME, IDENTITY_LINK, checkChallenge, inspectChallenge, inspectIdentityLink, notifyUser, verifyIdentity } from './auth-guard.js';
import { legacyAutoCover, renderTextParagraphs } from './article-input.js';
import { CONTENT_PAGE, contentSnapshot, digest, inspectContent, matchesSnapshot, recordId } from './article-records.js';
import { addEgoVisualProof, egoMediaParams, egoMediaProof, insertEgoImage, matchesEgoMedia, readEgoMedia, renderEgoHtml, setEgoCover, setEgoImageCaption } from './ego-article-media.js';
import { insertEgoExternalLinks, insertEgoPlainCitation } from './ego-article-links.js';
import { observeEgoDraftResponse, waitEgoDraftSave } from './ego-draft-save.js';
import { fail } from './errors.js';

const ORIGIN = new URL(MP_HOME).origin;
const EDITOR_PATH = '/profile_v4/graphic/publish';
const EDITOR_URL = `${ORIGIN}${EDITOR_PATH}`;
const DRAFT_MENU = '.management_tab .byte-menu-item a[href="/profile_v4/manage/draft"]';
const DRAFT_SCOPE = '.manage_draft-wrapper main .draft-page';
const DRAFT_CARD = '.article-draft-item.draft-item';
const DRAFT_NEXT_PAGE = `${DRAFT_SCOPE} .byte-pagination-list > .byte-pagination-item-icon:last-child:not(.disabled), ${DRAFT_SCOPE} .byte-pagination-item-next:not(.disabled)`;
const DRAFT_LOAD_MORE = `${DRAFT_SCOPE} > .common-load-more-wrap`;
const TITLE = 'textarea[placeholder*="标题"], input[placeholder*="标题"]';
const BODY = '.ProseMirror[contenteditable="true"]';
const FOOTER = '.footer-draft-save .footer-tip-save';
const EDITOR_SETTLE_MS = 20_000;
const REOPEN_BACKOFF_STEP_MS = 10_000;
const REOPEN_MAX_SETTLE_MS = 60_000;
const THIRD_IMAGE_SETTLE_MS = 15_000;
const FIRST_IMAGE_SETTLE_MS = 4_000;
const STEP_SETTLE_MS = 1_500;
const DRAFT_REOPEN_LIMIT = 3;
const MAX_DRAFT_LIST_PAGES = 100;

export function isRecoverableEditorError(error) {
  if (!error) return false;
  if ([
    'DRAFT_SAVE_7050_UNCONFIRMED',
    'SUBMISSION_UNCONFIRMED',
    'IMAGE_UPLOAD_TIMEOUT',
    'IMAGE_UPLOAD_PANEL_FAILED',
    'IMAGE_PREVIEW_LOAD_FAILED',
    'IMAGE_UPLOAD_FAILED',
  ].includes(error.code)) {
    return true;
  }
  if (error.name === 'OperationError') return false;
  const message = String(error.message || '');
  return /(?:Target (?:page|context|browser|closed)|Execution context was destroyed|Session closed|Page crashed|frame was detached|Protocol error|Navigation failed|Timeout|ECONNRESET|socket hang up)/i.test(message);
}

function isTestRuntime() {
  return process.env.NODE_ENV === 'test'
    || process.env.npm_lifecycle_event === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.some(arg => arg === '--test' || arg.startsWith('--test-'));
}

export async function inspectMainThreadFrames({ quietMs = 600, maxFrameMs = 120, timeoutMs = 20000 } = {}) {
  if (typeof requestAnimationFrame !== 'function' || typeof performance === 'undefined') return true;
  const deadline = performance.now() + timeoutMs;
  let quietSince = performance.now();
  while (performance.now() < deadline) {
    const started = performance.now();
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const elapsed = performance.now() - started;
    if (elapsed > maxFrameMs) {
      quietSince = performance.now();
    } else if (performance.now() - quietSince >= quietMs) {
      return true;
    }
  }
  return false;
}

function inspectBlankBody(bodySelector) {
  const bodies = document.querySelectorAll(bodySelector);
  if (bodies.length !== 1) return false;
  const editor = bodies[0].cloneNode(true);
  editor.querySelectorAll('.syl-placeholder.ProseMirror-widget').forEach(node => node.remove());
  return !editor.textContent.trim() && !editor.querySelector('img,video,pre,table,iframe,audio,hr');
}

export async function waitForEditorIdle(page, timeoutMs = 15000) {
  if (typeof page?.waitForFunction !== 'function') return;
  try {
    await page.waitForFunction(selector => {
      const el = typeof document !== 'undefined' ? document.querySelector(selector) : null;
      if (!el) return true;
      const text = el.textContent?.trim() || '';
      return !text.includes('保存中');
    }, FOOTER, { timeout: timeoutMs });
  } catch { /* proceed if footer is missing or timed out */ }
}

export async function waitForEditorResponsive(page, { quietMs = 600, maxFrameMs = 120, timeoutMs = 15000 } = {}) {
  await waitForEditorIdle(page, timeoutMs);
  if (typeof page?.evaluate === 'function') {
    await page.evaluate(inspectMainThreadFrames, { quietMs, maxFrameMs, timeoutMs }).catch(() => {});
  }
  await waitForEditorIdle(page, timeoutMs);
}

export { checkChallenge, inspectChallenge, notifyUser };

export async function verifyEgoIdentity(page, userId) {
  await page.goto(MP_HOME);
  await checkChallenge(page);
  try { await page.waitForSelector(IDENTITY_LINK, { state: 'attached', timeout: 15000 }); }
  catch {
    await checkChallenge(page);
    fail('IDENTITY_UNAVAILABLE', 'Ego 创作者后台未显示账号身份，请核对在线登录态');
  }
  const identity = await page.evaluate(inspectIdentityLink, IDENTITY_LINK);
  if (!identity) fail('IDENTITY_UNAVAILABLE', 'Ego 创作者后台未显示唯一的数字账号 ID');
  verifyIdentity(identity, { userId });
  return identity;
}

// Runs in the browser for both the pre-write list check and the post-save lookup.
function draftListState({ menu, scope, card, loadMore, title, pageNumber = 1, previousCount = 0, previousIds = [], scrollTotal }) {
  const active = document.querySelector(`${menu}.active`);
  const view = document.querySelector(scope);
  const list = view?.querySelector(':scope > .list');
  const total = view?.querySelector(':scope > .list-count')?.innerText.trim().match(/^共\s*(\d+)\s*条内容$/)?.[1];
  const visible = element => element?.getBoundingClientRect().height > 0 && getComputedStyle(element).visibility === 'visible';
  if (location.pathname !== '/profile_v4/manage/draft' || !visible(active) || !visible(view) || !list || total === undefined || view.getAttribute('aria-busy') === 'true') return null;
  const rows = [...list.children];
  const totalCount = Number(total);
  if (scrollTotal !== undefined && (totalCount !== scrollTotal || rows.length <= previousCount)) return null;
  const empty = view.querySelector(':scope > .byte-empty.no-content');
  if (total === '0') return rows.length === 0 && visible(empty) && empty.innerText.trim() === '暂无草稿' ? [] : null;
  const names = rows.map(row => row.matches(card) && visible(row) && row.querySelector('a.title')?.textContent.trim());
  if (visible(empty) || names.some(name => !name)) return null;
  const mapRow = (row, index) => {
    const href = row.querySelector('a.op-button[href*="/graphic/publish"]')?.href;
    const url = href && new URL(href);
    const id = url?.origin === location.origin && url.pathname === '/profile_v4/graphic/publish'
      ? ['pgc_id', 'article_id', 'id'].map(key => url.searchParams.get(key)).find(value => /^\d+$/.test(value || ''))
      : null;
    return { title: names[index], id: id || null };
  };
  const pagination = view.querySelector?.('.byte-pagination, .byte-pagination-list');
  const hasPagination = !!pagination && visible(pagination);
  if (!hasPagination) {
    if (totalCount !== rows.length) {
      return rows.length > 0 && rows.length < totalCount && document.querySelector(loadMore)
        ? { scroll: true, loaded: rows.length, total: totalCount } : null;
    }
    if (title !== undefined) return names.flatMap((name, index) => name === title ? [index + 1] : []);
    return rows.map(mapRow);
  }
  if (scrollTotal !== undefined) return null;
  const activePage = Number(pagination.querySelector('.byte-pagination-item-active')?.textContent.trim() || 1);
  if (activePage !== pageNumber) return null;
  const nextBtn = pagination.querySelector('.byte-pagination-item-icon:last-child, .byte-pagination-item-next');
  const hasNext = !!nextBtn && !nextBtn.disabled && !nextBtn.classList?.contains('disabled')
    && nextBtn.getAttribute?.('aria-disabled') !== 'true';
  const loaded = previousCount + rows.length;
  if (!rows.length || loaded > totalCount || (!hasNext && loaded !== totalCount)) return null;
  const items = rows.map((row, index) => ({ ...mapRow(row, index), page: pageNumber, position: index + 1 }));
  if (pageNumber > 1 && previousIds.length && items.every(item => item.id && previousIds.includes(item.id))) return null;
  return { paginated: true, total: totalCount, pageNumber, hasNext, items };
}

async function readDraftListDetailed(page, title) {
  await page.goto(CONTENT_PAGE);
  await checkChallenge(page);
  await page.waitForSelector(DRAFT_MENU, { state: 'visible', timeout: 15000 });
  await page.click(DRAFT_MENU, { label: '打开头条号草稿箱' });
  const readPage = async (pageNumber, previousCount, previousIds, scrollTotal) => {
    const selectors = { menu: DRAFT_MENU, scope: DRAFT_SCOPE, card: DRAFT_CARD, loadMore: DRAFT_LOAD_MORE, title, pageNumber, previousCount, previousIds, scrollTotal };
    try { await page.waitForFunction(draftListState, selectors, { timeout: 20000 }); }
    catch {
      await checkChallenge(page);
      const reason = scrollTotal === undefined ? '未确认 Ego 草稿箱已完成加载'
        : `Ego 草稿箱滚动后未加载更多条目（已读 ${previousCount}/${scrollTotal}）`;
      fail('LIST_VIEW_UNVERIFIED', reason);
    }
    await checkChallenge(page);
    const state = await page.evaluate(draftListState, selectors);
    if (!state) fail('LIST_VIEW_UNVERIFIED', 'Ego 草稿箱页面状态发生变化');
    return state;
  };
  let first = await readPage(1, 0, []);
  for (let loads = 1; first.scroll; loads++) {
    if (loads >= MAX_DRAFT_LIST_PAGES) fail('LIST_VIEW_UNVERIFIED', '草稿箱滚动加载次数超出安全上限');
    await page.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'end' }), DRAFT_LOAD_MORE);
    first = await readPage(1, first.loaded, [], first.total);
  }
  if (Array.isArray(first)) {
    if (title !== undefined) return { paginated: false, currentPage: 1, positions: first };
    return { paginated: false, currentPage: 1, rows: first.map((row, index) => ({ ...row, page: 1, position: index + 1 })) };
  }
  const allItems = [...first.items];
  let current = first;
  let pageNumber = 1;
  while (current.hasNext) {
    if (pageNumber >= MAX_DRAFT_LIST_PAGES) fail('LIST_VIEW_UNVERIFIED', '草稿箱分页数量超出安全上限');
    pageNumber++;
    await page.click(DRAFT_NEXT_PAGE, { label: `打开草稿箱第 ${pageNumber} 页` });
    const previousIds = allItems.map(item => item.id).filter(Boolean);
    current = await readPage(pageNumber, allItems.length, previousIds);
    if (!current || Array.isArray(current)) fail('LIST_VIEW_UNVERIFIED', '草稿箱分页状态异常');
    allItems.push(...current.items);
  }
  if (allItems.length !== current.total) fail('LIST_VIEW_UNVERIFIED', '草稿箱分页汇总条数与页面总数不一致');
  if (title !== undefined) {
    return {
      paginated: true,
      currentPage: pageNumber,
      matches: allItems.filter(item => item.title === title),
      rows: allItems,
    };
  }
  return { paginated: true, currentPage: pageNumber, rows: allItems };
}

export async function readDraftList(page, title) {
  const result = await readDraftListDetailed(page, title);
  if (title !== undefined) {
    return result.paginated ? result.matches : result.positions;
  }
  return result.rows.map(({ title: rowTitle, id }) => ({ title: rowTitle, id }));
}

async function openDraftById(task, id) {
  const saved = await task.newPage();
  try {
    await saved.goto(`${EDITOR_URL}?pgc_id=${id}`);
    await checkChallenge(saved);
    const url = new URL(await saved.url());
    const openedId = recordId(url);
    if (url.origin === ORIGIN && url.pathname === EDITOR_PATH && openedId === String(id)) {
      return { saved, id: openedId };
    }
    await saved.close?.().catch(() => {});
    return null;
  } catch (error) {
    await saved.close?.().catch(() => {});
    throw error;
  }
}

async function openDraftEditor(task, page, position) {
  const edit = `${DRAFT_SCOPE} > .list > ${DRAFT_CARD}:nth-child(${position}) a.op-button:text-is("编辑")`;
  const popup = page.waitForEvent('popup', { timeout: 8000 }).catch(() => null);
  const receipt = await page.click(edit, { label: '重开已保存的草稿' });
  const label = receipt?.popups?.[0]?.label;
  const saved = label ? task.page(label) : (await popup) || page;
  try { await saved.waitForURL(`${EDITOR_URL}*`, { timeout: 8000 }); }
  catch { return null; }
  await checkChallenge(saved);
  const url = new URL(await saved.url());
  const id = recordId(url);
  return url.origin === ORIGIN && url.pathname === EDITOR_PATH && id ? { saved, id } : null;
}

export async function openListedDraft(task, page, draft) {
  const list = await readDraftListDetailed(page);
  const matches = list.rows.filter(row => (draft.id ? row.id === draft.id : row.title === draft.title));
  if (matches.length !== 1) fail('DRAFT_LIST_CHANGED', '草稿已变化或标题重复，请重新同步');
  const target = matches[0];
  const editor = target.page === list.currentPage
    ? await openDraftEditor(task, page, target.position)
    : (target.id ? await openDraftById(task, target.id) : null);
  if (!editor || (draft.id && editor.id !== draft.id)) fail('DRAFT_LIST_CHANGED', '打开的草稿 ID 与列表不一致');
  try {
    await editor.saved.waitForFunction(({ selector, title }) => {
      const fields = document.querySelectorAll(selector);
      return fields.length === 1 && fields[0].value.trim() === title;
    }, { selector: TITLE, title: draft.title }, { timeout: 8000 });
  } catch { fail('DRAFT_LIST_CHANGED', '打开的草稿标题与列表不一致'); }
  return editor.saved;
}

async function readEditor(page) {
  return page.evaluate(({ title, body }) => {
    const titles = document.querySelectorAll(title);
    const bodies = document.querySelectorAll(body);
    if (titles.length !== 1 || bodies.length !== 1) return null;
    const copy = bodies[0].cloneNode(true);
    copy.querySelectorAll('.syl-placeholder.ProseMirror-widget, .ProseMirror-widget, .ProseMirror-trailingBreak').forEach(node => {
      if (!node.querySelector('img, a.pgc-link, .pgc-img')) node.remove();
    });
    return { title: titles[0].value, html: copy.innerHTML };
  }, { title: TITLE, body: BODY });
}

function summarizeStructure(html) {
  const root = document.createElement('div');
  root.innerHTML = html;
  const standard = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'strong', 'b', 'em', 'i', 'del', 's', 'strike', 'a', 'br', 'hr', 'img', 'span', 'div']);
  const unusualTags = new Map();
  for (const el of root.querySelectorAll('*')) {
    const tag = el.tagName.toLowerCase();
    if (!standard.has(tag) && !unusualTags.has(tag)) {
      unusualTags.set(tag, [...el.attributes].map(a => a.name).slice(0, 8));
    }
  }
  const blocks = [...root.children].map(child => ({
    tag: child.tagName.toLowerCase(),
    chars: (child.textContent || '').trim().length,
    has_img: !!child.querySelector('img'),
  }));
  return {
    block_count: blocks.length,
    blocks: blocks.slice(0, 20),
    unusual_tags: [...unusualTags.entries()].slice(0, 10).map(([tag, attrs]) => ({ tag, attrs })),
  };
}

async function editorSnapshot(page, html) {
  return contentSnapshot(await page.evaluate(inspectContent, html));
}

function readbackCounts(sources) {
  const empty = sources.flatMap((source, index) => source.caption.trim() ? [] : [index + 1]);
  return { body_images: sources.length, filled_captions: sources.length - empty.length, empty_caption_positions: empty };
}

function mediaDigest(images) {
  return digest(JSON.stringify(images.map(({ uri, caption }) => [uri?.replace(/^\/+/, ''), caption])));
}

async function matchesEditor(page, input, manifest) {
  const actual = await readEditor(page);
  if (actual?.title !== input.title) return false;
  if (!input.images.length) return matchesSnapshot(await editorSnapshot(page, actual.html), manifest);
  if (!manifest.egoMedia) return false;
  const media = await page.evaluate(readEgoMedia, egoMediaParams(input));
  const expected = manifest.egoMedia;
  const savedInput = expected.mode === '三图' ? { ...input, egoCover: legacyAutoCover(input.images) } : input;
  const proof = egoMediaProof(media, savedInput, expected.mode);
  if (!proof || !matchesSnapshot(await editorSnapshot(page, media.html), manifest)) return false;
  if (matchesEgoMedia(proof, expected)) return true;
  if (![...expected.images, ...expected.covers].some(item => item.visual)) return false;
  return matchesEgoMedia(await addEgoVisualProof(page, media, proof), expected);
}

export class EgoDraftPage {
  constructor(task, userId, { onTiming, plainOfficialLink } = {}) {
    this.task = task;
    this.page = task.page('p1');
    this.userId = userId;
    this.editing = false;
    this.listVerified = false;
    this.lastLookup = null;
    this.onTiming = onTiming;
    this.plainOfficialLink = plainOfficialLink;
    this.keepEditorOpen = false;
    this.draftReopens = 0;
    this.maxDraftReopens = DRAFT_REOPEN_LIMIT;
    this.recoveryReasons = [];
    this.mediaFailure = null;
  }

  async measure(stage, work) {
    if (!this.onTiming) return work();
    const started = performance.now();
    try { return await work(); }
    finally { this.onTiming(stage, Math.round(performance.now() - started)); }
  }

  async settleEditor(page, stage, delayMs, frameOpts) {
    const waitMs = isTestRuntime() ? 0 : delayMs;
    if (waitMs > 0) await this.measure(stage, () => pause(waitMs));
    await waitForEditorResponsive(page, frameOpts);
  }

  async settleAfterImageInsert(page, index) {
    if (index === 2) {
      // Give the editor time to recover from the ~10s UI freeze on the third insert,
      // then verify main-thread frames are genuinely responsive again.
      await this.settleEditor(page, 'image_3_wait', THIRD_IMAGE_SETTLE_MS, { quietMs: 1500, timeoutMs: 25000 });
    } else if (index === 0) {
      // The first body image also triggers automatic single-cover extraction and state updates.
      await this.settleEditor(page, 'image_1_wait', FIRST_IMAGE_SETTLE_MS, { quietMs: 1000, timeoutMs: 15000 });
    } else {
      await this.settleEditor(page, `image_${index + 1}_wait`, STEP_SETTLE_MS, { quietMs: 600, timeoutMs: 12000 });
    }
  }

  async switchReopenedEditor(original, reopened) {
    this.editorAction = 'switch_reopened_editor';
    this.observeDraftSave = await observeEgoDraftResponse(reopened);
    await original?.close?.().catch(() => {});
    this.page = reopened;
  }

  async confirmSave(stage, expected, needsId = false, recovery = null) {
    this.saveStage = stage;
    this.saveExpected = expected;
    for (;;) {
      try {
        this.editorAction = `wait_save_${stage}`;
        const saved = await waitEgoDraftSave(this.observeDraftSave, { ...expected, draftId: this.draftId }, (exchange, rejectedDraftId) => {
          this.keepEditorOpen = true;
          if (!this.draftId && rejectedDraftId) this.draftId = rejectedDraftId;
          this.rejectedAutosave = { stage, ...exchange };
        });
        this.draftId = saved.draftId;
        if (needsId && !this.draftId) fail('DRAFT_ID_UNCONFIRMED', '没有确认本次自动保存的草稿 ID，停止写入并回查');
        break;
      } catch (error) {
        if (error.code === 'SUBMISSION_UNCONFIRMED') {
          try { await checkChallenge(this.page); } catch (challengeErr) {
            if (['AUTH_REQUIRED', 'MANUAL_VERIFICATION_REQUIRED'].includes(challengeErr.code)) throw challengeErr;
          }
        }
        if (!isRecoverableEditorError(error)) throw error;
        this.keepEditorOpen = true;
        if (!this.draftId && typeof this.page?.url === 'function') {
          const urlId = recordId(await this.page.url().catch(() => ''));
          if (urlId) this.draftId = urlId;
        }
        const reason = error.code || 'EDITOR_CRASH';
        if (!this.draftId) {
          if (error.code === 'DRAFT_SAVE_7050_UNCONFIRMED') {
            fail(error.code, '头条返回 7050，缺少已确认的草稿 ID，请在编辑页接手');
          }
          throw error;
        }
        if (this.draftReopens >= this.maxDraftReopens) {
          if (error.code === 'DRAFT_SAVE_7050_UNCONFIRMED') {
            fail(error.code, `头条返回 7050，已重开 ${this.maxDraftReopens} 次，请在编辑页接手`);
          }
          fail(error.code || 'EDITOR_RECOVER_EXHAUSTED', `编辑器异常（${reason}），已重开 ${this.maxDraftReopens} 次仍未确认保存`);
        }
        this.recoveryReasons.push({ stage, reason });
        if (await this.reopenDraft(stage, expected, recovery)) break;
      }
    }
    if (this.draftId && this.persistCheckpoint) {
      this.editorAction = 'persist_checkpoint';
      this.persistCheckpoint(this.draftId, {
        stage, snapshot: expected.snapshot, media_hash: mediaDigest(expected.images),
        ...(this.activePlainOfficialLink && { plainOfficialLink: this.activePlainOfficialLink }),
        ...(expected.covers && { covers_hash: digest(JSON.stringify(expected.covers)) }),
      });
    }
  }

  async reopenDraft(stage, expected, recovery = null) {
    try { await this.assertIdentity(); } catch (error) {
      if (['AUTH_REQUIRED', 'MANUAL_VERIFICATION_REQUIRED', 'ACCOUNT_MISMATCH', 'ACCOUNT_UNBOUND', 'IDENTITY_UNAVAILABLE'].includes(error.code)) {
        throw error;
      }
      // Original page may have crashed; verify identity via a fresh page below.
      this.identityPage = await this.task.newPage();
      await verifyEgoIdentity(this.identityPage, this.userId);
    }
    this.draftReopens++;
    this.reopenedCounts = null;
    const original = this.page;
    this.editorAction = 'reopen_draft';
    const reopened = await this.task.newPage();
    try {
      await reopened.goto(`${EDITOR_URL}?pgc_id=${this.draftId}`);
      await checkChallenge(reopened);
      const settleDelay = Math.min(REOPEN_MAX_SETTLE_MS, EDITOR_SETTLE_MS + (this.draftReopens - 1) * REOPEN_BACKOFF_STEP_MS);
      await this.measure('draft_reopen_wait', () => pause(isTestRuntime() ? 0 : settleDelay));
      if (typeof reopened.waitForSelector === 'function') {
        await reopened.waitForSelector(TITLE, { state: 'visible', timeout: 15000 }).catch(() => {});
        await reopened.waitForSelector(BODY, { state: 'visible', timeout: 15000 }).catch(() => {});
      }
      await waitForEditorResponsive(reopened, { quietMs: 800, timeoutMs: 15000 });
      this.editorAction = 'verify_reopened_progress';
      await checkChallenge(reopened);
      const url = new URL(await reopened.url());
      const editor = await readEditor(reopened);
      if (url.origin !== ORIGIN || url.pathname !== EDITOR_PATH || recordId(url) !== this.draftId || editor?.title !== expected.title) {
        fail('DRAFT_REOPEN_UNVERIFIED', '未确认重开的是同一条草稿，请在原编辑页接手');
      }

      if (stage === 'text' && !expected.images.length) {
        const currentSnapshot = await editorSnapshot(reopened, editor.html);
        if (matchesSnapshot(currentSnapshot, expected.snapshot)) {
          await this.switchReopenedEditor(original, reopened);
          return true;
        }
        if (recovery?.pasteText && await reopened.evaluate(inspectBlankBody, BODY)) {
          await this.switchReopenedEditor(original, reopened);
          await this.assertIdentity();
          this.editorAction = 'refill_text';
          await this.page.click(BODY, { label: '定位草稿正文编辑区' });
          await this.page.keyboard.paste(recovery.pasteText);
          return false;
        }
        fail('DRAFT_REOPEN_UNVERIFIED', '重开后的草稿进度与保存版本不符，请在原编辑页接手');
      }

      if (stage === 'links' && !expected.images.length) {
        const currentSnapshot = await editorSnapshot(reopened, editor.html);
        if (matchesSnapshot(currentSnapshot, expected.snapshot)) {
          await this.switchReopenedEditor(original, reopened);
          return true;
        }
        if (recovery?.previousSnapshot && recovery?.links?.length && matchesSnapshot(currentSnapshot, recovery.previousSnapshot)) {
          await this.switchReopenedEditor(original, reopened);
          await this.assertIdentity();
          this.editorAction = 'reinsert_links';
          await insertEgoExternalLinks(this.page, recovery.links);
          const updated = await readEditor(this.page);
          if (updated?.title !== expected.title || !matchesSnapshot(await editorSnapshot(this.page, updated.html), expected.snapshot)) {
            fail('EXTERNAL_LINK_CONTENT_MISMATCH', '外链地址、位置或正文与 Markdown 不一致');
          }
          return false;
        }
        fail('DRAFT_REOPEN_UNVERIFIED', '重开后的草稿进度与保存版本不符，请在原编辑页接手');
      }

      const media = await reopened.evaluate(readEgoMedia, this.mediaParams);
      if (media) this.reopenedCounts = readbackCounts(media.sources);

      const imageStage = /^image_(\d+)$/.exec(stage);
      if (imageStage) {
        const imageIndex = Number(imageStage[1]) - 1;
        const alreadySaved = media?.sources.length === expected.images.length && media.sources.every((source, index) => {
          if (!source.ready || !source.uri) return false;
          const expectedImage = expected.images[index];
          const uriMatch = !expectedImage.uri || source.uri.replace(/^\/+/, '') === expectedImage.uri;
          const captionMatch = source.caption === expectedImage.caption || (index === imageIndex && source.caption === '');
          return uriMatch && captionMatch;
        });
        if (alreadySaved && matchesSnapshot(await editorSnapshot(reopened, media.html), expected.snapshot)) {
          await this.switchReopenedEditor(original, reopened);
          expected.images[imageIndex] = {
            ...expected.images[imageIndex],
            uri: media.sources[imageIndex].uri.replace(/^\/+/, ''),
            caption: media.sources[imageIndex].caption,
          };
          recovery?.onReopenedSources?.(media.sources);
          return true;
        }
        const priorMatched = recovery?.previousSnapshot && media?.sources.length === imageIndex
          && media.sources.every((source, index) => source.ready
            && source.uri?.replace(/^\/+/, '') === expected.images[index].uri
            && source.caption === expected.images[index].caption)
          && matchesSnapshot(await editorSnapshot(reopened, media.html), recovery.previousSnapshot);
        if (!priorMatched || !recovery?.image) {
          fail('DRAFT_REOPEN_UNVERIFIED', '重开后的草稿进度与保存版本不符，请在原编辑页接手');
        }
        await this.switchReopenedEditor(original, reopened);
        await this.assertIdentity();
        this.editorAction = `reinsert_${stage}`;
        await waitForEditorResponsive(this.page);
        await insertEgoImage(this.page, recovery.image, imageIndex, recovery.position, {
          onFailure: info => { this.mediaFailure = info; },
        });
        this.mediaFailure = null;
        await this.settleAfterImageInsert(this.page, imageIndex);
        const freshState = await this.page.evaluate(readEgoMedia, this.mediaParams);
        if (!freshState || freshState.sources.length !== imageIndex + 1 || !freshState.sources[imageIndex].uri
          || (recovery.priorSources || []).some((source, i) =>
            source.uri?.replace(/^\/+/, '') !== freshState.sources[i].uri?.replace(/^\/+/, '')
            || source.caption !== freshState.sources[i].caption)
          || !matchesSnapshot(await editorSnapshot(this.page, freshState.html), expected.snapshot)) {
          fail('IMAGE_ORDER_CHANGED', `第 ${imageIndex + 1} 张图：重开补传后插图位置或正文结构与原稿不一致`);
        }
        expected.images[imageIndex] = {
          ...expected.images[imageIndex],
          uri: freshState.sources[imageIndex].uri.replace(/^\/+/, ''),
          caption: freshState.sources[imageIndex].caption,
        };
        recovery.onReopenedSources?.(freshState.sources);
        return false;
      }

      const caption = /^caption_(\d+)$/.exec(stage);
      const captionIndex = caption ? Number(caption[1]) - 1 : -1;
      const matchesImages = media?.sources.length === expected.images.length && media.sources.every((source, index) =>
        source.ready && source.uri?.replace(/^\/+/, '') === expected.images[index].uri
        && (source.caption === expected.images[index].caption || (index === captionIndex && source.caption === '')));
      const coversMatch = !expected.covers || JSON.stringify(media?.covers.flatMap(cover =>
        cover.ready ? [new URL(cover.src).pathname.replace(/^\/+/, '')] : [])) === JSON.stringify(expected.covers);
      if (!matchesImages || !matchesSnapshot(await editorSnapshot(reopened, media.html), expected.snapshot)) {
        fail('DRAFT_REOPEN_UNVERIFIED', '重开后的草稿进度与保存版本不符，请在原编辑页接手');
      }
      if (!coversMatch) {
        if (stage === 'cover' && recovery?.reapplyCover) {
          await this.switchReopenedEditor(original, reopened);
          await this.assertIdentity();
          this.editorAction = 'reselect_cover';
          return await recovery.reapplyCover(this.page);
        }
        fail('DRAFT_REOPEN_UNVERIFIED', '重开后的草稿进度与保存版本不符，请在原编辑页接手');
      }

      const needsCaption = captionIndex >= 0 && media.sources[captionIndex].caption !== expected.images[captionIndex].caption;
      await this.switchReopenedEditor(original, reopened);
      if (needsCaption) {
        await this.assertIdentity();
        this.editorAction = `refill_${stage}`;
        await setEgoImageCaption(this.page, expected.images[captionIndex], captionIndex);
      }
      return !needsCaption;
    } catch (error) {
      if (this.page === original && error.code !== 'MANUAL_VERIFICATION_REQUIRED'
        && !['user', 'inactive', 'unassigned'].includes(this.task.ownership)) await reopened.close().catch(() => {});
      throw error;
    }
  }

  async assertIdentity() {
    this.editorAction = 'verify_identity';
    if (!this.editing) return verifyEgoIdentity(this.page, this.userId);
    await checkChallenge(this.page);
    const identity = await this.page.evaluate(inspectIdentityLink, IDENTITY_LINK);
    if (identity) return verifyIdentity(identity, { userId: this.userId });
    this.identityPage ??= await this.task.newPage();
    await verifyEgoIdentity(this.identityPage, this.userId);
  }

  async findRecord(input, entry) {
    this.editorAction = 'open_draft_list';
    this.editing = false;
    this.listVerified = false;
    this.reopenedCounts = null;
    this.reopenedPage = null;
    this.lastLookup = { kind: 'draft_save', complete: false };
    const page = this.page;
    const list = await readDraftListDetailed(page, input.title);
    const hits = list.paginated ? list.matches : list.positions;
    this.listVerified = true;
    this.lastLookup = { kind: 'draft_save', complete: true, found: hits.length > 0, ambiguous: hits.length > 1, content_matches: false };
    if (hits.length > 1) return { ambiguous: true };
    if (!hits.length) return null;
    const record = { status: 'draft_saved', contentMatches: false };
    const manifest = entry?.manifest?.schema_version === 2 ? entry.manifest : null;
    const current = this.saveExpected?.title === input.title ? this.saveExpected : null;
    const checkpoint = entry?.article_id && entry.checkpoint?.snapshot?.schema_version === 2 ? entry.checkpoint : null;
    if (!manifest && !current && !entry?.article_id) return record;
    this.editorAction = 'open_list_record';
    let editor;
    if (list.paginated) {
      const target = hits[0];
      editor = target.page === list.currentPage
        ? await openDraftEditor(this.task, page, target.position)
        : (target.id ? await openDraftById(this.task, target.id) : null);
    } else {
      editor = await openDraftEditor(this.task, page, hits[0]);
    }
    if (!editor) return record;
    const { saved, id } = editor;
    if ((entry?.article_id && id !== String(entry.article_id))
      || (current && this.draftId && id !== this.draftId)) return record;
    Object.assign(record, { id, url: `${EDITOR_URL}?pgc_id=${id}` });
    this.reopenedPage = saved;
    this.lastLookup.reopened = true;
    this.editorAction = 'verify_list_record';
    if (!manifest) {
      record.progressMessage = await this.readPartialDraft(saved, input, current, checkpoint);
      return record;
    }
    if (manifest.egoExternalLinkCount === undefined && input.html.includes('<a ')) {
      const rendered = await saved.evaluate(renderEgoHtml, { html: input.html, markers: egoMediaParams(input).markers });
      if (rendered.links.some(link => typeof link === 'string')) {
        this.lastLookup.external_links_need_update = true;
        return record;
      }
    }
    // A nonempty editor can be an intermediate hydration state. Recheck the full manifest.
    for (let attempt = 0; attempt < 12; attempt++) {
      if (await matchesEditor(saved, input, manifest)) {
        record.contentMatches = true;
        break;
      }
      await pause(1000);
    }
    this.lastLookup.content_matches = record.contentMatches;
    if (!record.contentMatches && checkpoint) record.progressMessage = await this.readPartialDraft(saved, input, current, checkpoint);
    return record;
  }

  async readPartialDraft(page, input, expected, checkpoint) {
    const ready = await page.waitForFunction(({ titleField, body, title }) => {
      const editor = document.querySelector(body);
      return document.querySelector(titleField)?.value === title && !!editor &&
        (editor.textContent.trim() || editor.querySelector('img,hr,pre'));
    }, { titleField: TITLE, body: BODY, title: input.title }, { timeout: 5000 }).catch(() => false);
    if (!ready) return;
    const state = await page.evaluate(readEgoMedia, egoMediaParams(input));
    if (!state) return;
    const snapshot = await editorSnapshot(page, state.html);
    const mediaHash = mediaDigest(state.sources);
    const counts = readbackCounts(state.sources);
    const emptyCaptions = counts.empty_caption_positions;
    const coverMatches = !checkpoint?.covers_hash || (state.covers.every(cover => cover.ready)
      && digest(JSON.stringify(state.covers.map(cover => new URL(cover.src).pathname.replace(/^\/+/, '')))) === checkpoint.covers_hash);
    this.lastLookup.persisted = {
      ...counts,
      ...(expected && { current_stage_matches: mediaHash === mediaDigest(expected.images) && matchesSnapshot(snapshot, expected.snapshot) }),
      ...(checkpoint && { checkpoint_stage: checkpoint.stage, checkpoint_matches: state.sources.every(source => source.ready)
        && mediaHash === checkpoint.media_hash && matchesSnapshot(snapshot, checkpoint.snapshot) && coverMatches }),
    };
    const missing = emptyCaptions.length ? `，第 ${emptyCaptions.join('、')} 张图的图注为空` : '';
    const changed = this.lastLookup.persisted.checkpoint_matches === false ? '与上次确认的进度有差异。' : '';
    return `已重开草稿，读到 ${state.sources.length}/${input.images.length} 张正文图${missing}。${changed}整稿仍待核对。`;
  }

  async prepare(input, persistCheckpoint) {
    this.persistCheckpoint = persistCheckpoint;
    this.maxDraftReopens = Math.max(DRAFT_REOPEN_LIMIT, DRAFT_REOPEN_LIMIT + Math.ceil((input.images?.length || 0) / 2));
    this.editorAction = 'open_editor';
    let page = this.page;
    await page.goto(EDITOR_URL);
    await checkChallenge(page);
    await page.waitForSelector(TITLE, { state: 'visible', timeout: 15000 });
    await page.waitForSelector(BODY, { state: 'visible', timeout: 15000 });
    await page.waitForSelector(FOOTER, { state: 'visible', timeout: 15000 });
    this.editing = true;
    await this.assertIdentity();
    this.editorAction = 'inspect_blank_editor';
    const blank = await page.evaluate(({ title, body, footer }) => {
      const titles = document.querySelectorAll(title);
      const bodies = document.querySelectorAll(body);
      const editor = bodies[0]?.cloneNode(true);
      editor?.querySelectorAll('.syl-placeholder.ProseMirror-widget').forEach(node => node.remove());
      const max = titles[0]?.maxLength;
      return {
        empty: location.search === '' && titles.length === 1 && bodies.length === 1 && !titles[0].value && !editor?.textContent.trim()
          && !editor.querySelector('img,video,pre,table,iframe,audio') && !document.querySelector('[class*="cover"] img'),
        automatic: /^(草稿将自动保存|草稿保存中\.{3})$/.test(document.querySelector(footer)?.textContent.trim() || ''),
        max,
      };
    }, { title: TITLE, body: BODY, footer: FOOTER });
    if (!blank.empty) fail('EDITOR_NOT_EMPTY', '未确认 Ego 编辑器为空，停止填写');
    if (!blank.automatic) fail('DRAFT_SAVE_UNAVAILABLE', '未识别到头条自动保存状态');
    if (blank.max > 0 && input.title.length > blank.max) fail('PLATFORM_TITLE_LIMIT', '标题超过编辑器上限');
    const originalHtml = input.textParagraphs ? renderTextParagraphs(input.textParagraphs.map(paragraph => paragraph.replace(/\r?\n\s*$/, ''))) : input.html;
    const params = egoMediaParams(input);
    this.mediaParams = params;
    const rendered = await page.evaluate(renderEgoHtml, { html: originalHtml, markers: params.markers });
    if (rendered.positioned.length !== params.markers.length || rendered.positioned.some((marker, i) => marker !== params.markers[i])) {
      fail('IMAGE_POSITION_UNSUPPORTED', '正文配图应放在文章段落中，列表、标题、引用或链接内部的图片位置暂不可安全替换');
    }
    const hasLinks = rendered.links.length > 0;
    const stageHtml = (count, linked = false) => rendered.parts.filter(part => part.slot === null || part.slot < count)
      .map(part => linked ? part.linkedHtml : part.html).join('');
    const textHtml = stageHtml(0);
    const text = input.images.length ? rendered.parts.filter(part => part.slot === null).map(part => part.text).join('') : input.content;
    this.manifest = { ...await editorSnapshot(page, stageHtml(input.images.length, hasLinks)), coverKey: null,
      egoExternalLinkCount: rendered.links.length };
    this.draftId = null;
    this.saveExpected = null;
    this.saveStage = null;
    this.observeDraftSave = await observeEgoDraftResponse(page);
    const expectation = (snapshot, sources = []) => ({
      title: input.title,
      snapshot,
      images: sources.map(({ uri, caption }, index) => ({ uri: uri.replace(/^\/+/, ''), caption, marker: params.markers[index] })),
    });
    let snapshot = input.images.length || hasLinks ? await editorSnapshot(page, textHtml) : this.manifest;
    const textPastePayload = textHtml.trim() ? { text, html: textHtml } : null;
    this.pendingSave = null;
    await this.measure('text', async () => {
      this.editorAction = 'fill_text';
      await page.click(TITLE, { label: '填写草稿文章标题' });
      await page.keyboard.paste(input.title);
      await page.waitForFunction(({ title, value }) => document.querySelector(title)?.value === value, { title: TITLE, value: input.title }, { timeout: 5000 });
      if (textPastePayload) {
        await page.click(BODY, { label: '定位草稿正文编辑区' });
        await page.keyboard.paste(textPastePayload);
      }
      if ((input.images.length || hasLinks) && textPastePayload) {
        await this.confirmSave('text', expectation(snapshot), true, { pasteText: textPastePayload });
      }
    });
    page = this.page;
    const textSnapshot = snapshot;
    if (hasLinks) {
      snapshot = await this._applyLinks(page, input, rendered, stageHtml, textSnapshot, expectation);
      page = this.page;
    }
    if (!input.images.length) {
      this.pendingSave = {
        stage: hasLinks ? 'links' : 'text',
        expected: expectation(snapshot),
        recovery: hasLinks
          ? { previousSnapshot: textSnapshot, links: rendered.links }
          : (textPastePayload ? { pasteText: textPastePayload } : null),
      };
      return this.manifest;
    }

    // An image-only draft starts with the editor's own empty caret paragraph.
    if (textHtml.trim()) {
      this.editorAction = 'verify_pasted_text';
      const pasted = await readEditor(page);
      if (!pasted || !matchesSnapshot(await editorSnapshot(page, pasted.html), snapshot)) {
        if (pasted?.html) {
          const actualSummary = await page.evaluate(summarizeStructure, pasted.html).catch(() => null);
          const expectedSummary = await page.evaluate(summarizeStructure, textHtml).catch(() => null);
          this.structureDiff = { step: 'verify_pasted_text', expected: expectedSummary, actual: actualSummary };
        }
        fail('EDITOR_CONTENT_MISMATCH', '富文本粘贴后，正文格式与 Markdown 不一致');
      }
    }
    return this._continueMediaAndCover({
      input, params, rendered, hasLinks, stageHtml, expectation,
      startIndex: 0, pendingCaptionForPrevious: false, initialSources: [], initialSnapshot: snapshot,
    });
  }

  async _applyLinks(page, input, rendered, stageHtml, textSnapshot, expectation) {
    await this.settleEditor(page, 'pre_links_settle', STEP_SETTLE_MS);
    this.editorAction = 'insert_links';
    this.saveStage = 'links';
    await checkChallenge(page);
    await this.measure('links', () => insertEgoExternalLinks(page, rendered.links));
    const snapshot = await editorSnapshot(page, stageHtml(0, true));
    const updated = await readEditor(page);
    if (updated?.title !== input.title || !matchesSnapshot(await editorSnapshot(page, updated.html), snapshot)) {
      fail('EXTERNAL_LINK_CONTENT_MISMATCH', '外链地址、位置或正文与 Markdown 不一致');
    }
    if (input.images.length) {
      await this.confirmSave('links', expectation(snapshot), true, {
        previousSnapshot: textSnapshot,
        links: rendered.links,
      });
    }
    return snapshot;
  }

  async _continueMediaAndCover({
    input, params, rendered, hasLinks, stageHtml, expectation,
    startIndex = 0, pendingCaptionForPrevious = false, initialSources = [], initialSnapshot,
  }) {
    let page = this.page;
    let sources = [...initialSources];
    let snapshot = initialSnapshot;

    if (pendingCaptionForPrevious && startIndex > 0) {
      const prevIndex = startIndex - 1;
      const prevImage = input.images[prevIndex];
      await this.settleEditor(page, `pre_caption_${prevIndex + 1}_settle`, STEP_SETTLE_MS);
      this.editorAction = `fill_caption_${prevIndex + 1}`;
      await checkChallenge(page);
      await setEgoImageCaption(page, prevImage, prevIndex);
      sources = sources.map((source, i) => i === prevIndex ? { ...source, caption: prevImage.caption } : source);
      await this.confirmSave(`caption_${prevIndex + 1}`, expectation(snapshot, sources), true);
      page = this.page;
      await waitForEditorResponsive(page);
    }

    for (let index = startIndex; index < input.images.length; index++) {
      const image = input.images[index];
      await this.settleEditor(page, `pre_image_${index + 1}_settle`, STEP_SETTLE_MS);
      this.editorAction = `insert_image_${index + 1}`;
      await checkChallenge(page);
      const previousSnapshot = snapshot;
      snapshot = await editorSnapshot(page, stageHtml(index + 1, hasLinks));
      await this.measure(`image_${index + 1}`, async () => {
        let state = null;
        let alreadyConfirmed = false;
        const imageRecovery = {
          previousSnapshot,
          priorSources: sources,
          image,
          position: rendered.positions[index],
          onReopenedSources: updatedSources => { state = { ...(state || {}), sources: updatedSources }; },
        };
        try {
          this.mediaFailure = null;
          await insertEgoImage(page, image, index, rendered.positions[index], {
            onFailure: info => { this.mediaFailure = info; },
          });
          await this.settleAfterImageInsert(page, index);
          state = await page.evaluate(readEgoMedia, params);
          if (!state || state.sources.length !== index + 1 || !state.sources[index].uri
            || sources.some((source, i) => source.uri !== state.sources[i].uri || source.caption !== state.sources[i].caption)
            || !matchesSnapshot(await editorSnapshot(page, state.html), snapshot)) {
            const actualSummary = state?.html ? await page.evaluate(summarizeStructure, state.html).catch(() => null) : null;
            const expectedSummary = await page.evaluate(summarizeStructure, stageHtml(index + 1, hasLinks)).catch(() => null);
            this.structureDiff = {
              step: `insert_image_${index + 1}`,
              expected_sources: index + 1,
              actual_sources: state?.sources?.length ?? null,
              expected: expectedSummary,
              actual: actualSummary,
            };
            fail('IMAGE_ORDER_CHANGED', `第 ${index + 1} 张图：插图位置或正文结构与原稿不一致`);
          }
          await checkChallenge(page);
        } catch (error) {
          if (error?.mediaFailure) this.mediaFailure = error.mediaFailure;
          if (!isRecoverableEditorError(error) || !this.draftId || this.draftReopens >= this.maxDraftReopens) {
            throw error;
          }
          this.keepEditorOpen = true;
          this.recoveryReasons.push({
            stage: `image_${index + 1}`,
            reason: error.code || 'EDITOR_CRASH',
            ...(error.mediaFailure?.branch && { branch: error.mediaFailure.branch }),
          });
          const placeholderExpected = expectation(snapshot, [...sources, { uri: '', caption: '' }]);
          alreadyConfirmed = await this.reopenDraft(`image_${index + 1}`, placeholderExpected, imageRecovery);
          page = this.page;
          this.mediaFailure = null;
          if (alreadyConfirmed && this.draftId && this.persistCheckpoint) {
            this.persistCheckpoint(this.draftId, {
              stage: `image_${index + 1}`, snapshot, media_hash: mediaDigest(state.sources),
            });
          }
        }
        if (image.caption && state.sources[index].caption !== image.caption) {
          // Inserting an image and editing its caption trigger separate saves.
          // Confirm the inserted image before the caption advances the draft.
          if (!alreadyConfirmed) {
            await this.confirmSave(`image_${index + 1}`, expectation(snapshot, state.sources), true, imageRecovery);
            page = this.page;
          }
          await this.settleEditor(page, `pre_caption_${index + 1}_settle`, STEP_SETTLE_MS);
          this.editorAction = `fill_caption_${index + 1}`;
          await checkChallenge(page);
          await setEgoImageCaption(page, image, index);
          sources = state.sources.map((source, i) => i === index ? { ...source, caption: image.caption } : source);
          await this.confirmSave(`caption_${index + 1}`, expectation(snapshot, sources), true);
        } else {
          if (!alreadyConfirmed) {
            await this.confirmSave(`image_${index + 1}`, expectation(snapshot, state.sources), true, imageRecovery);
          }
          sources = state.sources.map((source, i) => i === index ? { ...source, caption: image.caption } : source);
        }
        page = this.page;
        await waitForEditorResponsive(page);
      });
    }

    await this.settleEditor(page, 'pre_cover_settle', STEP_SETTLE_MS);
    this.editorAction = 'select_cover_mode';
    const applyCover = async currentPage => {
      const beforeCover = await currentPage.evaluate(readEgoMedia, params);
      const mode = await this.measure('cover', () => setEgoCover(currentPage, input.egoCover, sources, step => { this.editorAction = step; }, beforeCover));
      this.editorAction = 'verify_cover';
      await checkChallenge(currentPage);
      const media = await currentPage.evaluate(readEgoMedia, params);
      const proof = egoMediaProof(media, input, mode);
      if (!proof || sources.some((source, i) => source.uri !== media.sources[i].uri)) {
        fail('EGO_MEDIA_UNVERIFIED', '正文图片描述或封面未按预期填写和加载');
      }
      this.manifest.egoMedia = await this.measure('media_proof', () => addEgoVisualProof(currentPage, media, proof));
      const changed = mode !== beforeCover?.mode || media.covers.length !== beforeCover.covers.length
        || media.covers.some((cover, index) => cover.src !== beforeCover.covers[index].src);
      const covers = media.covers.map(cover => new URL(cover.src).pathname.replace(/^\/+/, ''));
      return { changed, covers };
    };
    let coverResult;
    try { coverResult = await applyCover(page); }
    catch (error) {
      if (error.code !== 'COVER_PICKER_UNAVAILABLE' || this.draftReopens >= this.maxDraftReopens
        || ['user', 'inactive', 'unassigned'].includes(this.task.ownership)) throw error;
      this.recoveryReasons.push({ stage: 'cover', reason: error.code });
      // The body images and their captions have already been saved. Recheck
      // the same draft before attempting the cover in a fresh editor.
      await this.reopenDraft('cover', expectation(snapshot, sources));
      coverResult = await applyCover(this.page);
    }
    if (coverResult.changed) {
      const coverExpected = { ...expectation(snapshot, sources), covers: coverResult.covers };
      this.pendingSave = {
        stage: 'cover',
        expected: coverExpected,
        recovery: {
          reapplyCover: async reopenedPage => {
            const refreshed = await applyCover(reopenedPage);
            coverExpected.covers = refreshed.covers;
            return !refreshed.changed;
          },
        },
      };
    }
    return this.manifest;
  }

  async resumeFromCheckpoint(input, entry, persistCheckpoint, { recoverInitialText = false } = {}) {
    let draftId = String(entry?.article_id || '');
    const checkpoint = entry?.checkpoint;
    if (recoverInitialText) {
      this.editorAction = 'resume_open_draft';
      this.reopenedPage = await openListedDraft(this.task, this.page, { title: input.title });
      draftId = recordId(await this.reopenedPage.url());
    }
    if (!/^[1-9]\d*$/.test(draftId) || (!recoverInitialText && (!checkpoint?.stage || checkpoint?.snapshot?.schema_version !== 2))) {
      fail('DRAFT_RESUME_UNVERIFIED', '缺少可验证的本地草稿 ID 或检查点，无法安全续传');
    }
    this.persistCheckpoint = persistCheckpoint;
    this.maxDraftReopens = Math.max(DRAFT_REOPEN_LIMIT, DRAFT_REOPEN_LIMIT + Math.ceil((input.images?.length || 0) / 2));
    this.editorAction = 'resume_open_draft';
    let reusedPage = null;
    if (this.reopenedPage) {
      try {
        const reopenedUrl = new URL(await this.reopenedPage.url());
        if (reopenedUrl.origin === ORIGIN && reopenedUrl.pathname === EDITOR_PATH && recordId(reopenedUrl) === draftId) {
          reusedPage = this.reopenedPage;
        } else {
          await this.reopenedPage.close?.().catch(() => {});
        }
      } catch {
        await this.reopenedPage.close?.().catch(() => {});
      }
      this.reopenedPage = null;
    }
    let page = this.page;
    if (reusedPage) {
      const original = this.page;
      page = reusedPage;
      this.page = reusedPage;
      if (original && original !== reusedPage) await original.close?.().catch(() => {});
    } else {
      try {
        await page.goto(`${EDITOR_URL}?pgc_id=${draftId}`);
      } catch (error) {
        if (error?.name === 'OperationError') throw error;
        fail('DRAFT_RESUME_OPEN_FAILED', `打开原草稿 ${draftId} 失败，请稍后重试或人工核对`);
      }
      await this.measure('draft_resume_wait', () => pause(isTestRuntime() ? 0 : STEP_SETTLE_MS));
    }
    await checkChallenge(page);
    if (typeof page.waitForSelector === 'function') {
      await page.waitForSelector(TITLE, { state: 'visible', timeout: 15000 }).catch(() => {});
      await page.waitForSelector(BODY, { state: 'visible', timeout: 15000 }).catch(() => {});
    }
    await waitForEditorResponsive(page, { quietMs: 800, timeoutMs: 15000 });
    this.editing = true;
    await this.assertIdentity();

    const url = new URL(await page.url());
    const editor = await readEditor(page);
    if (!editor) {
      fail('DRAFT_RESUME_EDITOR_UNAVAILABLE', `原草稿 ${draftId} 编辑器标题或正文区域未就绪，停止续传`);
    }
    if (url.origin !== ORIGIN || url.pathname !== EDITOR_PATH || recordId(url) !== draftId || editor.title !== input.title) {
      fail('DRAFT_RESUME_UNVERIFIED', '续传打开的草稿 ID 或标题与原任务不一致，停止写入');
    }

    const originalHtml = input.textParagraphs ? renderTextParagraphs(input.textParagraphs.map(paragraph => paragraph.replace(/\r?\n\s*$/, ''))) : input.html;
    const params = egoMediaParams(input);
    this.mediaParams = params;
    const original = await page.evaluate(renderEgoHtml, { html: originalHtml, markers: params.markers });
    const plainOfficialLink = checkpoint?.plainOfficialLink || this.plainOfficialLink;
    const replacingLink = Boolean(plainOfficialLink && !checkpoint?.plainOfficialLink);
    const citation = original.links.find(link => link?.url === plainOfficialLink);
    if (plainOfficialLink) {
      const url = URL.canParse(plainOfficialLink) ? new URL(plainOfficialLink) : null;
      if (!citation || original.links.length !== 1 || url?.protocol !== 'https:' || !url.hostname.endsWith('.gov.cn') ||
        url.username || url.password || (replacingLink && (checkpoint?.stage !== 'text' ||
          entry.edit_failure?.error_code !== 'EXTERNAL_LINK_INSERT_FAILED'))) {
        fail('DRAFT_RESUME_UNVERIFIED', '未确认官方来源网址和外链失败检查点，停止续传');
      }
    }
    const rendered = plainOfficialLink
      ? await page.evaluate(renderEgoHtml, { html: originalHtml, markers: params.markers, plainOfficialLink })
      : original;
    if (rendered.positioned.length !== params.markers.length || rendered.positioned.some((marker, i) => marker !== params.markers[i])) {
      fail('IMAGE_POSITION_UNSUPPORTED', '正文配图应放在文章段落中，列表、标题、引用或链接内部的图片位置暂不可安全替换');
    }
    const hasLinks = rendered.links.length > 0;
    const stageHtml = (count, linked = false) => rendered.parts.filter(part => part.slot === null || part.slot < count)
      .map(part => linked ? part.linkedHtml : part.html).join('');
    this.manifest = { ...await editorSnapshot(page, stageHtml(input.images.length, hasLinks)), coverKey: null,
      egoExternalLinkCount: rendered.links.length };
    this.draftId = draftId;
    this.saveExpected = null;
    this.saveStage = null;
    this.pendingSave = null;
    this.observeDraftSave = await observeEgoDraftResponse(page);
    const expectation = (snapshot, sources = []) => ({
      title: input.title,
      snapshot,
      images: sources.map(({ uri, caption }, index) => ({ uri: uri.replace(/^\/+/, ''), caption, marker: params.markers[index] })),
    });

    const stage = recoverInitialText ? 'text' : checkpoint.stage;
    if (stage === 'text' || stage === 'links') {
      const currentSnapshot = await editorSnapshot(page, editor.html);
      const previousHtml = replacingLink ? original.parts.filter(part => part.slot === null).map(part => part.html).join('')
        : stageHtml(0, stage === 'links');
      const expectedStageSnapshot = await editorSnapshot(page, previousHtml);
      if (!matchesSnapshot(currentSnapshot, expectedStageSnapshot) || (!recoverInitialText && !matchesSnapshot(currentSnapshot, checkpoint.snapshot))) {
        fail('DRAFT_RESUME_UNVERIFIED', '线上草稿正文与本地检查点不一致，停止续传');
      }
      if (recoverInitialText) {
        const media = await page.evaluate(readEgoMedia, params);
        if (!media || media.sources.length || media.covers.some(cover => cover.src)) {
          fail('DRAFT_RESUME_UNVERIFIED', '原草稿已有媒体或媒体状态未知，停止续传');
        }
        persistCheckpoint(draftId, { stage, snapshot: currentSnapshot, media_hash: mediaDigest([]) });
      }
      let snapshot = expectedStageSnapshot;
      this.activePlainOfficialLink = plainOfficialLink;
      if (replacingLink) {
        this.editorAction = 'write_plain_official_citation';
        await checkChallenge(page);
        await insertEgoPlainCitation(page, citation);
        snapshot = await editorSnapshot(page, stageHtml(0));
        await this.confirmSave('links', expectation(snapshot), true);
      } else if (stage === 'text' && hasLinks) {
        snapshot = await this._applyLinks(page, input, rendered, stageHtml, expectedStageSnapshot, expectation);
      }
      if (!input.images.length) {
        this.pendingSave = {
          stage: hasLinks ? 'links' : 'text',
          expected: expectation(snapshot),
          recovery: hasLinks ? { previousSnapshot: expectedStageSnapshot, links: rendered.links } : null,
        };
        return this.manifest;
      }
      return this._continueMediaAndCover({
        input, params, rendered, hasLinks, stageHtml, expectation,
        startIndex: 0, pendingCaptionForPrevious: false, initialSources: [], initialSnapshot: snapshot,
      });
    }

    this.activePlainOfficialLink = plainOfficialLink;
    let media = await page.evaluate(readEgoMedia, params);
    if (media?.sources.some(source => !source.ready)) {
      await page.waitForFunction(({ body, card }) => {
        const editor = document.querySelector(body);
        return !!editor && [...editor.children].filter(node => node.querySelector(card)).every(node => {
          const preview = node.querySelector('.img-loading-container img');
          return preview?.complete && preview.naturalWidth > 0;
        });
      }, params, { timeout: 15000 }).catch(() => {});
      media = await page.evaluate(readEgoMedia, params);
    }
    if (!media || !media.sources.every(source => source.ready && source.uri)) {
      fail('DRAFT_RESUME_UNVERIFIED', '续传读取线上草稿图片状态异常，停止续传');
    }
    const currentSnapshot = await editorSnapshot(page, media.html);
    if (mediaDigest(media.sources) !== checkpoint.media_hash || !matchesSnapshot(currentSnapshot, checkpoint.snapshot)) {
      fail('DRAFT_RESUME_UNVERIFIED', '线上草稿图片或正文与本地检查点不一致，停止续传');
    }

    const imgMatch = /^(image|caption)_(\d+)$/.exec(stage);
    if (imgMatch) {
      const kind = imgMatch[1];
      const count = Number(imgMatch[2]);
      if (count < 1 || count > input.images.length || media.sources.length !== count) {
        fail('DRAFT_RESUME_UNVERIFIED', '线上草稿图片数量与检查点不符，停止续传');
      }
      const expectedStageSnapshot = await editorSnapshot(page, stageHtml(count, hasLinks));
      if (!matchesSnapshot(currentSnapshot, expectedStageSnapshot)) {
        fail('DRAFT_RESUME_UNVERIFIED', '线上草稿图文结构与原稿不符，停止续传');
      }
      const needsCaption = kind === 'image'
        && Boolean(input.images[count - 1].caption)
        && media.sources[count - 1].caption !== input.images[count - 1].caption;
      return this._continueMediaAndCover({
        input, params, rendered, hasLinks, stageHtml, expectation,
        startIndex: count, pendingCaptionForPrevious: needsCaption,
        initialSources: media.sources, initialSnapshot: expectedStageSnapshot,
      });
    }

    if (stage === 'cover') {
      if (media.sources.length !== input.images.length) {
        fail('DRAFT_RESUME_UNVERIFIED', '线上草稿图片数量与检查点不符，停止续传');
      }
      const expectedStageSnapshot = await editorSnapshot(page, stageHtml(input.images.length, hasLinks));
      if (!matchesSnapshot(currentSnapshot, expectedStageSnapshot)) {
        fail('DRAFT_RESUME_UNVERIFIED', '线上草稿正文与原稿不符，停止续传');
      }
      return this._continueMediaAndCover({
        input, params, rendered, hasLinks, stageHtml, expectation,
        startIndex: input.images.length, pendingCaptionForPrevious: false,
        initialSources: media.sources, initialSnapshot: expectedStageSnapshot,
      });
    }

    fail('DRAFT_RESUME_UNVERIFIED', `不支持从未知检查点阶段 ${stage} 续传`);
  }

  async checkReady(input) {
    this.editorAction = 'verify_editor';
    await checkChallenge(this.page);
    if (!await matchesEditor(this.page, input, this.manifest)) {
      fail('EDITOR_CONTENT_MISMATCH', 'Ego 编辑器未完整接收标题、正文、图片描述或封面');
    }
  }

  async submit() {
    try {
      if (this.pendingSave) {
        await this.confirmSave(this.pendingSave.stage, this.pendingSave.expected, false, this.pendingSave.recovery);
      }
      await waitForEditorResponsive(this.page);
      this.keepEditorOpen = false;
    } finally { this.editing = false; }
  }

  diagnose(stage) {
    return { stage, save_stage: this.saveStage, lookup: this.lastLookup,
      ...(this.reopenedCounts && { readback: this.reopenedCounts }),
      ...(this.keepEditorOpen && { keep_editor_open: true }),
      ...(this.draftReopens && { draft_reopens: this.draftReopens }),
      ...(this.recoveryReasons.length && { recovery_reasons: this.recoveryReasons }),
      ...(this.mediaFailure && { media_failure: this.mediaFailure }),
      ...(this.structureDiff && { structure_diff: this.structureDiff }),
    };
  }
}
