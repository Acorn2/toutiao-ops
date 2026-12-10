import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmEgoPublication, parsePublicationResponse, publicationTime } from '../src/ego-publication.js';
import { parseJson } from '../src/ego-draft-save.js';
import { executeVerifiedPublication } from '../src/publication-workflow.js';
import { publicationBatchAction, publicationReceipts } from '../src/publication-action.js';

const id = '7600000000000000001';
const publicId = '7600000000000000003';
const title = '可发表的测试稿';
const request = { save: '1', pgc_id: id, title };
const opts = { account: 'account_b', expectName: '测试编辑部' };
const job = { id: 'fixture', title, signature: 'fixture', binding: 'fixture', result: { article_id: id } };

test('发表回执匹配正式请求、草稿及标题，保留大整数编号', () => {
  const body = parseJson(`{"code":0,"data":{"groupId":${publicId}}}`);
  assert.deepEqual(parsePublicationResponse(request, body, id, title), { code: 0, ids: [id, publicId] });
  assert.equal(parsePublicationResponse({ ...request, save: '0' }, body, id, title), null);
  assert.equal(parsePublicationResponse({ ...request, title: '其他稿件' }, body, id, title), null);
  assert.equal(parsePublicationResponse({ ...request, is_app_preview: 1 }, body, id, title), null);
});

test('后台发布时间换算跨年，排除与本次操作无关的时间', () => {
  const now = Date.parse('2027-01-01T00:06:00+08:00');
  assert.equal(publicationTime('12-31 23:59', '2026-12-31T23:59:15+08:00', now), '2026-12-31T23:59:00+08:00');
  assert.equal(publicationTime('01-01 00:05', '2026-12-31T23:59:15+08:00', now), '2027-01-01T00:05:00+08:00');
  assert.equal(publicationTime('12-30 23:59', '2026-12-31T23:59:15+08:00', now), null);
});

test('只点击预览和确认，提交意图在第二次点击前保存', async () => {
  const actions = [];
  const url = 'https://mp.toutiao.com/mp/agw/article/publish';
  let drained = false;
  const page = {
    evaluate: async fn => fn.name === 'footerButton' || { challenge: false, login: false },
    waitForFunction: async (_fn, proof) => assert.equal(proof.label, '确认发布'),
    url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=' + id,
    click: async selector => actions.push(selector.split('"')[1]),
    cdp: async method => method === 'Network.getResponseBody' ? { body: '{"code":0}' } : {},
    events: async () => {
      if (!drained) { drained = true; return []; }
      return [
        { method: 'Network.requestWillBeSent', params: { requestId: 'A',
          request: { method: 'POST', url, postData: JSON.stringify(request) } } },
        { method: 'Network.loadingFinished', params: { requestId: 'A' } }
      ];
    }
  };
  const result = await confirmEgoPublication(page, { id, title, beforeClick: () => actions.push('recorded') });
  assert.deepEqual(actions, ['预览并发布', 'recorded', '确认发布']);
  assert.deepEqual(result.ids, [id]);
});

test('AI 稿件先选中并复核作品声明，缺少声明时停在预览', async () => {
  const actions = [];
  let checked = false;
  const mockPage = declaration => ({
    evaluate: async fn => {
      if (fn.name === 'footerButton') return true;
      if (fn.name === 'aiDeclarationState') return declaration ? { label: '引用AI', kind: 'label', checked } : null;
      return { challenge: false, login: false };
    },
    waitForFunction: async () => {},
    url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=' + id,
    click: async selector => {
      const label = selector.split('"')[1];
      actions.push(label);
      if (label === '引用AI') checked = true;
    },
    cdp: async () => { throw new Error('fixture stops before final click'); }
  });
  await assert.rejects(confirmEgoPublication(mockPage(true), { id, title, aiAssisted: true,
    beforeClick: () => assert.fail('no final click in this fixture') }), /fixture stops/);
  assert.deepEqual(actions, ['引用AI', '预览并发布']);
  actions.length = 0;
  await assert.rejects(confirmEgoPublication(mockPage(false), { id, title, aiAssisted: true,
    beforeClick: () => assert.fail('missing declaration must prevent submission') }), { code: 'AI_DECLARATION_UNVERIFIED' });
  assert.deepEqual(actions, ['预览并发布']);
});

test('已经受理或确认超时的任务只回查，身份相符且编号精确才认定已发表', async () => {
  let stored;
  let sent = 0;
  let articles = [];
  const store = { read: () => stored, write: value => { stored = value; } };
  const run = (action = 'submit') => executeVerifiedPublication({ action, opts, job, store,
    lookup: async () => articles,
    send: async before => { sent++; before(); return { code: 0, ids: [publicId] }; }
  });
  assert.equal((await run()).status, 'submitted');
  articles = [{ url: 'https://www.toutiao.com/item/' + id + '/', title: '另一稿', date: '01-01 00:01' }];
  assert.equal((await run()).status, 'submitted');
  const current = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'short',
    timeZone: 'Asia/Shanghai' }).format(new Date());
  assert.match(current, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  articles.push({ url: 'https://www.toutiao.com/item/' + publicId + '/', title, date: current });
  assert.equal((await run('reconcile')).status, 'published');
  assert.equal(sent, 1);
});

