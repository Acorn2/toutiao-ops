import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { validateImage } from '../src/article-input.js';
import { contentSnapshot, digest } from '../src/article-records.js';
import { executeArticle } from '../src/article-workflow.js';
import { acquireAccountLock, releaseAccountLock } from '../src/account-lock.js';
import { openOperationAt } from '../src/operation-store.js';
import { insertEgoImage } from '../src/ego-article-media.js';
import { EgoDraftPage, isRecoverableEditorError, openListedDraft, readDraftList } from '../src/ego-draft-page.js';
import { OperationError } from '../src/errors.js';

function createPaginatedDraftDom(pages, totalOverride, { scroll = false, stalled = false } = {}) {
  let currentPage = 1;
  const visible = { getBoundingClientRect: () => ({ height: 20 }) };
  const makeRow = item => ({
    ...visible,
    matches: () => true,
    querySelector: selector => selector === 'a.title'
      ? { textContent: item.title }
      : { href: `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${item.id}` },
  });
  const evalInDom = (fn, args) => {
    const items = scroll ? pages.slice(0, currentPage).flat() : pages[currentPage - 1] || [];
    const total = totalOverride ?? pages.reduce((sum, list) => sum + list.length, 0);
    const hasNext = currentPage < pages.length;
    const pagination = {
      ...visible,
      querySelector: selector => {
        if (selector === '.byte-pagination-item-active') return { textContent: String(currentPage) };
        if (selector.includes('next')) {
          return {
            disabled: !hasNext,
            classList: { contains: cls => cls === 'disabled' && !hasNext },
            getAttribute: () => (hasNext ? null : 'true'),
          };
        }
        return null;
      },
    };
    const view = {
      ...visible,
      getAttribute: () => null,
      querySelector: selector => ({
        ':scope > .list': { children: items.map(makeRow) },
        ':scope > .list-count': { innerText: `共 ${total} 条内容` },
        '.byte-pagination, .byte-pagination-list': scroll ? null : pagination,
        ':scope > .common-load-more-wrap': scroll ? {
          scrollIntoView: () => { if (hasNext && !stalled) currentPage++; },
        } : null,
      })[selector],
    };
    const document = {
      querySelector(selector) {
        if (selector.endsWith('.active')) return visible;
        if (selector.endsWith(' > .common-load-more-wrap')) return view.querySelector(':scope > .common-load-more-wrap');
        return view;
      },
    };
    const location = { pathname: '/profile_v4/manage/draft', origin: 'https://mp.toutiao.com' };
    return runInNewContext(`(${fn.toString()})(args)`, {
      URL, document, location, args, getComputedStyle: () => ({ visibility: 'visible' }),
    });
  };
  return {
    get currentPage() { return currentPage; },
    set currentPage(v) { currentPage = v; },
    evalInDom,
  };
}

test('草稿箱支持多页读取汇总，且跨页打开直达原草稿 ID 并校验标题', async () => {
  const pages = [
    Array.from({ length: 10 }, (_, i) => ({ id: String(100 + i), title: `草稿-${i + 1}` })),
    [{ id: '201', title: '草稿-11' }, { id: '202', title: '草稿-12' }],
  ];
  const dom = createPaginatedDraftDom(pages);
  const clicked = [];
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},
    click: async (_selector, opts) => {
      clicked.push(opts?.label);
      if (opts?.label?.includes('第 2 页')) dom.currentPage = 2;
    },
    waitForFunction: async (fn, args) => {
      if (!dom.evalInDom(fn, args)) throw new Error('not ready');
    },
    evaluate: async (fn, args) => fn.name === 'draftListState' ? dom.evalInDom(fn, args) : { challenge: false, login: false },
  };
  const all = await readDraftList(page);
  assert.equal(all.length, 12);
  assert.equal(all[0].id, '100');
  assert.equal(all[11].id, '202');
  assert.ok(clicked.some(label => label?.includes('第 2 页')));

  // 重新从第 1 页读完两页后，跨页打开第 1 页的草稿-1（通过直达 pgc_id）
  dom.currentPage = 1;
  const openedUrls = [];
  const openedEditor = {
    goto: async url => openedUrls.push(url),
    url: async () => openedUrls.at(-1),
    evaluate: async () => ({ challenge: false, login: false }),
    waitForFunction: async (_fn, args) => { assert.equal(args.title, '草稿-1'); },
    close: async () => {},
  };
  const task = { newPage: async () => openedEditor };
  const targetPage = await openListedDraft(task, page, { id: '100', title: '草稿-1' });
  assert.equal(targetPage, openedEditor);
  assert.equal(openedUrls[0], 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=100');
});

