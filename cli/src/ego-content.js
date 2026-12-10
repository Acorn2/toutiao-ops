import { setTimeout as pause } from 'node:timers/promises';
import { CONTENT_STATUSES, CONTENT_TYPES } from './content.js';
import { checkChallenge, verifyEgoIdentity } from './ego-draft-page.js';
import { fail } from './errors.js';

const ORIGIN = 'https://mp.toutiao.com';
const FEED = '/api/feed/mp_provider/v1/';
const TABS = '.work-manage-header .byte-tabs-header-title.active';
const VIEWS = {
  all: { path: '/profile_v4/manage/content/all', category: 'mp_all', scope: '.all-content',
    cards: '.all-content-list .genre-item', totals: '.search-result', dropdown: '.status-filter-select .label-select-label',
    filters: '.status-filter-select .label-select-option', selected: '.status-filter-select .label-select-label .value',
    page: '.fake-pagination-item.active', next: '.fake-pagination-list > .fake-pagination-item-icon:last-child:not(.disabled)' },
  article: { path: '/profile_v4/graphic/articles', category: 'mp_article', scope: '.articles-wrapper',
    cards: '.article-list .article-card', totals: '.search-result', filters: '.filter-item:not(.time-range)', selected: '.filter-item.selected' },
  weitoutiao: { path: '/profile_v4/weitoutiao', category: 'mp_wtt', scope: '.wtt-content',
    cards: '.post-item', totals: ':scope > div', filters: '.wtt-filter .filter-item:not(.time-range)', selected: '.wtt-filter .filter-item.selected' },
  video: { path: '/profile_v4/xigua/content-manage-v2', category: 'mp_videos', scope: '.m-pgc-video-manage',
    cards: '.xigua-m-article-card-item', totals: '.m-article-title > div, .m-article-title > span, .m-article-title',
    filters: '.video-manage-filters .filter-items .filter-item', selected: '.video-manage-filters .filter-items .filter-item.active' },
};
const STATUS_CODES = { published: '2', reviewing: '1', rejected: '3' };
const GROUP_TYPES = { 2: 'article', 5: 'weitoutiao', 15: 'video' };
const STANDARD_NEXT = '.byte-pagination-list > .byte-pagination-item-icon:last-child:not(.disabled)';
const VIDEO_NOTICE = '.small-video-tip button.tips-btn';
const LIST_TIMEOUT = 12000;

function statusControl({ view, labels }) {
  const scope = document.querySelector(view.scope);
  const active = scope?.querySelector(view.selected);
  const visible = node => node?.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === 'visible';
  if (location.pathname !== view.path || !visible(active)) return null;
  const match = [...scope.querySelectorAll(view.filters)].filter(node => labels.includes(node.textContent.trim()));
  const position = match.length === 1 ? [...match[0].parentElement.children].indexOf(match[0]) + 1 : null;
  return { selected: active.textContent.trim(), position };
}

function videoNotice(selector) {
  const buttons = [...document.querySelectorAll(selector)].filter(node => node.getBoundingClientRect().height > 0 &&
    node.textContent.trim() === '我知道了' && node.closest('.small-video-tip')?.innerText.includes('新发布的竖版视频'));
  return buttons.length === 1;
}

