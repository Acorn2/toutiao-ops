import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fork, spawnSync } from 'node:child_process';
import { openOperationAt } from '../src/operation-store.js';
import { acquireAccountLock, releaseAccountLock, isProcessAlive } from '../src/account-lock.js';
import { getAccountDir } from '../src/account-store.js';

test('同账号操作互斥，结束后记录持久化，另一账号不受影响', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-operation-'));
  const key = 'a'.repeat(64);
  const first = openOperationAt(join(dir, 'account_a'), key);
  first.write({ state: 'unverified', action: 'draft_save' });
  assert.throws(() => openOperationAt(join(dir, 'account_a'), 'b'.repeat(64)), { code: 'ACCOUNT_BUSY' });
  const other = openOperationAt(join(dir, 'account_b'), key);
  assert.equal(other.read(), null); other.close();
  first.close();
  const resumed = openOperationAt(join(dir, 'account_a'), key);
  assert.deepEqual(resumed.read(), { state: 'unverified', action: 'draft_save' });
  assert.equal(statSync(join(dir, 'account_a', `${key}.json`)).mode & 0o777, 0o600);
  resumed.close();
});
test('拒绝操作键中的路径逃逸', () => {
  assert.throws(() => openOperationAt(tmpdir(), '../meta'), { code: 'INVALID_OPERATION_KEY' });
});
test('文章执行期间登录、检查和退出共享同一账号锁，其他账号独立', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-account-lock-'));
  const release = acquireAccountLock('account_a', 'article', dir);
  for (const operation of ['auth_bind_ego', 'auth_check', 'auth_logout', 'article']) {
    assert.throws(() => acquireAccountLock('account_a', operation, dir), { code: 'ACCOUNT_BUSY' });
  }
  const lock = join(dir, 'locks', 'account_a.lock');
  assert.equal(JSON.parse(readFileSync(lock)).pid, process.pid);
  assert.equal(statSync(lock).mode & 0o777, 0o600);
  const other = acquireAccountLock('account_b', 'auth_logout', dir); other();
  release();
  assert.equal(existsSync(lock), false);
  const resumed = acquireAccountLock('account_a', 'auth_logout', dir); resumed();
});
test('拒绝旧版大小写目录冲突及旧版未释放的文章锁', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-alias-'));
  mkdirSync(join(dir, 'accounts'));
  mkdirSync(join(dir, 'accounts', 'Account_A'));
  assert.throws(() => getAccountDir('Account_A', dir), { code: 'INVALID_ACCOUNT' });
  assert.throws(() => getAccountDir('account_a', dir), { code: 'ACCOUNT_ALIAS_COLLISION' });
  assert.throws(() => acquireAccountLock('account_a', 'auth_bind_ego', dir), { code: 'ACCOUNT_ALIAS_COLLISION' });
  assert.equal(existsSync(join(dir, 'accounts', 'account_a', 'meta.json')), false);
  const operations = join(dir, 'accounts', 'account_b', 'operations');
  mkdirSync(operations, { recursive: true });
  writeFileSync(join(operations, 'article.lock'), 'legacy');
  assert.throws(() => acquireAccountLock('account_b', 'auth_logout', dir), { code: 'ACCOUNT_BUSY' });
});
test('另一个 CLI 进程不能绕过账号锁执行退出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-process-lock-'));
  const release = acquireAccountLock('account_a', 'article', dir);
  try {
    const script = `import { acquireAccountLock } from './src/account-lock.js'; try { const close = acquireAccountLock('account_a', 'auth_logout', process.argv[1]); close(); process.exitCode = 1; } catch (error) { process.stdout.write(error.code); }`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, dir], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'ACCOUNT_BUSY');
  } finally { release(); }
});

test('isProcessAlive 工具函数正确识别当前进程与不存在进程', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(9999999), false);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive('abc'), false);
  assert.equal(isProcessAlive(null), false);
});

test('账号锁遇到僵尸锁时提供明确诊断并支持通过 autoHeal 自愈', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-zombie-lock-'));
  const locksDir = join(dir, 'locks');
  mkdirSync(locksDir, { recursive: true });
  const lockPath = join(locksDir, 'account_z.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 9999999, operation: 'article', acquired_at: new Date().toISOString() }));

  let errorCaught;
  try {
    acquireAccountLock('account_z', 'auth_check', dir);
  } catch (err) {
    errorCaught = err;
  }
  assert.ok(errorCaught);
  assert.equal(errorCaught.code, 'ACCOUNT_BUSY');
  assert.match(errorCaught.message, /9999999/);
  assert.match(errorCaught.message, /auth unlock/);

  const release = acquireAccountLock('account_z', 'auth_check', dir, { autoHeal: true });
  assert.ok(existsSync(lockPath));
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
  release();
  assert.equal(existsSync(lockPath), false);
});