test('草稿箱分页失败路径：翻页停滞或末页总数不一致时保守拒绝', async () => {
  // 场景 A：点击下一页后页码未前进
  const pages = [
    [{ id: '101', title: '草稿A' }],
    [{ id: '102', title: '草稿B' }],
  ];
  const stuckDom = createPaginatedDraftDom(pages);
  const stuckPage = {
    goto: async () => {},
    waitForSelector: async () => {},
    click: async () => { /* 故意不翻页 */ },
    waitForFunction: async (fn, args) => { if (!stuckDom.evalInDom(fn, args)) throw new Error('stuck'); },
    evaluate: async (fn, args) => fn.name === 'draftListState' ? stuckDom.evalInDom(fn, args) : { challenge: false, login: false },
  };
  await assert.rejects(readDraftList(stuckPage), { code: 'LIST_VIEW_UNVERIFIED' });

  // 场景 B：末页已无下一页但累计条数少于页面宣称的总数
  const mismatchDom = createPaginatedDraftDom([[{ id: '101', title: '草稿A' }]], 5);
  const mismatchPage = {
    goto: async () => {},
    waitForSelector: async () => {},
    click: async () => {},
    waitForFunction: async (fn, args) => { if (!mismatchDom.evalInDom(fn, args)) throw new Error('mismatch'); },
    evaluate: async (fn, args) => fn.name === 'draftListState' ? mismatchDom.evalInDom(fn, args) : { challenge: false, login: false },
  };
  await assert.rejects(readDraftList(mismatchPage), { code: 'LIST_VIEW_UNVERIFIED' });
});

test('滚动加载的草稿箱读完整份列表，停滞时保守拒绝', async () => {
  const pages = [
    Array.from({ length: 20 }, (_, i) => ({ id: String(100 + i), title: `草稿-${i + 1}` })),
    [{ id: '200', title: '首批以外的草稿' }],
  ];
  const browser = (dom) => ({
    goto: async () => { dom.currentPage = 1; },
    waitForSelector: async () => {},
    click: async () => {},
    waitForFunction: async (fn, args) => {
      if (!dom.evalInDom(fn, args)) throw new Error('not ready');
    },
    evaluate: async (fn, args) => args ? dom.evalInDom(fn, args) : { challenge: false, login: false },
  });
  const working = browser(createPaginatedDraftDom(pages, 21, { scroll: true }));
  assert.equal((await readDraftList(working)).length, 21);
  assert.deepEqual(Array.from(await readDraftList(working, '首批以外的草稿')), [21]);
  const stalled = browser(createPaginatedDraftDom(pages, 21, { scroll: true, stalled: true }));
  await assert.rejects(readDraftList(stalled), { code: 'LIST_VIEW_UNVERIFIED' });
});

