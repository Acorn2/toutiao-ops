import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { acquireAccountLock, withAccountLock } from './account-lock.js';
import { BASE_DIR, PRIVATE_JSON_LIMIT, assertLocalPath, egoBindingKey, ensurePrivateDir, listAccounts, readAccountMeta, readPrivateJson, validateAccount, writePrivateJson, writePrivateText } from './account-store.js';
import { assertEgoDraftInput, prepareArticle } from './article-input.js';
import { recordId } from './article-records.js';
import { publishArticle } from './publish-article.js';
import { failureResult, redact } from './result.js';
import { fail, OperationError } from './errors.js';
import { describeDraftProgress } from './draft-progress.js';
import { renderDraftOverview } from './draft-overview.js';
import { runEgo } from './ego-runtime.js';

const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const isJobId = value => typeof value === 'string' && JOB_ID.test(value);
export function batchLimit(value, defaultLimit = null) {
  if (value === undefined) return defaultLimit;
  const limit = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(limit) || limit < 1) {
    fail('INVALID_LIMIT', '--limit 必须为正的安全整数');
  }
  return limit;
}

const STAGES = ['pending', 'running', 'verified', 'blocked', 'unverified'];
const FATAL_BATCH_ERRORS = new Set([
  'AUTH_REQUIRED', 'IDENTITY_UNAVAILABLE', 'MANUAL_VERIFICATION_REQUIRED',
  'ACCOUNT_MISMATCH', 'DRAFT_BINDING_CHANGED', 'EGO_ACCOUNT_UNBOUND',
  'EGO_PROFILE_UNAVAILABLE', 'EGO_NOT_INSTALLED', 'ACCOUNT_BUSY',
  'DRAFT_QUEUE_WRITE_FAILED',
]);
const runSystemCommand = promisify(execFile);
const RECOVERY = {
  AUTH_REQUIRED: '在该账号的 Ego Profile 中重新登录，再按任务编号处理。',
  IDENTITY_UNAVAILABLE: '检查该 Ego Profile 的头条登录状态，再按任务编号处理。',
  EGO_PROFILE_UNAVAILABLE: '检查独立 Ego Profile 是否仍可用。',
  EGO_ACCOUNT_UNBOUND: '为该账号恢复 Ego 绑定，再按任务编号处理。',
  DRAFT_BINDING_CHANGED: '核对账号别名及 Ego Profile，恢复原绑定后再处理。',
  ACCOUNT_MISMATCH: '检查 Ego Profile 当前登录的头条号是否与登记账号一致。',
  MANUAL_VERIFICATION_REQUIRED: '在该账号的浏览器中完成安全验证，再按任务编号处理。',
  DRAFT_SOURCE_CHANGED: '恢复登记时的稿件版本，或把修改后的稿件重新登记。',
  INVALID_CONTENT_FILE: '检查源文件是否仍在原路径，恢复后按任务编号处理。',
  EGO_NOT_INSTALLED: '打开已安装的 Ego Lite，并确认终端可调用 ego-browser。',
  ACCOUNT_BUSY: '等待账号或 Ego 剪贴板操作结束，再按任务编号处理。',
  DRAFT_RUN_INTERRUPTED: '按任务编号回查草稿箱，确认是否已经保存。',
};

function draftUrl(result) {
  try {
    const url = new URL(result.url);
    const id = recordId(url);
    if (url.origin === 'https://mp.toutiao.com' && !url.username && !url.password
      && url.pathname === '/profile_v4/graphic/publish' && id && id === String(result.article_id)) {
      return `${url.origin}${url.pathname}?pgc_id=${id}`;
    }
  } catch { /* Invalid platform URL. */ }
  return null;
}

function extractFailureSnapshot(jobResult) {
  if (!jobResult || jobResult.read_only || !jobResult.progress) return null;
  const previous = jobResult.progress;
  return {
    stage: previous.stage,
    step: previous.step,
    error_code: jobResult.error_code,
    ...(previous.save_stage && { save_stage: previous.save_stage }),
    ...(previous.readback && { readback: previous.readback }),
    ...(previous.media_failure && { media_failure: previous.media_failure }),
  };
}

