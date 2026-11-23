# 本地账号、作品与长文章 CLI

本目录为本地源码版，`private: true` 禁止误发 npm。Node.js >=20，macOS 原生运行。禁止远程 npx 或无版本安装原发布包。

```bash
npm ci --ignore-scripts --omit=optional
node index.js publish article --content-file ../examples/article-v1.md --dry-run
node index.js --help
node index.js publish article --help
```

省略 --title 时从 Markdown 文件开头 H1 提取标题；加 --preview-file /existing/directory/preview.html 可在 dry-run 导出内嵌图片的离线预览，不自动打开、不覆盖旧文件。别名须小写；旧大小写冲突和旧版正文摘要都保守停止，不自动迁移。

完整参数、平台副作用、账号身份绑定、退出码和恢复方法见 [ARTICLE_PUBLISHER_V1](../docs/ARTICLE_PUBLISHER_V1.md)。[安全审计](../docs/SECURITY_AUDIT.md) 与 [测试报告](../docs/TEST_REPORT.md) 是安装和验收依据。

对外单篇接入使用 `draft validate / submit / reconcile`，参数和 v1 JSON 回执见[单篇草稿协议](../docs/DRAFT_API.md)。

其他入口包括 `auth`、`publish article`、`drafts` 和 `workspace`。长文章入口须显式选择 `--dry-run` 或 `--draft`。所有平台写操作必须显式选择账号，首次绑定还须提供预期数字账号 ID。

`auth login --account <alias> [--profile-id <id>]` 打开指定 Ego Profile 交给用户扫码。首次使用需要提供 Profile ID，扫码后用 `auth bind-ego` 核对并绑定。已有绑定可用 `auth check` 确认状态。

`content list --account <alias> [--type all] [--status published] [--page 1] [--limit 20]` 只读查询作品。类型支持 `all`、`article`、`weitoutiao`、`video`，状态支持 `published`、`reviewing`、`rejected`。每页可取 1–50 条。`total` 是当前筛选总数，`count` 是本页 `items` 条数。筛选项由头条后台提供。 [测试报告](../docs/TEST_REPORT.md#2026-11-22-账号登录与作品列表实测)

## 数据与创作灵感

以下为只读查询，须指定已绑定的账号。从仓库根目录执行。

```bash
node cli/index.js analytics works --account product-news --type article --period 7d
node cli/index.js analytics content-detail --account product-news --content-id "$work_id" --content-type 2
node cli/index.js analytics fans --account product-news
node cli/index.js analytics income --account product-news --type all --period 30d
node cli/index.js inspiration --account product-news --type hotspot
```

作品类型支持 `all`、`article`、`weitoutiao`、`video`，收益类型支持 `all`、`article`、`video`。日期范围为 `7d` 或 `30d`，可用选项由后台提供。详情 ID 从作品列表的 `items[].id` 取得，类型 `2` 对应文章或微头条，`3` 对应视频。灵感类型为 `activity`（默认）或 `hotspot`。

`state: ready` 表示读到可核对的数据，`state: empty` 表示后台明确显示无数据。粉丝分布的 `null` 保留该维度暂不可读的状态。权限受限或筛选结果无法核对时返回错误。作品数据的「全部 / 近 7 天」和创作活动已在真实账号验收。 [测试报告](../docs/TEST_REPORT.md#2026-11-23-工作台自动读取与选题卡实测)

存草稿通过 `ego-browser` 连接本机 Ego Lite。每个头条号使用单独的 Ego Profile，登录后执行 `auth bind-ego --account <alias> --profile-id <id> --expect-user-id <数字 ID>`。Markdown 配图写作 `![图片描述](figs/example.png)`，替代文字填入头条原生图片描述栏。有正文配图时默认用第一张作为单图封面。[Ego Lite 安装与命令自检](../README.md#安装-ego-lite-和-ego-browser)

在本目录运行 `node index.js workspace --open` 可启动本机发稿工作台，默认地址为 `http://127.0.0.1:4371`。[工作台搭建与使用](../README.md#在自己的-mac-上搭建发稿工作台)

用 `drafts add --account <alias> --content-file <path>` 登记待存稿，`drafts run --account <alias>` 处理该账号的队列，`drafts open` 刷新并用系统默认浏览器打开总览。加 `--sync` 可只读更新已发布文章。`drafts overview` 只刷新文件并输出 JSON。

操作结果以单个 JSON 写入 stdout。结果不确定时退出码 2，不自动重复提交。只有平台记录与正文确认一致才能返回 verified: true；dry-run 的 validated 只表示本地校验。

```bash
npm test
npm run check
```

日常验证采用离线测试。真实页面验收使用指定账号的 Ego Profile。