test('退出重进兜底不仅覆盖 7050，也覆盖自动保存超时、上传分支失败和页面崩溃', async () => {
  assert.equal(isRecoverableEditorError(new OperationError('DRAFT_SAVE_7050_UNCONFIRMED', '7050')), true);
  assert.equal(isRecoverableEditorError(new OperationError('SUBMISSION_UNCONFIRMED', 'timeout')), true);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_UPLOAD_TIMEOUT', 'upload timeout')), true);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_UPLOAD_PANEL_FAILED', 'panel error')), true);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_PREVIEW_LOAD_FAILED', 'preview broken')), true);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_UPLOAD_FAILED', 'legacy upload failed')), true);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_INSERT_COUNT_MISMATCH', 'extra cards')), false);
  assert.equal(isRecoverableEditorError(new OperationError('IMAGE_UPLOAD_COUNT_MISMATCH', 'extra uploaded')), false);
  assert.equal(isRecoverableEditorError(new Error('Target page, context or browser has been closed')), true);
  assert.equal(isRecoverableEditorError(new Error('Execution context was destroyed')), true);
  assert.equal(isRecoverableEditorError(new OperationError('AUTH_REQUIRED', 'need login')), false);
  assert.equal(isRecoverableEditorError(new OperationError('DRAFT_ID_MISMATCH', 'mismatch')), false);

  const snapshot = contentSnapshot({ structure: ['正文'], links: [], images: [] });
  const expected = { title: '崩溃恢复试稿', images: [], snapshot };
  for (const kind of ['timeout', 'crash']) {
    const driver = new EgoDraftPage({ page: () => ({ evaluate: async () => ({ challenge: false, login: false }) }) }, '100');
    driver.draftId = '500';
    let calls = 0;
    driver.observeDraftSave = async () => {
      calls++;
      if (calls === 1) {
        if (kind === 'timeout') throw new OperationError('SUBMISSION_UNCONFIRMED', '未收到保存响应');
        throw new Error('Target page, context or browser has been closed');
      }
      return { accepted: { draftId: '500', sequence: 2 }, pendingSequences: [] };
    };
    driver.reopenDraft = async () => { driver.draftReopens++; return false; };
    const checkpoints = [];
    driver.persistCheckpoint = (id, cp) => checkpoints.push({ id, cp });
    await driver.confirmSave('text', expected, true);
    assert.equal(driver.draftReopens, 1);
    assert.equal(driver.recoveryReasons.length, 1);
    assert.equal(driver.recoveryReasons[0].reason, kind === 'timeout' ? 'SUBMISSION_UNCONFIRMED' : 'EDITOR_CRASH');
    assert.equal(checkpoints[0].id, '500');
  }
});

test('insertEgoImage 上传抽屉永久无响应时按上限超时退出，不死循环', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-upload-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imgPath = join(dir, 'sample.png');
  writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const image = validateImage(imgPath);
  const page = {
    click: async () => {},
    evaluate: async fn => (fn.name === 'selectImagePosition' ? true : false),
  };
  await assert.rejects(
    insertEgoImage(page, image, 0, 1, { timeoutMs: 80 }),
    { code: 'IMAGE_UPLOAD_TIMEOUT' },
  );
});

test('operations/article.lock 记录 PID，默认仍保守阻断，支持 auth unlock 和 autoHeal 安全清理', t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-article-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const opsDir = join(dir, 'accounts', 'account_x', 'operations');
  const key = 'b'.repeat(64);
  const handle = openOperationAt(opsDir, key);
  const lockFile = join(opsDir, 'article.lock');
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).pid, process.pid);
  // 活跃进程持有 article.lock 时，releaseAccountLock 非强制模式必须拒绝
  assert.throws(() => releaseAccountLock('account_x', { force: false }, dir), { code: 'ACCOUNT_BUSY' });
  handle.close();
  assert.equal(existsSync(lockFile), false);

  // 模拟进程崩溃残留死亡 PID 的 article.lock
  mkdirSync(opsDir, { recursive: true });
  writeFileSync(lockFile, JSON.stringify({ pid: 9999999, operation: 'article', acquired_at: new Date().toISOString() }));
  // 默认不自动回收
  assert.throws(() => acquireAccountLock('account_x', 'auth_check', dir), { code: 'ACCOUNT_BUSY' });
  // auth unlock 可安全清理
  const unlocked = releaseAccountLock('account_x', {}, dir);
  assert.equal(unlocked.released, true);
  assert.deepEqual(unlocked.released_locks, ['article']);
  assert.equal(existsSync(lockFile), false);

  // autoHeal 也可安全回收死亡 PID 的 article.lock
  writeFileSync(lockFile, JSON.stringify({ pid: 9999999, operation: 'article', acquired_at: new Date().toISOString() }));
  const release = acquireAccountLock('account_x', 'auth_check', dir, { autoHeal: true });
  assert.equal(existsSync(lockFile), false);
  release();
});

