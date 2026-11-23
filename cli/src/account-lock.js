import { join } from 'node:path';
import { openSync, closeSync, writeFileSync, readFileSync, fsyncSync, lstatSync, fstatSync, unlinkSync, existsSync } from 'node:fs';
import { BASE_DIR, getAccountDir, ensurePrivateDir, assertLocalPath } from './account-store.js';
import { fail } from './errors.js';

export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || isNaN(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export function readLockInfo(path) {
  try {
    const raw = readFileSync(path, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function releaseAccountLock(account, options = {}, baseDir = BASE_DIR) {
  ensurePrivateDir(baseDir);
  const dir = ensurePrivateDir(join(baseDir, 'locks'));
  const path = join(dir, `${account}.lock`);
  if (!existsSync(path)) {
    return { success: true, released: false, account, message: `账号 ${account} 当前未被锁定` };
  }
  const info = readLockInfo(path);
  const pid = info?.pid;
  const alive = isProcessAlive(pid);
  if (alive && !options.force) {
    fail('ACCOUNT_BUSY', `锁持有者进程仍在运行（PID: ${pid}，操作: ${info?.operation || '未知'}，获取时间: ${info?.acquired_at || '未知'}），无法解锁；如确定该进程已挂起请指定 --force 强制解锁`);
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return {
    success: true,
    released: true,
    account,
    forced: Boolean(alive && options.force),
    stale_pid: pid || null,
    operation: info?.operation || null,
    acquired_at: info?.acquired_at || null,
    message: alive ? `已强制清除活跃进程 (PID: ${pid}) 的锁文件` : `已成功清理残留僵尸锁 (原 PID: ${pid || '未知'})`,
  };
}

export function acquireAccountLock(account, operation, baseDir = BASE_DIR, options = {}) {
  const accountDir = getAccountDir(account, baseDir);
  assertLocalPath(join(accountDir, 'operations'));
  const legacy = join(accountDir, 'operations', 'article.lock');
  assertLocalPath(legacy);
  if (existsSync(legacy)) fail('ACCOUNT_BUSY', '旧版文章操作锁仍存在，请人工核查进程和平台记录；不会自动接管');
  ensurePrivateDir(baseDir);
  const dir = ensurePrivateDir(join(baseDir, 'locks'));
  const path = join(dir, `${account}.lock`);
  const autoHeal = options.autoHeal ?? (process.env.TOUTIAO_AUTO_HEAL_LOCKS === '1');

  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      const info = readLockInfo(path);
      const pid = info?.pid;
      const alive = isProcessAlive(pid);

      if (!alive && pid && autoHeal) {
        try {
          unlinkSync(path);
          fd = openSync(path, 'wx', 0o600);
        } catch {
          // If retry fails, continue to report error below.
        }
      }

      if (!fd) {
        if (alive) {
          fail('ACCOUNT_BUSY', `账号已有正在运行的 ${info?.operation || '操作'}（PID: ${pid}，获取时间: ${info?.acquired_at || '未知'}）；请等待其完成`);
        }
        if (pid) {
          fail('ACCOUNT_BUSY', `账号检测到残留锁（原进程 PID ${pid} 已不存在，获取时间: ${info?.acquired_at || '未知'}）；根据安全规则未自动回收，请运行 "auth unlock --account ${account}" 安全释放`);
        }
        fail('ACCOUNT_BUSY', `账号已有登录、检查、退出或文章操作，或有残留锁；请人工核查或运行 "auth unlock --account ${account} --force" 释放`);
      }
    } else {
      throw error;
    }
  }
  const owner = fstatSync(fd);
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    try {
      const current = lstatSync(path);
      if (current.ino === owner.ino && current.dev === owner.dev) unlinkSync(path);
    } finally { closeSync(fd); }
  };
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, operation, acquired_at: new Date().toISOString() }));
    fsyncSync(fd);
  } catch (error) { release(); throw error; }
  return release;
}

export async function withAccountLock(account, operation, run, baseDir = BASE_DIR, options = {}) {
  const release = acquireAccountLock(account, operation, baseDir, options);
  try { return await run(); } finally { release(); }
}
