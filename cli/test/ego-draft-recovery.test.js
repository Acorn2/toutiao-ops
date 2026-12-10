import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateImage } from '../src/article-input.js';
import assert from 'node:assert/strict';
import { EgoDraftPage, inspectMainThreadFrames, waitForEditorIdle } from '../src/ego-draft-page.js';
import { contentSnapshot } from '../src/article-records.js';
import { executeArticle } from '../src/article-workflow.js';

const snapshot = contentSnapshot({ structure: ['正文'], links: [], images: [] });
const expected = { title: '模拟草稿', images: [], snapshot };

test('原草稿确认外链失败后，官方原文网址可原样补入正文并保存检查点', async () => {
  const url = 'https://example.gov.cn/notice.html';
  const draftUrl = 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=200';
  const before = '<p>官方原文。</p>';
  const after = `<p>官方原文（${url}）。</p>`;
  const toSnapshot = html => contentSnapshot({ structure: [html], links: [], images: [] });
  const run = async ({ liveHtml = before, failure = 'EXTERNAL_LINK_INSERT_FAILED' } = {}) => {
    const pasted = [];
    const saved = [];
    const page = {
      goto: async target => assert.equal(target, draftUrl), url: async () => draftUrl,
      cdp: async () => {}, events: async () => [],
      keyboard: { paste: async text => { pasted.push(text); liveHtml = after; } },
      evaluate: async (fn, args) => {
        switch (fn.name) {
          case 'renderEgoHtml': return {
            positioned: [], links: args.plainOfficialLink ? [] : [{ url, afterText: '官方原文' }],
            parts: [{ slot: null, html: args.plainOfficialLink ? after : before }],
          };
          case 'inspectContent': return { structure: [args], links: [], images: [] };
          case 'selectLinkPosition': return args.url === url && args.text === '官方原文' && args.unique;
          case 'inspectMainThreadFrames': return true;
          default: return args?.title ? { title: expected.title, html: liveHtml } : { login: false, challenge: false };
        }
      },
    };
    const driver = new EgoDraftPage({ page: () => page }, '100', { plainOfficialLink: url });
    driver.assertIdentity = async () => {};
    driver.confirmSave = async (stage, proof) => saved.push({ stage, proof, link: driver.activePlainOfficialLink });
    const previous = { article_id: '200', checkpoint: { stage: 'text', snapshot: toSnapshot(before) }, edit_failure: { error_code: failure } };
    const attempt = () => driver.resumeFromCheckpoint({ title: expected.title, html: before, images: [] }, previous, () => {});
    return { attempt, pasted, saved };
  };
  const legitimate = await run();
  assert.deepEqual(await legitimate.attempt(), { ...toSnapshot(after), coverKey: null, egoExternalLinkCount: 0 });
  assert.deepEqual(legitimate.pasted, [`（${url}）`]);
  assert.deepEqual(legitimate.saved, [{ stage: 'links', proof: { title: expected.title, snapshot: toSnapshot(after), images: [] }, link: url }]);
  for (const scenario of [{ liveHtml: '<p>人工改过。</p>' }, { failure: 'MANUAL_VERIFICATION_REQUIRED' }]) {
    const invalid = await run(scenario);
    await assert.rejects(invalid.attempt(), { code: 'DRAFT_RESUME_UNVERIFIED' });
    assert.deepEqual(invalid.pasted, []);
  }
});

