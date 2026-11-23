#!/usr/bin/env python3
"""
toutiao-ops Agent 接入示例 (Python)
演示 AI 写作流水线或调度脚本如何调用 toutiao-ops CLI 完成：
1. 稿件离线校验 (validate)
2. 保存草稿箱并重开核对 (submit)
3. 状态回查 (reconcile)
"""

import json
import subprocess
import sys
from pathlib import Path

# 配置 CLI 绝对路径与目标头条号
REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = REPO_ROOT / "cli" / "index.js"
ACCOUNT_ALIAS = "product-news"  # 替换为你绑定的头条号别名
ARTICLE_PATH = REPO_ROOT / "examples" / "article-v1.md"


def run_cli(*args):
    """调用 toutiao-ops CLI 并解析标准输出的结构化 JSON"""
    cmd = ["node", str(CLI_PATH), *args]
    process = subprocess.run(cmd, capture_output=True, text=True)
    try:
        data = json.loads(process.stdout)
    except json.JSONDecodeError:
        print(f"Error parsing CLI output:\n{process.stdout}\n{process.stderr}", file=sys.stderr)
        sys.exit(1)
    return process.returncode, data


def main():
    print("=== Step 1: 离线校验 Markdown 稿件 ===")
    code, res = run_cli("draft", "validate", "--content-file", str(ARTICLE_PATH))
    if code != 0 or res.get("status") != "validated":
        print(f"校验失败: {res.get('message')} (error_code: {res.get('error_code')})")
        return

    print(f"✅ 校验通过: 标题「{res.get('title')}」，配图 {res.get('image_count')} 处\n")

    print(f"=== Step 2: 存入草稿箱 ({ACCOUNT_ALIAS}) ===")
    code, res = run_cli("draft", "submit", "--account", ACCOUNT_ALIAS, "--content-file", str(ARTICLE_PATH), "--auto-heal")
    status = res.get("status")
    task_id = res.get("task_id")

    if status == "draft_saved":
        print(f"🎉 存稿成功并核对一致！")
        print(f"   任务编号: {task_id}")
        print(f"   草稿链接: {res.get('draft_url')}\n")
    elif status == "unverified":
        print(f"⚠️ 状态待核对 (status=unverified)，原任务编号: {task_id}")
        print("=== Step 3: 按原任务编号回查草稿状态 ===")
        code, rec_res = run_cli("draft", "reconcile", "--account", ACCOUNT_ALIAS, "--task-id", task_id)
        if rec_res.get("status") == "draft_saved":
            print(f"🎉 回查成功: {rec_res.get('draft_url')}")
        else:
            print(f"回查结果: {rec_res.get('message')}")
    else:
        print(f"❌ 存稿失败: {res.get('message')} (error_code: {res.get('error_code')})")


if __name__ == "__main__":
    main()
