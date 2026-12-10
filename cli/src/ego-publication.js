import { setTimeout as pause } from 'node:timers/promises';
import { checkChallenge, waitForEditorResponsive } from './ego-draft-page.js';
import { parseJson } from './ego-draft-save.js';
import { readEgoPublications } from './ego-published.js';
import { recordId } from './article-records.js';
import { fail } from './errors.js';

const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';
const footer = '.garr-footer-publish-content button';
const editorPath = '/profile_v4/graphic/publish';
const digits = value => /^[1-9]\d+$/.test(String(value ?? ''));
const CONFIRM_BUTTON_TIMEOUT_MS = 20_000;
const SUBMISSION_RESPONSE_TIMEOUT_MS = 25_000;

function isTestRuntime() {
  return process.env.NODE_ENV === 'test'
    || process.env.npm_lifecycle_event === 'test'
    || Boolean(process.env.NODE_TEST_CONTEXT)
    || process.execArgv.some(arg => arg === '--test' || arg.startsWith('--test-'));
}

function footerButton({ label, path }) {
  if (location.origin !== 'https://mp.toutiao.com' || location.pathname !== path) return false;
  const buttons = [...document.querySelectorAll('.garr-footer-publish-content button')].filter(
    button => button.innerText.trim() === label && button.getClientRects().length &&
      getComputedStyle(button).visibility === 'visible');
  return buttons.length === 1 && !buttons[0].disabled && buttons[0].getAttribute('aria-disabled') !== 'true';
}

function aiDeclarationState() {
  const labels = [...document.querySelectorAll('.source-info-wrap label,.source-info-wrap [role="checkbox"]')].filter(element =>
    element.getClientRects().length && getComputedStyle(element).visibility === 'visible' &&
    /^(引用AI|AI生成)$/.test(element.innerText.trim().replace(/\s+/g, '')));
  const roots = [...new Set(labels.map(element => element.closest('label') || element))];
  if (roots.length !== 1) return null;
  const control = roots[0].querySelector('input[type="checkbox"],[role="checkbox"]') ||
    (roots[0].matches('[role="checkbox"]') ? roots[0] : null);
  if (!control || control.disabled || control.getAttribute('aria-disabled') === 'true') return null;
  const checked = control.type === 'checkbox' ? control.checked : control.getAttribute('aria-checked') === 'true';
  return { label: roots[0].innerText.trim(), kind: roots[0].matches('label') ? 'label' : '[role="checkbox"]', checked };
}

async function markAiDeclaration(page) {
  const field = await page.evaluate(aiDeclarationState);
  if (!field) return false;
  if (!field.checked) {
    const label = field.label.replace(/\s+/g, ' ').trim();
    await page.click(`.source-info-wrap ${field.kind}:text-is(${JSON.stringify(label)})`, { label: '添加头条 AI 作品声明' });
  }
  return (await page.evaluate(aiDeclarationState))?.checked === true;
}

export function parsePublicationResponse(request, body, draftId, title) {
  if (String(request.save) !== '1' || String(request.is_app_preview) === '1' || request.title !== title ||
      String(request.pgc_id ?? request.pgcId ?? request.draft_id ?? request.id) !== draftId) return null;
  const code = body?.code ?? body?.errno ?? body?.status_code;
  if (code === undefined || !/^-?\d+$/.test(String(code))) return null;
  if (Number(code) !== 0) return { code: Number(code) };
  const fields = [body.data?.article, body.data, body];
  const ids = fields.flatMap(row => [row?.group_id, row?.groupId, row?.item_id, row?.itemId,
    row?.article_id, row?.articleId, row?.pgc_id, row?.pgcId])
    .filter(digits).map(String);
  return { code: 0, ids: [...new Set([draftId, ...ids])] };
}

async function startObserving(page) {
  // Observe the real UI submission. The platform's write endpoint is never called by this code.
  await page.cdp('Network.enable', { maxPostDataSize: 131072 });
  await page.events();
}

