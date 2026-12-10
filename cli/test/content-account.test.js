import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { egoBindingKey, writePrivateJson } from '../src/account-store.js';
import { contentQuery } from '../src/content.js';
import { readEgoContent } from '../src/ego-content.js';
import * as worker from '../src/ego-worker.js';
import { createWorkspaceServer } from '../src/workspace-server.js';
import { createWorkspaceData } from '../src/workspace-data.js';
import { mockContentEgo } from './fixtures/mock-content-ego.mjs';

const metaA = { userId: '100', egoProfileId: 'ego-a' };
const metaB = { userId: '200', egoProfileId: 'ego-b' };
const cli = fileURLToPath(new URL('../index.js', import.meta.url));
const mock = new URL('./fixtures/mock-content-ego.mjs', import.meta.url);
function localFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-content-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const baseDir = join(dir, '.toutiao-ops');
  const bind = (alias, meta) => writePrivateJson(join(baseDir, 'accounts', alias, 'meta.json'), meta);
  return { dir, baseDir, bind };
}

test('作品按激活的类型和状态读取，跨后台原生页输出 CLI 请求的页长', async () => {
  const sdk = mockContentEgo({ videoTip: true });
  const result = await worker.listContent(sdk, { profileId: 'ego-a', expectedUserId: '100',
    query: contentQuery({ type: 'video', status: 'reviewing', page: '2', limit: '7' }) });
  assert.equal(result.success, true);
  assert.equal(result.total, 24);
  assert.deepEqual(result.items.map(row => row.title), ['ego-a 作品 1-8', 'ego-a 作品 1-9', 'ego-a 作品 1-10',
    'ego-a 作品 2-1', 'ego-a 作品 2-2', 'ego-a 作品 2-3', 'ego-a 作品 2-4']);
  assert.ok(result.items.every(row => row.type === 'video' && row.status === 'reviewing' && row.url === null));
  assert.ok(sdk.calls.some(call => call[1] === '.small-video-tip button.tips-btn'));
  assert.deepEqual(sdk.calls.at(-1), ['finish', 'ego-a']);
  const empty = await worker.listContent(mockContentEgo({ empty: true }), { profileId: 'ego-a', expectedUserId: '100', query: contentQuery() });
  assert.deepEqual(empty, { success: true, total: 0, items: [] });
  const noVideos = await worker.listContent(mockContentEgo({ empty: true, emptyText: '暂无作品，赶紧去创作吧' }), {
    profileId: 'ego-a', expectedUserId: '100', query: contentQuery({ type: 'video' }),
  });
  assert.deepEqual(noVideos, { success: true, total: 0, items: [] });
  const final = await worker.listContent(mockContentEgo(), { profileId: 'ego-a', expectedUserId: '100', query: contentQuery({ page: 2 }) });
  assert.equal(final.items.length, 4);
  assert.match(final.items[0].url, /^https:\/\/www\.toutiao\.com\/item\/\d+\/$/);
  assert.deepEqual(final.items.map(row => row.type), ['article', 'weitoutiao', 'video', 'article']);
});

test('正式发表的状态检查一次遍历所有后台原生页', async () => {
  for (const status of ['reviewing', 'rejected']) {
    const sdk = mockContentEgo();
    const task = await sdk.taskSpace('fixture', { profileId: 'ego-a' });
    const list = await readEgoContent(task.page('p1'), '100', { type: 'article', status, page: 1 });
    assert.equal(list.items.length, list.total);
    assert.equal(list.items.at(-1).title, 'ego-a 作品 3-4');
  }
});

test('身份不符、旧筛选、忙碌列表、旧页或其他来源响应都不能形成作品结果', async () => {
  const sdk = mockContentEgo();
  const wrong = await worker.listContent(sdk, { profileId: 'ego-b', expectedUserId: '100', query: contentQuery() });
  assert.equal(wrong.error_code, 'ACCOUNT_MISMATCH');
  assert.ok(!sdk.calls.some(call => JSON.stringify(call).includes('/manage/content/')));
  const invalid = [{ staleFilter: true }, { stalePage: true }, { badFeed: true }, { staleFeed: true }, { badStatus: true }, { busy: true },
    { wrongType: true }, { empty: true, emptyText: '加载失败' }, { empty: true, displayedTotal: 1 }];
  for (const options of invalid) {
    const fixture = mockContentEgo(options);
    const task = await fixture.taskSpace('fixture', { profileId: 'ego-a' });
    await assert.rejects(readEgoContent(task.page('p1'), '100', contentQuery({ type: 'video', limit: 20 }), 50),
      { code: 'CONTENT_LIST_UNVERIFIED' }, JSON.stringify(options));
  }
  for (const input of [{ page: '0' }, { page: 1.5 }, { limit: 51 }, { type: 'constructor' }, { type: ['video'] }, { status: 'all' }]) {
    assert.throws(() => contentQuery(input), { code: /CONTENT_(FILTER|PAGINATION)_INVALID/ });
  }
});

