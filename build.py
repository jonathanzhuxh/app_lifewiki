#!/usr/bin/env python3
"""
私家历史档案构建脚本 (零第三方依赖)
支持从 GitHub 私有仓库 App_Obsidian_Backup 同步最新 Markdown，
并生成：
  1. 加密发布版 (data.enc.js) —— 用于部署到 App_Private_History (Public) 与个人主页
  2. 离线明文版 (data.js)     —— 仅用于本地硬盘 / Google Drive 冷备份

用法：
  # 从 Obsidian 备份仓库拉取最新文稿并加密打包（推荐，交互式输入用户名和密码）
  python3 build.py --sync-obsidian --encrypt

  # 仅使用本地 content/essays/ 文稿加密打包
  python3 build.py --encrypt

  # 生成本地离线明文版（不要提交到公开仓库！）
  python3 build.py --plain
"""

import argparse
import base64
import getpass
import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import urllib.parse
from pathlib import Path

BASE_DIR = Path(__file__).parent
CONTENT_DIR = BASE_DIR / "content"
ESSAYS_DIR = CONTENT_DIR / "essays"
PBKDF2_ITERATIONS = 310_000

OBSIDIAN_REPO = "jonathanzhuxh/App_Obsidian_Backup"
OBSIDIAN_FOLDER = "2-Writing/2.1 Public/私家历史"
OBSIDIAN_FILES = [
    "私家历史 编年篇.md",
    "私家历史 专题篇.md",
    "时间前进 历史打弯.md",
    "豆腐的故事.md",
    "一位极客的消亡史.md",
    "波短情长.md",
]

STANDALONE_META = {
    "时间前进 历史打弯.md": {
        "icon": "俄",
        "category": "长篇游记 · 单行本",
        "tagline": "2018年冬，9288公里西伯利亚大铁路：从海参崴、贝加尔湖、叶卡捷琳堡到莫斯科与北极圈。",
    },
    "豆腐的故事.md": {
        "icon": "猫",
        "category": "独立别册 · 纪念",
        "tagline": "2022年上海封城中偶遇并救助的长毛异瞳狮子猫豆腐，从初见到冬至告别的完整记忆。",
    },
    "一位极客的消亡史.md": {
        "icon": "极",
        "category": "独立完整版 · 硬件史",
        "tagline": "比专题篇更详尽的个人数码与极客折腾史：从PC、诺基亚、Nexus/Pixel到Mac与NAS。",
    },
    "波短情长.md": {
        "icon": "电",
        "category": "独立完整版 · 电波史",
        "tagline": "跨越二十余年的广播与短波记忆，记录一座城市的声音频率如何悄然落幕。",
    },
}


def sync_from_obsidian():
    ESSAYS_DIR.mkdir(parents=True, exist_ok=True)
    folder_enc = urllib.parse.quote(OBSIDIAN_FOLDER)
    for name in OBSIDIAN_FILES:
        file_enc = urllib.parse.quote(name)
        api_path = f"repos/{OBSIDIAN_REPO}/contents/{folder_enc}/{file_enc}"
        proc = subprocess.run(
            ["gh", "api", api_path, "--jq", ".content"],
            capture_output=True,
            text=True,
            check=True,
        )
        raw_bytes = base64.b64decode(proc.stdout.strip())
        (ESSAYS_DIR / name).write_bytes(raw_bytes)
        print(f"[SYNC] {name} ({len(raw_bytes):,} bytes)")


def strip_frontmatter(text: str) -> str:
    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) == 3:
            return parts[2].lstrip("\n")
    return text


def parse_markdown_sections(md_path: Path):
    raw = md_path.read_text(encoding="utf-8")
    body = strip_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    doc_title = title_match.group(1).strip() if title_match else md_path.stem

    pattern = re.compile(r"^##\s+(.+)$", re.MULTILINE)
    matches = list(pattern.finditer(body))

    sections = []
    related_links = []

    for idx, m in enumerate(matches):
        heading = m.group(1).strip()
        start = m.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(body)
        content = body[start:end].strip()

        if heading == "同系列文章":
            for link in re.findall(r"\[\[([^\]]+)\]\]", content):
                related_links.append(link.strip())
            continue

        paragraphs = [p.strip() for p in re.split(r"\n+", content) if p.strip()]
        char_count = sum(len(p) for p in paragraphs)
        sections.append(
            {
                "id": f"sec-{idx}",
                "title": heading,
                "paragraphs": paragraphs,
                "charCount": char_count,
            }
        )

    return doc_title, sections, related_links


