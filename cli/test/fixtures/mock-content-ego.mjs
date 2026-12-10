import { runInNewContext } from 'node:vm';

const origin = 'https://mp.toutiao.com';
const loginUrl = `${origin}/auth/page/login`;
const routes = {
  all: ['/profile_v4/manage/content/all', 'mp_all', '全部'],
  article: ['/profile_v4/graphic/articles', 'mp_article', '文章'],
  weitoutiao: ['/profile_v4/weitoutiao', 'mp_wtt', '微头条'],
  video: ['/profile_v4/xigua/content-manage-v2', 'mp_videos', '视频'],
};
const statuses = ['全部', '审核中', '已发布', '审核未通过'];
const groups = { article: 2, weitoutiao: 5, video: 15 };
const visible = { getBoundingClientRect: () => ({ height: 20 }) };
const text = textContent => ({ ...visible, textContent, innerText: textContent });

export function mockContentEgo({ users = { 'ego-a': '100', 'ego-b': '200' }, loggedOut = [], stalePage = false,
  staleFilter = false, badFeed = false, staleFeed = false, busy = false, empty = false, displayedTotal, emptyText = '没有符合条件的内容',
  wrongType = false, badLoginDestination = false, badStatus = false, videoTip = false } = {}) {
  const calls = [];
  return { calls, profiles: async () => Object.keys(users), async taskSpace(_name, { profileId }) {
    if (!(profileId in users)) throw Error('Unexpected mock profile');
    calls.push(['profile', profileId]);
    let url = 'about:blank';
    let type = 'all';
    let status = 0;
    let active = 0;
    let pageNo = 1;
    let events = [];
    let requestId = 0;
    const total = empty ? 0 : 24;
    function records(page) {
      return Array.from({ length: Math.min(10, Math.max(total - (page - 1) * 10, 0)) }, (_, index) => {
        const id = `${users[profileId]}${page}${index}`;
        const kind = type === 'all' ? ['article', 'weitoutiao', 'video'][index % 3] : wrongType ? 'article' : type;
        return { id, title: `${profileId} 作品 ${page}-${index + 1}`, kind };
      });
    }
    function feed() {
      requestId++;
      const url = new URL('/api/feed/mp_provider/v1/', badFeed ? 'https://example.test' : origin);
      url.searchParams.set('category', routes[type][1]);
      url.searchParams.set('count', '10');
      url.searchParams.set('offset', String((pageNo - 1) * 10));
      url.searchParams.set('client_extra_params', JSON.stringify({ status: String(badStatus && status ? 0 : status) }));
      const requestUrl = url.href;
      events = [
        ...(staleFeed ? [] : [{ method: 'Network.requestWillBeSent', params: { requestId, request: { url: requestUrl } } }]),
        { method: 'Network.responseReceived', params: { requestId, response: { status: 200, url: requestUrl } } },
        { method: 'Network.loadingFinished', params: { requestId } },
      ];
    }
    function evaluate(fn, args) {
      if (fn.name === 'inspectIdentityLink') return { userId: users[profileId], username: `测试账号 ${users[profileId]}` };
      if (fn.name === 'videoNotice') return videoTip;
      if (!fn.name) return { challenge: false, login: url === loginUrl };
      const state = args.view;
      const cards = records(stalePage ? 1 : pageNo).map(row => ({
        ...visible,
        querySelector: selector => selector.startsWith('.title-wrap .title') ? text(row.title) : selector.startsWith('.title-wrap a')
          ? { href: `https://www.toutiao.com/item/${row.id}/?ignored=value` } : null,
      }));
      const choices = statuses.map(text);
      choices.forEach(node => { node.parentElement = { children: choices }; });
      const scope = {
        ...visible,
        querySelector: selector => selector === state.selected ? text(statuses[active])
          : selector === (state.page || '.byte-pagination-item-active') ? text(String(pageNo)) : null,
        querySelectorAll: selector => selector === state.filters ? choices : selector === state.cards ? cards
          : selector === state.totals ? (displayedTotal ?? total) ? [text(`共 ${displayedTotal ?? total} 条内容`)] : []
            : selector.startsWith('[aria-busy') ? busy ? [visible] : [] : empty ? [text(emptyText)] : [],
      };
      const document = { querySelector: selector => selector === state.scope ? scope : text(routes[type][2]) };
      return runInNewContext(`(${fn.toString()})(args)`, { args, document, location: new URL(url), URL, getComputedStyle: () => ({ visibility: 'visible' }) });
    }
    const task = { ownership: 'agent', finish: async () => { calls.push(['finish', profileId]); }, async handOff() {
      task.ownership = 'user';
      calls.push(['handoff', profileId]);
    } };
    const page = {
      url: async () => url,
      async goto(next) {
        calls.push(['goto', next]);
        url = next;
        if (next.endsWith('/profile_v4/index') && loggedOut.includes(profileId)) url = loginUrl;
        if (next === loginUrl && badLoginDestination) url = 'https://example.test/login';
        const view = Object.keys(routes).find(key => next === origin + routes[key][0]);
        if (view) { type = view; pageNo = 1; status = active = 0; feed(); }
      },
      waitForSelector: async () => {},
      async cdp(command) {
        if (command === 'Network.getResponseBody') return { body: JSON.stringify({ errno: 20100, login_status: 1,
          total_number: 9999, data: records(pageNo).map(row => ({ assembleCell: { itemCell: {
            articleBase: { gidStr: row.id, title: row.title, displayURL: `https://www.toutiao.com/item/${row.id}/?ignored=value` },
            articleClassification: { groupSource: groups[row.kind] }, itemCounter: { readCount: 7, commentCount: 0 },
          } } })) }) };
      },
      events: async () => { const pending = events; events = []; return pending; },
      async click(selector) {
        calls.push(['click', selector]);
        if (selector.includes('.label-select-label') || selector.includes('.small-video-tip')) return;
        if (selector.includes('pagination')) pageNo++;
        else {
          status = Number(selector.match(/nth-child\((\d+)\)$/)?.[1]) - 1;
          if (!staleFilter) active = status;
        }
        feed();
      },
      evaluate,
      async waitForFunction(fn, args) { if (!evaluate(fn, args)) throw Error('Unconfirmed list'); },
    };
    task.page = () => page;
    return task;
  } };
}
