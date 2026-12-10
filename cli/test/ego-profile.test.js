import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lookupPublications } from '../src/ego-publication.js';
import { canaryCheck, checkProfile, listPublications } from '../src/ego-worker.js';

test('Ego 核对会话只打开指定的 Profile，每个 Profile 单独校验头条号 ID', async () => {
  const opened = [];
  const sdk = {
    profiles: async () => [{ id: 'Default' }, { id: 'Profile 2' }],
    async taskSpace(_name, { profileId }) {
      opened.push(profileId);
      return {
        page() {
          return { goto: async () => {}, waitForSelector: async () => {},
            evaluate: async (_fn, args) => args ? { userId: profileId === 'Default' ? '100' : '200' } : { challenge: false, login: false } };
        },
        finish: async () => {},
      };
    },
  };
  assert.equal((await checkProfile(sdk, { profileId: 'Default', expectedUserId: '100', resolveProfile: true })).success, true);
  assert.equal((await checkProfile(sdk, { profileId: 'Profile 2', expectedUserId: '200', resolveProfile: true })).success, true);
  assert.equal((await checkProfile(sdk, { profileId: 'Profile 2', expectedUserId: '100', resolveProfile: true })).error_code, 'ACCOUNT_MISMATCH');
  assert.equal((await checkProfile(sdk, { profileId: 'Profile 3', expectedUserId: '100', resolveProfile: true })).error_code, 'EGO_PROFILE_UNAVAILABLE');
  assert.deepEqual(opened, ['Default', 'Profile 2', 'Profile 2']);
});

test('Ego 作品同步逐页读完数百篇后才交付快照', async () => {
  const total = 305;
  let current = 0;
  let events = [];
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},
    cdp: async () => {},
    async waitForFunction(_fn, args) {
      if (args.requirePublished) assert.equal(args.pageNumber, current);
    },
    async click(selector) {
      assert.match(selector, current === 0 ? /已发布/ : /item-icon:last-child/);
      current++;
      events = [
        { method: 'Network.responseReceived', params: { requestId: current, response: { url: 'https://mp.toutiao.com/api/feed/mp_provider/v1/', status: 200 } } },
        { method: 'Network.loadingFinished', params: { requestId: current } },
      ];
    },
    async events() {
      const pending = events;
      events = [];
      return pending;
    },
    async evaluate(fn, args) {
      if (fn.name !== 'readPublishedList') return args ? { userId: '100' } : { challenge: false, login: false };
      const start = (current - 1) * 10;
      return { total, articles: Array.from({ length: Math.min(10, total - start) }, (_, index) => ({
        title: `文章 ${start + index + 1}`, url: `https://www.toutiao.com/item/${start + index + 100}/`,
      })) };
    },
  };
  const sdk = { taskSpace: async () => ({ page: () => page, finish: async () => {} }) };
  const result = await listPublications(sdk, { profileId: 'Default', expectedUserId: '100' });
  assert.equal(result.success, true);
  assert.equal(current, 31);
  assert.equal(result.articles.length, total);
  assert.equal(result.articles.at(-1).title, '文章 305');
});

