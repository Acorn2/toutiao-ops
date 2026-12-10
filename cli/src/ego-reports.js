import { MP_HOME } from './auth-guard.js';
import { checkChallenge, verifyEgoIdentity } from './ego-draft-page.js';
import { fail } from './errors.js';
import { readWorksStats } from './ego-works-data.js';
import { observeReportJson } from './ego-report-response.js';

const ORIGIN = new URL(MP_HOME).origin;
const PATHS = {
  income: { all: '/profile_v4/analysis/income-overview', article: '/profile_v4/analysis/new-income-advertisement', video: '/profile_v4/analysis/video-income' },
  inspiration: { activity: '/profile_v4/activity/task-list', hotspot: '/profile_v4/activity/hot-spot' },
};
const PERIODS = { '7d': ['近7天', '最近7天', '近7日', '最近7日', '7天', '7日'], '30d': ['近30天', '最近30天', '近30日', '最近30日', '30天', '30日'] };
const METRICS = {
  fans: ['粉丝数', '总粉丝数', '粉丝总数', '净增粉丝数', '涨粉数', '掉粉数', '粉丝变化数', '前日粉丝总数', '前日粉丝变化数', '前日活跃粉丝数', '前日活跃粉丝占比'],
  income: ['总收入', '昨日收入', '累计收入', '预估收入', '总收益', '昨日收益', '累计收益', '预估收益', '基础收益', '创作收益', '图文收益', '视频收益'],
};
const DISTRIBUTIONS = { gender: ['性别分布'], age: ['年龄分布'], region: ['地域分布', '地区分布'], devicePrice: ['机型价格分布', '设备价格分布'] };
const DETAIL_METRICS = {
  show_count: '展现量', read_count: '阅读量', play_count: '播放量', video_watch_count: '视频播放量', comment_count: '评论量',
  digg_count: '点赞量', repin_count: '收藏量', share_count: '分享量', forward_count: '转发量', follow_count: '关注量',
};

