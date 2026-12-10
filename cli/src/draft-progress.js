// Only these workflow facts cross the queue/API boundary. The private operation
// record can also contain page diagnostics, media URLs and content fingerprints.
export function draftProgress(stage, entry, { step, saveStage, persisted, totalImages, editingStarted, mediaFailure } = {}) {
  const checkpoint = entry?.checkpoint;
  return {
    stage,
    ...(step && { step }),
    ...(saveStage && { save_stage: saveStage }),
    ...(typeof editingStarted === 'boolean' && { editing_started: editingStarted }),
    ...(/^[1-9]\d*$/.test(entry?.article_id) && { draft_id: String(entry.article_id) }),
    ...(/^(text|links|cover|(?:image|caption)_[1-9]\d*)$/.test(checkpoint?.stage) && { last_confirmed: checkpoint.stage }),
    ...(typeof persisted?.checkpoint_matches === 'boolean' && { checkpoint_matches: persisted.checkpoint_matches }),
    ...(Number.isInteger(totalImages) && { total_images: totalImages }),
    ...(Number.isInteger(persisted?.body_images) && { readback: {
      images: persisted.body_images, filled_captions: persisted.filled_captions,
      empty_caption_positions: persisted.empty_caption_positions,
    } }),
    ...(mediaFailure?.branch && { media_failure: {
      ...(Number.isInteger(mediaFailure.index) && { index: mediaFailure.index }),
      ...(mediaFailure.phase && { phase: mediaFailure.phase }),
      branch: mediaFailure.branch,
    } }),
  };
}

const stages = {
  input: '校验稿件', queue: '登记或调度任务', runtime: '调用 Ego', account: '读取账号绑定',
  session: '打开 Ego 会话', identity: '核对账号身份', reconcile: '回查原草稿',
  editor: '编辑草稿', pre_submit: '核对编辑内容', submit: '等待最终保存', verify: '核对保存结果',
};

function checkpointName(value) {
  const match = /^(image|caption)_(\d+)$/.exec(value);
  if (match) return `第 ${match[2]} 张图${match[1] === 'caption' ? '的图注' : ''}`;
  return { text: '正文', links: '外链', cover: '封面' }[value] || value;
}

function location(stage, step) {
  const name = stages[stage] || stage;
  if (!step) return name;
  const label = {
    verify_identity: '读取账号 ID', open_draft_list: '读取草稿箱', open_list_record: '重开列表中的草稿',
    verify_list_record: '核对重开的内容', verify_reopened_progress: '核对原稿进度',
    wait_cover_slots: '等待封面位置就绪', open_editor: '打开编辑器', resume_open_draft: '重开原草稿续传',
    refill_text: '重开后补填正文', reinsert_links: '重开后补插外链', reselect_cover: '重开后重设封面',
  }[step];
  const caption = /^(?:fill|refill)_caption_(\d+)$/.exec(step);
  if (caption) return `${name}（填写第 ${caption[1]} 张图的图注）`;
  const reinsertImage = /^reinsert_image_(\d+)$/.exec(step);
  if (reinsertImage) return `${name}（重开后补传第 ${reinsertImage[1]} 张图）`;
  if (step.startsWith('wait_save_')) return `${name}（等待${checkpointName(step.slice(10))}保存）`;
  return `${name}（${label || step}）`;
}

export function describeDraftProgress(progress) {
  const parts = [`停在${location(progress.stage, progress.step)}`];
  if (progress.save_stage) parts.push(`正在核对的保存版本为${checkpointName(progress.save_stage)}`);
  if (progress.editing_started === false) parts.push('未记录编辑操作');
  if (progress.draft_id) parts.push(`原草稿 ID ${progress.draft_id}`);
  if (progress.last_confirmed) parts.push(`上次确认已存${checkpointName(progress.last_confirmed)}`);
  else if (progress.editing_started) parts.push('尚无分步保存回执');
  if (progress.readback) {
    const total = progress.total_images == null ? '' : '/' + progress.total_images;
    parts.push(`本次重开读到 ${progress.readback.images}${total} 张图，已填 ${progress.readback.filled_captions} 条图注`);
  }
  if (progress.previous_failure) {
    const { stage, step, save_stage, error_code, readback, media_failure } = progress.previous_failure;
    parts.push(`上次存稿停在${location(stage, step)}，错误码 ${error_code}${media_failure?.branch ? `（${media_failure.branch}）` : ''}`);
    if (save_stage) parts.push(`上次存稿正在核对${checkpointName(save_stage)}`);
    if (readback) parts.push(`上次存稿重开时读到 ${readback.images} 张图`);
  }
  if (progress.initial_failure && progress.initial_failure.error_code !== progress.previous_failure?.error_code) {
    const { stage, step, error_code, media_failure } = progress.initial_failure;
    parts.push(`首次失败停在${location(stage, step)}，错误码 ${error_code}${media_failure?.branch ? `（${media_failure.branch}）` : ''}`);
  }
  return parts.join('。') + '。';
}