test('提交派发后丢失回执，重复调用不会再次点击', async () => {
  let entry;
  let sends = 0;
  const store = { read: () => entry, write: row => { entry = row; } };
  const run = () => executeVerifiedPublication({ action: 'submit', opts, job, store, lookup: async () => [],
    send: async before => { sends++; before(); throw Error('connection lost'); } });
  assert.equal((await run()).status, 'unverified');
  assert.equal((await run()).status, 'unverified');
  assert.equal(sends, 1);
});

test('回查时未在已发布列表，但存在审核中或未通过记录时返回精准状态', async () => {
  let stored = { action: 'publication', state: 'accepted', binding: job.binding,
    signature: job.signature, expected_name: opts.expectName, draft_id: id,
    candidate_ids: [id, publicId], submitted_at: new Date().toISOString() };
  const store = { read: () => stored, write: value => { stored = value; } };

  // 1. 模拟在审核中
  const reviewingLookup = async status => {
    if (status === 'reviewing') return { total: 1, items: [{ id: publicId, title, status: 'reviewing' }] };
    return { total: 0, items: [] };
  };
  const reviewingRes = await executeVerifiedPublication({
    action: 'reconcile', opts, job, store,
    lookup: async () => [],
    lookupStatus: reviewingLookup,
    send: async () => assert.fail('reconcile should not send')
  });
  assert.equal(reviewingRes.status, 'reviewing');
  assert.equal(reviewingRes.success, true);
  assert.match(reviewingRes.message, /平台审核中/);

  // 2. 模拟被驳回
  const rejectedLookup = async status => {
    if (status === 'rejected') return { total: 1, items: [{ id: publicId, title, status: 'rejected' }] };
    return { total: 0, items: [] };
  };
  const rejectedRes = await executeVerifiedPublication({
    action: 'reconcile', opts, job, store,
    lookup: async () => [],
    lookupStatus: rejectedLookup,
    send: async () => assert.fail('reconcile should not send')
  });
  assert.equal(rejectedRes.status, 'failed');
  assert.equal(rejectedRes.success, false);
  assert.equal(rejectedRes.error_code, 'PUBLICATION_REJECTED');
  assert.match(rejectedRes.message, /平台审核未通过/);
  assert.equal(stored.state, 'rejected');
});

test('正式发布遇到 7050 记为瞬态未确认，默认只读核查，显式 --retry-transient 可安全重试', async () => {
  let stored;
  let sends = 0;
  const store = { read: () => stored, write: value => { stored = structuredClone(value); } };
  const run = (extraOpts = {}) => executeVerifiedPublication({
    action: 'submit',
    opts: { ...opts, ...extraOpts },
    job,
    store,
    lookup: async () => [],
    lookupStatus: async () => ({ total: 0, items: [] }),
    send: async before => {
      sends++;
      before();
      return sends === 1 ? { code: 7050 } : { code: 0, ids: [publicId] };
    },
  });

  const first = await run();
  assert.equal(first.status, 'unverified');
  assert.equal(first.error_code, 'PUBLICATION_7050_UNCONFIRMED');
  assert.equal(stored.state, 'transient_7050');
  assert.equal(sends, 1);

  // 未传 retryTransient 时保持保守只读，不重复点击
  const second = await run();
  assert.equal(second.status, 'unverified');
  assert.equal(second.error_code, 'PUBLICATION_7050_UNCONFIRMED');
  assert.equal(sends, 1);

  // 显式传 retryTransient 后，在已查平台确认未受理的前提下安全重投
  const retried = await run({ retryTransient: true });
  assert.equal(retried.status, 'submitted');
  assert.equal(retried.success, true);
  assert.equal(sends, 2);
  assert.equal(stored.attempts, 2);
});

