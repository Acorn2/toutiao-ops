import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { runEgo } from '../src/ego-runtime.js';

for (const graceful of [true, false]) {
  test(`Ego 超时等待子进程退出：${graceful ? '延后响应 TERM' : '忽略 TERM 后强制结束'}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'toutiao-watchdog-'));
    const pidFile = join(dir, 'pid');
    const termFile = join(dir, 'term');
    const previous = process.env.PATH;
    let childExited = false;
    t.after(() => {
      process.env.PATH = previous;
      if (!childExited) {
        try { process.kill(Number(readFileSync(pidFile)), 'SIGKILL'); } catch (error) {
          if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(join(dir, 'ego-browser'), `#!/usr/bin/env node
      const fs = require('node:fs');
      process.on('SIGTERM', () => {
        fs.writeFileSync(${JSON.stringify(termFile)}, 'received');
        ${graceful ? 'setTimeout(() => process.exit(0), 150);' : ''}
      });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `, { mode: 0o700 });
    process.env.PATH = dir + delimiter + previous;
    // Trigger the actual watchdog only after the fixture installed its signal handler.
    let expire;
    const schedule = globalThis.setTimeout;
    const clock = t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
      const timer = schedule(callback, ms);
      expire = () => { clearTimeout(timer); callback(); };
      return timer;
    });
    const completed = assert.rejects(runEgo('saveDraft', {}, { timeoutMs: 60_000 }), { code: 'EGO_RUNTIME_TIMEOUT' });
    clock.mock.restore();
    const deadline = Date.now() + 15_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await pause(10);
    assert.ok(existsSync(pidFile), 'fixture process must be ready before expiring the watchdog');
    expire();
    await completed;
    assert.throws(() => process.kill(Number(readFileSync(pidFile)), 0), { code: 'ESRCH' });
    childExited = true;
    assert.equal(readFileSync(termFile, 'utf8'), 'received');
  });
}
