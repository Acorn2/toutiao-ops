import { setTimeout as pause } from 'node:timers/promises';
import { checkChallenge } from './ego-draft-page.js';
import { fail } from './errors.js';

export async function observeReportJson(page, { action, match, timeout, message }) {
  await page.events();
  await action();
  await checkChallenge(page);
  const started = new Map();
  const successful = new Set();
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const { method, params } of await page.events()) {
      if (method === 'Network.requestWillBeSent' && params.request.method === 'GET') {
        const query = match(params.request.url);
        if (query) started.set(params.requestId, query);
      }
      if (method === 'Network.responseReceived' && started.has(params.requestId) &&
        params.response.status >= 200 && params.response.status < 300 &&
        JSON.stringify(match(params.response.url)) === JSON.stringify(started.get(params.requestId))) {
        successful.add(params.requestId);
      }
      if (method !== 'Network.loadingFinished' || !successful.has(params.requestId)) continue;
      try {
        const raw = await page.cdp('Network.getResponseBody', { requestId: params.requestId });
        const body = JSON.parse(raw.base64Encoded ? Buffer.from(raw.body, 'base64').toString('utf8') : raw.body);
        return { query: started.get(params.requestId), body };
      } catch { fail('REPORT_UNVERIFIED', '头条数据响应格式无法核对'); }
    }
    await checkChallenge(page);
    await pause(100);
  }
  fail('REPORT_UNVERIFIED', message);
}