test('Ego 仅在已确认草稿 ID 后恢复 7050，相同草稿最多重开三次', async () => {
  for (const scenario of ['no_id', 'recovered', 'repeated']) {
    const driver = new EgoDraftPage({ page: () => ({}) }, '100');
    driver.draftId = scenario === 'no_id' ? null : '200';
    let reads = 0;
    driver.observeDraftSave = async (version, reject) => {
      assert.equal(version.draftId, driver.draftId);
      if (++reads === 2 && scenario === 'recovered') return { accepted: { draftId: '200', sequence: 2 }, pendingSequences: [] };
      reject(1, { response: { code: 7050 } });
      return { accepted: null, pendingSequences: [] };
    };
    driver.reopenDraft = async () => { driver.draftReopens++; return false; };
    const checkpoints = [];
    driver.persistCheckpoint = (id, checkpoint) => checkpoints.push({ id, checkpoint });
    const saving = driver.confirmSave('text', expected, true);
    if (scenario === 'recovered') {
      await saving;
      assert.equal(checkpoints[0].id, '200');
      assert.equal(checkpoints[0].checkpoint.stage, 'text');
      assert.deepEqual(checkpoints[0].checkpoint.snapshot, snapshot);
    } else {
      await assert.rejects(saving, { code: 'DRAFT_SAVE_7050_UNCONFIRMED' });
      assert.equal(checkpoints.length, 0);
    }
    assert.equal(driver.keepEditorOpen, true);
    assert.equal(driver.rejectedAutosave.response.code, 7050);
    assert.equal(driver.draftReopens, { no_id: 0, recovered: 1, repeated: 3 }[scenario]);
  }
});

test('重新启动后按已绑定账号和已有草稿 ID 只读报告缺失的图注', async () => {
  const state = { sources: [{ ready: true, uri: 'tos-test/1', caption: '' }], covers: [], html: '<p>正文</p>' };
  let storedId = '200';
  const detail = {
    url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=' + storedId,
    waitForURL: async () => {}, waitForFunction: async () => true,
    evaluate: async fn => {
      if (fn.name === 'readEgoMedia') return state;
      if (fn.name === 'inspectContent') return { structure: ['正文'], links: [], images: [] };
      return { challenge: false, login: false };
    },
  };
  const page = {
    goto: async () => {}, waitForSelector: async () => {}, waitForFunction: async () => true,
    waitForEvent: async () => detail,
    click: async (_selector, opts) => { assert.ok(['打开头条号草稿箱', '重开已保存的草稿'].includes(opts.label)); },
    evaluate: async fn => {
      if (fn.name === 'inspectIdentityLink') return { userId: '100' };
      if (fn.name === 'draftListState') return [1];
      return { challenge: false, login: false };
    },
  };
  let entry = { action: 'draft_save', article_id: '200', state: 'unverified' };
  const store = { read: () => entry, write: value => { entry = value; } };
  const reopen = () => executeArticle({ draft: true, account: 'fixture', reconcileOnly: true },
    { title: '模拟草稿', images: [{ marker: '图1' }] }, new EgoDraftPage({ page: () => page }, '100'), store);
  const matched = await reopen();
  assert.equal(matched.status, 'unverified');
  assert.deepEqual(matched.diagnostic.lookup.persisted.empty_caption_positions, [1]);
  assert.deepEqual(matched.progress.readback, { images: 1, filled_captions: 0, empty_caption_positions: [1] });
  assert.equal(matched.progress.draft_id, '200');
  storedId = '201';
  const wrongDraft = await reopen();
  assert.equal(wrongDraft.progress.readback, undefined);
  assert.equal(wrongDraft.progress.draft_id, '200');
  assert.equal(entry.article_id, '200');
});

test('waitForEditorIdle 等待保存状态就绪并在无保存冲突时即时返回', async () => {
  let calls = 0;
  const page = {
    waitForFunction: async fn => {
      calls++;
      globalThis.document = {
        querySelector: () => ({ textContent: calls === 1 ? '草稿保存中...' : '草稿已保存' }),
      };
      const idle = fn('.footer-draft-save .footer-tip-save');
      delete globalThis.document;
      return idle;
    },
  };
  await waitForEditorIdle(page);
  assert.equal(calls, 1);
  await waitForEditorIdle(null);
  await waitForEditorIdle({});
});

