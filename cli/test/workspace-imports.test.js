import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateJson } from '../src/account-store.js';
import { prepareArticle } from '../src/article-input.js';
import { createWorkspaceData } from '../src/workspace-data.js';
import { createWorkspaceServer } from '../src/workspace-server.js';

async function setup(t) {
  const baseDir = mkdtempSync(join(tmpdir(), 'toutiao-import-test-'));
  const bind = (alias, userId) => writePrivateJson(join(baseDir, 'accounts', alias, 'meta.json'), { userId, egoProfileId: alias });
  bind('alpha', '100');
  bind('beta', '200');
  const saves = [];
  const opens = [];
  const data = createWorkspaceData({ baseDir, publish: async opts => {
    const input = prepareArticle(opts);
    assert.equal(input.signature, opts.expectedSignature);
    saves.push({ ...opts, input });
    return opts.reconcileOnly ? { success: true, account: opts.account, action: 'draft_save', verified: true, status: 'draft_saved',
      url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=42', article_id: '42' }
      : { status: 'unverified', error_code: 'PERSISTENCE_UNVERIFIED', progress: {
        stage: 'verify', step: 'verify_list_record', editing_started: true, draft_id: '42',
        last_confirmed: 'image_2', total_images: input.images.length,
        readback: { images: 1, filled_captions: 0, empty_caption_positions: [1] },
      } };
  }, browser: async (method, payload) => { opens.push({ method, payload }); return { success: true }; } });
  const server = createWorkspaceServer(data);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(baseDir, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const account = 'beta';
  const binding = data.overview().accounts.find(item => item.account === account).binding;
  const post = async (path, payload, originHeader = origin) => {
    const multipart = payload instanceof FormData;
    const result = await fetch(origin + '/api/' + path, { method: 'POST', headers: {
      Origin: originHeader, ...(multipart ? {} : { 'Content-Type': 'application/json' }),
    }, body: multipart ? payload : JSON.stringify(payload) });
    return result.json();
  };
  function form(markdown, paths = [], mode = 'files') {
    const value = new FormData();
    for (const [key, field] of Object.entries({ account, binding, mode })) value.append(key, field);
    value.append('article', new Blob([markdown]), '稿件.md');
    for (const path of paths) {
      value.append('path', path);
      value.append('image', new Blob([Buffer.from([137,80,78,71,13,10,26,10,0])]), 'image.png');
    }
    return value;
  }
  return { baseDir, data, bind, saves, opens, origin, account, binding, post, form };
}

test('工作台从图文预览、指定账号单篇存稿到只读回查和打开，任务跨预览持久化', async t => {
  const { baseDir, data, saves, opens, origin, account, binding, post, form } = await setup(t);
  const input = form('# 运营试稿\n\n开头\n\n![图注甲](figs/a.png)\n\n结尾', ['a.png', '额外 (1).png']);
  const preview = await post('preview', input);
  assert.equal(preview.images, 2);
  assert.equal(preview.cover, 1);
  const page = await fetch(origin + '/preview/' + preview.id);
  assert.match(page.headers.get('content-security-policy'), /sandbox/);
  const html = await page.text();
  assert.match(html, /封面预览/);
  assert.match(html, /开头[\s\S]+caption">图注甲[\s\S]+结尾[\s\S]+caption">额外 \(1\)/);
  assert.deepEqual(saves, []);
  assert.deepEqual(opens, []);
  const task = await post('register', { account, id: preview.id });
  assert.equal(task.status, 'pending');
  assert.equal((await post('register', { account, id: preview.id })).id, task.id);
  assert.equal(readdirSync(join(baseDir, 'workspace-imports')).length, 1);
  const run = { account, binding, id: task.id, previewId: preview.id };
  const failed = await post('run-task', run);
  assert.equal(failed.status, 'unverified');
  assert.equal(failed.draft_url, null);
  assert.deepEqual(failed.progress.readback, { images: 1, filled_captions: 0, empty_caption_positions: [1] });
  assert.match(failed.message, /上次确认已存第 2 张图。.*重开读到 1\/2 张图/);
  const refreshed = await (await fetch(origin + '/api/workspace')).json();
  const row = refreshed.accounts.find(item => item.account === account).tasks.find(item => item.id === task.id);
  assert.deepEqual(row.progress, failed.progress);
  assert.equal(row.message, failed.message);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].account, 'beta');
  assert.equal(saves[0].reconcileOnly, false);
  assert.equal((await post('open-draft', { account, key: 'task:' + task.id })).error_code, 'DRAFT_LIST_CHANGED');
  data.imports.close();
  assert.equal((await post('run-task', { ...run, reconcileOnly: true })).verified, true);
  assert.equal(saves[1].reconcileOnly, true);
  assert.equal((await post('open-draft', { account, key: 'task:' + task.id })).success, true);
  assert.deepEqual(opens, [{ method: 'openWorkspaceDraft', payload: { profileId: 'beta', expectedUserId: '200',
    draft: { id: '42', title: '运营试稿' } } }]);
});

test('缺图、跨目录同名、换号、来源不符和失效预览均不触发存稿', async t => {
  const { account, binding, post, form, bind, saves } = await setup(t);
  const md = '# 两处配图\n\n![甲](a/p.png)\n\n![乙](b/p.png)';
  assert.equal((await post('preview', form(md))).error_code, 'MISSING_IMAGE');
  assert.equal((await post('preview', form(md, ['p.png']))).error_code, 'AMBIGUOUS_IMAGE');
  assert.deepEqual((await post('image-paths', form(md))).paths, ['a/p.png', 'b/p.png']);
  const folder = form(md, ['a/p.png', 'b/p.png', 'unused.png'], 'folder');
  assert.equal((await post('preview', folder, 'https://example.org')).error_code, 'ORIGIN_FORBIDDEN');
  const preview = await post('preview', folder);
  assert.equal(preview.images, 2);
  assert.equal((await post('register', { account: 'alpha', id: preview.id })).error_code, 'ACCOUNT_MISMATCH');
  const task = await post('register', { account, id: preview.id });
  assert.equal((await post('run-task', { account, binding, id: task.id })).error_code, 'PREVIEW_EXPIRED');
  bind(account, '300');
  assert.equal((await post('register', { account, id: preview.id })).error_code, 'DRAFT_BINDING_CHANGED');
  assert.equal((await post('run-task', { account, binding, id: task.id, previewId: preview.id })).error_code, 'DRAFT_BINDING_CHANGED');
  assert.deepEqual(saves, []);
});

test('重新导入原路径已经失效的队列稿件保留任务编号与回查模式', async t => {
  const { account, binding, baseDir, post, form, saves } = await setup(t);
  const md = '# 更新路径\n\n测试内容';
  const register = async () => {
    const preview = await post('preview', form(md));
    const task = await post('register', { account, id: preview.id });
    return { account, binding, id: task.id, previewId: preview.id };
  };
  const first = await register();
  assert.equal((await post('run-task', first)).status, 'unverified');
  const savedPath = saves[0].contentFile;
  assert.equal(savedPath.startsWith(join(baseDir, 'workspace-imports') + '/'), true);
  rmSync(savedPath);
  const second = await register();
  assert.equal(second.id, first.id);
  assert.equal((await post('run-task', second)).status, 'verified');
  assert.equal(saves[1].reconcileOnly, true);
  assert.notEqual(saves[1].contentFile, savedPath);
});
