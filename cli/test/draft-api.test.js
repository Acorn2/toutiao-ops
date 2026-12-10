import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writePrivateJson } from '../src/account-store.js';

const cli = fileURLToPath(new URL('../index.js', import.meta.url));
const browser = new URL('./fixtures/mock-draft-browser.mjs', import.meta.url);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-agent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const init = join(dir, 'isolated.mjs');
  writeFileSync(init, `import os from 'node:os';
    import net from 'node:net';
    import { syncBuiltinESMExports } from 'node:module';
    os.homedir = () => process.env.DRAFT_TEST_DIR;
    net.Socket.prototype.connect = () => { throw Error('Network disabled'); };
    syncBuiltinESMExports();`);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ego-browser'), '#!/usr/bin/env node\nimport(' + JSON.stringify(browser.href) + ');\n', { mode: 0o700 });
  const env = { PATH: [bin, dirname(process.execPath)].join(delimiter), DRAFT_TEST_DIR: dir,
    NODE_OPTIONS: '--import=' + pathToFileURL(init).href };
  const article = join(dir, '中文 稿件.md');
  writeFileSync(article, '# 接入示例\n\n正文\n\n![配图说明](photo.png)');
  writeFileSync(join(dir, 'photo.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  function invoke(args, expectedExit, extraEnv) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, env: { ...env, ...extraEnv },
      encoding: 'utf8', timeout: 15000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, expectedExit, result.stdout + result.stderr);
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }
  const base = join(dir, '.toutiao-ops');
  const bind = (alias = 'fixture', userId = '100') => writePrivateJson(join(base, 'accounts', alias, 'meta.json'),
    { userId, egoProfileId: 'fake-profile' });
  const submit = ['draft', 'submit', '--account', 'fixture', '--content-file', article];
  const reconcile = id => ['draft', 'reconcile', '--account', 'fixture', '--task-id', id];
  const events = () => existsSync(join(dir, 'platform-events')) ? readFileSync(join(dir, 'platform-events'), 'utf8').trim().split('\n') : [];
  const start = (args, extraEnv) => promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: dir, env: { ...env, ...extraEnv }, timeout: 15000,
  });
  return { dir, base, article, invoke, start, bind, submit, reconcile, events };
}

test('外部目录 CLI：独立校验、版本化参数错误、缺图和显式账号', t => {
  const f = fixture(t);
  const validate = ['draft', 'validate', '--content-file', f.article];
  const ok = f.invoke(validate, 0);
  assert.deepEqual([ok.schema_version, ok.status, ok.title, ok.image_count, ok.task_id, ok.verified],
    [1, 'validated', '接入示例', 1, null, false]);
  assert.equal(existsSync(f.base), false);
  for (const args of [
    ['draft', 'submit', '--content-file', f.article], ['draft', 'submit', '--account', 'fixture'],
    ['draft', 'reconcile', '--account', 'fixture', '--task-id', ''],
    ['draft', 'validate', '--content-file', 'relative.md'], [...validate, 'unexpected'],
    [...f.submit, '--publish'], ['--account', 'first', ...f.submit], ['--account', '../bad', ...f.submit],
  ]) {
    const err = f.invoke(args, 1);
    assert.equal(err.schema_version, 1);
    assert.equal(err.status, 'failed');
    assert.ok(err.error_code);
    assert.equal(err.draft_url, null);
  }
  rmSync(join(f.dir, 'photo.png'));
  for (const args of [validate, f.submit]) assert.equal(f.invoke(args, 1).error_code, 'INVALID_IMAGE');
  assert.deepEqual(f.events(), []);
});