function summarizeResult(result, job, reconcileOnly, isResume = false) {
  const url = draftUrl(result);
  if (result.action === 'draft_save' && result.account === job.account && result.success === true
    && result.status === 'draft_saved' && result.verified === true && url) {
    return { status: 'verified', result: { verified: true, url, article_id: String(result.article_id) } };
  }
  const unverified = reconcileOnly || result.status !== 'failed';
  const error_code = /^[A-Z][A-Z0-9_]+$/.test(result.error_code || '') ? result.error_code : 'DRAFT_RESULT_UNVERIFIED';
  const progress = { ...(result.progress || { stage: 'queue' }) };
  // WorkBuddy immediately reconciles a failed submit. Keep the preceding write
  // failure visible even when the new read-only attempt stops at a different step.
  if (job.result?.progress) {
    const previous = job.result.progress;
    if (reconcileOnly) {
      const failure = previous.previous_failure || extractFailureSnapshot(job.result);
      if (failure) progress.previous_failure = failure;
      if (previous.initial_failure) progress.initial_failure = previous.initial_failure;
    } else if (isResume) {
      const initial = previous.initial_failure || previous.previous_failure || extractFailureSnapshot(job.result);
      if (initial) progress.initial_failure = initial;
    }
    if (reconcileOnly || isResume) {
      // A failed runtime call may never reach the operation store.
      for (const key of ['draft_id', 'last_confirmed', 'total_images']) {
        if (progress[key] == null && previous[key] != null) progress[key] = previous[key];
      }
    }
  }
  return { status: unverified ? 'unverified' : 'blocked', result: { verified: false, error_code, progress, read_only: reconcileOnly,
    message: redact(String(result.message || '').slice(0, 500)), found: result.diagnostic?.lookup?.found === true } };
}

function projectJob(job, binding) {
  const unmatched = binding !== job.binding;
  const preserveUncertainty = ['running', 'unverified'].includes(job.status);
  const status = unmatched && !preserveUncertainty ? 'blocked' : job.status;
  const code = unmatched ? (binding ? 'DRAFT_BINDING_CHANGED' : 'EGO_ACCOUNT_UNBOUND') : job.result?.error_code;
  const needsAttention = unmatched || status === 'blocked' || status === 'unverified';
  const next = needsAttention ? RECOVERY[code] || (preserveUncertainty
    ? '按任务编号回查草稿箱。已有草稿时检查标题和完整正文。'
    : '查看错误原因，处理后按任务编号重试。') : null;
  const progress = unmatched ? { stage: 'account' } : needsAttention && job.result?.progress;
  const message = unmatched ? next : job.result?.message;
  return { id: job.id, account: job.account, title: job.title, source_name: basename(job.contentFile), version: job.signature.slice(0, 8),
    status, needs_attention: needsAttention, updated_at: job.updatedAt, verified: status === 'verified',
    draft_url: status === 'verified' ? draftUrl(job.result) : null, draft_found: job.result?.found === true,
    error_code: code || null, ...(progress && { progress }),
    message: progress ? [message, describeDraftProgress(progress)].filter(Boolean).join(' ') : message || null, next };
}

