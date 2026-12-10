import { isAbsolute } from 'node:path';
import { assertEgoDraftInput, prepareArticle } from './article-input.js';
import { fail } from './errors.js';
import { failureResult } from './result.js';

function response(account, fields) {
  return { schema_version: 1, success: false, status: 'failed', verified: false, account: account ?? null,
    title: null, task_id: null, draft_url: null, error_code: null, message: '', ...fields };
}

export function draftFailure(opts, error, fields) {
  const { error_code, message } = failureResult({}, error);
  return response(opts.account, { error_code, message, progress: { stage: 'input' }, ...fields });
}

export async function draftAction(action, opts) {
  const { account, contentFile, taskId } = opts;
  let task;
  let dispatched = false;
  let stage = 'input';
  try {
    if (action !== 'validate' && !account) fail('ACCOUNT_REQUIRED', '请显式指定目标账号');
    if (!['reconcile', 'resume'].includes(action) && (!contentFile || !isAbsolute(contentFile))) {
      fail('INVALID_CONTENT_FILE', '请提供稿件的绝对路径');
    }
    if (action === 'validate') {
      const input = prepareArticle({ account, contentFile, dryRun: true });
      assertEgoDraftInput(input);
      return response(account, { success: true, status: 'validated', title: input.title,
        image_count: input.images.length, message: '稿件与配图通过本地校验' });
    }
    const { createDraftQueue, isJobId } = await import('./draft-queue.js');
    stage = 'queue';
    const queue = createDraftQueue();
    if (action === 'submit') {
      // A caller may deliver the identical version from another directory after a lost response.
      ({ task } = await queue.add({ account, contentFile, guardRebound: true }, () => contentFile));
    } else if (['reconcile', 'resume'].includes(action) && isJobId(taskId)) {
      task = { id: taskId };
    } else {
      fail('DRAFT_JOB_INVALID', '请提供有效的草稿任务编号');
    }
    dispatched = true;
    const result = await queue.run({
      account, id: task.id,
      reconcileOnly: action === 'reconcile',
      resume: action === 'resume',
    });
    const [row] = result.tasks;
    const verified = row.status === 'verified' && row.verified && !!row.draft_url;
    const status = verified ? 'draft_saved' : row.status === 'blocked' ? 'failed' : 'unverified';
    return response(account, { success: verified, status, verified, title: row.title, task_id: row.id,
      draft_url: verified ? row.draft_url : null, error_code: row.error_code, ...(row.progress && { progress: row.progress }),
      message: verified ? '草稿已重开核对' : row.message || row.next || '请核查草稿任务' });
  } catch (error) {
    task = error.task || task;
    const beforeRun = ['DRAFT_QUEUE_BUSY', 'DRAFT_JOB_NOT_FOUND', 'DRAFT_BINDING_CHANGED'].includes(error.code);
    const uncertain = ['running', 'unverified'].includes(task?.status) || (dispatched && !beforeRun);
    return draftFailure(opts, error, { status: uncertain ? 'unverified' : 'failed',
      task_id: task?.id ?? null, title: task?.title ?? null, progress: { stage } });
  }
}
