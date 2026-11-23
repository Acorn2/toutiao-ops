import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmEgoPublication, parsePublicationResponse, publicationTime } from '../src/ego-publication.js';
import { parseJson } from '../src/ego-draft-save.js';
import { executeVerifiedPublication } from '../src/publication-workflow.js';

const id = '7600000000000000001';
const publicId = '7600000000000000003';
const title = '可发表的测试稿';
const request = { save: '1', pgc_id: id, title };
const opts = { account: 'account_b', expectName: '办事有谱' };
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
