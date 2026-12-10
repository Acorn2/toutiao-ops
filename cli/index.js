#!/usr/bin/env node
import { Command } from 'commander';
import { draftAction, draftFailure } from './src/draft-api.js';
import { publishArticle } from './src/publish-article.js';
import { redact, failureResult, validateResultFile, writeResultFile } from './src/result.js';
import { validateAccount } from './src/account-store.js';
import { fail, OperationError } from './src/errors.js';

function parseAccount(value, previous) {
  validateAccount(value);
  if (previous && previous !== value) fail('ACCOUNT_CONFLICT', '多次指定的 --account 不一致，停止操作');
  return value;
}

const program = new Command();
program.exitOverride().configureOutput({ writeErr: () => {} });
program.name('toutiao-ops').description('今日头条账号、作品与长文章 CLI（本地源码版）').version('0.1.4-article-v1')
  .option('--account <alias>', '显式指定账号别名', parseAccount)
  .option('--auto-heal', '若检测到持有锁的进程已死亡，自动安全回收残留锁');

async function run(fn, options, command) {
  const globals = command.optsWithGlobals();
  if (globals.autoHeal) process.env.TOUTIAO_AUTO_HEAL_LOCKS = '1';
  const opts = { ...options, account: globals.account, autoHeal: Boolean(globals.autoHeal) };
  let result;
  if (command.parent?.name() === 'auth') opts.action = `auth_${command.name()}`;
  if (command.parent?.name() === 'content') opts.action = 'content_list';
  if (command.parent?.name() === 'analytics') opts.action = `analytics_${command.name().replace('-', '_')}`;
  if (command.name() === 'inspiration') opts.action = 'inspiration';
  try {
    if (options.account && program.opts().account && options.account !== program.opts().account) fail('ACCOUNT_CONFLICT', '命令前后的 --account 不一致，停止操作');
    validateResultFile(opts.resultFile); result = await fn(opts);
  }
  catch (error) { result = command.parent?.name() === 'draft' ? draftFailure(opts, error) : failureResult(opts, error); }
  result = redact(result);
  try { writeResultFile(opts.resultFile, result); }
  catch { result.result_file_error = '结果文件未写入；不会覆盖已有文件，请以 stdout 为准'; }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.success === false) process.exitCode = result.status === 'unverified' ? 2 : 1;
}

const auth = program.command('auth').description('人工登录与账号隔离');
for (const [name, method, description] of [
  ['bind-ego', 'bindEgo', '核对并绑定独立的 Ego 浏览器 Profile'],
  ['check', 'checkLogin', '只读核对登录态与绑定身份'],
  ['canary', 'checkCanary', '只读核对线上关键选择器与存活度心跳'],
  ['login', 'openLogin', '在指定的 Ego Profile 打开登录页，交给用户扫码'],
  ['logout', 'doLogout', '将本地会话归档（不删除，不撤销服务端会话）'],
  ['unlock', 'unlockAccount', '安全检查并释放指定账号的残留文件锁'],
  ['list', 'listAccounts', '列出本地别名，不启动浏览器'],
]) {
  const command = auth.command(name).description(description)
    .option('--account <alias>', '账号别名（也可放在命令之前）', parseAccount)
    .option('--result-file <path>', '将脱敏结果写入新文件');
  if (name === 'check') command.option('--canary', '同时检测线上关键页面选择器健康度');
  if (name === 'unlock') command.option('--force', '强制释放锁（即使原进程仍在运行）');
  if (name === 'bind-ego') command
    .option('--expect-user-id <id>', '首次绑定必填：预期平台主页数字账号 ID');
  if (name === 'bind-ego' || name === 'login') command.option('--profile-id <id>', 'Ego 浏览器 Profile ID');
  command.action(async (opts, cmd) => run(async options => {
    if (name !== 'list') {
      if (!options.account) fail('ACCOUNT_REQUIRED', '账号操作必须显式指定 --account');
      validateAccount(options.account);
    }
    const module = await import('./src/auth.js');
    return module[method](options);
  }, opts, cmd));
}

