import { setTimeout as pause } from 'node:timers/promises';
import { join } from 'node:path';
import { getAccountDir, readPrivateJson } from './account-store.js';
import { publicationOperationKey } from './operation-store.js';
import { batchLimit, createDraftQueue } from './draft-queue.js';
import { runEgo } from './ego-runtime.js';
import { fail } from './errors.js';
import { failureResult, makeResult } from './result.js';

const FATAL_PUBLISH_ERRORS = new Set([
  'AUTH_REQUIRED', 'IDENTITY_UNAVAILABLE', 'MANUAL_VERIFICATION_REQUIRED',
  'ACCOUNT_MISMATCH', 'DRAFT_BINDING_CHANGED', 'EGO_ACCOUNT_UNBOUND',
  'EGO_PROFILE_UNAVAILABLE', 'EGO_NOT_INSTALLED', 'ACCOUNT_BUSY',
  'PUBLISH_ACCOUNT_NAME_MISMATCH', 'EGO_RUNTIME_TIMEOUT',
]);

export async function publicationAction(action, opts, { queue = createDraftQueue(), browser = runEgo } = {}) {
  const resultOpts = { ...opts, action: 'publication_' + action };
  try {
    if (!opts.account) fail('ACCOUNT_REQUIRED', '请显式指定目标账号');
    const job = queue.verifiedTask(opts.account, opts.taskId);
    try { return await browser('publishVerifiedDraft', { action, opts: resultOpts, job }); }
    catch (error) {
      return makeResult(resultOpts, { ...failureResult(resultOpts, error), task_id: job.id,
        status: 'unverified', message: '发表运行结果待核对，请使用原任务编号回查' });
    }
  } catch (error) {
    return failureResult(resultOpts, error, { task_id: opts.taskId ?? null });
  }
}

export async function publicationBatchAction(opts, {
  queue = createDraftQueue(),
  browser = runEgo,
  sleep = ms => pause(ms),
} = {}) {
  const resultOpts = { ...opts, action: 'publication_batch' };
  try {
    if (!opts.account) fail('ACCOUNT_REQUIRED', '批量发表必须显式指定目标账号');
    if (!opts.expectName) fail('EXPECT_NAME_REQUIRED', '批量发表必须显式指定 --expect-name 核对目标头条号显示名');
    const rawIds = typeof opts.taskIds === 'string'
      ? opts.taskIds.split(',').map(v => v.trim()).filter(Boolean)
      : (Array.isArray(opts.taskIds) ? opts.taskIds : []);
    if (!rawIds.length && !opts.fromVerified) {
      fail('PUBLICATION_ARGUMENT_INVALID', '请通过 --task-ids 显式指定任务编号列表，或传 --from-verified 选取本账号已核对草稿');
    }
    const limit = batchLimit(opts.limit, opts.fromVerified ? 5 : null);
    const jobs = queue.verifiedTasks(opts.account, { ids: rawIds.length ? rawIds : null, limit });
    const continueOnError = Boolean(opts.continueOnError);
    const maxConsecutiveFailures = Number.isInteger(Number(opts.maxConsecutiveFailures)) && Number(opts.maxConsecutiveFailures) > 0
      ? Number(opts.maxConsecutiveFailures) : 2;
    const delayMs = Number.isFinite(Number(opts.delayMs)) && Number(opts.delayMs) > 0 ? Number(opts.delayMs) : 0;
    const jitterMs = Number.isFinite(Number(opts.jitterMs)) && Number(opts.jitterMs) > 0 ? Number(opts.jitterMs) : 0;

    const tasks = [];
    let consecutiveFailures = 0;
    let stoppedReason = null;
    for (const [index, job] of jobs.entries()) {
      if (index > 0 && (delayMs > 0 || jitterMs > 0)) {
        const waitMs = delayMs + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
        if (waitMs > 0) await sleep(waitMs);
      }
      const itemOpts = {
        ...opts,
        taskId: job.id,
        action: 'publication_submit',
        closeOnFailure: continueOnError,
      };
      let res;
      try {
        res = await browser('publishVerifiedDraft', { action: 'submit', opts: itemOpts, job });
      } catch (error) {
        res = makeResult(itemOpts, { ...failureResult(itemOpts, error), task_id: job.id,
          status: 'unverified', message: '发表运行结果待核对，请使用原任务编号回查' });
      }
      tasks.push({
        task_id: job.id,
        title: job.title,
        success: Boolean(res?.success),
        status: res?.status || 'unverified',
        verified: Boolean(res?.verified),
        article_id: res?.article_id ?? null,
        url: res?.url ?? null,
        published_at: res?.published_at ?? null,
        error_code: res?.error_code ?? null,
        message: res?.message || '',
      });
      const ok = Boolean(res?.success) && ['published', 'submitted', 'reviewing'].includes(res?.status);
      if (ok) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures++;
        const code = res?.error_code;
        if (!continueOnError) {
          stoppedReason = code || res?.status || 'FAILED';
          break;
        }
        if (FATAL_PUBLISH_ERRORS.has(code)) {
          stoppedReason = `FATAL_${code}`;
          break;
        }
        if (consecutiveFailures >= maxConsecutiveFailures) {
          stoppedReason = 'CIRCUIT_BREAKER_CONSECUTIVE_FAILURES';
          break;
        }
      }
    }

    const summary = {
      total: jobs.length,
      processed: tasks.length,
      published: tasks.filter(t => t.status === 'published').length,
      submitted: tasks.filter(t => t.status === 'submitted').length,
      reviewing: tasks.filter(t => t.status === 'reviewing').length,
      unverified: tasks.filter(t => t.status === 'unverified').length,
      failed: tasks.filter(t => !t.success && t.status !== 'unverified').length,
      skipped: Math.max(0, jobs.length - tasks.length),
      stopped_reason: stoppedReason,
    };
    const hasUnverified = summary.unverified > 0;
    const hasFailed = summary.failed > 0 || summary.skipped > 0;
    const status = hasUnverified ? 'unverified' : hasFailed ? 'failed' : 'completed';
    return makeResult(resultOpts, {
      success: status === 'completed',
      status,
      verified: summary.total > 0 && summary.published === summary.total,
      summary,
      tasks,
      message: status === 'completed'
        ? `按序完成 ${summary.processed}/${summary.total} 篇草稿正式发布提交`
        : `批量发布已处理 ${summary.processed}/${summary.total} 篇（停止原因：${stoppedReason || status}）`,
    });
  } catch (error) {
    return failureResult(resultOpts, error);
  }
}

export function publicationReceipts(opts, { queue = createDraftQueue(), read = readPrivateJson } = {}) {
  const action = 'publication_receipts';
  if (!opts.account) fail('ACCOUNT_REQUIRED', '请显式指定目标账号');
  const operations = join(getAccountDir(opts.account), 'operations');
  const receipts = queue.verifiedTasks(opts.account).flatMap(job => {
    const id = String(job.result.article_id);
    const entry = read(join(operations, publicationOperationKey(id) + '.json'));
    const receipt = entry?.result;
    if (entry?.action !== 'publication' || entry.state !== 'published' ||
        entry.binding !== job.binding || entry.signature !== job.signature || entry.draft_id !== id ||
        receipt?.status !== 'published' || receipt.verified !== true || receipt.success !== true ||
        receipt.account !== opts.account || receipt.task_id !== job.id) return [];
    const { account, task_id, status, verified, success, article_id, url, published_at } = receipt;
    return [{ account, task_id, status, verified, success, article_id, url, published_at }];
  });
  return makeResult({ ...opts, action }, { success: true, status: 'completed', receipts });
}
