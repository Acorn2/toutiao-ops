import { checkChallenge } from './ego-draft-page.js';
import { observeReportJson } from './ego-report-response.js';
import { fail } from './errors.js';

const ORIGIN = 'https://mp.toutiao.com';
const ENDPOINT = '/mp/agw/statistic/v2/content/stat_trends';

function reportRange({ path, from, to, days }) {
  const root = document.querySelector('main .works-overall-analysis-page');
  if (location.origin !== 'https://mp.toutiao.com' || location.pathname !== path || !root) return null;
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const selected = [...root.querySelectorAll('.week-range-picker .byte-radio-button-inner.checked')].filter(visible);
  const start = [...root.querySelectorAll('.week-range-picker .byte-rangepicker-input-start-time')].filter(visible);
  const end = [...root.querySelectorAll('.week-range-picker .byte-rangepicker-input-end-time')].filter(visible);
  if (selected.length !== 1 || start.length !== 1 || end.length !== 1) return null;
  const nativeDays = Number(selected[0].innerText.trim().match(/^(7|30)\s*天$/)?.[1]);
  if (![7, 30].includes(nativeDays) || (days && nativeDays !== days) || start[0].value !== from || end[0].value !== to) return null;
  const empty = [...root.querySelectorAll('.works-overall-data-trends .byte-empty, .works-overall-data-trends .empty-tip')]
    .filter(visible).some(node => /^(暂无数据|没有符合条件的内容)[。]?$/.test(node.innerText.trim()));
  return { days: nativeDays, from, to, empty };
}

function workRequest(value) {
  try {
    const url = new URL(value);
    if (url.origin !== ORIGIN || url.pathname !== ENDPOINT || url.searchParams.get('app_id') !== '1231') return null;
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const type = url.searchParams.get('type');
    if (![from, to].every(date => /^\d{4}-\d{2}-\d{2}$/.test(date || '')) || !/^\d+$/.test(type || '')) return null;
    const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    return [7, 30].includes(days) ? { from, to, type, days } : null;
  } catch { return null; }
}

async function readTrends(page, action, timeout, matches = () => true) {
  const { query, body } = await observeReportJson(page, {
    action, timeout, message: '未识别到与当前日期范围匹配的头条作品数据响应',
    match: value => {
      const filter = workRequest(value);
      return filter && matches(filter) ? filter : null;
    },
  });
  const empty = Array.isArray(body?.daily_stat_datas) && body.daily_stat_datas.length === 0;
  if (body?.code !== 0 || ((!body.total_stat || typeof body.total_stat !== 'object') && !empty)) {
    fail('REPORT_UNVERIFIED', '头条未返回可核对的作品汇总');
  }
  return { query, totals: body.total_stat || {}, empty };
}

export async function readWorksStats(page, query, navigate, timeout) {
  const path = `/profile_v4/analysis/works-overall/${query.type}`;
  const days = Number(query.period.slice(0, -1));
  await page.cdp('Network.enable', {});
  let reply = await readTrends(page, () => navigate(ORIGIN + path), timeout, filter => query.type !== 'all' || filter.type === '0');
  async function verifyRange() {
    const args = { path, ...reply.query };
    try { await page.waitForFunction(reportRange, args, { timeout }); }
    catch {
      await checkChallenge(page);
      fail('REPORT_PERIOD_UNAVAILABLE', '无法核对头条作品数据的已选日期范围');
    }
    await checkChallenge(page);
    const range = await page.evaluate(reportRange, args);
    if (!range) fail('REPORT_UNVERIFIED', '作品数据日期范围在读取时发生变化');
    return range;
  }
  let range = await verifyRange();
  if (reply.query.days !== days) {
    const initial = reply.query;
    const selector = `.works-overall-analysis-page .week-range-picker .byte-radio-button-inner:text-is("${days}天")`;
    reply = await readTrends(page, () => page.click(selector, { label: `选择最近 ${days} 天` }), timeout,
      filter => filter.days === days && filter.type === initial.type && filter.to === initial.to);
    range = await verifyRange();
  }
  const { consume_data: consume, interaction_data: interaction, fans_change_count: fans } = reply.totals;
  const metrics = [
    ['展现量', consume?.impression_count],
    ['详情页打开量', consume?.go_detail_count],
    ['播放量', consume?.play_count],
    ['点赞量', interaction?.digg_count],
    ['评论量', interaction?.comment_count],
    ['粉丝变化数', fans],
  ].flatMap(([label, value]) => Number.isSafeInteger(value) && (value >= 0 || label === '粉丝变化数') ? [{ label, value: String(value) }] : []);
  const date_range = `${range.from} 至 ${range.to}`;
  if (!metrics.length && reply.empty && range.empty) return { state: 'empty', date_range, metrics };
  if (!metrics.length) fail('REPORT_UNVERIFIED', '头条作品汇总缺少可读取的指标');
  return { state: 'ready', date_range, metrics };
}