def parse_standalone_book(md_path: Path, idx: int):
    """
    解析独立单行本/别册（支持无二级标题的散文，或含多个 ## 章节的长篇游记）。
    返回 blocks 列表：[{ type: 'h2'|'p', text: '...' }]，以及章节索引与纯段落数组。
    """
    raw = md_path.read_text(encoding="utf-8")
    body = strip_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    doc_title = title_match.group(1).strip() if title_match else md_path.stem
    if title_match:
        body = body[title_match.end():].strip()

    # 剥离末尾的 "## 同系列文章"
    related_match = re.search(r"^##\s+同系列文章\b.*$", body, re.MULTILINE | re.DOTALL)
    if related_match:
        body = body[: related_match.start()].strip()

    blocks = []
    paragraphs = []
    toc = []

    for line in body.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("## "):
            heading = s[3:].strip()
            sec_id = f"sub-{len(toc)}"
            toc.append({"id": sec_id, "title": heading})
            blocks.append({"type": "h2", "id": sec_id, "text": heading})
        elif s.startswith("### "):
            blocks.append({"type": "h3", "text": s[4:].strip()})
        else:
            blocks.append({"type": "p", "text": s})
            paragraphs.append(s)

    char_count = sum(len(p) for p in paragraphs)
    meta = STANDALONE_META.get(md_path.name, {})

    return {
        "id": f"book-{idx}",
        "title": doc_title,
        "icon": meta.get("icon", "册"),
        "category": meta.get("category", "独立别册"),
        "tagline": meta.get("tagline", paragraphs[0][:90] + "…" if paragraphs else ""),
        "toc": toc,
        "blocks": blocks,
        "paragraphs": paragraphs,
        "charCount": char_count,
    }


def resolve_md(filename: str, fallback: str = None) -> Path:
    p = ESSAYS_DIR / filename
    if p.exists():
        return p
    if fallback:
        fp = CONTENT_DIR / fallback
        if fp.exists():
            return fp
    raise FileNotFoundError(f"未找到文稿: {filename}")


def build_archive_dict():
    meta = json.loads((CONTENT_DIR / "archive_meta.json").read_text(encoding="utf-8"))

    chronicle_title, chronicle_sections, related_1 = parse_markdown_sections(
        resolve_md("私家历史 编年篇.md", "私家历史_编年篇.md")
    )
    topics_title, topic_sections, related_2 = parse_markdown_sections(
        resolve_md("私家历史 专题篇.md", "私家历史_专题篇.md")
    )

    chronicle_meta = meta.get("chronicleMeta", {})
    for i, sec in enumerate(chronicle_sections):
        sec["id"] = f"chronicle-{i}"
        extra = chronicle_meta.get(sec["title"], {})
        sec.update(
            {
                "years": extra.get("years", ""),
                "eraTag": extra.get("eraTag", ""),
                "location": extra.get("location", ""),
                "historyEvents": extra.get("historyEvents", []),
                "personalSummary": extra.get("personalSummary", sec["paragraphs"][0][:90] + "…"),
            }
        )

    topic_meta = meta.get("topicMeta", {})
    for i, sec in enumerate(topic_sections):
        sec["id"] = f"topic-{i}"
        extra = topic_meta.get(sec["title"], {})
        sec.update(
            {
                "icon": extra.get("icon", "篇"),
                "category": extra.get("category", "专题"),
                "tagline": extra.get("tagline", ""),
            }
        )

    # 解析独立别册（4 篇）
    standalones = []
    for idx, fname in enumerate(
        ["时间前进 历史打弯.md", "豆腐的故事.md", "一位极客的消亡史.md", "波短情长.md"]
    ):
        fp = ESSAYS_DIR / fname
        if fp.exists():
            standalones.append(parse_standalone_book(fp, idx))

    all_related = sorted(set(related_1 + related_2))
    total_chars = (
        sum(s["charCount"] for s in chronicle_sections)
        + sum(s["charCount"] for s in topic_sections)
        + sum(b["charCount"] for b in standalones)
    )

    return {
        "meta": {
            "title": meta["title"],
            "subtitle": meta["subtitle"],
            "owner": meta["owner"],
            "recipient": meta["recipient"],
            "epigraph": meta["epigraph"],
            "epigraphSource": meta["epigraphSource"],
            "totalChars": total_chars,
            "chronicleCount": len(chronicle_sections),
            "topicCount": len(topic_sections),
            "bookCount": len(standalones),
            "relatedSeries": all_related,
        },
        "chronicle": {
            "title": chronicle_title,
            "chapters": chronicle_sections,
        },
        "topics": {
            "title": topics_title,
            "essays": topic_sections,
        },
        "books": standalones,
        "people": meta.get("people", []),
        "glossary": meta.get("glossary", []),
    }


