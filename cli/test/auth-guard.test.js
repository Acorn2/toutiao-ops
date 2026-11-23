import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { checkChallenge, inspectIdentityLink, IDENTITY_LINK } from '../src/auth-guard.js';

test('Ego 只从唯一可信的头条主页链接读取数字身份', () => {
  function inspect(...urls) {
    const document = { querySelectorAll(selector) {
      assert.equal(selector, IDENTITY_LINK);
      return urls.map(href => ({ href, closest: () => null, textContent: ' 测试号 ' }));
    } };
    return runInNewContext('(' + inspectIdentityLink.toString() + ')(selector)', { URL, document, selector: IDENTITY_LINK });
  }
  const url = 'https://www.toutiao.com/c/user/123/';
  assert.equal(inspect(url).userId, '123');
  for (const inputs of [[], [url, url], [url.replace('https:', 'http:')], [url.replace('www.toutiao.com', 'example.com')], [url + 'profile']]) {
    assert.equal(inspect(...inputs), null);
  }
});

test('checkChallenge 识别无验证、登录过期、超时退出以及等待中恢复', async () => {
  const normalPage = { evaluate: async () => ({ challenge: false, login: false }) };
  assert.deepEqual(await checkChallenge(normalPage), { challenge: false, login: false });

  const loginPage = { evaluate: async () => ({ challenge: false, login: true }) };
  await assert.rejects(checkChallenge(loginPage), { code: 'AUTH_REQUIRED' });

  const challengePage = { evaluate: async () => ({ challenge: true, login: false }) };
  await assert.rejects(checkChallenge(challengePage, { timeoutMs: 0 }), { code: 'MANUAL_VERIFICATION_REQUIRED' });

  let poll = 0;
  const solvingPage = {
    evaluate: async () => {
      poll++;
      return { challenge: poll < 2, login: false };
    },
  };
  const solved = await checkChallenge(solvingPage, { timeoutMs: 2500 });
  assert.equal(solved.challenge, false);
  assert.ok(poll >= 2);
});
