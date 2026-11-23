import { execFile } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fail } from './errors.js';

export const MP_HOME = 'https://mp.toutiao.com/profile_v4/index';
export const IDENTITY_LINK = '.information a[href*="user/"]';

export function notifyUser(title, message) {
  if (process.env.NODE_ENV === 'test') return;
  try {
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', `display notification "${message.replace(/"/g, '\\"')}" with title "${title.replace(/"/g, '\\"')}"`], () => {});
    }
  } catch { /* proceed if notification fails */ }
}

export async function inspectChallenge(page) {
  return page.evaluate(() => {
    const visible = element => element?.getBoundingClientRect().height > 0;
    const challenge = [...document.querySelectorAll('iframe[src*="captcha"], [class*="captcha"], [role="dialog"]')]
      .some(element => visible(element) && (element.matches('iframe[src*="captcha"], [class*="captcha"]') || /安全验证|完成验证/.test(element.innerText)));
    return { challenge, login: /\/auth\/|login/.test(location.pathname) };
  });
}

export async function checkChallenge(page, opts = {}) {
  const isTestEnv = process.env.NODE_ENV === 'test'
    || process.env.npm_lifecycle_event === 'test'
    || process.execArgv.includes('--test');
  const defaultTimeout = isTestEnv ? 0 : 60_000;
  const timeoutMs = opts.timeoutMs ?? (process.env.CHALLENGE_TIMEOUT_MS ? Number(process.env.CHALLENGE_TIMEOUT_MS) : defaultTimeout);
  let state = await inspectChallenge(page);
  if (state.login) fail('AUTH_REQUIRED', '请在该 Ego Profile 登录指定的头条号');
  if (state.challenge && timeoutMs > 0) {
    notifyUser('今日头条安全验证', '头条要求人工完成安全验证，请在浏览器中完成验证');
    process.stderr.write('\n[安全验证] 头条要求人工完成安全验证，请在打开的 Ego 浏览器中完成滑块验证（等待中...）\n');
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      await pause(1000);
      state = await inspectChallenge(page);
      if (state.login) fail('AUTH_REQUIRED', '请在该 Ego Profile 登录指定的头条号');
      if (!state.challenge) {
        process.stderr.write('[安全验证] 安全验证已通过，继续执行任务\n');
        return state;
      }
    }
  }
  if (state.challenge) fail('MANUAL_VERIFICATION_REQUIRED', '头条要求人工完成安全验证');
  return state;
}

export function inspectIdentityLink(selector) {
  const links = document.querySelectorAll(selector);
  if (links.length !== 1) return null;
  const link = links[0];
  try {
    const url = new URL(link.href);
    const userId = url.pathname.match(/^\/(?:c\/)?user\/(\d+)\/?$/)?.[1];
    if (!userId || url.username || url.password || !['https://www.toutiao.com', 'https://toutiao.com'].includes(url.origin)) return null;
    const name = link.closest('.information')?.querySelector('.auth-avator-name')?.textContent || link.textContent;
    return { userId, username: name.trim().slice(0, 80) };
  } catch { return null; }
}

export function verifyIdentity(identity, meta) {
  if (!meta?.userId) fail('ACCOUNT_UNBOUND', '别名尚未绑定稳定身份，请先执行 auth bind-ego');
  if (!identity?.userId || identity.userId !== meta.userId) fail('ACCOUNT_MISMATCH', '当前账号与别名绑定不一致，停止写操作');
}
