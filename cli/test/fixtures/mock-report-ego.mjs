import { runInNewContext } from 'node:vm';

const origin = 'https://mp.toutiao.com';
export const sampleId = '7930000000000000001';
const node = (innerText, entries = {}) => ({
  innerText, children: [], getClientRects: () => [{}], getAttribute: () => null, matches: () => false,
  querySelector: () => null, querySelectorAll: () => [], ...entries,
});
const metric = (name, value) => node(name, { nextElementSibling: node(value) });

function distribution(title, names) {
  const rows = names.map(([name, amount]) => node(`${name} ${amount}`, { children: [node(name), node(amount)] }));
  return node('', { querySelector: () => node(title), querySelectorAll: () => rows });
}

function candidate(title, note, href) {
  return node(`#${title}# 阅读2万 讨论4`, { href, matches: () => true, querySelector: key =>
    key.includes('title') || key.includes('.media-name') ? node(title) : key.includes('desc') ? node(note) : null });
}

export function mockReportEgo({ stale = false, empty = false, forbidden = false, timeout = false, rangeUnavailable = false,
  emptyDetail = false, mismatch = false, challenge = false, unreadyActivity = false, wrongTrendDate = false, wrongActivityTitle = false } = {}) {
  const calls = [];
  const sdk = { async taskSpace(_name, { profileId }) {
    const accountId = { 'ego-a': '100', 'ego-b': '200' }[profileId];
    if (!accountId) throw Error('Unknown mock account');
    calls.push(['profile', profileId]);
    let url = new URL(origin);
    let period = '7d';
    let reportPage = false;
    let selectedDays = 30;
    let events = [];
    let requestId = 0;
    const responses = new Map();
    const reportFrom = days => days === 7 ? '2026-11-16' : '2026-10-24';
    const reportTo = '2026-11-22';
    const isWorks = () => url.pathname.includes('/works-overall/');
    function sendResponse(endpoint, body) {
      const id = String(++requestId);
      events = [
        { method: 'Network.requestWillBeSent', params: { requestId: id, request: { method: 'GET', url: endpoint } } },
        { method: 'Network.responseReceived', params: { requestId: id, response: { status: 200, url: endpoint } } },
        { method: 'Network.loadingFinished', params: { requestId: id } },
      ];
      responses.set(id, body);
    }
    function sendTrend(days) {
      const type = url.pathname.endsWith('/all') ? '0' : '3';
      const end = wrongTrendDate && days === 7 ? '2026-11-23' : reportTo;
      const start = wrongTrendDate && days === 7 ? '2026-11-17' : reportFrom(days);
      const search = new URLSearchParams({ from: start, to: end, type, app_id: '1231' });
      sendResponse(origin + '/mp/agw/statistic/v2/content/stat_trends?' + search,
        empty ? { code: 0, total_stat: {}, daily_stat_datas: [] } : { code: 0, total_stat: {
        consume_data: { go_detail_count: Number(accountId) * (days === 7 ? 1 : 10) }, interaction_data: { comment_count: 0 },
      } });
    }
    function sendActivities() {
      const filters = new URLSearchParams({ offset: '0', limit: '24', act_status: '0', part_status: '0', title: '', category: '全部', sort_type: '1', app_id: '1231' });
      sendResponse(origin + '/mp/agw/activity/list/v2/?' + filters, { code: 0, err_no: 0,
        data: { total_num: empty ? 0 : 1, activity_list: empty ? [] : [{ title: wrongActivityTitle ? '另一条活动' : '示例活动' }] },
      });
    }
    const task = { ownership: 'agent', finish: async () => { calls.push(['finish', profileId]); },
      handOff: async () => { task.ownership = 'user'; calls.push(['handoff', profileId]); } };
    function documentFixture() {
      const buttons = ['7d', '30d'].map(key => node(`近${key.slice(0, -1)}天`, { matches: () => period === key }));
      const range = node('', { querySelectorAll: selector => {
        if (selector.endsWith('button-inner.checked')) return [node(`${selectedDays}天`)];
        if (selector.endsWith('start-time')) return [node('', { value: reportFrom(selectedDays) })];
        if (selector.endsWith('end-time')) return [node('', { value: reportTo })];
        return empty ? [node('暂无数据')] : [];
      } });
      const list = node('', { querySelectorAll: () => empty || unreadyActivity ? [] :
        [candidate('示例活动', '模拟活动说明', 'javascript:alert(1)')] });
      const plaza = node('', { querySelector: selector => selector === '.task-list' ? list : node(`共 ${empty || unreadyActivity ? 0 : 1} 个创作活动`) });
      const scope = node('', { tagName: 'MAIN', children: buttons,
        querySelector: selector => selector === '.task-list-plaza' ? plaza : selector === '.byte-tabs-header-title.active' ? node('创作活动') : null,
        querySelectorAll: selector => {
        if (selector.startsWith('.byte-empty')) return forbidden ? [node('暂无权限')] : empty || unreadyActivity ? [node('暂无数据')] : [];
        if (selector.startsWith('[aria-busy')) return timeout ? [node('加载中')] : [];
        if (selector.startsWith('button')) return rangeUnavailable ? [] : buttons;
        if (selector.startsWith('.byte-rangepicker')) return [node(period === '7d' ? '2026-11-16 至 2026-11-22' : '2026-10-24 至 2026-11-22')];
        if (selector === '.chart-box') return [
          distribution('性别分布', [['男性', '75%'], ['女性', '25%']]),
          distribution('年龄分布', [['25–34', '45%']]), distribution('地域分布', [['上海', '12%']]),
          distribution('机型价格分布', [['0–999', '28%']]),
        ];
        if (selector.includes('.fans-interest-article-container')) return [candidate('示例作品', '观看 12 次', origin + '/profile_v4/activity/sample')];
        if (selector.includes('.fans-interest-author')) return [candidate('示例作者', '', 'https://www.toutiao.com/c/user/321/')];
        if (selector.includes('forum-detail')) return [candidate('示例热点', '', origin + '/profile_v4/activity/forum-detail?forum_id=82&private=hidden')];
        if (selector.startsWith('[data-metric-label]') && !empty) {
          if (url.pathname.includes('income')) return [metric('总收益', '￥0.00'), metric('创作收益', !stale && period === '30d' ? '42.30元' : '12.30元')];
          if (url.pathname.endsWith('/fans/overview')) return [metric('粉丝数', accountId), metric('净增粉丝数', '0')];
        }
        return [];
      } });
      for (const button of buttons) button.parentElement = scope;
      return { querySelector: selector => selector === 'main .works-overall-analysis-page' ? range : scope, querySelectorAll: () => [buttons[1]] };
    }
    async function evaluate(fn, args) {
      if (fn.name === 'inspectIdentityLink') return { userId: accountId };
      if (!fn.name) return { login: false, challenge: challenge && reportPage };
      return runInNewContext(`(${fn.toString()})(args)`, {
        args, document: documentFixture(), location: url, URL, URLSearchParams, AbortSignal,
        getComputedStyle: () => ({ visibility: 'visible' }),
        async fetch(target, options) {
          calls.push(['get', target.pathname, Object.fromEntries(target.searchParams), options.method]);
          return { ok: !forbidden, status: forbidden ? 403 : 200, json: async () => ({
            message: 'success',
            data: emptyDetail ? { is_empty: true } : { item_id_str: mismatch ? '123' : target.searchParams.get('item_id'),
              show_count: 1000, read_count: 0, read_cookie: 'placeholder', malformed: 'ignored' },
          }) };
        },
      });
    }
    const page = { evaluate, async waitForSelector() {},
      async goto(value) {
        url = new URL(value); reportPage = url.pathname !== '/profile_v4/index'; calls.push(['goto', url.pathname]);
        if (isWorks()) sendTrend(30);
        if (url.pathname.endsWith('/activity/task-list')) sendActivities();
      },
      async click(selector) {
        calls.push(['select', selector]);
        if (isWorks()) {
          if (!stale) selectedDays = 7;
          sendTrend(7);
        } else period = '30d';
      },
      async events() { const batch = events; events = []; return batch; },
      async cdp(method, params) {
        if (method === 'Network.getResponseBody') return { body: JSON.stringify(responses.get(params.requestId)) };
      },
      async waitForFunction(fn, args) { if (!await evaluate(fn, args)) throw Error('Missing fixture evidence'); },
    };
    task.page = () => page;
    return task;
  } };
  return { sdk, calls };
}