// The creator app's feed total is per response. Use the visible count for the
// whole filter and only accept the response once its rows are on that page.
function contentListState({ view, tabNames, statusNames, tabs, page, offset, size, items }) {
  const visible = node => node?.getBoundingClientRect().height > 0 && getComputedStyle(node).visibility === 'visible';
  const scope = document.querySelector(view.scope);
  const activeType = document.querySelector(tabs);
  const activeStatus = scope?.querySelector(view.selected);
  if (location.origin !== 'https://mp.toutiao.com' || location.pathname !== view.path || !visible(scope) ||
    !visible(activeType) || !tabNames.includes(activeType.textContent.trim()) ||
    !visible(activeStatus) || !statusNames.includes(activeStatus.textContent.trim())) return null;
  const loading = [...scope.querySelectorAll('[aria-busy="true"], .all-content-list-loading, .byte-spin-loading')].some(visible);
  if (loading) return null;
  const currentPage = Number(scope.querySelector(view.page || '.byte-pagination-item-active')?.textContent.trim() || 1);
  if (page !== currentPage) return null;
  const cards = [...scope.querySelectorAll(view.cards)].filter(visible);
  const empty = [...scope.querySelectorAll('.byte-empty, .empty-tip, .empty-text, .empty-content')].some(node =>
    visible(node) && /^(没有符合条件的内容|暂无作品，赶紧去创作吧|暂无(?:符合条件的)?(?:作品|内容|数据|文章|视频|微头条))$/.test(node.textContent.trim()));
  const counts = [...scope.querySelectorAll(view.totals)].flatMap(node => {
    const match = visible(node) && node.innerText.trim().match(/^共\s*([\d,]+)\s*条内容$/);
    return match ? [Number(match[1].replace(/,/g, ''))] : [];
  });
  if (!cards.length && !items.length && empty && page === 1 && counts.every(value => value === 0)) return { total: 0, rows: [] };
  if (empty || !cards.length || cards.length !== items.length) return null;
  const total = counts[0];
  if (!Number.isSafeInteger(total) || total < 1 || counts.some(value => value !== total) ||
    cards.length !== Math.min(size, total - offset)) return null;

  const rows = cards.map((card, index) => {
    const item = items[index];
    const title = card.querySelector('.title-wrap .title, .article-title, .wtt-text')?.innerText.trim();
    const href = card.querySelector('.title-wrap a[href], a.article-title[href]')?.href;
    if (href) {
      const id = new URL(href).pathname.match(/^\/(?:[ia]|(?:item|article|video|w|group)\/)(\d+)\/?$/)?.[1];
      if (id && id !== item.id) return null;
    }
    if (!href && title && item.title !== '未命名作品') {
      const normalize = text => text.replace(/\s+/g, '').replace(/(?:\.{3}|…)+$/, '');
      const rendered = normalize(title);
      const source = normalize(item.title);
      if (!rendered || (!source.startsWith(rendered) && !rendered.startsWith(source))) return null;
    }
    const dateNode = card.querySelector('.create-time') || (item.type === 'weitoutiao' ? card.querySelector('.time') : null);
    const date = dateNode?.innerText.trim();
    return { ...item, title: (title || item.title).slice(0, 200), date: date?.slice(0, 40) || null };
  });
  return rows.some(row => !row) ? null : { total, rows };
}

function feedRequest(value, category, offset, status) {
  try {
    const url = new URL(value);
    if (url.origin !== ORIGIN || url.pathname !== FEED || url.searchParams.get('category') !== category ||
      url.searchParams.get('offset') !== String(offset)) return null;
    const size = Number(url.searchParams.get('count'));
    const actual = String(JSON.parse(url.searchParams.get('client_extra_params'))?.status);
    if (status != null && actual !== status) return null;
    return Number.isSafeInteger(size) && size > 0 && size <= 50 ? { size, status: actual } : null;
  } catch { return null; }
}

async function waitForFeed(page, category, offset, status, timeout) {
  const started = new Map();
  const successful = new Set();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const { method, params } of await page.events()) {
      if (method === 'Network.requestWillBeSent') {
        const request = feedRequest(params.request.url, category, offset, status);
        if (request) started.set(params.requestId, request);
      }
      if (method === 'Network.responseReceived' && started.has(params.requestId) &&
        feedRequest(params.response.url, category, offset, status) && params.response.status >= 200 && params.response.status < 300) {
        successful.add(params.requestId);
      }
      if (method === 'Network.loadingFinished' && successful.has(params.requestId)) {
        const request = started.get(params.requestId);
        const response = await page.cdp('Network.getResponseBody', { requestId: params.requestId });
        let body;
        try { body = JSON.parse(response.base64Encoded ? Buffer.from(response.body, 'base64').toString('utf8') : response.body); }
        catch { fail('CONTENT_LIST_UNVERIFIED', '作品列表响应格式无法核对'); }
        if (body.login_status === 0) fail('AUTH_REQUIRED', '请在该 Ego Profile 登录指定的头条号');
        if (body.errno !== 20100 || body.login_status !== 1 || !Array.isArray(body.data) || body.data.length > request.size) {
          fail('CONTENT_LIST_UNVERIFIED', '头条作品列表请求未返回可核对的数据');
        }
        return { ...request, records: body.data };
      }
    }
    await checkChallenge(page);
    await pause(100);
  }
  const stage = status == null ? '进入作品页' : offset === 0 ? '选择作品状态' : '切换作品页码';
  fail('CONTENT_LIST_UNVERIFIED', `${stage}后没有收到匹配且已完成的列表响应`);
}

function publicWorkLink(value, id) {
  try {
    const url = new URL(value);
    if (!['https://www.toutiao.com', 'https://toutiao.com'].includes(url.origin) || url.username || url.password) return null;
    const match = url.pathname.match(/^\/(?:[ia]|(?:item|article|video|w|group)\/)(\d+)\/?$/);
    return match?.[1] === id ? `https://www.toutiao.com${url.pathname.replace(/\/$/, '')}/` : null;
  } catch { return null; }
}