// Self-contained because Ego serializes this callback into the creator page.
export function inspectReportPage({ path, kind, type, period, periods, labels, distributions, previous, activityReceipt }) {
  const root = document.querySelector('main, [role="main"]');
  if (location.origin !== 'https://mp.toutiao.com' || location.pathname !== path || !root) return null;
  const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const text = node => node?.innerText?.trim() || '';
  const shorten = node => text(node).slice(0, 240);
  const label = value => value.replace(/[：:]$/, '').trim();
  const value = input => {
    const normalized = input.replace(/\s+/g, '');
    return /^[¥￥]?[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:万|亿|千)?(?:%|元|人|次|篇|条)?$/.test(normalized) ? normalized : null;
  };
  const emptyNodes = [...root.querySelectorAll('.byte-empty, .empty-state, .empty-tip, [role="status"], [role="alert"]')].filter(visible);
  if (emptyNodes.some(node => /^(暂无权限|无权限查看|没有权限查看|暂未开通|收益功能未开通|暂无查看权限)[。！!]?$/.test(text(node)))) return { denied: true };
  if (root.matches('[aria-busy="true"]') || [...root.querySelectorAll('[aria-busy="true"], .byte-spin-loading, .loading-spinner')].some(visible)) return null;
  const empty = emptyNodes.some(node => /^(暂无(?:相关|可用|符合条件的)?(?:数据|作品|收益|活动|热点|粉丝数据|内容)|没有符合条件的内容)[。]?$/.test(text(node)));

  let activePeriod = null;
  let option = null;
  let date_range = null;
  if (period) {
    const controls = [...root.querySelectorAll('button, [role="tab"], [role="radio"], .byte-tabs-header-title, .byte-radio-button, .filter-item')].filter(visible);
    const name = node => text(node).replace(/\s+/g, '');
    const active = controls.filter(node => node.matches('.active, .selected, .byte-radio-button-checked, [aria-selected="true"], [aria-checked="true"], [aria-pressed="true"]') ||
      node.querySelector('input:checked'));
    const choices = Object.keys(periods).filter(key => active.some(node => periods[key].includes(name(node))));
    activePeriod = choices.length === 1 ? choices[0] : null;
    const candidates = controls.filter(node => periods[period].includes(name(node)));
    if (candidates.length === 1) {
      const parts = [];
      for (let node = candidates[0]; node !== root; node = node.parentElement) {
        parts.unshift(`:nth-child(${[...node.parentElement.children].indexOf(node) + 1})`);
      }
      const selector = [root.tagName === 'MAIN' ? 'main' : '[role="main"]', ...parts].join(' > ');
      if (document.querySelectorAll(selector).length === 1) option = selector;
    }
    const dates = [...root.querySelectorAll('.byte-rangepicker-input input, .date-range input, .date-range, [data-date-range]')].filter(visible);
    const datesText = [...new Set(dates.flatMap(node => (node.value || text(node)).match(/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/g) || []))];
    if (datesText.length === 2) date_range = datesText.join(' 至 ');
  }

  const safeLink = href => {
    try {
      const url = new URL(href);
      if (url.protocol !== 'https:' || url.username || url.password ||
        !['mp.toutiao.com', 'www.toutiao.com', 'toutiao.com'].includes(url.host)) return null;
      const keep = new URLSearchParams();
      for (const key of ['forum_id', 'task_id', 'activity_id']) {
        const id = url.searchParams.get(key);
        if (/^\d+$/.test(id || '')) keep.set(key, id);
      }
      url.search = keep.toString();
      url.hash = '';
      return url.href.length <= 400 ? url.href : null;
    } catch { return null; }
  };
  if (kind === 'inspiration') {
    const activity = type === 'activity';
    const plaza = activity ? root.querySelector('.task-list-plaza') : null;
    const scope = activity ? plaza?.querySelector('.task-list') : root;
    const selectors = activity ? '.task-card' : 'a[href*="forum-detail"], .hotspot-item, .hot-topic-item';
    if (!scope || !visible(scope)) return null;
    const entries = [...scope.querySelectorAll(selectors)].filter(visible);
    let confirmedEmpty = empty;
    if (activity) {
      const total = text(plaza.querySelector('.task-total-count')).match(/^共\s*([\d,]+)\s*个创作活动$/)?.[1];
      if (!activityReceipt || text(root.querySelector('.byte-tabs-header-title.active')) !== '创作活动' || total === undefined) return null;
      const count = Number(total.replace(/,/g, ''));
      if (count !== activityReceipt.total || entries.length !== activityReceipt.rows.length) return null;
      confirmedEmpty = count === 0;
    }
    const seen = new Set();
    const items = [];
    for (const [index, node] of entries.entries()) {
      const full = text(node);
      const title = shorten(node.querySelector('.card-title, .task-title, .activity-title, .topic-title, .title, h3, h4')) || full.match(/#([^#\n]{1,240})#/)?.[1];
      const activityRow = activityReceipt?.rows[index];
      if (activity && (!title || title !== activityRow.title)) return null;
      if (!title) continue;
      const anchor = node.matches('a[href]') ? node : node.querySelector('a[href]');
      const url = safeLink(anchor?.href) || safeLink(activityRow?.href);
      const key = title + (url || '');
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ title, url, description: shorten(node.querySelector('.card-description, .desc, .description, .task-desc, .activity-desc')).slice(0, 180) || null,
        heat: shorten(node.querySelector('.hot, .heat, .hot-count')).slice(0, 48) || null,
        reward: shorten(node.querySelector('.reward-numbers, .reward, .task-reward, .bonus')).slice(0, 100) || null,
        deadline: shorten(node.querySelector('.deadline, .end-time, .task-time')).slice(0, 64) || null,
        status: shorten(node.querySelector('.card-status')).slice(0, 40) || null,
        reads: full.match(/阅读\s*([\d,.]{1,32}\s*[万亿]?)/)?.[1] || null,
        discussions: full.match(/讨论\s*([\d,.]{1,32}\s*[万亿]?)/)?.[1] || null });
      if (items.length === 30) break;
    }
    return items.length || confirmedEmpty ? { state: items.length ? 'ready' : 'empty', items,
      ...(activity ? { total: activityReceipt.total } : {}) } : null;
  }

  const values = new Map();
  function record(name, raw) {
    const metric = label(name);
    const amount = value(raw);
    if (!labels.includes(metric) || amount === null) return;
    if (!values.has(metric)) values.set(metric, new Set());
    values.get(metric).add(amount);
  }
  for (const node of root.querySelectorAll('[data-metric-label], dt, th, h3, h4, label, span, div, p')) {
    const raw = text(node);
    if (raw.length > 60 || !visible(node)) continue;
    const name = node.getAttribute('data-metric-label') || raw;
    if (labels.includes(label(name))) {
      const sibling = node.nextElementSibling;
      if (visible(sibling)) record(name, text(sibling));
    }
    const separator = raw.search(/[：:]/);
    if (separator !== -1) record(raw.slice(0, separator), raw.slice(separator + 1));
  }
  const metrics = labels.flatMap(key => values.get(key)?.size === 1 ? [{ label: key, value: [...values.get(key)][0] }] : []);
  const report = { metrics, date_range };
  if (kind === 'fans') {
    const boxes = [...root.querySelectorAll('.chart-box')].filter(visible);
    report.distributions = Object.fromEntries(Object.entries(distributions).map(([key, names]) => {
      const matches = boxes.filter(box => names.includes(text(box.querySelector('.chart-box-title, h3, h4'))));
      if (matches.length !== 1) return [key, null];
      const rows = [];
      const seen = new Set();
      for (const row of matches[0].querySelectorAll('tbody tr, .chart-row, .distribution-row, .legend-item, li')) {
        if (!visible(row)) continue;
        const cells = [...row.children].map(text).filter(Boolean);
        const match = text(row).match(/^(.{1,32}?)\s*[:：\s]\s*(\d+(?:\.\d+)?%)$/);
        const name = cells.length >= 2 ? cells[0].slice(0, 32) : match?.[1];
        const amount = value(cells.at(-1) || match?.[2] || '');
        if (!name || amount === null || seen.has(name)) continue;
        seen.add(name);
        rows.push({ label: name, value: amount });
        if (rows.length === 40) break;
      }
      return [key, rows.length ? rows : null];
    }));
    const preferences = (selector, titleSelector, noteSelector) => [...root.querySelectorAll(selector)].filter(visible).slice(0, 20).flatMap(node => {
      const title = shorten(node.querySelector(titleSelector));
      const href = node.matches('a[href]') ? node.href : node.querySelector('a[href]')?.href;
      return title ? [{ title, note: shorten(node.querySelector(noteSelector)) || null, url: safeLink(href) }] : [];
    });
    report.preferences = {
      works: preferences('.fans-interest-article-container .article-item', '.article-item-title', '.article-item-desc'),
      authors: preferences('.fans-interest-author .media-item', '.media-name', '.media-desc'),
    };
  }
  const hasContent = metrics.length || Object.values(report.distributions || {}).some(Boolean) ||
    Object.values(report.preferences || {}).some(list => list.length);
  // The date input can update before the report. Compare the rendered values.
  const signature = JSON.stringify({ empty, metrics });
  if (previous === 'controls') return (activePeriod || option) && (hasContent || empty) ? { activePeriod, option, signature } : null;
  if ((period && period !== activePeriod) || !(hasContent || empty) || (previous && previous === signature)) return null;
  return { state: hasContent ? 'ready' : 'empty', ...report };
}

