import { createDraftQueue } from './draft-queue.js';
import { runEgo } from './ego-runtime.js';
import { fail } from './errors.js';
import { failureResult, makeResult } from './result.js';

export async function publicationAction(action, opts) {
  const resultOpts = { ...opts, action: 'publication_' + action };
  try {
    if (!opts.account) fail('ACCOUNT_REQUIRED', '请显式指定目标账号');
    const job = createDraftQueue().verifiedTask(opts.account, opts.taskId);
    try { return await runEgo('publishVerifiedDraft', { action, opts: resultOpts, job }); }
    catch (error) {
      return makeResult(resultOpts, { ...failureResult(resultOpts, error), task_id: job.id,
        status: 'unverified', message: '发表运行结果待核对，请使用原任务编号回查' });
    }
  } catch (error) {
    return failureResult(resultOpts, error, { task_id: opts.taskId ?? null });
  }
}
