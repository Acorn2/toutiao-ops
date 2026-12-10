import { join } from 'node:path';
import { prepareAccount, ensurePrivateDir, readPrivateJson, writePrivateJson } from './account-store.js';
import { fail } from './errors.js';
import { acquireAccountLock, acquireArticleLock } from './account-lock.js';
import { digest } from './article-records.js';

export const publicationOperationKey = draftId => digest('publication:' + draftId);

export function openOperation(account, signature) {
  const release = acquireAccountLock(account, 'article');
  try {
    const dir = ensurePrivateDir(join(prepareAccount(account), 'operations'));
    const store = openOperationAt(dir, signature);
    return { ...store, close() { try { store.close(); } finally { release(); } } };
  } catch (error) { release(); throw error; }
}

export function openOperationAt(dir, signature) {
  if (!/^[a-f0-9]{64}$/.test(signature)) fail('INVALID_OPERATION_KEY', '操作记录键必须是内容 SHA-256');
  ensurePrivateDir(dir);
  const path = join(dir, `${signature}.json`);
  const close = acquireArticleLock(join(dir, 'article.lock'));
  return { read: () => readPrivateJson(path), write: entry => writePrivateJson(path, entry), close };
}