function normalizeWorks(records, { type, status }) {
  const ids = new Set();
  return records.map(record => {
    const cell = record?.assembleCell?.itemCell;
    const base = cell?.articleBase;
    const id = base?.gidStr;
    const recordType = GROUP_TYPES[cell?.articleClassification?.groupSource] || 'other';
    if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id) || ids.has(id) || (type !== 'all' && type !== recordType)) {
      fail('CONTENT_LIST_UNVERIFIED', '作品编号重复或类型未匹配当前筛选');
    }
    ids.add(id);
    const counter = cell.itemCounter;
    const metric = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
    const title = [base.title, base.abstractText].find(value => typeof value === 'string' && value.trim())?.trim();
    const url = status === 'published' ? publicWorkLink(base.displayURL, id) || publicWorkLink(base.articleURL, id) : null;
    return { id, type: recordType, status, title: title?.slice(0, 200) || '未命名作品', url,
      reads: metric(recordType === 'video' ? counter?.videoWatchCount : counter?.readCount),
      comments: metric(counter?.commentCount),
      likes: metric(counter?.diggCount ?? counter?.likeCount) };
  });
}

export async function readEgoContent(page, expectedUserId, query, timeout = LIST_TIMEOUT) {
  const view = VIEWS[query.type];
  const statusNames = CONTENT_STATUSES[query.status];
  const status = STATUS_CODES[query.status];
  const navigate = async url => {
    try { await page.goto(url, { waitUntil: 'commit', timeout: 15000 }); }
    catch (error) {
      if (error.code !== 'EGO_NAVIGATION_TIMEOUT') throw error;
      fail(error.code, url.endsWith(view.path) ? '头条作品页导航超时，请重新读取' : '头条身份页导航超时，请重新检查登录');
    }
  };
  await verifyEgoIdentity({ goto: navigate, waitForSelector: (...args) => page.waitForSelector(...args),
    evaluate: (...args) => page.evaluate(...args) }, expectedUserId);
  await page.cdp('Network.enable', {});
  async function load(action, offset, expectedStatus = status) {
    await page.events();
    await action();
    await checkChallenge(page);
    return waitForFeed(page, view.category, offset, expectedStatus, timeout);
  }
  async function read(nativePage, offset, feed) {
    const items = normalizeWorks(feed.records, query);
    const state = { view, tabNames: CONTENT_TYPES[query.type], statusNames, tabs: TABS, page: nativePage, offset, size: feed.size, items };
    try { await page.waitForFunction(contentListState, state, { timeout }); }
    catch { await checkChallenge(page); fail('CONTENT_LIST_UNVERIFIED', '未确认作品筛选、页码及当前列表已更新'); }
    await checkChallenge(page);
    const result = await page.evaluate(contentListState, state);
    if (!result) fail('CONTENT_LIST_UNVERIFIED', '作品列表在读取时发生变化');
    return result;
  }

  let feed = await load(() => navigate(ORIGIN + view.path), 0, null);
  const control = { view, labels: statusNames };
  try { await page.waitForFunction(statusControl, control, { timeout }); }
  catch { await checkChallenge(page); fail('CONTENT_FILTER_UNAVAILABLE', '未识别到头条作品状态筛选'); }
  const current = await page.evaluate(statusControl, control);
  if (!statusNames.includes(current?.selected)) {
    if (current?.position == null) fail('CONTENT_FILTER_UNAVAILABLE', '这个作品类型没有对应的状态筛选项');
    if (query.type === 'video' && await page.evaluate(videoNotice, VIDEO_NOTICE)) {
      await page.click(VIDEO_NOTICE, { label: '确认已读竖版视频提示' });
    }
    if (view.dropdown) await page.click(`${view.scope} ${view.dropdown}`, { label: '展开作品状态筛选' });
    const selector = `${view.scope} ${view.filters}:nth-child(${current.position})`;
    feed = await load(() => page.click(selector, { label: '选择作品状态' }), 0);
  }
  if (feed.status !== status) fail('CONTENT_LIST_UNVERIFIED', '作品请求状态与当前筛选不一致');
  let result = await read(1, 0, feed);
  const { total } = result;
  // Internal publication checks request every native page in a single pass.
  const limit = query.limit ?? total;
  if (total === 0 || query.page > Math.ceil(total / limit)) return { total, items: [] };
  const start = (query.page - 1) * limit;
  const end = Math.min(start + limit, total);
  const size = feed.size;
  const items = [];
  for (let number = 1, offset = 0; offset < end; number++, offset += size) {
    if (number > 1) {
      feed = await load(() => page.click(`${view.scope} ${view.next || STANDARD_NEXT}`, { label: `打开作品列表第 ${number} 页` }), offset);
      result = await read(number, offset, feed);
      if (feed.size !== size || result.total !== total) fail('CONTENT_LIST_UNVERIFIED', '翻页时作品总数或每页条数变化，请重新读取');
    }
    items.push(...result.rows.slice(Math.max(0, start - offset), end - offset));
  }
  if (new Set(items.map(item => item.id)).size !== items.length) fail('CONTENT_LIST_UNVERIFIED', '分页结果有重复作品，请重新读取');
  return { total, items };
}
