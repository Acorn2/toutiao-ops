---
name: toutiao-ops
description: 在本机校验 Markdown 图文稿，将指定稿件存入指定头条号的草稿箱，或按已有任务编号只读回查。适用于写稿任务完稿后的单篇投递、定时交稿及草稿核对。
---

# 头条长文章草稿投递

使用本机已配置的 toutiao-ops 源码入口。若本文件与源码同目录，入口是本文件所在目录下的 `cli/index.js`。若客户端单独导入了技能，使用该客户端配置的源码入口绝对路径。所有命令都可以在写稿任务的工作目录执行。

1. 接收 UTF-8 Markdown 定稿绝对路径，保留原稿和素材。首个非空块为一级标题，正文中的本地配图与文稿一起保留，图注取自图片替代文字，默认首张配图作封面。若用户只要求检查或预览，执行本地校验；需要可打开的离线 HTML 时，见[长文章预览说明](docs/ARTICLE_PUBLISHER_V1.md)。
2. 用户或定时任务配置已授权将本篇存入明确的头条号时，使用指定别名调用一次 `draft submit`。每次仅传入本篇定稿。新账号先由使用者完成 Ego 登录和身份绑定，步骤见[安装与账号绑定](README.md)。
3. 从 stdout 读取 v1 JSON。仅在 `status` 为 `draft_saved` 且 `verified` 为 `true` 时报告已存草稿，交付账号、标题、任务编号与草稿入口。保存结果待核对时保留原稿、配图和任务编号，按编号执行 `draft reconcile`。若整份回执在传输中丢失，在相同绑定下用原稿重新调用 `submit` 找回原任务。
4. 遇到登录、安全验证、绑定变化或残留锁时，报告任务编号、错误码及需要人工处理的步骤。工作流止于草稿箱，运营可在工作台的「本地队列」打开已核对的草稿。

```bash
node "/absolute/path/to/toutiao-ops/cli/index.js" draft validate --content-file "/absolute/path/to/article.md"
node "/absolute/path/to/toutiao-ops/cli/index.js" draft submit --account "<目标账号别名>" --content-file "/absolute/path/to/article.md"
node "/absolute/path/to/toutiao-ops/cli/index.js" draft reconcile --account "<目标账号别名>" --task-id "<原任务编号>"
```

输入约束、回执、退出码和重试规则见[单篇草稿协议](docs/DRAFT_API.md)。显式指定封面等进阶用法见[长文章 CLI](docs/ARTICLE_PUBLISHER_V1.md)。安装依赖时使用源码副本中的审计锁文件和 `npm ci --ignore-scripts --omit=optional`。来源与 MIT 归属见 [NOTICE.md](NOTICE.md)。
