# 单篇草稿 CLI 接入协议 v1

Shell、定时任务和 Agent 使用同一本机入口。调用方提供定稿 Markdown 和目标头条号别名，CLI 校验文件、登记单篇任务、写入草稿箱并重开核对。运营可以在工作台「本地队列」查看结果。已获发表授权的调用方可从同一草稿任务进入正式发表。

## 准备

在运行任务的 Mac 上按 [README](../README.md) 安装源码和锁定依赖。配置本机 Node.js 和该源码副本中 `cli/index.js` 的绝对路径。运行目录可以是写稿任务自己的工作空间，无需启动网页服务。离线校验只需 Node.js 和依赖；存稿与回查使用同一 macOS 用户的本地任务记录、运行中的 Ego Lite、已人工登录并绑定的账号。调用方应能调用 `ego-browser`。

正文使用 UTF-8 Markdown，首个非空块为 2–30 字符的一级标题，标题后须有正文。配图写作 `![图注](images/photo.png)`，文件位于稿件目录内，支持 PNG、JPEG、WebP，默认首图作单图封面。每次定稿使用自己的目录并保留文稿和配图，队列记录引用这些文件，后续回查需要同一版素材。

## 调用

下例中的路径、账号和编号均由调用方提供。程序启动子进程时，将命令和每个参数作为独立字符串传入，稿件路径可包含中文和空格。

```bash
cli="/absolute/path/to/toutiao-ops/cli/index.js"
article="/absolute/path/to/本次交稿/article.md"

node "$cli" draft validate --content-file "$article"
node "$cli" draft submit --account product-news --content-file "$article"
node "$cli" draft reconcile --account product-news --task-id "<返回的任务编号>"
node "$cli" draft resume --account product-news --task-id "<返回的任务编号>"
```

| 命令 | 行为 |
| --- | --- |
| `validate` | 可选的离线检查，返回标题与正文配图处数。无需账号，也不登记队列任务。 |
| `submit` | 只处理本篇稿件。按账号、绑定及稿件签名去重，首次登记生成任务编号。执行时再次比对登记版本和账号身份。 |
| `reconcile` | 通过指定账号和完整任务编号重开核对。仅查询平台，可更新本地核对记录，即使任务尚待首次存稿也不会新建草稿。 |
| `resume` | 显式断点续传：核对线上原草稿与本地已确认 `checkpoint` 一致后，仅补齐剩余步骤并完成整稿回查。图文稿首次正文回执缺失时，只有草稿箱存在唯一同标题记录、正文与定稿粘贴版本一致且图片和封面均为空，才补记正文检查点后续传。 |

### 批量按序存草稿（单窗口串行）

多篇待存稿使用 `drafts run` 严格按序单窗口执行（前一篇关闭 Ego 会话并冷却后再进入下一篇）：

```bash
node "$cli" drafts run --account product-news \
  --canary --continue-on-error --max-consecutive-failures 2 \
  --delay-ms 15000 --jitter-ms 10000 --limit 10
```

- `--canary`：批次开始前先做只读选择器探活，不健康直接熔断。
- `--continue-on-error`：单篇偶发异常时关闭该失败窗口（不堆积标签页）并继续下一篇；登录失效、安全验证、账号不匹配或连续失败达到 `--max-consecutive-failures` 时仍立即熔断。
- `--delay-ms` / `--jitter-ms`：篇间基础冷却与随机抖动；返回结果附带 `summary` 汇总统计（含累计重开次数和触发原因）。

## 正式发表

先取得 `draft_saved` 且 `verified: true` 的草稿回执。以其中的完整任务编号显式指定一篇已核对的稿件和目标头条号。

```bash
node "$cli" publish submit --account product-news --expect-name "<目标账号的当前显示名>" --task-id "<草稿任务编号>" --ai-assisted
node "$cli" publish reconcile --account product-news --expect-name "<目标账号的当前显示名>" --task-id "<草稿任务编号>"
# 若上次正式发布返回 7050（PUBLICATION_7050_UNCONFIRMED）可显式要求重试；CLI 必须先核全平台状态：
node "$cli" publish submit --account product-news --expect-name "<目标账号的当前显示名>" --task-id "<草稿任务编号>" --ai-assisted --retry-transient
# 批量按序单窗口正式发表（显式编号或按序选取已核对草稿）：
node "$cli" publish batch --account product-news --expect-name "<目标账号的当前显示名>" \
  --from-verified --limit 5 --ai-assisted --continue-on-error --delay-ms 30000 --jitter-ms 15000
```

`node "$cli" publish receipts --account product-news` 读取本机已核实并与原草稿任务匹配的发表回执。该命令只读已有记录。已提交、审核中或仍待核实的稿件可通过原任务编号执行 `publish reconcile` 更新回执。

批量发表使用 `--from-verified` 时，省略 `--limit` 默认最多选 5 篇。显式篇数须为正的安全整数，非法值返回 `INVALID_LIMIT`。正式发表遇到 `7050` 后，重试必须取得完整的已发布、审核中与未通过列表。查询失败、列表不完整或稿件身份有歧义时，保留原任务并返回 `unverified`；发现审核记录后只回查。