test('批量按序正式发表严格串行单窗执行，支持冷却、异常隔离与风控熔断', async () => {
  const jobs = [
    { id: '11111111-1111-4111-8111-111111111111', title: '草稿一', result: { article_id: '7601' } },
    { id: '22222222-2222-4222-8222-222222222222', title: '草稿二', result: { article_id: '7602' } },
    { id: '33333333-3333-4333-8333-333333333333', title: '草稿三', result: { article_id: '7603' } },
  ];
  const fakeQueue = { verifiedTasks: () => jobs };
  const sleeps = [];
  const called = [];
  let replies = [
    { success: true, status: 'published', verified: true, article_id: '7601', url: 'https://www.toutiao.com/item/7601/' },
    { success: false, status: 'unverified', error_code: 'PUBLICATION_7050_UNCONFIRMED', message: '7050' },
    { success: true, status: 'submitted', verified: false },
  ];
  const batch = await publicationBatchAction(
    { account: 'account_b', expectName: '测试编辑部', fromVerified: true, continueOnError: true, delayMs: 200 },
    {
      queue: fakeQueue,
      sleep: async ms => sleeps.push(ms),
      browser: async (_method, payload) => {
        called.push(payload.job.id);
        assert.equal(payload.opts.closeOnFailure, true);
        return replies.shift();
      },
    },
  );
  assert.deepEqual(called, jobs.map(j => j.id));
  assert.deepEqual(sleeps, [200, 200]);
  assert.equal(batch.summary.published, 1);
  assert.equal(batch.summary.submitted, 1);
  assert.equal(batch.summary.unverified, 1);
  assert.equal(batch.summary.skipped, 0);

  // 遇到风控验证立即熔断停止后续篇目
  const called2 = [];
  replies = [
    { success: false, status: 'failed', error_code: 'MANUAL_VERIFICATION_REQUIRED', message: '滑块验证' },
    { success: true, status: 'published', verified: true },
  ];
  const stopped = await publicationBatchAction(
    { account: 'account_b', expectName: '测试编辑部', fromVerified: true, continueOnError: true },
    {
      queue: fakeQueue,
      sleep: async () => {},
      browser: async (_method, payload) => {
        called2.push(payload.job.id);
        return replies.shift();
      },
    },
  );
  assert.equal(called2.length, 1);
  assert.equal(stopped.summary.skipped, 2);
  assert.equal(stopped.summary.stopped_reason, 'FATAL_MANUAL_VERIFICATION_REQUIRED');
});

test('本机回执只返回与已核对草稿匹配的正式发布记录', () => {
  const receipt = { status: 'published', verified: true, success: true, account: opts.account, task_id: job.id,
    article_id: publicId, url: 'https://www.toutiao.com/article/' + publicId + '/', published_at: '2026-11-27T12:00:00+08:00' };
  const operation = { action: 'publication', state: 'published', binding: job.binding, signature: job.signature, draft_id: id, result: receipt };
  const queue = { verifiedTasks(account) { assert.equal(account, opts.account); return [job]; } };
  const read = entry => () => entry;
  assert.deepEqual(publicationReceipts(opts, { queue, read: read(operation) }).receipts, [receipt]);
  for (const entry of [null, { ...operation, state: 'accepted' }, { ...operation, signature: 'other' },
    { ...operation, result: { ...receipt, task_id: 'other' } }]) {
    assert.deepEqual(publicationReceipts(opts, { queue, read: read(entry) }).receipts, []);
  }
});

test('7050 重试必须核全审核与驳回列表，查询失败或不完整时零次提交', async () => {
  const initial = { action: 'publication', state: 'transient_7050', binding: job.binding,
    signature: job.signature, expected_name: opts.expectName, draft_id: id, submitted_at: new Date().toISOString() };
  const empty = { total: 0, items: [] };
  const unavailable = async () => { throw Error('fixture: unavailable'); };
  for (const lookupStatus of [undefined, unavailable, async status => status === 'reviewing' ? empty : unavailable(),
    async () => ({ total: 21, items: [] }), async () => ({ items: [] })]) {
    let calls = 0;
    const res = await executeVerifiedPublication({ action: 'submit', opts: { ...opts, retryTransient: true }, job,
      store: { read: () => initial, write: () => {} }, lookup: async () => [], lookupStatus,
      send: async before => { calls++; before(); return { code: 0, ids: [id] }; } });
    assert.equal(calls, 0);
    assert.equal(res.status, 'unverified');
  }
});

test('7050 在后续页发现审核中稿件后记住受理状态，再次重试仅回查', async () => {
  let stored = { action: 'publication', state: 'transient_7050', binding: job.binding,
    signature: job.signature, expected_name: opts.expectName, draft_id: id, submitted_at: new Date().toISOString() };
  const items = Array.from({ length: 20 }, (_, i) => ({ id: String(100 + i), title: '其他稿件' }));
  items.push({ id, title });
  let sends = 0;
  const run = lookupStatus => executeVerifiedPublication({ action: 'submit', opts: { ...opts, retryTransient: true }, job,
    store: { read: () => stored, write: record => { stored = record; } }, lookup: async () => [], lookupStatus,
    send: async before => { sends++; before(); return { code: 0, ids: [id] }; } });
  assert.equal((await run(async () => ({ total: 21, items }))).status, 'reviewing');
  assert.equal((await run(async () => ({ total: 0, items: [] }))).status, 'submitted');
  assert.equal(sends, 0);
});

test('按已核对草稿批量发表，只有省略篇数才使用默认的五篇', async () => {
  const jobs = Array.from({ length: 7 }, (_, index) => ({ ...job, id: String(index) }));
  for (const [extra, expected] of [[{}, 5], [{ limit: '2' }, 2]]) {
    let sends = 0;
    const batch = await publicationBatchAction({ ...opts, fromVerified: true, ...extra }, {
      queue: { verifiedTasks: (_account, { limit }) => jobs.slice(0, limit) },
      browser: async () => { sends++; return { success: true, status: 'submitted' }; },
    });
    assert.equal(batch.status, 'completed');
    assert.equal(sends, expected);
  }
});