program.command('content').description('只读查询头条作品').command('list')
  .description('按账号、作品类型和审核状态分页查询').allowExcessArguments(false)
  .option('--account <alias>', '显式指定目标账号', parseAccount)
  .option('--type <type>', 'all / article / weitoutiao / video', 'all')
  .option('--status <status>', 'published / reviewing / rejected', 'published')
  .option('--page <number>', '结果页码', '1')
  .option('--limit <number>', '每页条数（1–50）', '20')
  .option('--result-file <path>', '将脱敏结果写入新文件')
  .action((opts, cmd) => run(async options => {
    const { listContent } = await import('./src/content.js');
    return listContent(options);
  }, opts, cmd));

const analytics = program.command('analytics').description('只读查询头条数据');
function addReportCommand(command, kind) {
  return command.allowExcessArguments(false)
    .option('--account <alias>', '显式指定目标账号', parseAccount)
    .option('--result-file <path>', '将脱敏结果写入新文件')
    .action((opts, cmd) => run(async options => {
      const { readReport } = await import('./src/reports.js');
      return readReport(kind, options);
    }, opts, cmd));
}
addReportCommand(analytics.command('works').description('查询作品数据')
  .option('--type <type>', 'all / article / weitoutiao / video', 'all')
  .option('--period <period>', '7d / 30d', '7d'), 'works');
addReportCommand(analytics.command('income').description('查询收益')
  .option('--type <type>', 'all / article / video', 'all')
  .option('--period <period>', '7d / 30d', '7d'), 'income');
addReportCommand(analytics.command('fans').description('查询粉丝画像'), 'fans');
addReportCommand(analytics.command('content-detail').description('查询指定作品的数据')
  .requiredOption('--content-id <id>', '明确指定数字作品 ID')
  .option('--content-type <type>', '2 文章或微头条 / 3 视频', '2'), 'content-detail');
addReportCommand(program.command('inspiration').description('读取创作活动和热点')
  .option('--type <type>', 'activity / hotspot', 'activity'), 'inspiration');

const draft = program.command('draft').description('外部任务单篇草稿协议 v1').allowExcessArguments(false);
for (const [action, description] of [
  ['validate', '离线校验 Markdown 和配图'],
  ['submit', '登记、保存并核对本篇草稿'],
  ['reconcile', '按任务编号只读回查草稿'],
  ['resume', '按任务编号从已确认检查点断点续传补齐草稿'],
]) {
  const command = draft.command(action).description(description)
    .option('--account <alias>', '指定目标账号', parseAccount);
  if (action === 'reconcile' || action === 'resume') command.requiredOption('--task-id <uuid>', '原任务编号');
  else command.requiredOption('--content-file <path>', 'UTF-8 Markdown 稿件绝对路径');
  command.action((opts, cmd) => run(options => draftAction(action, options), opts, cmd));
}

const drafts = program.command('drafts').description('登记待发稿、存草稿与查看总览');
for (const [name, description] of [
  ['add', '登记一篇稿件的待存草稿任务'],
  ['run', '按序串行处理指定账号的待存草稿任务'],
  ['overview', '刷新离线发稿总览 HTML 并输出 JSON'],
  ['open', '刷新总览并在系统默认浏览器打开'],
]) {
  const command = drafts.command(name).description(description).option('--result-file <path>', '将 JSON 结果写入新文件');
  const needsAccount = name === 'add' || name === 'run';
  if (needsAccount) command.option('--account <alias>', '显式指定目标账号', parseAccount);
  if (name === 'add') command.requiredOption('--content-file <path>', 'UTF-8 稿件路径')
    .option('--title <text>', '标题；默认读取 Markdown 开头 H1').option('--format <format>', 'markdown / text', 'markdown');
  if (name === 'run') command
    .option('--id <uuid>', '处理或回查指定任务')
    .option('--task-id <uuid>', '任务编号别名（同 --id）')
    .option('--resume', '配合 --id/--task-id 从已确认检查点断点续传补齐草稿')
    .option('--continue-on-error', '批量按序模式：单篇偶发异常关闭窗口并继续下一篇（账号/风控异常仍熔断）')
    .option('--max-consecutive-failures <number>', '连续失败触发熔断的阈值（默认 2）', '2')
    .option('--delay-ms <ms>', '篇间基础冷却毫秒数（默认 0）', '0')
    .option('--jitter-ms <ms>', '篇间随机抖动毫秒数（默认 0）', '0')
    .option('--limit <number>', '本次按序最多处理的待存稿篇数')
    .option('--canary', '批量执行前先检测线上关键页面选择器健康度');
  if (name === 'open') command.option('--sync', '只读刷新 Ego 账号昵称并逐页同步已发布文章');
  command.action(async (opts, cmd) => run(async options => {
    if (needsAccount && !options.account) fail('ACCOUNT_REQUIRED', '稿件操作必须显式指定账号');
    const { createDraftQueue } = await import('./src/draft-queue.js');
    return createDraftQueue()[name]({ ...options, id: options.id || options.taskId });
  }, opts, cmd));
}