test('Ego 登录仅交接指定 Profile，已登录需核对身份，陌生登录地址和 Profile 会拒绝', async () => {
  const sdk = mockContentEgo({ loggedOut: ['ego-a'] });
  const handoff = await worker.openLoginPage(sdk, { profileId: 'ego-a', expectedUserId: '100' });
  assert.deepEqual([handoff.status, handoff.logged_in, handoff.identity_verified], ['login_opened', false, false]);
  assert.deepEqual(sdk.calls.at(-1), ['handoff', 'ego-a']);
  const known = await worker.openLoginPage(sdk, { profileId: 'ego-b', expectedUserId: '200' });
  assert.deepEqual([known.status, known.identity_verified], ['already_logged_in', true]);
  assert.deepEqual(sdk.calls.at(-1), ['finish', 'ego-b']);
  assert.equal((await worker.openLoginPage(sdk, { profileId: 'ego-b', expectedUserId: '100' })).error_code, 'ACCOUNT_MISMATCH');
  assert.equal((await worker.openLoginPage(sdk, { profileId: 'absent' })).error_code, 'EGO_PROFILE_UNAVAILABLE');
  const untrusted = mockContentEgo({ badLoginDestination: true });
  assert.equal((await worker.openLoginPage(untrusted, { profileId: 'ego-a' })).error_code, 'LOGIN_PAGE_UNVERIFIED');
  assert.deepEqual(untrusted.calls.at(-1), ['finish', 'ego-a']);
});

test('工作台同源登录、绑定和作品接口隔离账号，换绑与并发锁失败不触发 Ego', async t => {
  const { baseDir, bind } = localFixture(t);
  bind('account-a', metaA);
  const sdk = mockContentEgo();
  const server = createWorkspaceServer(createWorkspaceData({ baseDir, browser: (method, options) => worker[method](sdk, options) }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, from = origin) => {
    const response = await fetch(origin + path, { method: 'POST', headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const a = { account: 'account-a', binding: egoBindingKey(metaA) };
  for (const path of ['/api/auth/login', '/api/auth/check', '/api/auth/bind', '/api/content/list']) {
    assert.equal((await post(path, a, 'http://example.test')).status, 403);
  }
  assert.deepEqual(sdk.calls, []);
  assert.equal((await post('/api/auth/check', a)).body.identity_verified, true);
  assert.equal((await post('/api/auth/login', { account: 'account-b', profileId: 'ego-a' })).body.error_code, 'EGO_PROFILE_ALREADY_BOUND');
  assert.equal((await post('/api/auth/login', { account: 'account-b', profileId: 'ego-b' })).body.identity_verified, false);
  assert.equal(existsSync(join(baseDir, 'accounts', 'account-b', 'meta.json')), false);
  assert.equal((await post('/api/auth/bind', { account: 'account-b', profileId: 'ego-b', expectUserId: '200' })).body.success, true);
  const b = { account: 'account-b', binding: egoBindingKey(metaB) };
  const [first, second] = await Promise.all([post('/api/content/list', a), post('/api/content/list', b)]);
  assert.equal(first.body.items[0].title, 'ego-a 作品 1-1');
  assert.equal(second.body.items[0].title, 'ego-b 作品 1-1');
  const prior = sdk.calls.length;
  assert.equal((await post('/api/content/list', { ...b, binding: a.binding })).body.error_code, 'ACCOUNT_BINDING_CHANGED');
  assert.equal((await post('/api/auth/check', { ...b, binding: a.binding })).body.error_code, 'ACCOUNT_BINDING_CHANGED');
  writeFileSync(join(baseDir, 'locks', 'account-b.lock'), 'fixture lock');
  assert.equal((await post('/api/content/list', b)).body.error_code, 'ACCOUNT_BUSY');
  assert.equal(sdk.calls.length, prior);
});

test('真实 CLI 解析及 Ego 子进程传输覆盖 auth login 和 content list', t => {
  const { dir, bind } = localFixture(t);
  bind('account-a', metaA);
  bind('account-b', metaB);
  const init = join(dir, 'isolated.mjs');
  writeFileSync(init, `import os from 'node:os'; import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
    os.homedir = () => ${JSON.stringify(dir)}; net.Socket.prototype.connect = () => { throw Error('Offline fixture'); }; syncBuiltinESMExports();`);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const entry = join(dir, 'mock-cli.mjs');
  writeFileSync(entry, `import { readFileSync } from 'node:fs'; import { mockContentEgo } from ${JSON.stringify(mock.href)};
    const sdk = mockContentEgo({ loggedOut: ['ego-a'] }); globalThis.taskSpace = sdk.taskSpace; globalThis.profiles = sdk.profiles;
    await import('data:text/javascript;base64,' + readFileSync(0).toString('base64'));`);
  writeFileSync(join(bin, 'ego-browser'), `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(entry).href)});\n`, { mode: 0o700 });
  const env = { PATH: [bin, dirname(process.execPath)].join(delimiter), NODE_OPTIONS: '--import=' + pathToFileURL(init).href };
  function invoke(args, exit = 0) {
    const result = spawnSync(process.execPath, [cli, ...args], { env, cwd: dir, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, exit, result.error?.message || result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }
  assert.equal(invoke(['--account', 'account-a', 'auth', 'login']).status, 'login_opened');
  const list = invoke(['content', 'list', '--account', 'account-b', '--type', 'weitoutiao', '--status', 'rejected', '--page', '2', '--limit', '3']);
  assert.deepEqual([list.action, list.page, list.count, list.items[0].type, list.items[0].status], ['content_list', 2, 3, 'weitoutiao', 'rejected']);
  assert.equal(invoke(['content', 'list'], 1).error_code, 'ACCOUNT_REQUIRED');
  assert.equal(invoke(['--account', 'account-a', 'content', 'list', '--account', 'account-b'], 1).error_code, 'ACCOUNT_CONFLICT');
  assert.equal(invoke(['auth', 'login', '--account', 'account-c'], 1).error_code, 'EGO_PROFILE_REQUIRED');
});