async function requestDetail({ contentId, contentType, metricKeys }) {
  if (location.origin !== 'https://mp.toutiao.com') return { unverified: true };
  const url = new URL('/mp/agw/statistic/v2/item/info', location.origin);
  url.search = new URLSearchParams({ item_id: contentId, type: contentType, app_id: '1231' });
  const response = await fetch(url, { method: 'GET', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (!response.ok) return { status: response.status };
  const body = await response.json();
  const source = body?.data;
  const data = source && typeof source === 'object' && !Array.isArray(source)
    ? Object.fromEntries(['item_id_str', 'gidStr', 'item_id', 'type', 'is_empty', ...metricKeys]
      .filter(key => Object.hasOwn(source, key)).map(key => [key, source[key]]))
    : null;
  return { status: 200, payload: { errno: body?.errno, code: body?.code, message: body?.message, data } };
}

function detailReport(response, query) {
  const { status, payload } = response || {};
  if (status === 401) fail('AUTH_REQUIRED', '请在该 Ego Profile 登录指定的头条号');
  if (status === 403 || /无权限|暂无权限|permission denied/i.test(String(payload?.message || ''))) {
    fail('REPORT_FORBIDDEN', '头条后台未开放这项数据');
  }
  if (status === 404) fail('REPORT_WORK_NOT_FOUND', '头条后台未找到指定作品');
  const data = payload?.data;
  const receipt = [payload?.errno, payload?.code].filter(code => code != null);
  if (status !== 200 || !data || Array.isArray(data) || typeof data !== 'object' ||
    receipt.some(code => ![0, 20100, '0', '20100'].includes(code)) ||
    (!receipt.length && payload.message !== 'success')) {
    fail('REPORT_UNVERIFIED', '作品详情接口未返回可核对的数据');
  }
  const id = data.item_id_str ?? data.gidStr ?? data.item_id;
  if ((id != null && String(id) !== query.contentId) || (data.type != null && String(data.type) !== query.contentType)) {
    fail('REPORT_WORK_MISMATCH', '返回的作品与指定 ID 或类型不一致');
  }
  const metrics = Object.entries(DETAIL_METRICS).flatMap(([key, label]) => {
    const raw = data[key];
    const amount = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : raw;
    return typeof amount === 'string' && /^\d+$/.test(amount) ? [{ label, value: amount }] : [];
  });
  if (metrics.length) return { state: 'ready', metrics };
  if (data.is_empty === true) return { state: 'empty', metrics: [] };
  fail('REPORT_UNVERIFIED', '作品详情缺少可核对的指标');
}

function activityQuery(value) {
  try {
    const url = new URL(value);
    if (url.origin !== ORIGIN || url.pathname !== '/mp/agw/activity/list/v2/') return null;
    const filters = { offset: '0', act_status: '0', part_status: '0', title: '', category: '全部', sort_type: '1', app_id: '1231' };
    if (Object.entries(filters).some(([key, expected]) => url.searchParams.get(key) !== expected)) return null;
    const limit = Number(url.searchParams.get('limit'));
    return Number.isSafeInteger(limit) && limit > 0 && limit <= 30 ? { limit } : null;
  } catch { return null; }
}

async function readActivityReceipt(page, action, timeout) {
  await page.cdp('Network.enable', {});
  const { body, query } = await observeReportJson(page, { action, timeout, match: activityQuery,
    message: '未收到创作活动列表的完整响应' });
  const { total_num: total, activity_list: list } = body?.data || {};
  if (body?.code !== 0 || body?.err_no !== 0 || !Number.isSafeInteger(total) || total < 0 ||
    !Array.isArray(list) || list.length !== Math.min(total, query.limit) ||
    list.some(row => typeof row?.title !== 'string' || !row.title.trim())) {
    fail('REPORT_UNVERIFIED', '头条未返回可核对的创作活动列表');
  }
  return { total, rows: list.map(row => ({ title: row.title.trim().slice(0, 240), href: typeof row.href === 'string' ? row.href : null })) };
}

export async function readEgoReport(page, expectedUserId, query, timeout = 12000) {
  const navigate = url => page.goto(url, { waitUntil: 'commit', timeout: 15000 });
  await verifyEgoIdentity({ goto: navigate, waitForSelector: (...args) => page.waitForSelector(...args),
    evaluate: (...args) => page.evaluate(...args) }, expectedUserId);
  if (query.kind === 'works') return readWorksStats(page, query, navigate, timeout);
  if (query.kind === 'content-detail') {
    let response;
    try { response = await page.evaluate(requestDetail, { ...query, metricKeys: Object.keys(DETAIL_METRICS) }); }
    catch { await checkChallenge(page); fail('REPORT_UNVERIFIED', '无法读取指定作品的数据'); }
    await checkChallenge(page);
    return detailReport(response, query);
  }
  const { kind, type, period } = query;
  const path = kind === 'fans' ? '/profile_v4/analysis/fans/overview' : PATHS[kind][type];
  const options = { path, kind, type, period, periods: PERIODS, labels: METRICS[kind] || [], distributions: DISTRIBUTIONS };
  if (kind === 'inspiration' && type === 'activity') {
    options.activityReceipt = await readActivityReceipt(page, () => navigate(ORIGIN + path), timeout);
  } else {
    await navigate(ORIGIN + path);
  }
  await checkChallenge(page);
  async function inspect(previous, code, message) {
    const args = { ...options, previous };
    try { await page.waitForFunction(inspectReportPage, args, { timeout }); }
    catch { await checkChallenge(page); fail(code, message); }
    await checkChallenge(page);
    const report = await page.evaluate(inspectReportPage, args);
    if (report?.denied) fail('REPORT_FORBIDDEN', '头条后台未开放这项数据');
    if (!report) fail(code, message);
    return report;
  }
  let previous;
  if (period) {
    const controls = await inspect('controls', 'REPORT_PERIOD_UNAVAILABLE', '无法在头条数据页确认日期范围选项');
    if (controls.activePeriod !== period) {
      if (!controls.option) fail('REPORT_PERIOD_UNAVAILABLE', '头条数据页未提供指定的日期范围');
      previous = controls.signature;
      await page.click(controls.option, { label: `选择最近 ${period.slice(0, -1)} 天` });
    }
  }
  return inspect(previous, 'REPORT_UNVERIFIED', '无法核对当前筛选的数据或空状态');
}
