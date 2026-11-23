import { publishedArticleUrl } from './ego-published.js';
import { publicationTime } from './ego-publication.js';
import { fail } from './errors.js';
import { failureResult, makeResult } from './result.js';

export async function executeVerifiedPublication({ action, opts, job, store, lookup, send, lookupStatus }) {
  const id = String(job.result.article_id);
  const resultOpts = { ...opts, title: job.title };
  const result = patch => makeResult(resultOpts, { task_id: job.id, ...patch });
  let entry;
  try {
    entry = store.read();
    if (entry && (entry.action !== 'publication' || entry.binding !== job.binding ||
        entry.draft_id !== id || entry.signature !== job.signature ||
        entry.expected_name !== opts.expectName || !Number.isFinite(Date.parse(entry.submitted_at)))) {
      fail('PUBLICATION_RECORD_MISMATCH', '该草稿已有不同账号或版本的发表记录');
    }
    if (!entry && action === 'reconcile') fail('PUBLICATION_NOT_STARTED', '还没有该草稿的正式提交记录');

    async function readPublished(articles) {
      const ids = new Set([id, ...(entry.candidate_ids || [])]);
      const matches = articles.flatMap(row => {
        const url = publishedArticleUrl(row.url);
        const articleId = url?.split('/').at(-2);
        return url && row.title === job.title && ids.has(articleId) ? [{ url, articleId, date: row.date }] : [];
      });
      if (matches.length > 1) fail('PUBLICATION_AMBIGUOUS', '同一提交指向多条已发表记录');
      if (!matches.length) return null;
      const [match] = matches;
      const time = publicationTime(match.date, entry.submitted_at);
      if (!time) fail('PUBLICATION_TIME_UNVERIFIED', '已找到对应文章，尚未核定平台发布时间');
      const receipt = result({ success: true, status: 'published', verified: true, article_id: match.articleId,
        url: match.url, published_at: time, message: '平台已发布列表确认该篇文章' });
      store.write({ ...entry, state: 'published', result: receipt });
      return receipt;
    }

    async function checkReviewOrRejected() {
      if (typeof lookupStatus !== 'function') return null;
      try {
        const ids = new Set([id, ...(entry?.candidate_ids || [])]);
        const reviewResult = await lookupStatus('reviewing');
        const reviewingMatch = reviewResult?.items?.find(item => item.title === job.title && ids.has(String(item.id)));
        if (reviewingMatch) {
          return result({ success: true, status: 'reviewing', article_id: reviewingMatch.id,
            message: '平台审核中，尚未正式发布' });
        }
        const rejectResult = await lookupStatus('rejected');
        const rejectMatch = rejectResult?.items?.find(item => item.title === job.title && ids.has(String(item.id)));
        if (rejectMatch) {
          const receipt = result({ success: false, status: 'failed', error_code: 'PUBLICATION_REJECTED',
            article_id: rejectMatch.id, message: '平台审核未通过，请在头条后台查看驳回原因' });
          if (entry) store.write({ ...entry, state: 'rejected', result: receipt });
          return receipt;
        }
      } catch { /* Fall back to accepted or unverified */ }
      return null;
    }

    const articles = await lookup();
    if (entry) {
      const published = await readPublished(articles);
      if (published) return published;
      const reviewOrRejected = await checkReviewOrRejected();
      if (reviewOrRejected) return reviewOrRejected;
      if (entry.state === 'accepted') return result({ success: true, status: 'submitted',
        message: '平台已受理，等待已发布列表确认' });
      if (entry.state === 'rejected') return result({ status: 'failed', error_code: 'PUBLICATION_REJECTED',
        message: '平台拒绝原提交，请查看后台原因' });
      return result({ status: 'unverified', error_code: 'PUBLICATION_UNVERIFIED',
        message: '原提交结果待核对，当前仅回查平台' });
    }
    if (articles.some(row => row.title === job.title)) fail('PUBLISHED_TITLE_EXISTS', '该账号已有同标题的公开文章');
    const response = await send(() => {
      const pending = { action: 'publication', state: 'submitting', binding: job.binding, signature: job.signature,
        expected_name: opts.expectName, draft_id: id, submitted_at: new Date().toISOString() };
      store.write(pending);
      entry = pending;
    });
    if (response?.code === 0) {
      entry = { ...entry, state: 'accepted', candidate_ids: response.ids };
      store.write(entry);
    } else if (response) {
      entry = { ...entry, state: 'rejected', rejection_code: response.code };
      store.write(entry);
    }
    if (!entry) fail('PUBLICATION_NOT_STARTED', '发表按钮未执行');
    const published = await readPublished(await lookup());
    if (published) return published;
    const reviewOrRejected = await checkReviewOrRejected();
    if (reviewOrRejected) return reviewOrRejected;
    if (entry.state === 'accepted') return result({ success: true, status: 'submitted',
      message: '平台已受理，等待已发布列表确认' });
    if (entry.state === 'rejected') return result({ status: 'failed', error_code: 'PUBLICATION_REJECTED',
      message: `平台拒绝原提交（错误码 ${entry.rejection_code}）` });
    return result({ status: 'unverified', error_code: 'PUBLICATION_UNVERIFIED',
      message: '未收到明确的发布回执，请按原任务编号回查' });
  } catch (error) {
    return failureResult(resultOpts, error, { task_id: job.id, status: entry ? 'unverified' : 'failed' });
  }
}