def encrypt_payload(plaintext_bytes: bytes, username: str, password: str) -> dict:
    """
    Encrypt-then-MAC:
    - PBKDF2-HMAC-SHA256 (310,000 iterations) -> 64 bytes (32B AES-256 key + 32B HMAC key)
    - AES-256-CBC via system OpenSSL
    - HMAC-SHA256 over (salt || iv || ciphertext)
    """
    passphrase = f"{username.strip()}::{password}".encode("utf-8")
    salt = os.urandom(16)
    iv = os.urandom(16)

    key_material = hashlib.pbkdf2_hmac(
        "sha256", passphrase, salt, PBKDF2_ITERATIONS, dklen=64
    )
    enc_key = key_material[:32]
    mac_key = key_material[32:]

    proc = subprocess.run(
        [
            "openssl",
            "enc",
            "-aes-256-cbc",
            "-K",
            enc_key.hex(),
            "-iv",
            iv.hex(),
            "-nosalt",
        ],
        input=plaintext_bytes,
        capture_output=True,
        check=True,
    )
    ciphertext = proc.stdout
    mac = hmac.new(mac_key, salt + iv + ciphertext, hashlib.sha256).digest()

    return {
        "v": 1,
        "alg": "PBKDF2-HMAC-SHA256+AES-256-CBC+HMAC-SHA256",
        "iter": PBKDF2_ITERATIONS,
        "salt": base64.b64encode(salt).decode("ascii"),
        "iv": base64.b64encode(iv).decode("ascii"),
        "mac": base64.b64encode(mac).decode("ascii"),
        "ct": base64.b64encode(ciphertext).decode("ascii"),
    }


def main():
    parser = argparse.ArgumentParser(description="构建私家历史数字档案馆")
    parser.add_argument("--sync-obsidian", action="store_true", help="先从 App_Obsidian_Backup 拉取最新文稿")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--encrypt", action="store_true", help="生成 AES-256 加密发布版 (data.enc.js)")
    mode.add_argument("--plain", action="store_true", help="生成离线明文版 (data.js，仅限本地备份)")
    parser.add_argument("--user", help="加密解锁用户名（也可通过环境变量 ARCHIVE_USER 传入）")
    parser.add_argument("--password", help="加密解锁密码（也可通过环境变量 ARCHIVE_PASS 传入）")
    args = parser.parse_args()

    if args.sync_obsidian:
        sync_from_obsidian()

    archive_data = build_archive_dict()
    stats = (
        f"{archive_data['meta']['chronicleCount']} chronicle chapters, "
        f"{archive_data['meta']['topicCount']} topic essays, "
        f"{archive_data['meta']['bookCount']} standalone books, "
        f"{archive_data['meta']['totalChars']:,} total characters."
    )

    if args.plain:
        out_path = BASE_DIR / "data.js"
        js_content = (
            "// Local offline plaintext build. DO NOT commit to public repositories.\n"
            f"window.ARCHIVE_DATA = {json.dumps(archive_data, ensure_ascii=False, indent=2)};\n"
        )
        out_path.write_text(js_content, encoding="utf-8")
        print(f"[PLAIN] Built {out_path}: {stats}")
        return

    username = args.user or os.environ.get("ARCHIVE_USER")
    password = args.password or os.environ.get("ARCHIVE_PASS")

    if not username:
        username = input("请输入档案馆解锁用户名: ").strip()
    if not password:
        password = getpass.getpass("请输入档案馆解锁密码: ")

    if not username or not password:
        print("错误：用户名和密码均不能为空。", file=sys.stderr)
        sys.exit(1)

    plaintext = json.dumps(archive_data, ensure_ascii=False).encode("utf-8")
    encrypted = encrypt_payload(plaintext, username, password)

    out_path = BASE_DIR / "data.enc.js"
    js_content = (
        "// AES-256-CBC + HMAC-SHA256 encrypted archive payload.\n"
        "// Safe to host on GitHub Pages; requires username + password to decrypt in browser.\n"
        f"window.ARCHIVE_DATA_ENC = {json.dumps(encrypted, ensure_ascii=True, indent=2)};\n"
    )
    out_path.write_text(js_content, encoding="utf-8")

    plain_path = BASE_DIR / "data.js"
    if plain_path.exists():
        plain_path.unlink()
        print("已自动移除本地明文 data.js，防止误提交到公开仓库。")

    print(f"[ENCRYPTED] Built {out_path} (PBKDF2 {PBKDF2_ITERATIONS} iters + AES-256-CBC + HMAC-SHA256): {stats}")


if __name__ == "__main__":
    main()