test('releaseAccountLock 支持安全释放无进程、僵尸进程与强制释放', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-release-lock-'));
  const locksDir = join(dir, 'locks');
  mkdirSync(locksDir, { recursive: true });

  const freeRes = releaseAccountLock('account_free', {}, dir);
  assert.equal(freeRes.success, true);
  assert.equal(freeRes.released, false);

  const deadLock = join(locksDir, 'account_dead.lock');
  writeFileSync(deadLock, JSON.stringify({ pid: 9999999, operation: 'article' }));
  const deadRes = releaseAccountLock('account_dead', {}, dir);
  assert.equal(deadRes.success, true);
  assert.equal(deadRes.released, true);
  assert.equal(deadRes.stale_pid, 9999999);
  assert.equal(existsSync(deadLock), false);

  const liveLock = join(locksDir, 'account_live.lock');
  writeFileSync(liveLock, JSON.stringify({ pid: process.pid, operation: 'article' }));
  assert.throws(() => releaseAccountLock('account_live', { force: false }, dir), { code: 'ACCOUNT_BUSY' });
  assert.equal(existsSync(liveLock), true);
  const liveRes = releaseAccountLock('account_live', { force: true }, dir);
  assert.equal(liveRes.success, true);
  assert.equal(liveRes.released, true);
  assert.equal(liveRes.forced, true);
  assert.equal(existsSync(liveLock), false);
});

test('两个进程并发回收同一残留锁，只有一个取得账号写权限', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-contenders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const locks = join(dir, 'locks');
  mkdirSync(locks);
  const lockPath = join(locks, 'news.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 9999999 }));
  // Widen the interval between observing the dead owner and attempting recovery.
  const worker = join(dir, 'contender.mjs');
  writeFileSync(worker, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      const value = read.call(this, path, ...args);
      if (path === ${JSON.stringify(lockPath)} && String(value).includes('9999999')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]));
      }
      return value;
    };
    syncBuiltinESMExports();
    const { acquireAccountLock } = await import(${JSON.stringify(new URL('../src/account-lock.js', import.meta.url).href)});
    process.send('ready');
    process.once('message', () => {
      try {
        const release = acquireAccountLock('news', 'article', ${JSON.stringify(dir)}, { autoHeal: true });
        process.once('message', () => { release(); process.disconnect(); });
        process.send('acquired');
      } catch (e) { process.send(e.code); process.disconnect(); }
    });
  `);
  const children = [fork(worker, ['150']), fork(worker, ['400'])];
  const exits = children.map(child => once(child, 'exit'));
  t.after(async () => { for (const child of children) if (child.exitCode === null) child.kill(); await Promise.all(exits); });
  await Promise.all(children.map(child => once(child, 'message')));
  const responses = children.map(child => once(child, 'message'));
  children.forEach(child => child.send('acquire'));
  const results = (await Promise.all(responses)).map(([status]) => status);
  assert.deepEqual([...results].sort(), ['ACCOUNT_BUSY', 'acquired']);
  const owner = children[results.indexOf('acquired')];
  assert.equal(JSON.parse(readFileSync(lockPath)).pid, owner.pid);
  owner.send('release');
  await Promise.all(exits);
  assert.equal(existsSync(lockPath), false);
});

test('强制更替后旧句柄关闭保留新账号锁与文章锁', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-replaced-'));
  try {
    const ops = join(dir, 'accounts', 'news', 'operations');
    const old = acquireAccountLock('news', 'article', dir);
    const oldArticle = openOperationAt(ops, 'a'.repeat(64));
    releaseAccountLock('news', { force: true }, dir);
    const current = acquireAccountLock('news', 'article', dir);
    const currentArticle = openOperationAt(ops, 'b'.repeat(64));
    oldArticle.close(); old();
    assert.ok(existsSync(join(dir, 'locks', 'news.lock')));
    assert.ok(existsSync(join(ops, 'article.lock')));
    currentArticle.close(); current();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
