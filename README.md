# toutiao-ops

在 Mac 上把 Markdown 图文稿存入指定头条号的草稿箱，重开核对正文、配图和封面。创作者可使用本地工作台，写作工具和定时任务可通过 CLI 按任务编号存稿、回查和发表。

[![离线测试](https://github.com/Acorn2/toutiao-ops/actions/workflows/test.yml/badge.svg?branch=codex%2Farticle-publisher-v1)](https://github.com/Acorn2/toutiao-ops/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey.svg)

> [!IMPORTANT]
> **免责声明与合规守则**：本项目仅供技术研究、本地内容辅助排版与合规长文发布。项目不提供任何黑产式验证码破解、通用弹窗屏蔽或批量滥发机制，存稿与发稿过程严格由创作者人工监管。使用者应严格遵守《今日头条创作者守则》与《平台服务协议》，对发布内容和账号行为自负其责。

- **存稿与回查**：保留 Markdown 排版与图文顺序，处理原生图注、封面和站外裸网址，从草稿箱重新打开核对稿件。
- **多账号管理**：为每个头条号绑定独立的 Ego Profile，写操作前核对稳定账号身份与 PID 文件锁。
- **AI Agent 友好**：提供结构化的单篇协议与退出码（`draft validate / submit / reconcile`），输出机器友好的脱敏 JSON。
- **发表与精准状态**：支持从核对草稿进入正式发表（`publish submit / reconcile`），区分已受理、审核中、已发布及驳回状态。
- **本地发稿工作台**：内置零构建 Vue 3 极简工作台，按账号查看草稿箱、本地队列、作品列表与粉丝画像。

外部写稿任务可直接看[单篇草稿接入速查](#单篇草稿接入速查)及[正式发表命令](docs/DRAFT_API.md#正式发表)，运营人员可看[本地工作台用法](#在自己的-mac-上搭建发稿工作台)。Python 接入可参考 [examples/agent_workflow_example.py](examples/agent_workflow_example.py)。

## 快速开始

本项目在 macOS 上运行，需要 Git 和 Node.js 20 或以上。只做 Markdown 校验或离线预览时，完成下面的源码安装即可。使用头条存稿、账号同步或在工作台打开草稿之前，还需要安装 Ego Lite。长文章源码位于下方指定的分支，远端默认分支仍是上游旧版。

```bash
git clone --branch codex/article-publisher-v1 https://github.com/Acorn2/toutiao-ops.git
cd toutiao-ops
npm --prefix cli ci --ignore-scripts --omit=optional
node cli/index.js draft validate --content-file "$PWD/examples/article-v1.md"
```

示例返回 `status: validated`、标题「长文章本地校验」和 `image_count: 0`，即可确认本机 CLI 可用。首次校验无需登录头条。如需查看图文排版，可用 `publish article --dry-run --preview-file` 导出离线 HTML。[预览用法](docs/ARTICLE_PUBLISHER_V1.md)

请用仓库锁文件安装依赖。上游 npm 包曾出现供应链投毒，请使用这里的源码命令。[P0 安全审计](docs/SECURITY_AUDIT.md)

## 单篇草稿接入速查

Claude Code、Codex、WorkBuddy、定时任务和普通脚本都可在自己的工作目录调用同一个本地 CLI。调用方提供 **Markdown 文件的绝对路径** 和 **目标头条号别名**，CLI 每次投递一篇。草稿核对后可从工作台打开，也可在获得发表授权后按原任务号调用正式发表命令。

**首次配置。** 在调用方保存本机 Node.js 和源码入口 `cli/index.js` 的路径。投递与回查使用同一 macOS 用户下的账号绑定和任务记录，需要本机 Ego Lite 正在运行、目标账号已登录并绑定。工作台网页可以关闭。支持 Skill 的客户端也可以加载仓库的通用 Skill，使用相同的 CLI 路径。[账号绑定步骤](#绑定账号并保存草稿) · [通用 Skill](SKILL.md)

**稿件格式。** 使用 UTF-8 Markdown，首个非空块写成一级标题（2–30 个字符），标题后保留正文。配图写作 `![图注](images/photo.png)`，PNG、JPEG 或 WebP 文件放在稿件目录或子目录。第一张正文图默认作封面。每次交稿保留该版 Markdown 与配图，供后续回查。

**调用示例。** 将下列路径和账号替换为本机配置。可先单独运行校验；获得向该账号存草稿的授权后再执行投递。

```bash
cli="/absolute/path/to/toutiao-ops/cli/index.js"
article="/absolute/path/to/本次交稿/article.md"
account="product-news"

# 可选，仅校验本地文件
node "$cli" draft validate --content-file "$article"

# 将本篇存入指定账号，并从草稿箱重开核对
node "$cli" draft submit --account "$account" --content-file "$article"
```

Python 调用完整示例可参考 [examples/agent_workflow_example.py](examples/agent_workflow_example.py)。

### 常用命令与入口速查

| 业务场景 | 推荐命令 | 说明 |
| :--- | :--- | :--- |
| **单篇存稿流（Agent首选）** | `draft validate / submit / reconcile` | 专为机器/脚本设计的标准 v1 单篇协议，带退出码与结构化 JSON |
| **正式发表流** | `publish submit / reconcile` | 从已核对的草稿任务编号正式提交发布，精准捕获审核中与驳回状态 |
| **批量队列流** | `drafts add / run / overview / open` | 本地多篇文稿任务排队、批量处理与离线单页 HTML 报告 |
| **可视化工作台** | `workspace --open` | 启动本地 Vue 3 工作台（`127.0.0.1:4371`），可视化导入、同步与数据分析 |
| **账号与安全** | `auth login / bind-ego / check / unlock` | 账号绑定、登录交接、心跳检测与残留锁安全释放 |

**读取回执。** 每次调用从标准输出（stdout）读取一个 JSON 对象。先检查 `schema_version` 为 `1`，再按下表处理；`message` 供人阅读。保存任务编号时一并记录账号。

| `status` | 退出码 | 调用方如何处理 |
| --- | --- | --- |
| `validated` | 0 | 本地校验通过，可读取 `title`、`image_count`。此时尚未存稿。 |
| `draft_saved` | 0 | 确认 `verified: true` 后报告已存草稿，保存 `account`、`task_id` 和 `draft_url`。 |
| `unverified` | 2 | 平台结果待核对，使用原账号和原 `task_id` 执行下面的回查命令。 |
| `failed` | 1 | 按 `error_code` 处理。例如 `INVALID_IMAGE` 检查配图，`AUTH_REQUIRED` 由账号使用者重新登录。 |

```bash
node "$cli" draft reconcile --account "$account" --task-id "<回执中的 task_id>"
```

回查只读取平台草稿，可更新本地记录。如果调用超时且连任务编号也没收到，保持**原账号、原绑定、同一版稿件和配图**再次调用 `draft submit`，即可按版本找回原任务。若返回 `DRAFT_QUEUE_BUSY`，先等在途任务结束。默认保留异常退出留下的锁；核查持有进程和平台记录后，可显式使用 `--auto-heal` 回收已确认死亡进程的锁。完整 JSON 示例、字段和错误处理见[单篇草稿接入协议 v1](docs/DRAFT_API.md)。

## 安装 Ego Lite 和 ego-browser

`ego-browser` 是 Ego Lite 提供的命令行工具。toutiao-ops 用它连接本机正在运行的 Ego Lite，并在已绑定的浏览器 Profile 中操作头条创作后台。安装 Ego Lite 后，首次启动引导会配置该命令。由于登录在目标 Profile 内完成，可以跳过导入其他浏览器的数据。

1. 打开官方下载页，选择 macOS 版本。Apple 芯片和 Intel Mac 都有安装包。[下载 Ego Lite](https://lite.ego.app/download)
2. 打开下载的 `.dmg`，把 Ego Lite 拖到「应用程序」，启动浏览器并完成首次启动引导。
3. 保持 Ego Lite 打开，新开一个终端运行以下命令。看到 `ego-browser ready` 即可继续。

```bash
command -v ego-browser
ego-browser nodejs -e "console.log('ego-browser ready')"
```

如果终端提示找不到命令，确认已完成首次启动引导，再在当前终端临时补上常见的安装路径。

```bash
export PATH="$HOME/.local/bin:$PATH"
command -v ego-browser
```

## 绑定账号并保存草稿

为每个头条号创建一个独立的 Ego Profile，在对应的 Profile 中打开头条创作后台并手动登录。运行下方命令查看 Profile ID。在创作后台打开账号的个人主页，主页链接 `/user/` 后面是绑定时需要的头条号数字 ID。[头条创作后台](https://mp.toutiao.com/)

可从工作台左侧的「绑定账号」打开指定 Profile 的登录页。完成扫码后，填写数字 ID 并点击「核对并绑定」。CLI 也可用 `node cli/index.js auth login --account product-news --profile-id 'PROFILE_ID'` 打开登录页，已有绑定的账号可以省略 `--profile-id`。`login_opened` 表示已交接扫码。完成后，已绑定的账号可用 `auth check` 核对身份，新账号按下方命令绑定。

```bash
ego-browser nodejs -e "console.log(await profiles())"
```

在仓库根目录执行绑定和身份检查。把示例别名和两个 ID 换成自己的值。首次绑定推荐用昵称的小写拼音作别名，词之间用 `-`。已有别名可以继续使用，也可以运行 `node cli/index.js auth list` 查看。

```bash
node cli/index.js auth bind-ego --account product-news --profile-id 'PROFILE_ID' --expect-user-id 'NUMERIC_USER_ID'
node cli/index.js auth check --account product-news
```

绑定完成后，使用该别名按[单篇草稿接入速查](#单篇草稿接入速查)投递。自定义封面、离线 HTML 预览和批量队列命令见[长文章 CLI 说明](docs/ARTICLE_PUBLISHER_V1.md)。

## 在自己的 Mac 上搭建发稿工作台

安装源码依赖后，在仓库根目录运行下面的命令。Node.js 会直接启动本地 Web 服务并打开默认浏览器，无需另行构建前端或配置数据库。

```bash
node cli/index.js workspace --open
```

工作台默认使用 `http://127.0.0.1:4371`，仅监听这台 Mac 的回环地址。可以省略 `--open` 后手动打开终端打印的网址。若端口被占用，用 `node cli/index.js workspace --port 4372 --open` 换一个端口。用 `Ctrl+C` 停止服务。

选择已绑定的账号，点「立即同步」，工作台会通过同一台 Mac 上已登录的 Ego Profile 刷新该账号的头条草稿箱和已发布文章。页面打开或切换账号时会先显示已有数据。「本地队列」显示通过 `draft submit`、工作台导入或 `drafts add` 登记的任务。

1. 在左侧选中已绑定的头条号，点「导入稿件」。可选择 Markdown 并补选 PNG、JPEG、WebP 配图，也可选择稿件文件夹。文件夹里有多篇 Markdown 时，再选要处理的那篇。稿件首个非空块用一级标题。
2. 点「预览稿件」，检查标题、图文位置、图注和首图封面。文件夹按正文引用匹配配图。单独选择配图时按文件名匹配，额外选择的图片依次追加到文末。原文件保留。单张图片上限 10 MiB，预览中的正文图片引用合计上限 20 MiB。
3. 确认按钮上的账号昵称，点「存入『账号昵称』的草稿箱」。核对通过后点「打开已核对的草稿」，工作台会在该账号的 Ego Profile 打开编辑页。正式发表由运营在头条后台操作。
4. 保存结果待核对时，点「核对已有草稿」。重新打开工作台后，可从「本地队列」继续回查或打开已核对的草稿。头条草稿箱和已发布列表仍按「立即同步」手动刷新。

使用 Codex 的用户可以展开「通过 Codex 存稿」复制指令。

### 查看作品

选择账号后进入「作品」，可按文章、微头条、视频和审核状态读取并翻页。「账号信息」可检查登录或在 Ego 中打开登录页。作品查询与「稿件」下的「立即同步」各自运行。使用 CLI 时可在仓库根目录执行以下命令。

```bash
node cli/index.js content list --account product-news --type article --status published --page 1 --limit 20
```

作品页与命令已使用一个真实绑定账号核对已发布作品、分页和部分审核状态。各类型提供的筛选项以头条后台为准。 [测试报告](docs/TEST_REPORT.md#2026-11-22-账号登录与作品列表实测)

进入「作品」先显示当前账号已有的结果。在「全部类型 / 已发布」或「文章 / 已发布」下，可显示「稿件」的已发布文章快照及同步时间。切换筛选或页码后，点击「读取作品」或「刷新作品」向头条查询。刷新失败时保留同一账号可用的结果和错误提示。

### 查看数据和灵感

「数据」默认选择所有作品类型和近 7 天范围。选择筛选后点击「读取数据」或「刷新数据」。从「作品」列表点「数据详情」会带入作品 ID，详情同样手动读取。进入「灵感」可切换创作活动和热点推荐。 [CLI 用法](cli/README.md#数据与创作灵感)

灵感页可以显示由历史稿件、已读取的平台线索和手动提供的官方通知生成的选题卡。每张卡提供来源链接和待核查事项，手动添加的线索保留在当前工作台会话内。选题卡由本地规则生成。

### 离线总览

想先试用页面，可以用浏览器打开虚构数据的可交互示例。[下载离线 HTML 示例](docs/overview-demo.html)

运行 `node cli/index.js drafts open` 可生成并打开本机的离线总览，文件位于 `~/.toutiao-ops/draft-queue/overview.html`。加 `--sync` 会通过 Ego 只读刷新各账号的已发布文章。

## 验证状态

Ego 图文草稿已在真实后台完成新建和重开核对，包括正文图片、图注、原生外链及单图封面。正式发表流程的异常分支由模拟页面和回执覆盖，本轮仅做离线回归。[测试报告](docs/TEST_REPORT.md)

`publish submit --retry-transient` 适用于上次正式提交返回 `7050` 的原任务。CLI 核全已发布、审核中及未通过列表后才考虑再次提交。查询失败时保留原记录供回查。批量发表的 `--limit` 必须是正整数，使用 `--from-verified` 时省略该参数默认最多处理 5 篇。

测试 CI 在分支推送和拉取请求时，使用 macOS 运行锁文件安装、语法检查、离线测试和示例稿校验。本地可运行以下检查。

```bash
cd cli
npm test
npm run check
```

离线测试使用临时数据和模拟的 Ego 页面。[开发约定](AGENTS.md) · [数据流与存储](ARCHITECTURE.md)

## 来源与许可

基于 [mf-yang/toutiao-ops](https://github.com/mf-yang/toutiao-ops)，原作者为 OpenClaw-CN。[MIT 许可](LICENSE) · [归属说明](NOTICE.md)