正式发表回执包含账号、任务编号、状态和核对结果。`submitted` 表示平台确认受理，`published` 且 `verified: true` 才具有正式文章 ID、链接和后台时间。后台时间只显示到分钟时，按北京时间该分钟记录。发布使用 AI 生成的稿件时传 `--ai-assisted`，CLI 在确认发布前选择并核对平台作品声明。遇到 `unverified` 按同一个任务编号回查。账号或草稿发生变化、平台要求人工验证或页面控件无法确认时，保留原任务并报告错误。发表调度由调用方组织，本机工作台继续提供草稿管理。

## 读取回执

执行上述命令时从 stdout 读取一个 UTF-8 JSON 对象，同时检查进程退出码。帮助文本可用 `--help` 查看。以下为成功投递的示例值：

```json
{
  "schema_version": 1,
  "success": true,
  "status": "draft_saved",
  "verified": true,
  "account": "product-news",
  "title": "本周产品更新",
  "task_id": "d53dbbfc-c700-4847-b427-d817120592cb",
  "draft_url": "https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=123456",
  "error_code": null,
  "message": "草稿已重开核对"
}
```

| `status` | 退出码 | 调用方动作 |
| --- | --- | --- |
| `validated` | 0 | 校验通过，读取 `title`、`image_count`。获得该账号的存稿授权后可调用 `submit`。 |
| `draft_saved` | 0 | `verified: true`，保留 `account`、`task_id` 和 `draft_url`，报告已存草稿。 |
| `unverified` | 2 | 持久化结果尚待核对，记录编号和错误码，使用原编号调用 `reconcile`。 |
| `failed` | 1 | 本次调用失败，按 `error_code` 处理。此状态也可出现在另一调用占用队列时。 |

v1 的公共字段见上例。标题、账号或任务编号尚未确定时对应字段为 `null`；回查请求可回显传入的有效编号。仅核对成功时 `draft_url` 有值。成功时 `error_code` 为 `null`，`message` 用于展示。调用方按 `schema_version`、`status`、`verified` 和错误码分支，允许回执包含额外字段。

## 超时与恢复

- 收到任务编号后，把它和目标账号记入上游任务的运行结果。保存结果不明时，仅用原编号回查。
- 超时且整份回执丢失时，用原账号、原绑定和**相同定稿及配图**再调用 `submit`。若上次可能已经写入，已有任务会走只读核对。修改正文或配图可能产生新的稿件版本。
- `DRAFT_QUEUE_BUSY` 表示队列仍有操作或残留锁。已识别到本篇登记时会返回原编号。先等正在运行的任务结束，异常退出留下的锁交给运营核查。
- `INVALID_CONTENT_FILE`、`INVALID_TITLE`、`INVALID_IMAGE` 指向本地输入问题。`DRAFT_SOURCE_CHANGED` 表示当前文件与登记版本不符，回查前恢复原版。
- `EGO_ACCOUNT_UNBOUND`、`AUTH_REQUIRED`、`MANUAL_VERIFICATION_REQUIRED` 由账号使用者在本机处理。`DRAFT_BINDING_CHANGED` 或 `ACCOUNT_MISMATCH` 需核对目标账号。`DRAFT_JOB_NOT_FOUND` 需核对别名和编号。

开发者可用本地隔离测试验证接入。现实平台的验收范围见[测试报告](TEST_REPORT.md)，旧命令和自定义封面等进阶参数见[长文章 CLI 说明](ARTICLE_PUBLISHER_V1.md)。

### 失败时读取存稿进度

新版 v1 失败回执可带 `progress`。WorkBuddy 可直接保存整份回执，工作台在任务行显示同一份中文说明。旧队列记录仍可按原编号回查。字段缺失表示缺少对应证据。

| 字段 | 含义 |
| --- | --- |
| `stage`、`step` | 本次停止的阶段和具体动作，例如 `editor`、`fill_caption_2`。 |
| `editing_started` | 工作流是否已进入可能触发自动保存的阶段，含同一任务先前记录的编辑。 |
| `draft_id`、`last_confirmed` | 已确认的头条草稿编号和最近核实的保存步骤。编号按字符串读取。回查命令仍使用本地 `task_id`。 |
| `save_stage` | 本次正在等待或重新核对的版本，例如 `caption_2`。 |
| `readback`、`total_images` | 重开原稿实际读到的图片数、非空图注数、空图注序号（从 1 开始），以及原稿应有的图片总数。实际读到 0 张时会返回 0。 |
| `previous_failure` | 只读回查时保留的上次存稿错误码、阶段和步骤，以及当时可确认的保存版本和重开结果。 |

例如，`last_confirmed: "image_2"` 且 `readback.images: 1` 表示上次确认到第 2 张图，本次重开只读到 1 张。保留原任务和原稿，按缺失项处理。只有整稿回读通过才会返回 `draft_saved`、`verified: true` 和可用的 `draft_url`。
