import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, writeFileSync, readFileSync, fsyncSync, lstatSync, fstatSync, unlinkSync, existsSync, readdirSync } from 'node:fs';
import { BASE_DIR, getAccountDir, ensurePrivateDir, assertLocalPath } from './account-store.js';
import { fail } from './errors.js';

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export function readLockInfo(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null;
    throw error;
  }
}

// Serialize short filesystem transitions, never browser work. Each contender announces
// itself before checking peers. A live peer makes us withdraw and retry. Each marker has
// a unique name, so cleaning up a dead contender can never remove a successor's marker.
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
function withLockTransition(path, run) {
  const dir = dirname(path);
  const prefix = '.' + basename(path) + '.guard.';
  const marker = prefix + process.pid + '.' + randomUUID();
  const ownPath = join(dir, marker);
  const deadline = performance.now() + 2000;
  do {
    writeFileSync(ownPath, '', { flag: 'wx', mode: 0o600 });
    try {
      let busy = false;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix) || name === marker) continue;
        const pid = Number(name.slice(prefix.length).split('.')[0]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || isProcessAlive(pid)) { busy = true; break; }
        try { unlinkSync(join(dir, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      if (!busy) return run();
    } finally { unlinkSync(ownPath); }
    Atomics.wait(waitBuffer, 0, 0, 5 + Math.random() * 10);
  } while (performance.now() < deadline);
  fail('ACCOUNT_BUSY', '锁文件正在变更，请稍后重试');
}

function ownedLock(path, operation) {
  const fd = openSync(path, 'wx', 0o600);
  const owner = fstatSync(fd);
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, operation, acquired_at: new Date().toISOString() }));
    fsyncSync(fd);
  } catch (error) {
    try { unlinkSync(path); } finally { closeSync(fd); }
    throw error;
  }
  let closed = false;
  return () => {
    if (closed) return;
    withLockTransition(path, () => {
      try {
        const current = lstatSync(path, { throwIfNoEntry: false });
        if (current?.ino === owner.ino && current.dev === owner.dev) unlinkSync(path);
      } finally { closed = true; closeSync(fd); }
    });
  };
}

export function acquireArticleLock(path) {
  return withLockTransition(path, () => {
    if (existsSync(assertLocalPath(path))) fail('ACCOUNT_BUSY', '账号已有文章操作或残留锁，请核查进程和后台结果');
    return ownedLock(path, 'article');
  });
}

function accountLocks(account, baseDir) {
  const accountDir = getAccountDir(account, baseDir);
  const operations = assertLocalPath(join(accountDir, 'operations'));
  ensurePrivateDir(baseDir);
  const dir = ensurePrivateDir(join(baseDir, 'locks'));
  return { main: join(dir, account + '.lock'), article: join(operations, 'article.lock') };
}

function inspectLock(path) {
  if (!existsSync(assertLocalPath(path))) return null;
  const info = readLockInfo(path);
  const pid = info?.pid;
  const known = Number.isSafeInteger(pid) && pid > 0;
  return { path, info, pid, known, alive: known && isProcessAlive(pid) };
}

function requireRecoverable(lock, autoHeal, account) {
  if (lock.alive) fail('ACCOUNT_BUSY', `账号已有正在运行的 ${lock.info.operation || '操作'}（PID: ${lock.pid}）`);
  if (lock.known && autoHeal) return;
  fail('ACCOUNT_BUSY', `账号存在残留锁（原 PID: ${lock.pid || '未知'}），请核查后运行 auth unlock --account ${account}`);
}

export function acquireAccountLock(account, operation, baseDir = BASE_DIR, options = {}) {
  const { main, article } = accountLocks(account, baseDir);
  const autoHeal = options.autoHeal ?? (process.env.TOUTIAO_AUTO_HEAL_LOCKS === '1');
  function acquire() {
    const locks = [inspectLock(main), inspectLock(article)].filter(Boolean);
    for (const lock of locks) requireRecoverable(lock, autoHeal, account);
    for (const lock of locks) unlinkSync(lock.path);
    return ownedLock(main, operation);
  }
  return withLockTransition(main, () => existsSync(dirname(article)) ? withLockTransition(article, acquire) : acquire());
}

export function releaseAccountLock(account, options = {}, baseDir = BASE_DIR) {
  const { main, article } = accountLocks(account, baseDir);
  function release() {
    const locks = [['account', inspectLock(main)], ['article', inspectLock(article)]].filter(([, lock]) => lock);
    const live = locks.find(([, lock]) => lock.alive)?.[1];
    if (live && !options.force) {
      fail('ACCOUNT_BUSY', `锁持有者仍在运行（PID: ${live.pid}），请等待该进程退出`);
    }
    for (const [, lock] of locks) unlinkSync(lock.path);
    const first = live || locks[0]?.[1];
    return { success: true, released: !!first, released_locks: locks.map(([name]) => name), account,
      forced: !!live, stale_pid: first?.pid ?? null, operation: first?.info?.operation ?? null,
      acquired_at: first?.info?.acquired_at ?? null,
      message: first ? `已释放账号 ${account} 的锁（原 PID: ${first.pid || '未知'}）` : `账号 ${account} 当前未被锁定` };
  }
  return withLockTransition(main, () => existsSync(dirname(article)) ? withLockTransition(article, release) : release());
}

export async function withAccountLock(account, operation, run, baseDir = BASE_DIR, options = {}) {
  const release = acquireAccountLock(account, operation, baseDir, options);
  try { return await run(); } finally { release(); }
}
