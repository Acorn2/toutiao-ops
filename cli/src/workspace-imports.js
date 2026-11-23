import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { Marked } from 'marked';
import { ensurePrivateDir } from './account-store.js';
import { MAX_IMAGE_BYTES, prepareArticle } from './article-input.js';
import { buildPreviewHtml } from './article-preview.js';
import { fail } from './errors.js';

const imageName = /\.(png|jpe?g|webp)$/i;
const MAX_PREVIEWS = 6;
const LIFETIME = 30 * 60 * 1000;

function localName(path) {
  if (typeof path !== 'string' || !path || path.length > 1024 || /[\\:\x00-\x1f]/.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) {
    fail('INVALID_IMAGE_PATH', '请使用稿件目录内的相对文件名');
  }
  return path.normalize('NFC');
}

async function readManuscript(form) {
  const file = form.get('article');
  if (!file || typeof file === 'string' || !/\.md$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
    fail('INVALID_CONTENT_FILE', '请选择不超过 2 MiB 的 Markdown 文件');
  }
  const name = localName(file.name);
  if (name.includes('/')) fail('INVALID_CONTENT_FILE', '稿件名称无效');
  let markdown;
  try { markdown = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { fail('INVALID_ENCODING', '稿件须为 UTF-8 编码'); }

  return { name, markdown };
}

function imagePaths(markdown) {
  const refs = new Set();
  const parser = new Marked({ gfm: true });
  parser.walkTokens(parser.lexer(markdown), token => {
    if (token.type !== 'image') return;
    let path;
    try { path = decodeURIComponent(token.href); } catch { fail('INVALID_IMAGE_PATH', '正文图片路径编码无效'); }
    if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(path)) fail('INVALID_IMAGE_PATH', '配图引用须位于稿件目录内');
    refs.add(localName(posix.normalize(path)));
  });
  return refs;
}

async function stageFiles(dir, form) {
  let { name, markdown } = await readManuscript(form);
  const images = form.getAll('image');
  const paths = form.getAll('path');
  if (images.length !== paths.length || images.length > 100) fail('INVALID_IMAGE', '请为每张配图提供名称，最多选择 100 张');
  const selected = new Map();
  const folder = form.get('mode') === 'folder';
  for (const [index, image] of images.entries()) {
    const path = localName(paths[index]);
    if (typeof image === 'string' || !imageName.test(path) || (!folder && path.includes('/'))
      || selected.has(path) || image.size > MAX_IMAGE_BYTES) fail('INVALID_IMAGE', '配图须为不同名的 PNG、JPEG 或 WebP 文件，每张不超过 10 MiB');
    selected.set(path, image);
  }

  const used = new Set();
  const destinations = new Map();
  for (const path of imagePaths(markdown)) {
    const key = folder ? path : basename(path);
    if (!selected.has(key)) fail('MISSING_IMAGE', `缺少配图「${path}」，请补选该图片或选择稿件文件夹。`);
    if (!folder && used.has(key)) fail('AMBIGUOUS_IMAGE', `多个目录引用同名图片「${key}」，请选择稿件文件夹以区分。`);
    used.add(key);
    destinations.set(path, selected.get(key));
  }
  // Files selected individually are intentional additions. A folder can also contain unrelated assets.
  if (!folder) {
    for (const [path, image] of selected) {
      if (used.has(path)) continue;
      destinations.set(path, image);
      const href = encodeURIComponent(path).replace(/[()]/g, char => '%' + char.charCodeAt(0).toString(16));
      markdown += `\n\n![](${href})\n`;
    }
  }
  for (const [path, image] of destinations) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, Buffer.from(await image.arrayBuffer()), { flag: 'wx', mode: 0o600 });
  }
  const contentFile = join(dir, name);
  writeFileSync(contentFile, markdown, { flag: 'wx', mode: 0o600 });
  return contentFile;
}

export function createWorkspaceImports({ baseDir, queue, currentBinding }) {
  const previews = new Map();

  function discard(id) {
    const item = previews.get(id);
    if (!item) return;
    clearTimeout(item.timer);
    previews.delete(id);
    rmSync(item.dir, { recursive: true, force: true });
  }

  function checkBinding(account, form) {
    const binding = currentBinding(account);
    if (!binding || form.get('binding') !== binding) fail('DRAFT_BINDING_CHANGED', '账号绑定已变化，请刷新工作台');
    return binding;
  }

  async function referenced(account, form) {
    checkBinding(account, form);
    const { markdown } = await readManuscript(form);
    return { paths: [...imagePaths(markdown)] };
  }

  async function preview(account, form) {
    const binding = checkBinding(account, form);
    const dir = mkdtempSync(join(tmpdir(), 'toutiao-preview-'));
    try {
      const sourceDir = ensurePrivateDir(join(dir, 'source'));
      const contentFile = await stageFiles(sourceDir, form);
      const opts = { account, contentFile, draft: true };
      const input = prepareArticle(opts);
      writeFileSync(join(dir, 'preview.html'), buildPreviewHtml(input, { draftLayout: true }), { flag: 'wx', mode: 0o600 });
      if (previews.size >= MAX_PREVIEWS) discard(previews.keys().next().value);
      const id = randomUUID();
      const timer = setTimeout(() => discard(id), LIFETIME);
      timer.unref();
      previews.set(id, { account, dir, binding, signature: input.signature, opts, timer });
      return { id, title: input.title, images: input.images.length, cover: input.egoCover.length ? 1 : null };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  function get(id) {
    const item = previews.get(id);
    if (!item) fail('PREVIEW_EXPIRED', '预览已过期，请重新预览稿件');
    if (currentBinding(item.account) !== item.binding) fail('DRAFT_BINDING_CHANGED', '账号绑定已变化，请刷新并重新预览');
    return item;
  }

  async function register(account, id) {
    const item = get(id);
    if (item.account !== account) fail('ACCOUNT_MISMATCH', '请选择预览时的账号');
    // Only newly registered jobs need durable source files for later reconciliation.
    const result = await queue.add({ ...item.opts, expectedBinding: item.binding, expectedSignature: item.signature }, () => {
      const dest = mkdtempSync(join(ensurePrivateDir(join(baseDir, 'workspace-imports')), 'article-'));
      try { cpSync(dirname(item.opts.contentFile), dest, { recursive: true }); }
      catch (error) {
        rmSync(dest, { recursive: true, force: true });
        throw error;
      }
      return join(dest, basename(item.opts.contentFile));
    });
    item.taskId = result.task.id;
    return result.task;
  }
  function requireRegistered(account, previewId, taskId) {
    const item = get(previewId);
    if (item.account !== account || item.taskId !== taskId) fail('INVALID_REQUEST', '请选择已预览的稿件');
  }

  return { preview, register, referenced, requireRegistered,
    document: id => readFileSync(join(get(id).dir, 'preview.html')),
    close: () => { for (const id of previews.keys()) discard(id); },
  };
}