test('外部目录 CLI：单篇投递、丢失回执、同稿重投和原编号回查均只创建一次', t => {
  const f = fixture(t);
  f.bind();
  const other = join(f.dir, 'other.md');
  writeFileSync(other, '# 其他稿件\n\n不在本次任务内。');
  const pending = f.invoke(['drafts', 'add', '--account', 'fixture', '--content-file', other], 0).task;
  // Model a caller losing the first response, including the task ID.
  const unknown = f.invoke(f.submit, 2, { DRAFT_TEST_UNCERTAIN: 'yes' });
  assert.equal(unknown.status, 'unverified');
  assert.equal(unknown.draft_url, null);
  const saved = f.invoke(f.submit, 0);
  assert.deepEqual([saved.schema_version, saved.task_id, saved.status, saved.verified, saved.account, saved.title],
    [1, unknown.task_id, 'draft_saved', true, 'fixture', '接入示例']);
  assert.equal(saved.draft_url, 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=137');
  assert.deepEqual(f.invoke(f.reconcile(saved.task_id), 0), saved);
  assert.deepEqual(f.invoke(f.submit, 0), saved);
  assert.equal(f.events().filter(event => event === 'edit').length, 1);
  assert.equal(f.events().filter(event => event === 'save').length, 1);
  const queue = f.invoke(['drafts', 'overview'], 0);
  assert.equal(queue.accounts[0].tasks.find(task => task.id === pending.id).status, 'pending');
  const priorEvents = f.events();
  f.bind('fixture', '200');
  assert.equal(f.invoke(f.submit, 1).error_code, 'DRAFT_BINDING_CHANGED');
  assert.equal(f.invoke(f.reconcile(saved.task_id), 2).error_code, 'DRAFT_BINDING_CHANGED');
  assert.deepEqual(f.events(), priorEvents);
});

test('只读回查待存稿不触发编辑，也不消耗首次投递；并发返回原任务号', t => {
  const f = fixture(t);
  f.bind();
  const { task } = f.invoke(['drafts', 'add', '--account', 'fixture', '--content-file', f.article], 0);
  assert.equal(f.invoke(f.reconcile(task.id), 2).status, 'unverified');
  assert.deepEqual(f.events(), ['identity', 'lookup']);
  const lock = join(f.base, 'draft-queue', 'locks', 'queue.lock');
  writeFileSync(lock, 'fixture lock');
  const busy = f.invoke(f.submit, 1);
  assert.equal(busy.error_code, 'DRAFT_QUEUE_BUSY');
  assert.equal(busy.task_id, task.id);
  rmSync(lock);
  assert.equal(f.invoke(f.submit, 0).task_id, task.id);
  assert.equal(f.events().filter(event => event === 'save').length, 1);
});

test('首次调用已提交但尚未回执时并发投递可取回编号且不重复写入', async t => {
  const f = fixture(t);
  f.bind();
  const first = f.start(f.submit, { DRAFT_TEST_WAIT: 'yes' });
  let originalId;
  try {
    const deadline = Date.now() + 8000;
    while (!existsSync(join(f.dir, 'platform.json'))) {
      assert.ok(Date.now() < deadline, '模拟平台未收到首次提交');
      await delay(20);
    }
    // The caller has stopped waiting for stdout; the original worker still holds the lock.
    const overlap = f.invoke(f.submit, 2);
    assert.equal(overlap.status, 'unverified');
    assert.equal(overlap.error_code, 'DRAFT_QUEUE_BUSY');
    assert.ok(overlap.task_id);
    originalId = overlap.task_id;
  } finally {
    writeFileSync(join(f.dir, 'release'), '');
    await first;
  }
  assert.equal(f.invoke(f.reconcile(originalId), 0).task_id, originalId);
  assert.equal(f.invoke(f.submit, 0).task_id, originalId);
  assert.equal(f.events().filter(event => event === 'edit').length, 1);
  assert.equal(f.events().filter(event => event === 'save').length, 1);
});

test('WorkBuddy 存稿与回查回执保留首次失败步骤、原稿 ID 和分步进度', t => {
  const f = fixture(t);
  f.bind();
  const early = f.invoke(f.submit, 1, { DRAFT_TEST_IDENTITY: 'fail' });
  assert.equal(early.error_code, 'OPERATION_FAILED');
  assert.deepEqual(early.progress, { stage: 'identity', step: 'verify_identity', editing_started: false, total_images: 1 });
  const partial = f.invoke(f.submit, 2, { DRAFT_TEST_CAPTION: 'fail' });
  assert.equal(partial.task_id, early.task_id);
  assert.equal(partial.draft_url, null);
  assert.deepEqual(partial.progress, { stage: 'editor', step: 'fill_caption_1', editing_started: true,
    draft_id: '137', last_confirmed: 'image_1', total_images: 1 });
  for (let i = 0; i < 2; i++) {
    const lookup = f.invoke(f.reconcile(partial.task_id), 2, { DRAFT_TEST_IDENTITY: 'fail' });
    assert.equal(lookup.progress.stage, 'identity');
    assert.equal(lookup.progress.draft_id, '137');
    assert.equal(lookup.progress.last_confirmed, 'image_1');
    assert.deepEqual(lookup.progress.previous_failure, { stage: 'editor', step: 'fill_caption_1', error_code: 'OPERATION_FAILED' });
    assert.match(lookup.message, /上次确认已存第 1 张图/);
    assert.doesNotMatch(JSON.stringify(lookup), /unclassified SDK exception/);
    const [row] = f.invoke(['drafts', 'overview'], 0).accounts[0].tasks;
    assert.deepEqual(row.progress, lookup.progress);
    assert.equal(row.message, lookup.message);
  }
  assert.equal(f.events().filter(event => event === 'edit').length, 1);
});
