import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { BASE_DIR, assertLocalPath } from './account-store.js';
import { withAccountLock } from './account-lock.js';
import { OperationError } from './errors.js';

export function withEgoLock(run, baseDir = BASE_DIR) {
  // Native paste uses the macOS clipboard, including across distinct browser profiles.
  assertLocalPath(baseDir);
  return withAccountLock('clipboard', 'ego_browser', run, join(baseDir, 'ego'));
}

const WRITE_METHODS = new Set(['saveDraft', 'publishVerifiedDraft']);
const DEFAULT_WRITE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_READ_TIMEOUT_MS = 3 * 60 * 1000;

export function runEgo(method, payload, options = {}) {
  const moduleUrl = new URL('./ego-worker.js', import.meta.url).href;
  const marker = `toutiao-result-${randomUUID()}:`;
  const script = `
    const worker = await import(${JSON.stringify(moduleUrl)});
    const result = await worker[${JSON.stringify(method)}]({ taskSpace, profiles }, ${JSON.stringify(payload)});
    console.log(${JSON.stringify(marker)} + JSON.stringify(result));
  `;
  const envTimeout = Number(process.env.TOUTIAO_EGO_TIMEOUT_MS);
  const timeoutMs = options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0
    ? envTimeout
    : (WRITE_METHODS.has(method) ? DEFAULT_WRITE_TIMEOUT_MS : DEFAULT_READ_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    // Desktop-launched services may not inherit the user's interactive PATH.
    const path = [process.env.PATH || '/usr/bin:/bin', join(homedir(), '.local', 'bin')].join(delimiter);
    const child = spawn('ego-browser', ['nodejs'], { env: { ...process.env, PATH: path }, stdio: ['pipe', 'pipe', 'pipe'] });
    const bufferLimit = ['listPublications', 'readWorkspace'].includes(method) ? 2 * 1024 * 1024 : 128 * 1024;
    let output = '';
    let diagnostics = '';
    let timedOut = false;
    let childError;
    let killTimer;
    const watchdog = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
      killTimer.unref();
    }, timeoutMs) : null;
    watchdog?.unref();
    child.stdin.on('error', () => {}); // Missing executable or early SDK termination is reported below.
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-bufferLimit); });
    // Ego Lite can write embedded Node console output to stderr.
    child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-bufferLimit); });
    child.on('error', error => { childError = error; });
    child.once('close', code => {
      clearTimeout(watchdog);
      clearTimeout(killTimer);
      if (timedOut) {
        reject(new OperationError('EGO_RUNTIME_TIMEOUT', `ego-browser 执行 ${method} 超时，子进程已退出，请核查任务状态`));
        return;
      }
      if (childError) {
        reject(new OperationError(childError.code === 'ENOENT' ? 'EGO_NOT_INSTALLED' : 'EGO_RUNTIME_FAILED',
          childError.code === 'ENOENT' ? '找不到 ego-browser，请先安装并打开 Ego Lite' : '无法运行 ego-browser 本地运行时'));
        return;
      }
      const line = [...output.split('\n'), ...diagnostics.split('\n')].find(text => text.startsWith(marker));
      if (code === 0 && line) {
        try { resolve(JSON.parse(line.slice(marker.length))); return; } catch { /* Report invalid transport below. */ }
      }
      reject(new OperationError('EGO_RUNTIME_FAILED', 'ego-browser 未返回可核对的结果，请检查 Ego Lite 会话'));
    });
    child.stdin.end(script);
  });
}