test('Ego 作品同步在总数波动时自适应并在遇到已有快照时增量停止', async () => {
  let total = 25;
  let current = 0;
  let events = [];
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},
    cdp: async () => {},
    async waitForFunction() {},
    async click() {
      current++;
      events = [
        { method: 'Network.responseReceived', params: { requestId: current, response: { url: 'https://mp.toutiao.com/api/feed/mp_provider/v1/', status: 200 } } },
        { method: 'Network.loadingFinished', params: { requestId: current } },
      ];
    },
    async events() {
      const pending = events;
      events = [];
      return pending;
    },
    async evaluate(fn, args) {
      if (fn.name !== 'readPublishedList') return args ? { userId: '100' } : { challenge: false, login: false };
      // 模拟第 2 页时总数从 25 变为 26
      if (current === 2) total = 26;
      const start = (current - 1) * 10;
      return { total, articles: Array.from({ length: Math.min(10, total - start) }, (_, index) => ({
        title: `文章 ${start + index + 1}`, url: `https://www.toutiao.com/item/${start + index + 100}/`,
      })) };
    },
  };
  const sdk = { taskSpace: async () => ({ page: () => page, finish: async () => {} }) };

  // 1. 测试总数波动自适应（不崩溃）
  const res1 = await listPublications(sdk, { profileId: 'Default', expectedUserId: '100' });
  assert.equal(res1.success, true);
  assert.equal(res1.total, 26);
  assert.equal(res1.articles.length, 26);

  // 正式发表依赖完整清单排重。即使同步快照可以展示，翻页时计数变化也应阻断。
  current = 0;
  total = 25;
  const task = await sdk.taskSpace();
  await assert.rejects(lookupPublications(task.page('p1'), '100', undefined), { code: 'PUBLISHED_LIST_UNAVAILABLE' });

  // 2. 测试增量停止与历史合并
  current = 0;
  const cached = [
    { title: '历史旧文 1', url: 'https://www.toutiao.com/item/105/', date: '2026-01-01' },
    { title: '更早旧文 2', url: 'https://www.toutiao.com/item/999/', date: '2025-01-01' },
  ];
  const res2 = await listPublications(sdk, {
    profileId: 'Default', expectedUserId: '100',
    stopAtUrls: cached.map(c => c.url),
    cachedArticles: cached,
  });
  assert.equal(res2.success, true);
  // 第一页就包含了 item/105，因此只翻了 1 页 (current === 1) 即停止，并合并了旧文
  assert.equal(current, 1);
  assert.ok(res2.articles.some(a => a.url === 'https://www.toutiao.com/item/999/'));
});

test('canaryCheck 线上关键选择器检测：等待 SPA 挂载、校对真实作品管理路径并覆盖健康与失效', async () => {
  const makeMockPage = healthy => {
    let currentUrl = '';
    const waited = [];
    return {
      waited,
      goto: async url => { currentUrl = url; },
      waitForSelector: async selector => { waited.push({ url: currentUrl, selector }); },
      evaluate: async (fn, args) => {
        if (fn.name === 'inspectIdentityLink') return { userId: '100', username: '测试号' };
        if (fn.toString().includes('iframe[src*="captcha"]')) return { challenge: false, login: false };
        if (currentUrl.includes('manage/draft')) {
          return { menu: true, scope: true, has_list_or_empty: true, pathname: '/profile_v4/manage/draft' };
        }
        if (currentUrl.includes('graphic/publish')) {
          return {
            title: true,
            body: healthy,
            footer: true,
            image_tool: true,
            cover_radio: true,
            pathname: '/profile_v4/graphic/publish',
          };
        }
        if (currentUrl.includes('manage/content/all')) {
          return { tabs: true, container: true, pathname: '/profile_v4/manage/content/all' };
        }
        return args ? { userId: '100', username: '测试号' } : { challenge: false, login: false };
      },
    };
  };

  const healthyPage = makeMockPage(true);
  const sdkHealthy = {
    taskSpace: async () => ({ page: () => healthyPage, finish: async () => {} }),
  };
  const healthyRes = await canaryCheck(sdkHealthy, { profileId: 'Default', expectedUserId: '100' });
  assert.equal(healthyRes.success, true);
  assert.equal(healthyRes.healthy, true);
  assert.equal(healthyRes.canary.identity.healthy, true);
  assert.equal(healthyRes.canary.editor.healthy, true);
  assert.equal(healthyRes.canary.draft_box.healthy, true);
  assert.equal(healthyRes.canary.content_list.healthy, true);
  assert.ok(healthyPage.waited.some(w => w.url.includes('manage/draft') && w.selector.includes('draft-page')));
  assert.ok(healthyPage.waited.some(w => w.url.includes('graphic/publish') && w.selector.includes('ProseMirror')));
  assert.ok(healthyPage.waited.some(w => w.url.includes('manage/content/all') && w.selector.includes('all-content')));

  const sdkUnhealthy = {
    taskSpace: async () => ({ page: () => makeMockPage(false), finish: async () => {} }),
  };
  const unhealthRes = await canaryCheck(sdkUnhealthy, { profileId: 'Default', expectedUserId: '100' });
  assert.equal(unhealthRes.success, false);
  assert.equal(unhealthRes.healthy, false);
  assert.equal(unhealthRes.canary.editor.healthy, false);
  assert.match(unhealthRes.message, /editor/);
});