program.command('workspace').description('启动本机 Vue 发稿工作台')
  .option('--port <number>', '本机监听端口', process.env.PORT || '4371')
  .option('--open', '在默认浏览器打开工作台')
  .action(async ({ port, open }) => {
    if (!/^\d+$/.test(port) || Number(port) > 65535) fail('INVALID_PORT', '请提供 0–65535 之间的端口');
    const { startWorkspace } = await import('./src/workspace-server.js');
    try { await startWorkspace({ port: Number(port), open }); }
    catch (error) {
      if (error.code === 'EADDRINUSE') fail('PORT_IN_USE', '端口已在使用，请通过 --port 指定其他端口');
      throw error;
    }
  });

const publish = program.command('publish');
publish.command('article').description('离线校验或保存长文章草稿')
  .option('--account <alias>', '写操作必须显式指定账号', parseAccount)
  .option('--title <text>', '2–30 字符标题；省略时尝试读取文件开头 H1')
  .option('--content <text>', '兼容内联正文，优先使用文件')
  .option('--content-file <path>', 'UTF-8 Markdown 文件，优先于 --content')
  .option('--format <format>', 'markdown / text', 'markdown')
  .option('--cover <path>', '本地 PNG/JPEG/WebP 封面')
  .option('--cover-mode <mode>', 'single / none；默认取第一张正文图作为单图封面')
  .option('--no-weitoutiao', '兼容已有草稿命令；Ego 存稿不操作微头条开关')
  .option('--dry-run', '仅本地校验，输出 HTML 预览')
  .option('--preview-file <path>', 'dry-run：将含图片的离线 HTML 写入新文件')
  .option('--draft', '保存真实草稿并回查正文')
  .option('--browser <engine>', '草稿浏览器，仅支持 ego')
  .option('--result-file <path>', '将脱敏结果写入新文件')
  .action(({ weitoutiao, ...opts }, cmd) => run(publishArticle, opts, cmd));

for (const [name, description] of [
  ['submit', '将已核对的本账号草稿提交正式发表'],
  ['reconcile', '按原任务编号只读回查发表结果'],
]) {
  const command = publish.command(name).description(description).allowExcessArguments(false)
    .option('--account <alias>', '显式指定目标账号', parseAccount)
    .requiredOption('--expect-name <name>', '目标头条号当前显示名')
    .requiredOption('--task-id <uuid>', '已核对的草稿任务编号')
    .option('--result-file <path>', '将脱敏结果写入新文件');
  if (name === 'submit') command
    .option('--ai-assisted', '使用头条平台的 AI 内容声明')
    .option('--retry-transient', '当上次提交遇到 7050 且平台确认未受理时，显式允许重试提交');
  command.action((opts, cmd) => run(async options => {
    const { publicationAction } = await import('./src/publication-action.js');
    return publicationAction(name, options);
  }, opts, cmd));
}