async function submissionResponse(page, id, title) {
  const requests = new Map();
  const deadline = Date.now() + SUBMISSION_RESPONSE_TIMEOUT_MS;
  const payload = async (method, requestId) => {
    const receipt = await page.cdp(method, { requestId }, { timeout: 2000 }).catch(() => null);
    return receipt?.result ?? receipt;
  };
  do {
    for (const { method, params } of await page.events()) {
      if (method === 'Network.requestWillBeSent' && params.request?.method === 'POST' &&
          params.request.url.split('?')[0] === endpoint) {
        const raw = params.request.postData ?? (await payload('Network.getRequestPostData', params.requestId))?.postData;
        if (raw) {
          const query = Object.fromEntries(new URL(params.request.url).searchParams);
          requests.set(params.requestId, { ...query, ...(parseJson(raw) || Object.fromEntries(new URLSearchParams(raw))) });
        }
      } else if (method === 'Network.loadingFinished' && requests.has(params.requestId)) {
        const response = await payload('Network.getResponseBody', params.requestId);
        const body = response?.body && parseJson(response.base64Encoded ?
          Buffer.from(response.body, 'base64').toString('utf8') : response.body);
        const result = parsePublicationResponse(requests.get(params.requestId), body, id, title);
        requests.delete(params.requestId);
        if (result) return result;
      }
    }
    await pause(200);
  } while (Date.now() < deadline);
  await checkChallenge(page);
  return null;
}

export async function confirmEgoPublication(page, { id, title, beforeClick, aiAssisted = false, waitResponsive = !isTestRuntime() }) {
  await checkChallenge(page);
  if (waitResponsive) await waitForEditorResponsive(page, { quietMs: 600, timeoutMs: 15000 });
  const preview = { label: '预览并发布', path: editorPath };
  if (!await page.evaluate(footerButton, preview)) fail('PUBLISH_PREVIEW_UNAVAILABLE', '当前编辑器无可确认的预览并发布按钮');
  const marked = aiAssisted && await markAiDeclaration(page);
  await page.click(`${footer}:text-is("预览并发布")`, { label: '预览已核对的头条稿件' });
  const confirm = { label: '确认发布', path: editorPath };
  try { await page.waitForFunction(footerButton, confirm, { timeout: CONFIRM_BUTTON_TIMEOUT_MS }); }
  catch {
    await checkChallenge(page);
    fail('PUBLISH_CONFIRM_UNAVAILABLE', '未出现已验证的确认发布按钮，请检查预览页提示');
  }
  await checkChallenge(page);
  if (waitResponsive) await waitForEditorResponsive(page, { quietMs: 500, timeoutMs: 10000 });
  if (aiAssisted) {
    const visibleField = await page.evaluate(aiDeclarationState);
    if (visibleField ? !await markAiDeclaration(page) : !marked) {
      fail('AI_DECLARATION_UNVERIFIED', '未能确认头条作品已添加 AI 声明');
    }
  }
  if (recordId(await page.url()) !== id) fail('DRAFT_ID_MISMATCH', '预览页不再对应原草稿编号');
  await startObserving(page);
  beforeClick();
  await page.click(`${footer}:text-is("确认发布")`, { label: '正式提交本篇头条文章' });
  const response = await submissionResponse(page, id, title);
  if (response?.code !== 0) await checkChallenge(page);
  return response;
}

export function publicationTime(value, submittedAt, now = Date.now()) {
  const match = /^(?:(\d{4})-)?(\d{2})-(\d{2})\s+([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value?.trim() || '');
  const lower = Date.parse(submittedAt);
  if (!match || !Number.isFinite(lower)) return null;
  const [, year, month, day, hours, minutes, seconds] = match;
  const current = Number(new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Shanghai' }).format(now));
  const years = year ? [Number(year)] : [current, current - 1];
  for (const candidate of years) {
    const date = `${candidate}-${month}-${day}`;
    const time = `${date}T${hours}:${minutes}:${seconds || '00'}+08:00`;
    const utcDay = new Date(date + 'T00:00:00Z');
    const ms = Date.parse(time);
    if (Number.isFinite(ms) && utcDay.toISOString().startsWith(date) && ms <= now &&
        ms >= lower - (seconds ? 1000 : 60000)) return time;
  }
  return null;
}

export async function lookupPublications(page, userId, expectedName) {
  const list = await readEgoPublications(page, userId, { requireStableTotal: true });
  if (list.display_name !== expectedName) fail('PUBLISH_ACCOUNT_NAME_MISMATCH', '头条号显示名与定时任务配置不一致');
  if (list.error_code || !Array.isArray(list.articles) || list.total !== list.articles.length) fail('PUBLISHED_LIST_UNAVAILABLE', '未取得该账号已发布文章列表');
  return list.articles;
}
