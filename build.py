#!/usr/bin/env python3
"""
LifeWiki 极简个人维基归档构建脚本 (零第三方依赖 · Schema v4)

仅收录两个板块：
  - 个人编年/ -> section: "chronicle"
  - 专题日志/ -> section: "topics"

未完稿/ 目录及以下划线 _ 开头的文件不会被收录。
本脚本只输出明文 JSON（--out），不做加密、不接触任何密码。
加密由 meta_obsidian 的 `.github/scripts/encrypt-envelope.mjs` 使用公钥信封加密完成。

用法：
  python3 build.py --source-dir "<app/lifewiki 目录>" --out /tmp/archive.json
  python3 build.py --source-dir "<app/lifewiki 目录>" --strict
"""

import argparse
import json
import re
import sys
from pathlib import Path

CONTENT_DIR = Path(__file__).parent / "content"
WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]")
CHRONICLE_NAME_RE = re.compile(r"^(?:\d+\.)?(\d+)(?:[\s._、-]+)(.+?)\s+(\d{4}(?:-(?:\d{4})?)?)$")
LEADING_NUM_RE = re.compile(r"^(?:\d+\.)?(\d+)(?:[\s._、-]+)(.+)$")


def parse_frontmatter(text: str):
    """Zero-dependency lightweight YAML frontmatter parser."""
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines()
    if lines[0].strip() != "---":
        return {}, text
    end_idx = None
    for i in range(1, len(lines)):
        if lines[i].strip() == "---":
            end_idx = i
            break
    if end_idx is None:
        return {}, text

    fm = {}
    for line in lines[1:end_idx]:
        raw = line.rstrip()
        if not raw.strip() or raw.strip().startswith("#"):
            continue
        m = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", raw)
        if m:
            key, val = m.group(1).strip(), m.group(2).strip().strip("\"'")
            fm[key] = val

    body = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return fm, body


def strip_wikilink_markup(text: str) -> str:
    return WIKILINK_RE.sub(lambda m: (m.group(2) or m.group(1)).strip(), text or "")


def parse_body_blocks(body: str):
    """Parse markdown body into structured blocks, paragraphs, and TOC."""
    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    heading_title = title_match.group(1).strip() if title_match else ""
    if title_match:
        body = body[title_match.end() :].strip()

    # 移除文末的「## 同系列文章」交叉导航块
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
        if s == "---":
            blocks.append({"type": "hr"})
        elif s.startswith("## "):
            heading = s[3:].strip()
            sec_id = f"sec-{len(toc)}"
            toc.append({"id": sec_id, "title": heading})
            blocks.append({"type": "h2", "id": sec_id, "text": heading})
        elif s.startswith("### "):
            blocks.append({"type": "h3", "text": s[4:].strip()})
        elif s.startswith("> "):
            q = s[2:].strip()
            if q:
                blocks.append({"type": "quote", "text": q})
                paragraphs.append(q)
        elif s.startswith("- ") or s.startswith("* "):
            item_text = s[2:].strip()
            if item_text:
                blocks.append({"type": "li", "text": item_text})
                paragraphs.append(item_text)
        else:
            blocks.append({"type": "p", "text": s})
            paragraphs.append(s)

    char_count = sum(len(strip_wikilink_markup(p)) for p in paragraphs)
    return heading_title, blocks, paragraphs, toc, char_count


def parse_filename_meta(stem: str, fm: dict, default_order: int):
    """Extract order, title, years from numbered or unnumbered filenames."""
    order = default_order
    title = stem
    years = ""

    m = CHRONICLE_NAME_RE.match(stem)
    if m:
        order = int(m.group(1))
        title = m.group(2).strip()
        years = m.group(3).strip()
    else:
        m2 = LEADING_NUM_RE.match(stem)
        if m2:
            order = int(m2.group(1))
            title = m2.group(2).strip()

    if fm.get("order"):
        try:
            order = int(fm["order"])
        except ValueError:
            pass
    if fm.get("title"):
        title = fm["title"].strip()
    if fm.get("years") or fm.get("year"):
        years = (fm.get("years") or fm.get("year")).strip()

    return order, title, years


def load_summaries_map(base: Path) -> dict:
    p = base / "summaries.json"
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {str(k).strip(): str(v).strip() for k, v in data.items() if v}
    except Exception as exc:
        print(f"[WARN] 读取 summaries.json 失败: {exc}", file=sys.stderr)
    return {}