publish.command('receipts').description('读取本机已核实的发表回执').allowExcessArguments(false)
  .option('--account <alias>', '显式指定目标账号', parseAccount)
  .action((opts, cmd) => run(async options => {
    const { publicationReceipts } = await import('./src/publication-action.js');
    return publicationReceipts(options);
  }, opts, cmd));

publish.command('batch').description('按序串行将本账号多篇已核对草稿正式发表（单窗口逐篇执行）').allowExcessArguments(false)
  .option('--account <alias>', '显式指定目标账号', parseAccount)
  .requiredOption('--expect-name <name>', '目标头条号当前显示名')
  .option('--task-ids <uuids>', '逗号分隔的已核对草稿任务编号列表')
  .option('--from-verified', '按序选取该账号下已核对的草稿任务')
  .option('--limit <number>', '配合 --from-verified 限制本次最多发表篇数（默认 5）')
  .option('--ai-assisted', '使用头条平台的 AI 内容声明')
  .option('--retry-transient', '允许对上次遇到 7050 且未受理的草稿显式重试')
  .option('--continue-on-error', '单篇偶发异常关闭窗口并继续下一篇（账号/风控异常仍熔断）')
  .option('--max-consecutive-failures <number>', '连续失败触发熔断的阈值（默认 2）', '2')
  .option('--delay-ms <ms>', '篇间基础冷却毫秒数（默认 0）', '0')
  .option('--jitter-ms <ms>', '篇间随机抖动毫秒数（默认 0）', '0')
  .option('--result-file <path>', '将脱敏结果写入新文件')
  .action((opts, cmd) => run(async options => {
    const { publicationBatchAction } = await import('./src/publication-action.js');
    return publicationBatchAction(options);
  }, opts, cmd));

function getCommandSuggestion(args) {
  const words = args.filter(a => !a.startsWith('-'));
  const cmd = words[0];
  const sub = words[1];
  if (cmd === 'draft') {
    if (sub === 'add') return "单篇草稿协议为 validate/submit/reconcile；添加队列任务请使用 'drafts add'";
    if (sub === 'run') return "单篇草稿协议为 validate/submit/reconcile；批量运行任务请使用 'drafts run'";
    if (sub === 'overview' || sub === 'open') return `单篇草稿协议为 validate/submit/reconcile；查看总览请使用 'drafts ${sub}'`;
  }
  if (cmd === 'drafts') {
    if (sub === 'validate') return "草稿队列命令为 add/run/overview/open；单篇离线校验请使用 'draft validate'";
    if (sub === 'submit') return "草稿队列命令为 add/run/overview/open；单篇提交请使用 'draft submit'";
    if (sub === 'reconcile') return "草稿队列命令为 add/run/overview/open；单篇回查请使用 'draft reconcile'";
  }
  if (cmd === 'publish') {
    if (sub === 'draft') return "正式发表为 submit/reconcile；若需存草稿请使用 'publish article --draft' 或 'draft submit'";
    if (sub === 'drafts') return "草稿队列请直接使用 'drafts <add|run|overview|open>'";
  }
  return null;
}

try { await program.parseAsync(); }
catch (error) {
  if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') process.exitCode = 0;
  else {
    // Root options can fail before Commander dispatches a subcommand.
    const args = process.argv.slice(2);
    let index = 0;
    while (args[index] === '--account' || args[index]?.startsWith('--account=') || args[index] === '--auto-heal') {
      index += args[index] === '--account' ? 2 : 1;
    }
    const format = args[index] === 'draft' ? draftFailure : failureResult;
    const suggestion = getCommandSuggestion(args);
    const defaultMsg = '命令或参数无效，请使用 --help 查看支持的入口';
    const message = suggestion ? `${defaultMsg}（${suggestion}）` : defaultMsg;
    const cause = error instanceof OperationError ? error : new OperationError('CLI_ARGUMENT_ERROR', message);
    const result = format({}, cause);
    process.stdout.write(JSON.stringify(redact(result), null, 2) + '\n');
    process.exitCode = 1;
  }
}
