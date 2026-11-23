import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { egoBindingKey, writePrivateJson } from '../src/account-store.js';
import { reportQuery } from '../src/reports.js';
import { readReport as runReport } from '../src/ego-worker.js';
import { createWorkspaceServer } from '../src/workspace-server.js';
import { createWorkspaceData } from '../src/workspace-data.js';
import { mockReportEgo, sampleId } from './fixtures/mock-report-ego.mjs';
import { readEgoReport } from '../src/ego-reports.js';

function run(fixture, kind, opts = {}, profileId = 'ego-a', expectedUserId = '100') {
  return runReport(fixture.sdk, { profileId, expectedUserId, query: reportQuery(kind, opts) });
}

function isolated(t) {
  const root = mkdtempSync(join(tmpdir(), 'toutiao-reports-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const baseDir = join(root, '.toutiao-ops');
  const metaA = { userId: '100', egoProfileId: 'ego-a' };
  const metaB = { userId: '200', egoProfileId: 'ego-b' };
  for (const [alias, meta] of [['account-a', metaA], ['account-b', metaB]]) {
    writePrivateJson(join(baseDir, 'accounts', alias, 'meta.json'), meta);
  }
  return { root, baseDir, binding: egoBindingKey(metaA), otherBinding: egoBindingKey(metaB) };
}

test('作品和收益验证原生日期选项、实际筛选和日期切换证据', async () => {
  const fixture = mockReportEgo();
  const works = await run(fixture, 'works', { type: 'video', period: '7d' });
  assert.equal(works.success, true);
  assert.deepEqual(works.report.metrics, [{ label: '详情页打开量', value: '100' }, { label: '评论量', value: '0' }]);
  assert.equal(works.report.date_range, '2026-11-16 至 2026-11-22');
  assert.ok(fixture.calls.some(call => call[1] === '/profile_v4/analysis/works-overall/video'));
  assert.ok(fixture.calls.some(call => call[0] === 'select'));
  const income = await run(mockReportEgo(), 'income', { type: 'article' });
  assert.equal(income.report.metrics.find(x => x.label === '总收益').value, '￥0.00');
  assert.equal((await run(mockReportEgo({ stale: true }), 'works', { period: '7d' })).error_code, 'REPORT_PERIOD_UNAVAILABLE');
  assert.equal((await run(mockReportEgo({ stale: true }), 'income', { period: '30d' })).error_code, 'REPORT_UNVERIFIED');
  const wrong = await mockReportEgo({ wrongTrendDate: true }).sdk.taskSpace('fixture', { profileId: 'ego-a' });
  await assert.rejects(readEgoReport(wrong.page('p1'), '100', reportQuery('works', {}), 20), { code: 'REPORT_UNVERIFIED' });
  assert.equal((await run(mockReportEgo({ rangeUnavailable: true }), 'income')).error_code, 'REPORT_PERIOD_UNAVAILABLE');
  assert.equal((await run(mockReportEgo({ forbidden: true }), 'income')).error_code, 'REPORT_FORBIDDEN');
  const empty = await run(mockReportEgo({ empty: true }), 'works');
  assert.equal(empty.report.state, 'empty');
  assert.equal((await run(mockReportEgo({ timeout: true }), 'fans')).error_code, 'REPORT_UNVERIFIED');
});

test('粉丝画像四个分布与偏好，以及两类灵感均提取结构化字段', async () => {
  const fans = (await run(mockReportEgo(), 'fans')).report;
  assert.equal(fans.metrics.find(item => item.label === '粉丝数').value, '100');
  assert.deepEqual(Object.keys(fans.distributions), ['gender', 'age', 'region', 'devicePrice']);
  assert.equal(fans.distributions.region[0].value, '12%');
  assert.equal(fans.preferences.authors[0].title, '示例作者');
  const activity = (await run(mockReportEgo(), 'inspiration')).report.items[0];
  assert.equal(activity.description, '模拟活动说明');
  assert.equal(activity.url, null);
  assert.equal((await run(mockReportEgo({ unreadyActivity: true }), 'inspiration')).error_code, 'REPORT_UNVERIFIED');
  assert.equal((await run(mockReportEgo({ wrongActivityTitle: true }), 'inspiration')).error_code, 'REPORT_UNVERIFIED');
  assert.equal((await run(mockReportEgo({ empty: true }), 'inspiration')).report.state, 'empty');
  const hotspot = (await run(mockReportEgo(), 'inspiration', { type: 'hotspot' })).report.items[0];
  assert.equal(hotspot.reads, '2万');
  assert.equal(new URL(hotspot.url).search, '?forum_id=82');
});

test('详情精确发送字符串 ID 和类型并拒绝错配，账号失配时停止，安全验证交接', async () => {
  assert.throws(() => reportQuery('content-detail', {}), { code: 'REPORT_WORK_REQUIRED' });
  assert.throws(() => reportQuery('content-detail', { contentId: Number(sampleId) }), { code: 'REPORT_WORK_REQUIRED' });
  const fixture = mockReportEgo();
  const opts = { contentId: sampleId, contentType: '3' };
  const result = await run(fixture, 'content-detail', opts);
  assert.deepEqual(result.report.metrics, [{ label: '展现量', value: '1000' }, { label: '阅读量', value: '0' }]);
  assert.deepEqual(fixture.calls.find(call => call[0] === 'get'),
    ['get', '/mp/agw/statistic/v2/item/info', { item_id: sampleId, type: '3', app_id: '1231' }, 'GET']);
  assert.equal((await run(mockReportEgo({ mismatch: true }), 'content-detail', opts)).error_code, 'REPORT_WORK_MISMATCH');
  assert.equal((await run(mockReportEgo({ emptyDetail: true }), 'content-detail', opts)).report.state, 'empty');
  assert.equal((await run(mockReportEgo({ forbidden: true }), 'content-detail', opts)).error_code, 'REPORT_FORBIDDEN');
  const wrong = mockReportEgo();
  assert.equal((await run(wrong, 'fans', {}, 'ego-a', '200')).error_code, 'ACCOUNT_MISMATCH');
  assert.ok(!wrong.calls.some(call => call[1] === '/profile_v4/analysis/fans/overview'));
  const challenge = mockReportEgo({ challenge: true });
  assert.equal((await run(challenge, 'works')).error_code, 'MANUAL_VERIFICATION_REQUIRED');
  assert.deepEqual(challenge.calls.at(-1), ['handoff', 'ego-a']);
});

test('工作台同源数据入口匹配账号绑定并隔离并发读与账号锁', async t => {
  const { baseDir, binding, otherBinding } = isolated(t);
  const fixture = mockReportEgo();
  const server = createWorkspaceServer(createWorkspaceData({ baseDir, browser: (method, opts) => {
    assert.equal(method, 'readReport');
    return runReport(fixture.sdk, opts);
  } }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const read = async (account, binding, from = origin) => (await fetch(origin + '/api/reports', { method: 'POST',
    headers: { Origin: from, 'Content-Type': 'application/json' }, body: JSON.stringify({ account, binding, kind: 'fans' }),
  })).json();
  assert.equal((await read('account-a', binding, 'http://example.test')).error_code, 'ORIGIN_FORBIDDEN');
  assert.equal((await read('account-b', binding)).error_code, 'ACCOUNT_BINDING_CHANGED');
  assert.deepEqual(fixture.calls, []);
  const [one, two] = await Promise.all([read('account-a', binding), read('account-b', otherBinding)]);
  assert.equal(one.metrics[0].value, '100');
  assert.equal(two.metrics[0].value, '200');
  const before = fixture.calls.length;
  writeFileSync(join(baseDir, 'locks', 'account-b.lock'), 'fixture lock');
  assert.equal((await read('account-b', otherBinding)).error_code, 'ACCOUNT_BUSY');
  assert.equal(fixture.calls.length, before);
});

test('五条实际 CLI 命令都经过隔离账号和模拟 Ego 子进程', t => {
  const { root } = isolated(t);
  const init = join(root, 'isolated.mjs');
  writeFileSync(init, `import os from 'node:os'; import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
    os.homedir = () => ${JSON.stringify(root)}; net.Socket.prototype.connect = () => { throw Error('Offline fixture'); }; syncBuiltinESMExports();`);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const entry = join(root, 'mock-cli.mjs');
  const fixture = new URL('./fixtures/mock-report-ego.mjs', import.meta.url);
  writeFileSync(entry, `import { readFileSync } from 'node:fs'; import { mockReportEgo } from ${JSON.stringify(fixture.href)};
    globalThis.taskSpace = mockReportEgo().sdk.taskSpace; globalThis.profiles = () => [];
    await import('data:text/javascript;base64,' + readFileSync(0).toString('base64'));`);
  writeFileSync(join(bin, 'ego-browser'), `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(entry).href)});\n`, { mode: 0o700 });
  const env = { PATH: [bin, dirname(process.execPath)].join(delimiter), NODE_OPTIONS: '--import=' + pathToFileURL(init).href };
  const cli = fileURLToPath(new URL('../index.js', import.meta.url));
  for (const args of [['analytics', 'works', '--type', 'video', '--period', '30d'], ['analytics', 'income'], ['analytics', 'fans'],
    ['analytics', 'content-detail', '--content-id', sampleId], ['inspiration', '--type', 'hotspot']]) {
    const result = spawnSync(process.execPath, [cli, '--account', 'account-a', ...args], { env, cwd: root, encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.state, 'ready');
    assert.equal(receipt.kind, args[0] === 'inspiration' ? args[0] : args[1]);
  }
});