async function openInDefaultBrowser(file) {
  // Resolve the HTTPS handler, which can differ from the user's HTML file association.
  const script = `ObjC.import('AppKit');
const url = $.NSURL.URLWithString('https://example.invalid/');
ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL(url).path);`;
  const { stdout } = await runSystemCommand('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script]);
  const browser = stdout.trim();
  if (!isAbsolute(browser) || !browser.endsWith('.app')) throw new Error('Default browser unavailable');
  await runSystemCommand('/usr/bin/open', ['-a', browser, file]);
}

export function createDraftQueue({ baseDir = BASE_DIR, publish = publishArticle, openBrowser = openInDefaultBrowser,
  readPublications = payload => runEgo('listPublications', payload),
  checkCanary = payload => runEgo('canaryCheck', payload),
  sleep = ms => pause(ms) } = {}) {
  const queueDir = join(baseDir, 'draft-queue');
  const jobsDir = join(queueDir, 'jobs');
  const overviewFile = join(queueDir, 'overview.html');
  const publicationsDir = join(queueDir, 'publications');
  const publicationFile = alias => join(assertLocalPath(publicationsDir), `${validateAccount(alias)}.json`);
  const saveJob = job => writePrivateJson(join(jobsDir, `${job.id}.json`), job);

  function readJobs() {
    for (const path of [baseDir, queueDir, jobsDir]) assertLocalPath(path);
    if (!existsSync(jobsDir)) return [];
    return readdirSync(jobsDir).filter(file => file.endsWith('.json') && JOB_ID.test(file.slice(0, -5))).map(file => {
      const job = readPrivateJson(join(jobsDir, file));
      if (!job || job.schemaVersion !== 1 || `${job.id}.json` !== file || !STAGES.includes(job.status)
        || !/^[a-f0-9]{64}$/.test(job.signature || '') || !/^[a-f0-9]{64}$/.test(job.binding || '')
        || typeof job.contentFile !== 'string' || !isAbsolute(job.contentFile) || typeof job.title !== 'string' || typeof job.createdAt !== 'string'
        || !['markdown', 'text'].includes(job.format) || (job.status === 'verified' && (!job.result?.verified || !draftUrl(job.result)))) {
        fail('DRAFT_QUEUE_RECORD_INVALID', '发稿队列存在无效任务记录');
      }
      validateAccount(job.account);
      return job;
    }).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }

  function snapshot() {
    const accounts = new Map(listAccounts(baseDir).accounts.map(record => {
      const meta = record.usable ? readAccountMeta(record.account, baseDir) : null;
      const binding = egoBindingKey(meta);
      let publications;
      try {
        const cached = binding && readPrivateJson(publicationFile(record.account));
        if (cached?.binding === binding) publications = cached;
      } catch { publications = { sync_error: 'LOCAL_STATE_INVALID' }; }
      return [record.account, {
        account: record.account, display_name: publications?.display_name || meta?.username || null,
        profile_url: /^\d+$/.test(meta?.userId || '') ? `https://www.toutiao.com/c/user/${meta.userId}/` : null,
        ego_profile_bound: !!binding, account_error: record.error_code || null, tasks: [],
        publications: publications ? { total: publications.total ?? null, articles: publications.articles || [],
          synced_at: publications.synced_at || null, sync_error: publications.sync_error || null } : null,
      }];
    }));
    const running = existsSync(join(queueDir, 'locks', 'queue.lock'));
    const counts = { pending: 0, running: 0, verified: 0, needs_attention: 0 };
    for (const job of readJobs()) {
      if (!accounts.has(job.account)) accounts.set(job.account, { account: job.account, ego_profile_bound: false, account_error: null, tasks: [] });
      const group = accounts.get(job.account);
      const state = job.status === 'running' && !running
        ? { ...job, status: 'unverified', result: { error_code: 'DRAFT_RUN_INTERRUPTED' } } : job;
      const task = projectJob(state, group.ego_profile_bound ? egoBindingKey(readAccountMeta(job.account, baseDir)) : null);
      group.tasks.push(task);
      if (task.needs_attention) counts.needs_attention++;
      else counts[task.status]++;
    }
    return { success: true, action: 'draft_overview', generated_at: new Date().toISOString(), counts,
      accounts: [...accounts.values()].sort((a, b) => a.account.localeCompare(b.account)) };
  }

  function overview() {
    const data = snapshot();
    try {
      ensurePrivateDir(baseDir);
      ensurePrivateDir(queueDir);
      writePrivateText(overviewFile, renderDraftOverview(data));
      return { ...data, overview_file: overviewFile };
    } catch { return { ...data, overview_error: '总览 HTML 写入失败，可以继续查看 JSON 状态' }; }
  }

  async function withQueueLock(run) {
    assertLocalPath(baseDir);
    let release;
    try { release = acquireAccountLock('queue', 'draft_queue', queueDir); }
    catch (error) {
      if (error.code === 'ACCOUNT_BUSY') fail('DRAFT_QUEUE_BUSY', '发稿队列正在处理任务，或有残留锁待核查');
      throw error;
    }
    try { return await run(); }
    finally { release(); }
  }

  return {
    overview,
    snapshot,
    verifiedTasks(account, { ids = null, limit = null } = {}) {
      validateAccount(account);
      let rows = readJobs().filter(row => row.account === account && row.status === 'verified' && row.result?.verified && draftUrl(row.result));
      if (Array.isArray(ids) && ids.length) {
        for (const id of ids) {
          if (!isJobId(id)) fail('DRAFT_JOB_INVALID', `无效的草稿任务编号：${id}`);
        }
        const byId = new Map(rows.map(row => [row.id, row]));
        rows = ids.map(id => {
          const hit = byId.get(id);
          if (!hit) fail('DRAFT_NOT_VERIFIED', `任务 ${id} 不存在或尚未通过草稿重开核对`);
          return hit;
        });
      }
      if (Number.isInteger(limit) && limit > 0) rows = rows.slice(0, limit);
      return rows;
    },
    verifiedTask(account, id) {
      validateAccount(account);
      if (!isJobId(id)) fail('DRAFT_JOB_INVALID', '请提供完整的草稿任务编号');
      const job = readJobs().find(row => row.account === account && row.id === id);
      if (!job) fail('DRAFT_JOB_NOT_FOUND', '指定账号没有这条草稿任务');
      if (job.status !== 'verified' || !job.result?.verified || !draftUrl(job.result)) {
        fail('DRAFT_NOT_VERIFIED', '草稿需经重开核对后才能提交发表');
      }
      return job;
    },
    async open({ sync = false } = {}) {
      const syncFailures = [];
      if (sync) {
        assertLocalPath(queueDir);
        const accounts = listAccounts(baseDir).accounts.filter(record => record.ego_profile_bound);
        for (const { account } of accounts) {
          try { await withAccountLock(account, 'read_publications', async () => {
            const meta = readAccountMeta(account, baseDir);
            const binding = egoBindingKey(meta);
            if (!binding) return;
            const file = publicationFile(account);
            const cached = readPrivateJson(file);
            const previous = cached?.binding === binding ? cached : {};
            let result;
            const extra = previous.articles?.length
              ? { stopAtUrls: previous.articles.map(a => a.url), cachedArticles: previous.articles }
              : {};
            try {
              result = await readPublications({
                profileId: meta.egoProfileId, expectedUserId: meta.userId, ...extra,
              });
            }
            catch (error) { result = failureResult({}, error); }
            const update = result.success
              ? { total: result.total, articles: result.articles, synced_at: new Date().toISOString(), sync_error: null }
              : { sync_error: result.error_code || 'PUBLISHED_LIST_UNAVAILABLE' };
            const identity = { binding, display_name: result.display_name || previous.display_name };
            const serialized = JSON.stringify({ ...previous, ...identity, ...update });
            if (Buffer.byteLength(serialized) > PRIVATE_JSON_LIMIT) {
              const error_code = 'PUBLISHED_SNAPSHOT_TOO_LARGE';
              writePrivateText(file, JSON.stringify({ ...previous, ...identity, sync_error: error_code }));
              syncFailures.push({ account, error_code });
            } else {
              writePrivateText(file, serialized);
              if (update.sync_error) syncFailures.push({ account, error_code: update.sync_error });
            }
          }, baseDir); }
          catch (error) {
            syncFailures.push({ account, error_code: error.code || 'PUBLISHED_LIST_UNAVAILABLE' });
          }
        }
      }
      const result = { ...overview(), action: 'draft_overview_open', opened: false, ...(sync ? { sync_failures: syncFailures } : {}) };
      if (!result.overview_file) {
        return { ...result, success: false, error_code: 'DRAFT_OVERVIEW_WRITE_FAILED', message: result.overview_error };
      }
      try {
        await openBrowser(result.overview_file);
        return { ...result, opened: true };
      } catch {
        return { ...result, success: false, error_code: 'DRAFT_OVERVIEW_OPEN_FAILED', message: '总览已刷新，可以用 overview_file 手动打开' };
      }
    },
    async add(opts, retainSource) {
      const account = validateAccount(opts.account);
      const input = prepareArticle({ account, title: opts.title, contentFile: opts.contentFile, format: opts.format, draft: true });
      assertEgoDraftInput(input);
      const matchingVersion = entry => entry.account === account && entry.signature === input.signature;
      let registered;
      return withQueueLock(() => {
        const binding = egoBindingKey(readAccountMeta(account, baseDir));
        if (!binding) fail('EGO_ACCOUNT_UNBOUND', '请先用 auth bind-ego 绑定该账号');
        if (opts.expectedBinding && binding !== opts.expectedBinding) fail('DRAFT_BINDING_CHANGED', '账号绑定与预览时不一致');
        if (opts.expectedSignature && input.signature !== opts.expectedSignature) fail('DRAFT_SOURCE_CHANGED', '稿件与预览版本不一致');
        const versions = readJobs().filter(matchingVersion);
        let job = versions.find(entry => entry.binding === binding);
        if (!job && opts.guardRebound && versions.length) {
          fail('DRAFT_BINDING_CHANGED', '相同稿件曾登记在此别名的其他绑定下，请核对目标账号');
        }
        const already_queued = !!job;
        if (!job) {
          const now = new Date().toISOString();
          job = { schemaVersion: 1, id: randomUUID(), account, title: input.title, titleOverride: opts.title,
            contentFile: retainSource ? retainSource() : input.sourcePath, format: opts.format || 'markdown', signature: input.signature, binding, status: 'pending', createdAt: now, updatedAt: now };
          saveJob(job);
        } else if (retainSource) {
          // An earlier CLI registration can refer to a moved or edited original.
          let matches = false;
          try {
            matches = prepareArticle({ account, title: job.titleOverride, contentFile: job.contentFile,
              format: job.format, draft: true }).signature === job.signature;
          } catch { /* The newly previewed version has already passed validation. */ }
          if (!matches) {
            job = { ...job, contentFile: retainSource(), titleOverride: opts.title, format: opts.format || 'markdown' };
            saveJob(job);
          }
        }
        registered = projectJob(job, binding);
        const { overview_file, overview_error } = overview();
        return { success: true, action: 'draft_queue_add', already_queued, task: registered, overview_file, overview_error };
      }).catch(error => {
        // Atomic job files can identify an overlapping submission while the queue lock is held.
        if (error.code === 'DRAFT_QUEUE_BUSY' && opts.guardRebound) {
          const binding = egoBindingKey(readAccountMeta(account, baseDir));
          const prior = readJobs().find(entry => entry.binding === binding && matchingVersion(entry));
          if (prior) registered = projectJob(prior, binding);
        }
        if (registered) error.task = registered;
        throw error;
      });
    },

    async run(opts) {
      const account = validateAccount(opts.account);
      const jobId = opts.id || opts.taskId;
      if (jobId && !isJobId(jobId)) fail('DRAFT_JOB_INVALID', '请使用总览中显示的完整任务编号');
      const continueOnError = Boolean(opts.continueOnError);
      const resume = Boolean(opts.resume);
      const maxConsecutiveFailures = Number.isInteger(Number(opts.maxConsecutiveFailures)) && Number(opts.maxConsecutiveFailures) > 0
        ? Number(opts.maxConsecutiveFailures) : 2;
      const delayMs = Number.isFinite(Number(opts.delayMs)) && Number(opts.delayMs) > 0 ? Number(opts.delayMs) : 0;
      const jitterMs = Number.isFinite(Number(opts.jitterMs)) && Number(opts.jitterMs) > 0 ? Number(opts.jitterMs) : 0;
      const limit = batchLimit(opts.limit);
      return withQueueLock(async () => {
        let jobs = readJobs().filter(job => job.account === account && (jobId ? job.id === jobId : job.status === 'pending'));
        if (jobId && !jobs.length) fail('DRAFT_JOB_NOT_FOUND', '指定账号没有这条发稿任务');
        if (!jobId && limit) jobs = jobs.slice(0, limit);
        if (opts.canary && jobs.length) {
          const meta = readAccountMeta(account, baseDir);
          if (!meta?.userId || !meta?.egoProfileId) fail('EGO_ACCOUNT_UNBOUND', '请先用 auth bind-ego 绑定该账号');
          const probe = await checkCanary({ profileId: meta.egoProfileId, expectedUserId: meta.userId });
          if (!probe?.healthy) {
            fail('CANARY_FAILED', probe?.message || '批量执行前探活未通过，已熔断停止');
          }
        }
        const tasks = [];
        let consecutiveFailures = 0;
        let stoppedReason = null;
        let totalReopens = 0;
        const recoveryEvents = [];
        for (const [index, job] of jobs.entries()) {
          if (index > 0 && (delayMs > 0 || jitterMs > 0)) {
            const waitMs = delayMs + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
            if (waitMs > 0) await sleep(waitMs);
          }
          const binding = egoBindingKey(readAccountMeta(account, baseDir));
          if (opts.expectedBinding && (binding !== opts.expectedBinding || job.binding !== binding)) {
            fail('DRAFT_BINDING_CHANGED', '当前账号绑定与预览时不一致');
          }
          const recovery = ['running', 'unverified', 'verified'].includes(job.status);
          const shouldResume = resume && !!jobId && ['running', 'unverified'].includes(job.status) && !opts.reconcileOnly;
          const reconcileOnly = !!opts.reconcileOnly || (recovery && !shouldResume);
          const lookupBeforeWrite = opts.reconcileOnly && !recovery;
          const execution = {
            account, title: job.titleOverride, contentFile: job.contentFile, format: job.format,
            draft: true, browser: 'ego', expectedSignature: job.signature, expectedBinding: job.binding, reconcileOnly,
            ...(shouldResume && { resume: true }),
            ...(continueOnError && { closeOnFailure: true }),
          };
          let result;
          if (job.binding !== binding) {
            const error = new OperationError(binding ? 'DRAFT_BINDING_CHANGED' : 'EGO_ACCOUNT_UNBOUND', '当前账号绑定无法匹配登记时的目标');
            result = failureResult(execution, error);
          } else {
            if (!lookupBeforeWrite) {
              saveJob({ ...job, status: 'running', updatedAt: new Date().toISOString() });
              overview();
            }
            try { result = await publish(execution); }
            catch (error) { result = failureResult(execution, error, { status: 'unverified' }); }
          }
          if (Number.isInteger(result?.draft_reopens)) totalReopens += result.draft_reopens;
          if (Array.isArray(result?.recovery_reasons) && result.recovery_reasons.length) {
            recoveryEvents.push({ task_id: job.id, title: job.title, reasons: result.recovery_reasons });
          }
          const finished = { ...job, ...summarizeResult(result, job, reconcileOnly, shouldResume), updatedAt: new Date().toISOString() };
          // An inconclusive, read-only lookup must not consume a pending first submission.
          if (lookupBeforeWrite && finished.status !== 'verified') {
            tasks.push(projectJob(finished, binding));
            stoppedReason = finished.result?.error_code || 'READONLY_UNVERIFIED';
            break;
          }
          try { saveJob(finished); }
          catch {
            const saved = finished.result;
            const draftId = saved.article_id || saved.progress?.draft_id;
            const progress = { stage: 'queue', ...(draftId && { draft_id: draftId }),
              ...(saved.progress?.last_confirmed && { last_confirmed: saved.progress.last_confirmed }) };
            tasks.push(projectJob({ ...job, status: 'unverified', result: { error_code: 'DRAFT_QUEUE_WRITE_FAILED',
              progress, message: '无法记录本次结果，按任务编号回查。' } }, binding));
            stoppedReason = 'DRAFT_QUEUE_WRITE_FAILED';
            break;
          }
          tasks.push(projectJob(finished, binding));
          if (finished.status === 'verified') {
            consecutiveFailures = 0;
          } else {
            consecutiveFailures++;
            const errCode = finished.result?.error_code;
            if (!continueOnError) {
              stoppedReason = errCode || finished.status;
              break;
            }
            if (FATAL_BATCH_ERRORS.has(errCode)) {
              stoppedReason = `FATAL_${errCode}`;
              break;
            }
            if (consecutiveFailures >= maxConsecutiveFailures) {
              stoppedReason = 'CIRCUIT_BREAKER_CONSECUTIVE_FAILURES';
              break;
            }
          }
        }
        const status = tasks.some(task => task.status === 'unverified') ? 'unverified' : tasks.some(task => task.status === 'blocked') ? 'failed' : 'completed';
        const { overview_file, overview_error } = overview();
        const summary = {
          total: jobs.length,
          processed: tasks.length,
          verified: tasks.filter(t => t.status === 'verified').length,
          unverified: tasks.filter(t => t.status === 'unverified').length,
          failed: tasks.filter(t => t.status === 'blocked').length,
          skipped: Math.max(0, jobs.length - tasks.length),
          stopped_reason: stoppedReason,
          total_reopens: totalReopens,
          ...(recoveryEvents.length && { recovery_events: recoveryEvents }),
        };
        return { success: status === 'completed', action: 'draft_queue_run', account, status, tasks, summary, overview_file, overview_error };
      });
    },
  };
}
