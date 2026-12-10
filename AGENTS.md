# toutiao-ops 本地长文章分支

本仓库使用 Node.js 和 Ego Lite。单篇稿件通过 `draft validate / submit / reconcile` 校验与存稿，正式发表走 `publish submit / reconcile`。回执及重试见 [docs/DRAFT_API.md](docs/DRAFT_API.md)。保留 auth、publish article 与草稿队列 drafts。产品边界与数据流见 MVP.md、ARCHITECTURE.md、TECH-STACK.md；使用入口见 docs/ARTICLE_PUBLISHER_V1.md。

- cli/index.js：参数和 JSON 输出；cli/src/article-input.js / article-preview.js：纯本地解析与离线 HTML；article-workflow.js：持久化确认与防重复；ego-draft-page.js / ego-worker.js：Ego 草稿入口；article-records.js：正文结构与媒体证明；account-store.js / account-lock.js / operation-store.js：私有本地状态和共享账号锁。
- CLI 范围包括账号、只读作品列表、数据与创作灵感、长文章和草稿队列。不要重新接入自动更新、stealth 或通用弹窗屏蔽，也不要用隐藏遮罩的方式处理安全验证。
- 依赖只通过已审计 cli/package-lock.json 安装：`cd cli && npm ci --ignore-scripts --omit=optional`。禁止远程 npx toutiao-ops、无版本发布包安装和自动更新。调整依赖需补充 P0 审计记录。
- 验证命令在 cli/：`npm test`（离线模拟 Ego 页面与回执）、`npm run check`；根目录 `git diff --check`。
- 受控测试使用独立临时目录和模拟的 Ego 会话，不读写真实账号 Profile。没有真实账号授权时，仅可执行 dry-run 与模拟测试。不得自动登录、保存真实草稿、发表或绕过验证。
- 日常草稿流程见 [SKILL.md](SKILL.md)。已获自动发表授权的 WorkBuddy 班次通过原草稿任务编号正式提交，一个任务对应一个已核对版本。按账号身份、同稿防重和平台回执确认，已发表与已受理分别记账。
- 任何写操作须显式账号，提交之前和回查之前都核对稳定账号 ID。找不到身份/列表/上传完成证据就停止。提交状态不明时保留 operations 记录，先查平台，不自动重复提交。
- 每个 Ego Profile 只绑定一个头条号别名。Ego 写入同机串行使用原生剪贴板，Cookie 由各自 Profile 管理。
- 草稿队列按账号绑定和稿件签名确定目标及版本。正式发表在实际确认前留存提交记录，中断和结果不明时按同一草稿编号回查。总览为脱敏的本地 HTML 快照，文件与队列记录仅存私有本地目录。
- Vue 工作台入口为 `node cli/index.js workspace --open`。服务绑定回环地址，导入、同步、单篇存稿、回查和打开草稿仅接受同源请求。工作台写入复用草稿队列并检查预览签名与账号绑定。草稿在选中账号的 Ego Profile 内打开，切换账号绑定后旧快照作废。
- `auth login` 只在指定 Ego Profile 打开头条登录页并交给用户扫码，绑定仍须复核账号数字 ID。`content list` 和工作台「作品」只读按类型、状态和页码查询。网页作品查询携带账号及绑定摘要，作品结果不进入草稿队列或发表回执。
- `analytics`、`inspiration` 和工作台「数据」「灵感」只读。作品详情须显式指定稳定 ID。数据页保留原单位，空结果、无权限、未确认的数据分别处理。
- 首次绑定的别名以小写英文字母开头，用小写字母和数字组成词段，词段间用单个短横线，最长 64 字符。已有别名继续使用原格式；旧大小写目录冲突须停止，不自动改名或搬迁。绑定、检查、退出和文章操作共用 ~/.toutiao-ops/locks/<alias>.lock，默认保留残留锁；显式启用 `--auto-heal` 时，仅回收已确认死亡进程的锁。
- 版本 2 正文证明保留结构、词间空格及代码原字符，图片用完整 HTTPS URL 摘要。旧版仅文本摘要不可自动视为通过；回查成功写记录时须保留 manifest。列表切换必须有激活与完成加载的证据，不能仅等待任意旧列表行出现。
- 新选择器必须用受控页面覆盖失败路径；平台适配没有真实验收时，在 TEST_REPORT 中保留限制说明，不宣称已稳定支持当前头条页面。
- `private: true` 防止误发 npm；GitHub Actions 仅运行源码安装与离线测试。不提交账号、结果文件、截图或浏览器数据。