for (const missingImage of [false, true]) {
  test('插图回执确认后才填图注，7050 重开原稿' + (missingImage ? '缺图时交接' : '只补缺失图注'), async t => {
    const dir = mkdtempSync(join(tmpdir(), 'toutiao-caption-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'image.png');
    writeFileSync(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const title = '受控试稿';
    const image = { ...validateImage(path), caption: '模拟图注', marker: '图1' };
    const input = { title, images: [image], egoCover: [0], html: '<p>图1</p>' };
    const events = [];
    const checkpoints = [];
    const base = 'https://mp.toutiao.com/profile_v4/graphic/publish';
    const uri = 'tos-fixture/image-1';
    const src = 'https://p1-sign.toutiaoimg.com/' + uri + '?x-signature=test';
    function editor(reopened) {
      let caption = '';
      let url;
      const batches = [];
      const codes = new Map();
      function autosave(requestId, code) {
        const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';
        const body = { title, content: caption, save: 0, ...(requestId !== 'image' && { pgc_id: '200' }) };
        codes.set(requestId, code);
        batches.push([{ method: 'Network.requestWillBeSent', params: { requestId,
          request: { method: 'POST', url: endpoint, postData: JSON.stringify(body) } } }]);
        batches.push([{ method: 'Network.responseReceived', params: { requestId, response: { url: endpoint, status: 200 } } }]);
      }
      return {
        goto: async target => {
          assert.equal(target, reopened ? base + '?pgc_id=200' : base);
          url = target;
          events.push(reopened ? 'reopen-200' : 'new');
        },
        url: async () => url,
        click: async (_selector, { label }) => {
          if (label === '打开正文图片上传') {
            events.push('insert');
            autosave('image', 0);
          }
          if (label === '完成图片描述编辑') autosave('caption', reopened ? 0 : 7050);
        },
        keyboard: { paste: async value => {
          if (value === title) return;
          assert.equal(value, image.caption);
          assert.ok(checkpoints.includes('image_1'), '图注写入前必须已经收到插图的回执');
          events.push(reopened ? 'refill' : 'caption');
          caption = value;
        } },
        close: async () => events.push(reopened ? 'close-reopened' : 'close-original'),
        waitForSelector: async () => {}, waitForFunction: async () => {},
        events: async () => batches.shift() || [],
        cdp: async (command, params) => command === 'Network.getResponseBody'
          ? { body: JSON.stringify({ code: codes.get(params.requestId), data: { pgc_id: '200' } }) } : {},
        evaluate: async (fn, args) => {
          switch (fn.name) {
            case 'inspectIdentityLink': return { userId: '100' };
            case 'renderEgoHtml': return { positioned: [image.marker], positions: [0], links: [],
              parts: [{ slot: 0, html: input.html }] };
            case 'inspectContent': return { structure: [args], links: [], images: [] };
            case 'inspectSaveBody': return args.html === args.images[0].caption ? input.html : null;
            case 'selectImagePosition': case 'focused': return true;
            case 'imageUploadState': return 'inserted';
            case 'coverRadio': return [{ checked: true }];
            case 'readEgoMedia': return { html: input.html, mode: '单图', covers: [{ src, ready: true }],
              sources: reopened && missingImage ? [] : [{ src, uri, caption, ready: true }] };
            default:
              if (args?.footer) return { empty: true, automatic: true };
              if (args?.title) return { title, html: input.html };
              return { login: false, challenge: false };
          }
        },
      };
    }
    const original = editor(false);
    const driver = new EgoDraftPage({ page: () => original, newPage: async () => editor(true) }, '100');
    // Only skip the UI settle delay. Network polling, checkpoints and same-ID
    // recovery all run through the production driver.
    driver.measure = async (stage, run) => stage === 'draft_reopen_wait' ? undefined : run();
    const prepared = driver.prepare(input, (id, checkpoint) => {
      assert.equal(id, '200');
      checkpoints.push(checkpoint.stage);
    });
    if (missingImage) {
      await assert.rejects(prepared, { code: 'DRAFT_REOPEN_UNVERIFIED' });
      assert.equal(driver.keepEditorOpen, true);
      assert.equal(driver.page, original);
      assert.equal(driver.diagnose('editor').readback.body_images, 0);
      assert.deepEqual(events, ['new', 'insert', 'caption', 'reopen-200', 'close-reopened']);
      assert.deepEqual(checkpoints, ['image_1']);
    } else {
      const manifest = await prepared;
      assert.equal(manifest.egoMedia.images.length, 1);
      assert.equal(manifest.egoMedia.covers.length, 1);
      assert.deepEqual(events, ['new', 'insert', 'caption', 'reopen-200', 'close-original', 'refill']);
      assert.deepEqual(checkpoints, ['image_1', 'caption_1']);
    }
  });
}

test('inspectMainThreadFrames 在模拟主线程长卡顿期间继续等待直至帧率平稳', async () => {
  const savedRaf = globalThis.requestAnimationFrame;
  const savedPerf = globalThis.performance;
  let now = 0;
  let frame = 0;
  globalThis.performance = { now: () => now };
  globalThis.requestAnimationFrame = cb => {
    frame++;
    // 前 3 帧模拟 300ms 主线程卡顿，后续帧恢复到 16ms 正常响应
    now += frame <= 3 ? 300 : 16;
    cb();
  };
  try {
    const ok = await inspectMainThreadFrames({ quietMs: 64, maxFrameMs: 120, timeoutMs: 5000 });
    assert.equal(ok, true);
    assert.ok(frame >= 7, '必须跨过卡顿帧并连续采样足够平稳帧后才返回');
  } finally {
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.performance = savedPerf;
  }
});

for (const failIndex of [0, 2]) {
  test(`第 ${failIndex + 1} 张正文图插入遇 7050 后，重开旧稿核对前序进度并自动补传该图及图注`, async t => {
    const dir = mkdtempSync(join(tmpdir(), `toutiao-img-7050-${failIndex}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const count = failIndex + 1;
    const images = Array.from({ length: count }, (_, i) => {
      const p = join(dir, `img-${i + 1}.png`);
      writeFileSync(p, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, i]));
      return { ...validateImage(p), caption: `图注${i + 1}`, marker: `图${i + 1}` };
    });
    const title = '多图重开兜底试稿';
    const textPart = '<p>导语段落</p>';
    const fullHtml = textPart + images.map(img => `<p>${img.marker}</p>`).join('');
    const input = { title, images, egoCover: [0], html: fullHtml, content: '导语段落' };
    const base = 'https://mp.toutiao.com/profile_v4/graphic/publish';
    const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';
    const events = [];
    const checkpoints = [];

    // 模拟服务端已落库状态：每次 code=0 保存成功后推进
    let serverSources = [];
    let serverHtml = textPart;

    function createEditor(reopened) {
      let url = '';
      let localSources = reopened ? structuredClone(serverSources) : [];
      let localHtml = reopened ? serverHtml : '';
      let pendingInsertIndex = -1;
      const batches = [];
      const codes = new Map();
      let seq = 0;

      const stageHtmlFor = n => textPart + images.slice(0, n).map(img => `<p>${img.marker}</p>`).join('');
      function emitSave(tag, code) {
        const requestId = `${reopened ? 're' : 'orig'}-${tag}-${++seq}`;
        codes.set(requestId, code);
        const serialized = localSources.length ? JSON.stringify({ html: localHtml, sources: localSources }) : localHtml;
        if (code === 0) {
          serverSources = structuredClone(localSources);
          serverHtml = localHtml;
        }
        const body = { title, content: serialized, save: 0, ...(tag !== 'text' && { pgc_id: '300' }) };
        batches.push([
          { method: 'Network.requestWillBeSent', params: { requestId, request: { method: 'POST', url: endpoint, postData: JSON.stringify(body) } } },
          { method: 'Network.responseReceived', params: { requestId, response: { url: endpoint, status: 200 } } },
        ]);
      }

      return {
        goto: async target => {
          assert.equal(target, reopened ? `${base}?pgc_id=300` : base);
          url = target;
          events.push(reopened ? 'reopen-300' : 'open-blank');
        },
        url: async () => url,
        click: async (_selector, { label }) => {
          if (label === '打开正文图片上传') {
            pendingInsertIndex = localSources.length;
            // 重开后重新上传可能分配新的 web_uri，验证预期摘要同步更新
            const uri = `tos-fixture/img-${pendingInsertIndex + 1}${reopened ? '-reopened' : ''}`;
            const src = `https://p1-sign.toutiaoimg.com/${uri}?x-signature=test`;
            localSources.push({ src, uri, caption: '', ready: true });
            localHtml = stageHtmlFor(localSources.length);
            events.push(`${reopened ? 'reinsert' : 'insert'}-${pendingInsertIndex + 1}`);
            const shouldReject = !reopened && pendingInsertIndex === failIndex;
            emitSave(`image_${pendingInsertIndex + 1}`, shouldReject ? 7050 : 0);
          }
          if (label === '完成图片描述编辑') {
            emitSave(`caption_${localSources.length}`, 0);
          }
        },
        keyboard: {
          paste: async value => {
            if (value === title) return;
            if (typeof value === 'object' && value.html) {
              localHtml = textPart;
              events.push('paste-text');
              emitSave('text', 0);
              return;
            }
            localSources[localSources.length - 1].caption = value;
            events.push(`caption-${localSources.length}`);
          },
        },
        close: async () => events.push(reopened ? 'close-reopened' : 'close-original'),
        waitForSelector: async () => {},
        waitForFunction: async () => {},
        events: async () => batches.shift() || [],
        cdp: async (command, params) => command === 'Network.getResponseBody'
          ? { body: JSON.stringify({ code: codes.get(params.requestId), data: { pgc_id: '300' } }) } : {},
        evaluate: async (fn, args) => {
          switch (fn.name) {
            case 'inspectIdentityLink': return { userId: '100' };
            case 'renderEgoHtml': return {
              positioned: images.map(img => img.marker),
              positions: images.map((_, i) => i + 1),
              links: [],
              parts: [
                { slot: null, html: textPart, linkedHtml: textPart, text: '导语段落' },
                ...images.map((img, i) => ({ slot: i, html: `<p>${img.marker}</p>`, linkedHtml: `<p>${img.marker}</p>`, text: '' })),
              ],
            };
            case 'inspectContent': return { structure: [args], links: [], images: [] };
            case 'inspectSaveBody': {
              const parsed = JSON.parse(args.html);
              if (parsed.sources.length !== args.images.length) return null;
              const ok = parsed.sources.every((s, i) => s.uri === args.images[i].uri && s.caption === args.images[i].caption);
              return ok ? parsed.html : null;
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
              if (args?.footer) return { empty: true, automatic: true };
              if (args?.title) return { title, html: localHtml };
              return { login: false, challenge: false };
          }
        },
      };
    }

    const original = createEditor(false);
    const driver = new EgoDraftPage({ page: () => original, newPage: async () => createEditor(true) }, '100');
    const manifest = await driver.prepare(input, (id, cp) => {
      assert.equal(id, '300');
      checkpoints.push(cp.stage);
    });
    assert.equal(manifest.egoMedia.images.length, count);
    assert.equal(manifest.egoMedia.covers.length, 1);
    assert.equal(driver.draftReopens, 1);
    assert.ok(events.includes(`reinsert-${failIndex + 1}`));
    if (failIndex === 0) {
      assert.deepEqual(checkpoints, ['text', 'image_1', 'caption_1']);
    } else {
      assert.deepEqual(checkpoints, ['text', 'image_1', 'caption_1', 'image_2', 'caption_2', 'image_3', 'caption_3']);
    }
  });
}

test('第 3 张图插入遇 7050 重开时若连已确认的第 2 张图也缺失，则拒绝补传并交接原编辑页', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-img3-regression-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'img.png');
  writeFileSync(p, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const image = validateImage(p);
  const driver = new EgoDraftPage({
    page: () => ({ evaluate: async () => ({ userId: '100' }), close: async () => { throw new Error('不应关闭原编辑页'); } }),
    newPage: async () => ({
      goto: async () => {},
      url: async () => 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=300',
      waitForFunction: async () => {},
      close: async () => {},
      evaluate: async (fn, args) => {
        if (fn.name === 'readEgoMedia') {
          // 仅剩 1 张图，少于 image_3 所需的 2 张前序已确认配图
          return { html: '<p>正文</p><p>图1</p>', sources: [{ uri: 'tos-fixture/1', caption: '一', ready: true }], covers: [] };
        }
        if (fn.name === 'inspectContent') return { structure: [args], links: [], images: [] };
        if (args?.title) return { title: '试稿', html: '<p>正文</p><p>图1</p>' };
        return { login: false, challenge: false };
      },
    }),
  }, '100');
  driver.editing = true;
  driver.draftId = '300';
  driver.mediaParams = { markers: ['图1', '图2', '图3'] };
  driver.observeDraftSave = async (_expected, reject) => {
    reject(1, { response: { code: 7050 } }, '300');
    return { accepted: null, pendingSequences: [] };
  };
  const expected3 = {
    title: '试稿',
    snapshot: contentSnapshot({ structure: ['<p>正文</p><p>图1</p><p>图2</p><p>图3</p>'], links: [], images: [] }),
    images: [
      { uri: 'tos-fixture/1', caption: '一', marker: '图1' },
      { uri: 'tos-fixture/2', caption: '二', marker: '图2' },
      { uri: 'tos-fixture/3', caption: '', marker: '图3' },
    ],
  };
  await assert.rejects(
    driver.confirmSave('image_3', expected3, true, {
      previousSnapshot: contentSnapshot({ structure: ['<p>正文</p><p>图1</p><p>图2</p>'], links: [], images: [] }),
      priorSources: expected3.images.slice(0, 2),
      image: { ...image, caption: '三', marker: '图3' },
      position: 3,
    }),
    { code: 'DRAFT_REOPEN_UNVERIFIED' },
  );
  assert.equal(driver.keepEditorOpen, true);
  assert.equal(driver.diagnose('editor').readback.body_images, 1);
});

test('首图上传遇面板报错（IMAGE_UPLOAD_PANEL_FAILED）时，在有已确认草稿 ID 下自动重开原草稿并补传成功', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'toutiao-img1-panel-recover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = join(dir, 'img-1.png');
  writeFileSync(p, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 7]));
  const image = { ...validateImage(p), caption: '首图图注', marker: '图1' };
  const title = '首图上传失败自动重开试稿';
  const textPart = '<p>导语段落</p>';
  const fullHtml = `${textPart}<p>${image.marker}</p>`;
  const input = { title, images: [image], egoCover: [0], html: fullHtml, content: '导语段落' };
  const base = 'https://mp.toutiao.com/profile_v4/graphic/publish';
  const endpoint = 'https://mp.toutiao.com/mp/agw/article/publish';
  const events = [];
  const checkpoints = [];
  let serverSources = [];
  let serverHtml = textPart;

  function createEditor(reopened) {
    let url = '';
    let localSources = reopened ? structuredClone(serverSources) : [];
    let localHtml = reopened ? serverHtml : '';
    const batches = [];
    const codes = new Map();
    let seq = 0;
    function emitSave(tag) {
      const requestId = `${reopened ? 're' : 'orig'}-${tag}-${++seq}`;
      codes.set(requestId, 0);
      const serialized = localSources.length ? JSON.stringify({ html: localHtml, sources: localSources }) : localHtml;
      serverSources = structuredClone(localSources);
      serverHtml = localHtml;
      const body = { title, content: serialized, save: 0, ...(tag !== 'text' && { pgc_id: '305' }) };
      batches.push([
        { method: 'Network.requestWillBeSent', params: { requestId, request: { method: 'POST', url: endpoint, postData: JSON.stringify(body) } } },
        { method: 'Network.responseReceived', params: { requestId, response: { url: endpoint, status: 200 } } },
      ]);
    }
    return {
      goto: async target => {
        assert.equal(target, reopened ? `${base}?pgc_id=305` : base);
        url = target;
        events.push(reopened ? 'reopen-305' : 'open-blank');
      },
      url: async () => url,
      setInputFiles: async () => { events.push(reopened ? 'reupload-file' : 'upload-file'); },
      click: async (_selector, { label }) => {
        if (label === '打开正文图片上传') {
          events.push(reopened ? 'reopen-click-upload' : 'click-upload');
          if (reopened) {
            const uri = 'tos-fixture/img-1-reopened';
            localSources.push({ src: `https://p1-sign.toutiaoimg.com/${uri}?x-signature=test`, uri, caption: '', ready: true });
            localHtml = fullHtml;
            emitSave('image_1');
          }
        }
        if (label === '完成图片描述编辑') emitSave('caption_1');
      },
      keyboard: {
        paste: async value => {
          if (value === title) return;
          if (typeof value === 'object' && value.html) {
            localHtml = textPart;
            events.push('paste-text');
            emitSave('text');
            return;
          }
          localSources[0].caption = value;
          events.push('paste-caption');
        },
      },
      close: async () => events.push(reopened ? 'close-reopened' : 'close-original'),
      waitForSelector: async () => {},
      waitForFunction: async () => {},
      events: async () => batches.shift() || [],
      cdp: async (command, params) => command === 'Network.getResponseBody'
        ? { body: JSON.stringify({ code: codes.get(params.requestId), data: { pgc_id: '305' } }) } : {},
      evaluate: async (fn, args) => {
        switch (fn.name) {
          case 'inspectIdentityLink': return { userId: '100' };
          case 'renderEgoHtml': return {
            positioned: [image.marker], positions: [1], links: [],
            parts: [
              { slot: null, html: textPart, linkedHtml: textPart, text: '导语段落' },
              { slot: 0, html: `<p>${image.marker}</p>`, linkedHtml: `<p>${image.marker}</p>`, text: '' },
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
          case 'imageUploadState':
            if (!reopened) return args.phase === 'file' ? { status: 'file_ready' } : { status: 'panel_upload_failed', panel_text: '图片上传失败' };
            return { status: 'inserted' };
          case 'coverRadio': return [{ checked: true }];
          case 'readEgoMedia': return {
            html: localHtml, mode: '单图',
            covers: localSources.length ? [{ src: localSources[0].src, ready: true }] : [],
            sources: structuredClone(localSources),
          };
          default:
            if (args?.footer) return { empty: true, automatic: true };
            if (args?.title) return { title, html: localHtml };
            return { login: false, challenge: false };
        }
      },
    };
  }

  const original = createEditor(false);
  const driver = new EgoDraftPage({ page: () => original, newPage: async () => createEditor(true) }, '100');
  const manifest = await driver.prepare(input, (_id, cp) => checkpoints.push(cp.stage));
  assert.equal(manifest.egoMedia.images.length, 1);
  assert.equal(driver.draftReopens, 1);
  assert.deepEqual(driver.recoveryReasons, [{ stage: 'image_1', reason: 'IMAGE_UPLOAD_PANEL_FAILED', branch: 'panel_upload_failed' }]);
  assert.deepEqual(checkpoints, ['text', 'image_1', 'caption_1']);
  assert.ok(events.includes('reopen-305'));
});