test('跨进程断点续传：核对线上草稿与检查点一致后从下一步补齐，不一致时保守拒绝', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const img1Path = join(dir, 'img1.png');
  const img2Path = join(dir, 'img2.png');
  writeFileSync(img1Path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]));
  writeFileSync(img2Path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 2]));
  const images = [
    { ...validateImage(img1Path), caption: '图注1', marker: '图1' },
    { ...validateImage(img2Path), caption: '图注2', marker: '图2' },
  ];
  const title = '断点续传试稿';
  const textHtml = '<p>导语</p>';
  const input = { title, images, egoCover: [0], html: `${textHtml}<p>图1</p><p>图2</p>`, content: '导语' };
  const uri1 = 'tos-fixture/img-1';
  const src1 = `https://p1-sign.toutiaoimg.com/${uri1}?x-signature=test`;
  const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';

  const makeMockPage = (initialSources, initialHtml) => {
    let localSources = structuredClone(initialSources);
    let localHtml = initialHtml;
    const events = [];
    const batches = [];
    let seq = 0;
    const emitSave = () => {
      const requestId = `req-${++seq}`;
      const content = JSON.stringify({ html: localHtml, sources: localSources });
      batches.push([
        { method: 'Network.requestWillBeSent', params: { requestId, request: { method: 'POST', url: endpoint, postData: JSON.stringify({ title, content, save: 0, pgc_id: '700' }) } } },
        { method: 'Network.responseReceived', params: { requestId, response: { url: endpoint, status: 200 } } },
      ]);
    };
    return {
      events,
      page: {
        goto: async target => { events.push(`goto:${target}`); },
        url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=700',
        waitForSelector: async () => {},
        waitForFunction: async () => {},
        click: async (_selector, opts) => {
          if (opts?.label === '打开正文图片上传') {
            const uri = `tos-fixture/img-${localSources.length + 1}`;
            const src = `https://p1-sign.toutiaoimg.com/${uri}?x-signature=test`;
            localSources.push({ src, uri, caption: '', ready: true });
            localHtml = `${textHtml}<p>图1</p><p>图2</p>`;
            events.push(`insert:${localSources.length}`);
            emitSave();
          }
          if (opts?.label === '完成图片描述编辑') {
            events.push(`commit_caption:${localSources.length}`);
            emitSave();
          }
        },
        keyboard: {
          paste: async value => {
            localSources[localSources.length - 1].caption = value;
            events.push(`paste_caption:${value}`);
          },
        },
        events: async () => batches.shift() || [],
        cdp: async method => (method === 'Network.getResponseBody'
          ? { body: JSON.stringify({ code: 0, data: { pgc_id: '700' } }) } : {}),
        evaluate: async (fn, args) => {
          switch (fn.name) {
            case 'inspectIdentityLink': return { userId: '100' };
            case 'renderEgoHtml': return {
              positioned: ['图1', '图2'],
              positions: [1, 2],
              links: [],
              parts: [
                { slot: null, html: textHtml, linkedHtml: textHtml, text: '导语' },
                { slot: 0, html: '<p>图1</p>', linkedHtml: '<p>图1</p>', text: '' },
                { slot: 1, html: '<p>图2</p>', linkedHtml: '<p>图2</p>', text: '' },
              ],
            };
            case 'inspectContent': return { structure: [args], links: [], images: [] };
            case 'inspectSaveBody': {
              const parsed = JSON.parse(args.html);
              if (parsed.sources.length !== args.images.length) return null;
              return parsed.sources.every((s, i) => s.uri === args.images[i].uri && s.caption === args.images[i].caption)
                ? parsed.html : null;
            }
            case 'selectImagePosition': case 'focused': return true;
            case 'imageUploadState': return 'inserted';
            case 'coverRadio': return [{ checked: true }];
            case 'readEgoMedia': return {
              html: localHtml,
              mode: '单图',
              covers: localSources.length ? [{ src: localSources[0].src, ready: true }] : [],
              sources: structuredClone(localSources),
            };
            default:
              if (args?.title) return { title, html: localHtml };
              return { login: false, challenge: false };
          }
        },
      },
    };
  };

  const stage1Html = `${textHtml}<p>图1</p>`;
  const cpSnapshot = contentSnapshot({ structure: [stage1Html], links: [], images: [] });
  const checkpoint = {
    stage: 'image_1',
    snapshot: cpSnapshot,
    media_hash: digest(JSON.stringify([[uri1, '']])),
  };
  const entry = { action: 'draft_save', state: 'unverified', article_id: '700', checkpoint };

  // 1. 线上状态与 checkpoint 一致：补图注1 -> 插图2 -> 补图注2，不重复插图1
  const mockOk = makeMockPage([{ src: src1, uri: uri1, caption: '', ready: true }], stage1Html);
  const driverOk = new EgoDraftPage({ page: () => mockOk.page }, '100');
  const savedStages = [];
  const manifest = await driverOk.resumeFromCheckpoint(input, entry, (_id, cp) => savedStages.push(cp.stage));
  assert.equal(manifest.egoMedia.images.length, 2);
  assert.deepEqual(savedStages, ['caption_1', 'image_2', 'caption_2']);
  assert.ok(!mockOk.events.includes('insert:1'));
  assert.ok(mockOk.events.includes('insert:2'));
  assert.ok(mockOk.events.includes('paste_caption:图注1'));
  assert.ok(mockOk.events.includes('paste_caption:图注2'));

  // 2. 线上草稿缺图（与 checkpoint 不符）：保守拒绝不写入
  const mockMismatch = makeMockPage([], textHtml);
  const driverBad = new EgoDraftPage({ page: () => mockMismatch.page }, '100');
  await assert.rejects(
    driverBad.resumeFromCheckpoint(input, entry, () => {}),
    { code: 'DRAFT_RESUME_UNVERIFIED' },
  );
  assert.deepEqual(mockMismatch.events, ['goto:https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=700']);

  // 3. executeArticle 在 resume=true 时自动走断点续传并完成回查
  let stored = structuredClone(entry);
  const store = { read: () => stored, write: v => { stored = structuredClone(v); } };
  const calls = [];
  let lookupCount = 0;
  const fakeDriver = {
    listVerified: true,
    assertIdentity: async () => calls.push('identity'),
    findRecord: async () => {
      calls.push('lookup');
      lookupCount++;
      return lookupCount === 1
        ? { id: '700', status: 'draft_saved', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=700', contentMatches: false }
        : { id: '700', status: 'draft_saved', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=700', contentMatches: true };
    },
    resumeFromCheckpoint: async () => {
      calls.push('resume');
      return { schema_version: 2, contentHash: digest('full'), linksHash: digest('[]'), images: [] };
    },
    checkReady: async () => calls.push('ready'),
    submit: async () => calls.push('submit'),
    diagnose: async stage => ({ stage }),
  };
  const resumed = await executeArticle({ account: 'fixture', draft: true, resume: true }, input, fakeDriver, store);
  assert.equal(resumed.status, 'draft_saved');
  assert.equal(resumed.verified, true);
  assert.deepEqual(calls, ['identity', 'lookup', 'resume', 'identity', 'ready', 'submit', 'identity', 'lookup']);
});

