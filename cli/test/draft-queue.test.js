import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDraftQueue } from '../src/draft-queue.js';
import { writePrivateJson } from '../src/account-store.js';

function fixture(publish) {
  const baseDir = mkdtempSync(join(tmpdir(), 'toutiao-draft-queue-'));
  const bind = (alias, userId, egoProfileId) => writePrivateJson(join(baseDir, 'accounts', alias, 'meta.json'), { userId, egoProfileId });
  bind('account_a', '100', 'ego-a');
  bind('account_b', '200', 'ego-b');
  const makeFile = (name, body) => {
    const file = join(baseDir, `${name}.md`);
    writeFileSync(file, body);
    return file;
  };
  const options = { baseDir, publish };
  return { options, bind, queue: createDraftQueue(options), makeFile };
}

const verified = account => ({ success: true, action: 'draft_save', account, status: 'draft_saved', verified: true,
  article_id: '9001', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=9001&ignored=irrelevant' });

test('打开总览前刷新同一文件，刷新失败时不打开浏览器', async () => {
  const f = fixture();
  const { overview_file: file } = f.queue.overview();
  writeFileSync(file, '旧快照');
  const paths = [];
  const queue = createDraftQueue({ ...f.options, openBrowser: async path => {
    paths.push(path);
    assert.match(readFileSync(path, 'utf8'), /发稿总览/);
  } });
  assert.equal((await queue.open()).opened, true);
  assert.deepEqual(paths, [file]);

  const blocked = fixture();
  const directory = join(blocked.options.baseDir, 'draft-queue');
  mkdirSync(directory);
  symlinkSync(file, join(directory, 'overview.html'));
  const notOpened = createDraftQueue({ ...blocked.options, openBrowser: async path => { paths.push(path); } });
  assert.equal((await notOpened.open()).error_code, 'DRAFT_OVERVIEW_WRITE_FAILED');
  assert.deepEqual(paths, [file]);
});

test('默认浏览器启动失败时仍返回已刷新的本地文件路径', async () => {
  const f = fixture();
  const queue = createDraftQueue({ ...f.options, openBrowser: async () => { throw new Error('not available'); } });
  const result = await queue.open();
  assert.equal(result.opened, false);
  assert.equal(result.success, false);
  assert.equal(result.error_code, 'DRAFT_OVERVIEW_OPEN_FAILED');
  assert.match(readFileSync(result.overview_file, 'utf8'), /发稿总览/);
});

test('队列按账号登记和去重，核对结果与登录异常出现在同一个离线总览', async () => {
  const calls = [];
  const f = fixture(async opts => {
    calls.push(opts);
    return opts.account === 'account_a' ? verified(opts.account) : { success: false, status: 'failed', error_code: 'AUTH_REQUIRED' };
  });
  const contentFile = f.makeFile('first', '# 开发随记\n\n今天完成一项本地改进。');
  const first = await f.queue.add({ account: 'account_a', contentFile });
  const duplicate = await f.queue.add({ account: 'account_a', contentFile });
  const second = await f.queue.add({ account: 'account_b', contentFile });
  assert.equal(first.task.id, duplicate.task.id);
  assert.equal(duplicate.already_queued, true);
  assert.notEqual(first.task.id, second.task.id);
  assert.equal(f.queue.overview().counts.pending, 2);
  assert.equal(calls.length, 0);
  await f.queue.run({ account: 'account_a' });
  const pending = createDraftQueue(f.options).overview();
  assert.deepEqual(pending.counts, { pending: 1, running: 0, verified: 1, needs_attention: 0 });
  assert.equal(pending.accounts.find(group => group.account === 'account_a').tasks[0].draft_url,
    'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=9001');
  assert.equal(calls[0].title, undefined); // Keep H1 extraction on the execution path.
  assert.equal(calls[0].draft, true);
  assert.equal(calls[0].browser, 'ego');
  assert.equal(calls[0].publish, undefined);
  assert.match(calls[0].expectedBinding, /^[a-f0-9]{64}$/);
  assert.equal((await f.queue.run({ account: 'account_b' })).status, 'failed');
  const report = createDraftQueue(f.options).overview();
  assert.equal(report.counts.needs_attention, 1);
  const html = readFileSync(report.overview_file, 'utf8');
  assert.match(html, /需要处理/);
  assert.match(html, /重新登录/);
  assert.match(html, /草稿已核对/);
  assert.doesNotMatch(html, /ignored=|ego-a|今天完成一项本地改进/);
  assert.equal(statSync(report.overview_file).mode & 0o777, 0o600);
});

test('作品快照只读取已绑定的账号，失败保留上次成功结果，换绑后不显示旧内容', async () => {
  const f = fixture();
  const calls = [];
  let offline = false;
  const queue = createDraftQueue({ ...f.options, openBrowser: async () => {}, readPublications: async payload => {
    calls.push(payload);
    return offline ? { success: false, error_code: 'AUTH_REQUIRED' } : {
      success: true, display_name: payload.expectedUserId === '100' ? '示例手记' : '示例观察',
      total: 1, articles: [{ title: '已发表的文章', url: 'https://www.toutiao.com/item/9001/' }],
    };
  } });
  const first = await queue.open({ sync: true });
  assert.equal(first.opened, true);
  assert.deepEqual(calls.map(item => item.profileId), ['ego-a', 'ego-b']);
  assert.equal(first.accounts[0].publications.total, 1);
  assert.match(readFileSync(first.overview_file, 'utf8'), /示例手记/);
  offline = true;
  const second = await queue.open({ sync: true });
  assert.equal(second.sync_failures.length, 2);
  assert.equal(second.accounts[0].publications.articles[0].title, '已发表的文章');
  f.bind('account_a', '300', 'another-profile');
  assert.equal(queue.overview().accounts[0].publications, null);
});

test('中断或未确认的任务按编号恢复时仅回查，并阻止未经验证的草稿链接', async () => {
  const attempts = [];
  const f = fixture(async opts => {
    attempts.push(opts.reconcileOnly);
    return attempts.length === 1 ? { success: false, status: 'unverified', error_code: 'PERSISTENCE_UNVERIFIED', diagnostic: { lookup: { found: true } } }
      : { ...verified(opts.account), url: 'https://example.com/?pgc_id=9001' };
  });
  const { task } = await f.queue.add({ account: 'account_a', contentFile: f.makeFile('draft', '# 试稿\n\n两段正文。') });
  const attempt = await f.queue.run({ account: 'account_a' });
  assert.equal(attempt.status, 'unverified');
  assert.equal(attempt.tasks[0].draft_found, true);
  assert.equal((await f.queue.run({ account: 'account_a' })).tasks.length, 0);
  const recovered = await f.queue.run({ account: 'account_a', id: task.id });
  assert.deepEqual(attempts, [false, true]);
  assert.equal(recovered.tasks[0].status, 'unverified');
  assert.equal(recovered.tasks[0].draft_url, null);
  await assert.rejects(f.queue.run({ account: 'account_b', id: task.id }), { code: 'DRAFT_JOB_NOT_FOUND' });
  await assert.rejects(f.queue.run({ account: 'account_b', taskId: task.id }), { code: 'DRAFT_JOB_NOT_FOUND' });
});

test('账号重新绑定或稿件版本变化后，在浏览器启动前停止', async () => {
  const f = fixture(); // Use the actual publishArticle entry; both failures are offline.
  const contentFile = f.makeFile('change', '# 原始稿件\n\n第一版内容。');
  const first = await f.queue.add({ account: 'account_a', contentFile });
  await f.queue.add({ account: 'account_b', contentFile });
  f.bind('account_a', '100', 'another-profile');
  writeFileSync(contentFile, '# 原始稿件\n\n第二版内容。');
  assert.equal(f.queue.overview().counts.needs_attention, 1);
  const a = await f.queue.run({ account: 'account_a', id: first.task.id });
  assert.equal(a.tasks[0].error_code, 'DRAFT_BINDING_CHANGED');
  const b = await f.queue.run({ account: 'account_b' });
  assert.equal(b.tasks[0].error_code, 'DRAFT_SOURCE_CHANGED');
  assert.equal(f.queue.overview().counts.needs_attention, 2);
});

test('批量按序存稿支持探活、篇间冷却、单篇异常控窗隔离以及致命错误/连续失败熔断', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'toutiao-batch-queue-'));
  writePrivateJson(join(baseDir, 'accounts', 'account_a', 'meta.json'), { userId: '100', egoProfileId: 'ego-a' });
  const makeFile = (name, title) => {
    const file = join(baseDir, `${name}.md`);
    writeFileSync(file, `# ${title}\n\n正文内容 ${name}。`);
    return file;
  };
  const sleeps = [];
  const execCalls = [];
  let canaryHealthy = false;
  let outcomes = [];
  const queue = createDraftQueue({
    baseDir,
    sleep: async ms => { sleeps.push(ms); },
    checkCanary: async () => ({ healthy: canaryHealthy, message: canaryHealthy ? 'ok' : '编辑器选择器异常' }),
    publish: async opts => {
      execCalls.push(opts);
      const next = outcomes.shift();
      return typeof next === 'function' ? next(opts) : next;
    },
  });
  await queue.add({ account: 'account_a', contentFile: makeFile('p1', '批量稿一') });
  await queue.add({ account: 'account_a', contentFile: makeFile('p2', '批量稿二') });
  await queue.add({ account: 'account_a', contentFile: makeFile('p3', '批量稿三') });

  // 1. Canary 不通过直接熔断，一篇都不执行
  await assert.rejects(queue.run({ account: 'account_a', canary: true }), { code: 'CANARY_FAILED' });
  assert.equal(execCalls.length, 0);

  // 2. 开启 continueOnError + 冷却：第1篇成功，第2篇 7050 失败并透传 closeOnFailure，第3篇继续成功
  canaryHealthy = true;
  outcomes = [
    { ...verified('account_a'), article_id: '9101', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=9101', draft_reopens: 1, recovery_reasons: [{ stage: 'image_1', reason: 'DRAFT_SAVE_7050_UNCONFIRMED' }] },
    { success: false, status: 'unverified', error_code: 'DRAFT_SAVE_7050_UNCONFIRMED', draft_reopens: 3, message: '7050 重开超限' },
    { ...verified('account_a'), article_id: '9103', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=9103' },
  ];
  const res = await queue.run({ account: 'account_a', canary: true, continueOnError: true, delayMs: 500, maxConsecutiveFailures: 2 });
  assert.equal(res.summary.total, 3);
  assert.equal(res.summary.processed, 3);
  assert.equal(res.summary.verified, 2);
  assert.equal(res.summary.unverified, 1);
  assert.equal(res.summary.skipped, 0);
  assert.equal(res.summary.total_reopens, 4);
  assert.deepEqual(sleeps, [500, 500]);
  assert.ok(execCalls.every(c => c.closeOnFailure === true));

  // 3. 致命账号级错误（AUTH_REQUIRED）即使开启 continueOnError 也立刻熔断
  await queue.add({ account: 'account_a', contentFile: makeFile('p4', '批量稿四') });
  await queue.add({ account: 'account_a', contentFile: makeFile('p5', '批量稿五') });
  outcomes = [
    { success: false, status: 'failed', error_code: 'AUTH_REQUIRED', message: '登录失效' },
    verified('account_a'),
  ];
  const fatal = await queue.run({ account: 'account_a', continueOnError: true });
  assert.equal(fatal.summary.processed, 1);
  assert.equal(fatal.summary.skipped, 1);
  assert.equal(fatal.summary.stopped_reason, 'FATAL_AUTH_REQUIRED');

  // 4. 连续失败达到阈值触发熔断
  await queue.add({ account: 'account_a', contentFile: makeFile('p6', '批量稿六') });
  await queue.add({ account: 'account_a', contentFile: makeFile('p7', '批量稿七') });
  outcomes = [
    { success: false, status: 'unverified', error_code: 'DRAFT_SAVE_7050_UNCONFIRMED' },
    { success: false, status: 'unverified', error_code: 'SUBMISSION_UNCONFIRMED' },
    verified('account_a'),
  ];
  const breaker = await queue.run({ account: 'account_a', continueOnError: true, maxConsecutiveFailures: 2 });
  assert.equal(breaker.summary.processed, 2);
  assert.equal(breaker.summary.skipped, 1);
  assert.equal(breaker.summary.stopped_reason, 'CIRCUIT_BREAKER_CONSECUTIVE_FAILURES');
});

test('resume 失败后仍保留首次写失败 initial_failure 与 media_failure，后续 reconcile 不丢失首因', async () => {
  const outcomes = [
    {
      success: false, status: 'unverified', error_code: 'IMAGE_UPLOAD_PANEL_FAILED',
      message: '第 1 张图：上传面板报错',
      progress: {
        stage: 'editor', step: 'insert_image_1', editing_started: true,
        draft_id: '7600000000000000111', last_confirmed: 'links', total_images: 2,
        media_failure: { index: 1, phase: 'upload', branch: 'panel_upload_failed' },
      },
    },
    {
      success: false, status: 'unverified', error_code: 'DRAFT_RESUME_OPEN_FAILED',
      message: '打开原草稿失败',
      progress: { stage: 'editor', step: 'resume_open_draft', editing_started: true },
    },
    {
      success: false, status: 'unverified', error_code: 'RECONCILIATION_REQUIRED',
      message: '已重开草稿，读到 0/2 张正文图。',
      progress: {
        stage: 'reconcile', step: 'verify_list_record', editing_started: true,
        draft_id: '7600000000000000111', last_confirmed: 'links', checkpoint_matches: true,
        total_images: 2, readback: { images: 0, filled_captions: 0, empty_caption_positions: [] },
      },
    },
  ];
  const f = fixture(async () => outcomes.shift());
  const { task } = await f.queue.add({ account: 'account_a', contentFile: f.makeFile('resume-fail', '# 续传首因保留\n\n正文。') });
  const first = await f.queue.run({ account: 'account_a', id: task.id });
  assert.equal(first.tasks[0].error_code, 'IMAGE_UPLOAD_PANEL_FAILED');

  const resumed = await f.queue.run({ account: 'account_a', id: task.id, resume: true });
  assert.equal(resumed.tasks[0].error_code, 'DRAFT_RESUME_OPEN_FAILED');
  assert.equal(resumed.tasks[0].progress.draft_id, '7600000000000000111');
  assert.equal(resumed.tasks[0].progress.last_confirmed, 'links');
  assert.deepEqual(resumed.tasks[0].progress.initial_failure, {
    stage: 'editor', step: 'insert_image_1', error_code: 'IMAGE_UPLOAD_PANEL_FAILED',
    media_failure: { index: 1, phase: 'upload', branch: 'panel_upload_failed' },
  });

  const reconciled = await f.queue.run({ account: 'account_a', id: task.id, reconcileOnly: true });
  assert.equal(reconciled.tasks[0].progress.checkpoint_matches, true);
  assert.equal(reconciled.tasks[0].progress.previous_failure.error_code, 'DRAFT_RESUME_OPEN_FAILED');
  assert.equal(reconciled.tasks[0].progress.initial_failure.error_code, 'IMAGE_UPLOAD_PANEL_FAILED');
  assert.equal(reconciled.tasks[0].progress.initial_failure.media_failure.branch, 'panel_upload_failed');
  assert.match(reconciled.tasks[0].message, /首次失败停在.*IMAGE_UPLOAD_PANEL_FAILED（panel_upload_failed）/);
});