def parse_markdown_entry(md_path: Path, section: str, idx: int, summaries_map=None):
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)
    heading_title, blocks, paragraphs, toc, char_count = parse_body_blocks(body)

    default_order = 9999 if section == "chronicle" else idx + 1
    order, title, years = parse_filename_meta(md_path.stem, fm, default_order)
    if not fm.get("title") and heading_title and title == md_path.stem:
        title = heading_title

    plain_first = strip_wikilink_markup(paragraphs[0]) if paragraphs else ""
    default_summary = (plain_first[:90] + "…") if len(plain_first) > 90 else plain_first
    smap = summaries_map or {}
    summary = (
        (fm.get("summary") or "").strip()
        or smap.get(md_path.stem, "")
        or smap.get(title, "")
        or default_summary
    )

    entry = {
        "id": fm.get("id") or f"{section}-{order:02d}",
        "section": section,
        "order": order,
        "title": title,
        "years": years,
        "summary": summary,
        "charCount": char_count,
        "paragraphs": paragraphs,
        "blocks": blocks,
        "_stem": md_path.stem,
    }
    if toc:
        entry["toc"] = toc
    return entry


def find_section_dir(base: Path, candidates: tuple[str, ...]):
    for name in candidates:
        p = base / name
        if p.is_dir():
            return p
    return base / candidates[0]


def build_archive_dict():
    summaries_map = load_summaries_map(CONTENT_DIR)
    chronicle_dir = find_section_dir(CONTENT_DIR, ("1. 个人编年", "个人编年"))
    topics_dir = find_section_dir(CONTENT_DIR, ("2. 专题日志", "专题日志"))

    chronicle_files = (
        sorted(fp for fp in chronicle_dir.glob("*.md") if not fp.name.startswith("_"))
        if chronicle_dir.is_dir()
        else []
    )
    topics_files = (
        sorted(fp for fp in topics_dir.glob("*.md") if not fp.name.startswith("_"))
        if topics_dir.is_dir()
        else []
    )

    chronicle_entries = [
        parse_markdown_entry(fp, "chronicle", i, summaries_map) for i, fp in enumerate(chronicle_files)
    ]
    chronicle_entries.sort(key=lambda x: (x["order"], x["_stem"]))
    for i, item in enumerate(chronicle_entries):
        item["id"] = f"chronicle-{i + 1:02d}"

    topics_entries = [
        parse_markdown_entry(fp, "topics", i, summaries_map) for i, fp in enumerate(topics_files)
    ]
    topics_entries.sort(key=lambda x: (x["order"], x["_stem"]))
    for i, item in enumerate(topics_entries):
        item["id"] = f"topics-{i + 1:02d}"

    entries = chronicle_entries + topics_entries
    warnings = []
    if not chronicle_entries:
        warnings.append("「个人编年」目录为空或不存在")
    if not topics_entries:
        warnings.append("「专题日志」目录为空或不存在")
    for e in entries:
        if e["charCount"] == 0:
            warnings.append(f"[{e['section']}] 「{e['title']}」正文为空")
        e["stem"] = e.pop("_stem", "")

    total_chars = sum(e["charCount"] for e in entries)

    archive = {
        "schemaVersion": 4,
        "meta": {
            "title": "LifeWiki · Jonathan ZHU",
            "totalChars": total_chars,
            "chronicleCount": len(chronicle_entries),
            "topicsCount": len(topics_entries),
            "entryCount": len(entries),
        },
        "entries": entries,
    }
    return archive, warnings


def main():
    parser = argparse.ArgumentParser(description="构建 LifeWiki v4 极简归档明文 JSON（仅个人编年与专题日志）")
    parser.add_argument("--source-dir", type=Path, help="指定本地 app/lifewiki 目录")
    parser.add_argument("--out", type=Path, required=False, help="输出明文 JSON（交给 encrypt-envelope.mjs 加密，切勿提交）")
    parser.add_argument("--strict", action="store_true", help="存在告警时返回非零退出码")
    args = parser.parse_args()

    global CONTENT_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir

    archive_data, warnings = build_archive_dict()
    m = archive_data["meta"]
    stats = (
        f"个人编年 {m['chronicleCount']} 篇 · 专题日志 {m['topicsCount']} 篇 · "
        f"共 {m['totalChars']:,} 字"
    )

    if warnings:
        print(f"[WARN] 检测到 {len(warnings)} 条告警：", file=sys.stderr)
        for w in warnings:
            print(f"  - {w}", file=sys.stderr)
        if args.strict:
            sys.exit(1)

    if not args.out:
        print(f"[DRY RUN] {stats}")
        return

    args.out.write_text(json.dumps(archive_data, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Wrote plaintext JSON to {args.out}: {stats}")


if __name__ == "__main__":
    main()