test('仅在明确续传且唯一同标题草稿可见时，恢复未取得首个正文回执的原任务', async () => {
  for (const scenario of ['resume', 'query', 'unknown_failure', 'absent', 'duplicate']) {
    let stored = { action: 'draft_save', state: 'unverified', edit_failure: {
      action: 'wait_save_text', error_code: scenario === 'unknown_failure' ? 'PAGE_TIMEOUT' : 'SUBMISSION_UNCONFIRMED',
    } };
    const store = { read: () => stored, write: entry => { stored = structuredClone(entry); } };
    let resumes = 0;
    let submitted = false;
    const driver = {
      listVerified: true,
      assertIdentity: async () => {},
      findRecord: async () => {
        if (scenario === 'absent') return null;
        if (scenario === 'duplicate') return { ambiguous: true };
        return { status: 'draft_saved', id: '701', url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=701', contentMatches: submitted };
      },
      prepare: async () => assert.fail('原任务恢复不能创建草稿'),
      resumeFromCheckpoint: async (_input, entry, persist, options) => {
        resumes++;
        assert.equal(entry.article_id, undefined);
        assert.equal(options.recoverInitialText, true);
        persist('701', { stage: 'text' });
        return { schema_version: 2 };
      },
      checkReady: async () => {},
      submit: async () => { submitted = true; },
    };
    const result = await executeArticle({ account: 'fixture', draft: true, resume: scenario !== 'query', reconcileOnly: scenario === 'query' },
      { title: '示例草稿', images: [{}] }, driver, store);
    const recover = scenario === 'resume';
    assert.equal(resumes, recover ? 1 : 0, scenario);
    assert.equal(result.verified, recover, scenario);
    assert.equal(stored.article_id, recover ? '701' : undefined, scenario);
  }
});

test('insertEgoImage 细分上传面板报错、预览加载失败和数量异常，且 file 阶段不被抽屉旧文案误判', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-upload-branches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imgPath = join(dir, 'sample.png');
  writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const image = validateImage(imgPath);

  const runDomUpload = (stateFactory, options = {}) => {
    let step = 0;
    let uploaded = false;
    const failures = [];
    const evalState = (fn, args) => {
      if (fn.name === 'selectImagePosition') return true;
      const dom = stateFactory({ step: ++step, phase: args.phase, uploaded });
      const visible = { getBoundingClientRect: () => ({ height: 20 }) };
      const panel = dom.panelText == null ? null : {
        ...visible,
        innerText: dom.panelText,
        querySelectorAll: selector => {
          if (selector === 'button') return dom.confirm ? [{ ...visible, textContent: '确定', disabled: false }] : [];
          if (selector === '.byte-tabs-content-item-active img') return [];
          return [];
        },
      };
      const cards = (dom.cards || []).map(card => ({
        src: card.src,
        getAttribute: name => (name === 'web_uri' ? card.uri : null),
        closest: () => ({
          querySelector: () => card.display || null,
        }),
      }));
      const document = {
        querySelector: selector => {
          if (selector === args.body) return { querySelectorAll: () => cards };
          if (selector === args.upload) return dom.uploadInput ? {} : null;
          return null;
        },
        querySelectorAll: selector => {
          if (selector === args.drawer) return panel ? [panel] : [];
          return [];
        },
      };
      return runInNewContext(`(${fn.toString()})(args)`, {
        document, location: { pathname: '/profile_v4/graphic/publish' }, args,
      });
    };
    const page = {
      click: async () => {},
      setInputFiles: async () => { uploaded = true; },
      evaluate: async (fn, args) => evalState(fn, args),
    };
    return {
      failures,
      run: () => insertEgoImage(page, image, 0, 1, {
        timeoutMs: 1200,
        previewGraceMs: 40,
        onFailure: info => failures.push(info),
        ...options,
      }),
    };
  };

  // 1. file 阶段抽屉虽有残留“上传失败”文案，仍先选文件；upload 阶段报面板错误时精准归因
  const panelCase = runDomUpload(({ phase }) => ({
    uploadInput: true,
    panelText: phase === 'file' ? '上次上传失败' : '图片上传失败，请重试',
    cards: [],
  }));
  await assert.rejects(panelCase.run(), err => {
    assert.equal(err.code, 'IMAGE_UPLOAD_PANEL_FAILED');
    assert.equal(err.mediaFailure.branch, 'panel_upload_failed');
    assert.equal(err.mediaFailure.phase, 'upload');
    assert.match(err.message, /上传面板报错/);
    return true;
  });
  assert.equal(panelCase.failures[0].branch, 'panel_upload_failed');

  // 2. 预览图首次 naturalWidth=0 若在宽限期内恢复就绪，不应误杀
  let previewChecks = 0;
  const transientPreview = runDomUpload(({ phase }) => {
    if (phase === 'file') return { uploadInput: true, panelText: '' };
    previewChecks++;
    return {
      panelText: '',
      cards: [{
        src: 'https://p1-sign.toutiaoimg.com/tos-fixture/1',
        uri: 'tos-fixture/1',
        display: {
          src: 'https://p1-sign.toutiaoimg.com/tos-fixture/1',
          complete: true,
          naturalWidth: previewChecks === 1 ? 0 : 800,
        },
      }],
    };
  }, { previewGraceMs: 600 });
  await transientPreview.run();
  assert.ok(previewChecks >= 2);

  // 3. 预览图持续加载失败超过宽限期，返回 IMAGE_PREVIEW_LOAD_FAILED
  const brokenPreview = runDomUpload(({ phase }) => (phase === 'file'
    ? { uploadInput: true, panelText: '' }
    : {
      panelText: '',
      cards: [{
        src: 'https://p1-sign.toutiaoimg.com/tos-fixture/1',
        uri: 'tos-fixture/1',
        display: { src: 'https://p1-sign.toutiaoimg.com/tos-fixture/1', complete: true, naturalWidth: 0 },
      }],
    }));
  await assert.rejects(brokenPreview.run(), err => {
    assert.equal(err.code, 'IMAGE_PREVIEW_LOAD_FAILED');
    assert.equal(err.mediaFailure.branch, 'preview_load_failed');
    return true;
  });

  // 4. 正文卡片数量超出预期 -> IMAGE_INSERT_COUNT_MISMATCH
  const extraCards = runDomUpload(({ phase }) => (phase === 'file'
    ? { uploadInput: true, panelText: '' }
    : {
      panelText: '',
      cards: [
        { src: 'https://p1-sign.toutiaoimg.com/tos-fixture/1', uri: 'tos-fixture/1' },
        { src: 'https://p1-sign.toutiaoimg.com/tos-fixture/2', uri: 'tos-fixture/2' },
      ],
    }));
  await assert.rejects(extraCards.run(), err => {
    assert.equal(err.code, 'IMAGE_INSERT_COUNT_MISMATCH');
    assert.equal(err.mediaFailure.branch, 'extra_cards');
    assert.equal(err.mediaFailure.cards, 2);
    return true;
  });

  // 5. 抽屉提示已上传多张 -> IMAGE_UPLOAD_COUNT_MISMATCH
  const extraUploaded = runDomUpload(({ phase }) => (phase === 'file'
    ? { uploadInput: true, panelText: '' }
    : { panelText: '已上传 2 张图片', confirm: true, cards: [] }));
  await assert.rejects(extraUploaded.run(), err => {
    assert.equal(err.code, 'IMAGE_UPLOAD_COUNT_MISMATCH');
    assert.equal(err.mediaFailure.branch, 'extra_uploaded');
    assert.equal(err.mediaFailure.reported, 2);
    return true;
  });
});

test('resumeFromCheckpoint 复用已打开的原草稿页且打开失败时返回明确错误码', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-resume-reuse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const imgPath = join(dir, 'img1.png');
  writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9]));
  const image = { ...validateImage(imgPath), caption: '图注1', marker: '图1' };
  const title = '复用原草稿页续传';
  const textHtml = '<p>导语</p>';
  const input = { title, images: [image], egoCover: [0], html: `${textHtml}<p>图1</p>`, content: '导语' };
  const cpSnapshot = contentSnapshot({ structure: [textHtml], links: [], images: [] });
  const entry = {
    action: 'draft_save',
    state: 'unverified',
    article_id: '701',
    checkpoint: { stage: 'links', snapshot: cpSnapshot, media_hash: digest(JSON.stringify([])) },
  };

  // 1. 复用 findRecord 打开的 reopenedPage，不再对 p1 重复 goto
  const events = [];
  let localSources = [];
  let localHtml = textHtml;
  const batches = [];
  const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';
  const emitSave = () => {
    const requestId = `req-${batches.length + 1}`;
    batches.push([
      { method: 'Network.requestWillBeSent', params: { requestId, request: { method: 'POST', url: endpoint, postData: JSON.stringify({ title, content: JSON.stringify({ html: localHtml, sources: localSources }), save: 0, pgc_id: '701' }) } } },
      { method: 'Network.responseReceived', params: { requestId, response: { url: endpoint, status: 200 } } },
    ]);
  };
  const originalPage = {
    goto: async () => { throw new Error('复用 reopenedPage 时不应再次 goto'); },
    close: async () => { events.push('close-p1'); },
  };
  const reopenedPage = {
    url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=701',
    waitForSelector: async selector => {
      // 模拟 FOOTER 不存在也不阻断 resume
      if (selector.includes('footer-draft-save')) throw new Error('footer missing');
    },
    waitForFunction: async () => {},
    click: async (_selector, opts) => {
      if (opts?.label === '打开正文图片上传') {
        const uri = 'tos-fixture/img-1';
        localSources = [{ src: `https://p1-sign.toutiaoimg.com/${uri}?x-signature=test`, uri, caption: '', ready: true }];
        localHtml = `${textHtml}<p>图1</p>`;
        events.push('insert-1');
        emitSave();
      }
      if (opts?.label === '完成图片描述编辑') {
        events.push('commit-caption-1');
        emitSave();
      }
    },
    keyboard: { paste: async value => { localSources[0].caption = value; events.push('paste-caption-1'); } },
    events: async () => batches.shift() || [],
    cdp: async method => (method === 'Network.getResponseBody'
      ? { body: JSON.stringify({ code: 0, data: { pgc_id: '701' } }) } : {}),
    evaluate: async (fn, args) => {
      switch (fn.name) {
        case 'inspectIdentityLink': return { userId: '100' };
        case 'renderEgoHtml': return {
          positioned: ['图1'], positions: [1], links: [],
          parts: [
            { slot: null, html: textHtml, linkedHtml: textHtml, text: '导语' },
            { slot: 0, html: '<p>图1</p>', linkedHtml: '<p>图1</p>', text: '' },
          ],
        };
        case 'inspectContent': return { structure: [args], links: [], images: [] };
        case 'inspectSaveBody': {
          const parsed = JSON.parse(args.html);
          return parsed.sources.length === args.images.length
            && parsed.sources.every((s, i) => s.uri === args.images[i].uri && s.caption === args.images[i].caption)
            ? parsed.html : null;
        }
        case 'selectImagePosition': case 'focused': return true;
        case 'imageUploadState': return { status: 'inserted' };
        case 'coverRadio': return [{ checked: true }];
        case 'readEgoMedia': return {
          html: localHtml, mode: '单图',
          covers: localSources.length ? [{ src: localSources[0].src, ready: true }] : [],
          sources: structuredClone(localSources),
        };
        default:
          if (args?.title) return { title, html: localHtml };
          return { login: false, challenge: false };
      }
    },
  };
  const driver = new EgoDraftPage({ page: () => originalPage }, '100');
  driver.reopenedPage = reopenedPage;
  const manifest = await driver.resumeFromCheckpoint(input, entry, () => {});
  assert.equal(manifest.egoMedia.images.length, 1);
  assert.equal(driver.page, reopenedPage);
  assert.deepEqual(events, ['close-p1', 'insert-1', 'paste-caption-1', 'commit-caption-1']);

  // 2. goto 异常返回 DRAFT_RESUME_OPEN_FAILED，编辑器节点未就绪返回 DRAFT_RESUME_EDITOR_UNAVAILABLE
  const brokenGoto = new EgoDraftPage({
    page: () => ({ goto: async () => { throw new Error('net::ERR_ABORTED'); } }),
  }, '100');
  await assert.rejects(brokenGoto.resumeFromCheckpoint(input, entry, () => {}), { code: 'DRAFT_RESUME_OPEN_FAILED' });

  const missingEditor = new EgoDraftPage({
    page: () => ({
      goto: async () => {},
      url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=701',
      waitForSelector: async () => { throw new Error('timeout'); },
      waitForFunction: async () => {},
      evaluate: async (fn, args) => {
        if (fn.name === 'inspectIdentityLink') return { userId: '100' };
        if (args?.title) return null;
        return { login: false, challenge: false };
      },
    }),
  }, '100');
  await assert.rejects(missingEditor.resumeFromCheckpoint(input, entry, () => {}), { code: 'DRAFT_RESUME_EDITOR_UNAVAILABLE' });
});
