#!/usr/bin/env python3
"""
私家历史档案构建脚本 (零第三方依赖)

本脚本只负责把 Markdown 文稿整理成明文 JSON（--out），**不做加密、不接触任何密码**。
加密由 backup_obsidian 的 `.github/scripts/encrypt-envelope.mjs` 使用公钥信封加密完成：
  CI/本机只持有公钥；私钥由 Vault 派生密钥保护，登录私人领域后在浏览器自动解开。

用法：
  python3 build.py --source-dir "<3.3 Private History 目录>" --out /tmp/archive.json
  node encrypt-envelope.mjs private-history private-history-key.json /tmp/archive.json data.enc.json
"""

import argparse
import json
import re
from pathlib import Path

CONTENT_DIR = Path(__file__).parent / "content"


# ---------------- Markdown 解析 ----------------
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
    current_list_key = None
    for line in lines[1:end_idx]:
        raw = line.rstrip()
        if not raw.strip() or raw.strip().startswith("#"):
            continue
        if raw.lstrip().startswith("- ") and current_list_key:
            val = raw.lstrip()[2:].strip().strip("\"'")
            if val:
                fm.setdefault(current_list_key, []).append(val)
            continue
        m = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", raw)
        if not m:
            current_list_key = None
            continue
        key, val = m.group(1).strip(), m.group(2).strip()
        if val == "":
            fm[key] = []
            current_list_key = key
        elif val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            fm[key] = [x.strip().strip("\"'") for x in inner.split(",") if x.strip()] if inner else []
            current_list_key = None
        else:
            fm[key] = val.strip("\"'")
            current_list_key = None

    body = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return fm, body


def strip_frontmatter(text: str) -> str:
    _, body = parse_frontmatter(text)
    return body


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


def parse_topic_file(md_path: Path, idx: int, topic_meta: dict = None):
    """Parse an independent topic markdown file (supports optional YAML frontmatter & ##/### subheadings)."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    doc_title = fm.get("title") or (title_match.group(1).strip() if title_match else md_path.stem)
    if title_match:
        body = body[title_match.end() :].strip()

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
    extra = (topic_meta or {}).get(doc_title, {})

    default_tagline = paragraphs[0][:90] + "…" if paragraphs else ""
    order_val = fm.get("order")
    try:
        order_num = int(order_val) if order_val is not None else 9999
    except (ValueError, TypeError):
        order_num = 9999

    item = {
        "id": f"topic-{idx}",
        "title": doc_title,
        "icon": fm.get("icon") or extra.get("icon") or "篇",
        "category": fm.get("category") or extra.get("category") or "专题",
        "tagline": fm.get("tagline") or extra.get("tagline") or default_tagline,
        "paragraphs": paragraphs,
        "charCount": char_count,
        "_order": order_num,
        "_filename": md_path.name,
    }
    if toc:
        item["toc"] = toc
        item["blocks"] = blocks
    return item


def parse_person_file(md_path: Path):
    """Parse an independent person markdown file from people/."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    name = fm.get("name") or (title_match.group(1).strip() if title_match else md_path.stem)
    if title_match:
        body = body[title_match.end() :].strip()

    note = " ".join(p.strip() for p in body.splitlines() if p.strip())
    aliases = fm.get("aliases", [])
    if isinstance(aliases, str):
        aliases = [a.strip() for a in aliases.split(",") if a.strip()]
    order_val = fm.get("order")
    try:
        order_num = int(order_val) if order_val is not None else 9999
    except (ValueError, TypeError):
        order_num = 9999

    person = {
        "name": name,
        "relation": fm.get("relation", "故人"),
        "role": fm.get("role", ""),
        "note": note,
        "_order": order_num,
        "_filename": md_path.name,
    }
    if aliases:
        person["aliases"] = aliases
    return person


def build_archive_dict():
    meta = json.loads((CONTENT_DIR / "archive_meta.json").read_text(encoding="utf-8"))
    chronicle_dir = CONTENT_DIR / "chronicle"
    topics_dir = CONTENT_DIR / "topics"
    people_dir = CONTENT_DIR / "people"

    chronicle_files = sorted(chronicle_dir.glob("*.md")) if chronicle_dir.is_dir() else []
    if not chronicle_files:
        raise FileNotFoundError(f"未在 {chronicle_dir} 找到编年史 Markdown 文稿")

    # 1. 编年史
    chronicle_title = "私家历史 编年篇"
    chronicle_sections = []
    related_1 = []
    for md_file in chronicle_files:
        t, secs, rel = parse_markdown_sections(md_file)
        chronicle_title = t
        chronicle_sections.extend(secs)
        related_1.extend(rel)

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
                "personalSummary": extra.get(
                    "personalSummary",
                    sec["paragraphs"][0][:90] + "…" if sec["paragraphs"] else "",
                ),
                "relatedProjects": extra.get("relatedProjects", []),
            }
        )

    # 2. 专题志
    topic_files = sorted(topics_dir.glob("*.md")) if topics_dir.is_dir() else []
    if not topic_files:
        raise FileNotFoundError(f"未在 {topics_dir} 找到专题志 Markdown 文稿")

    topic_meta = meta.get("topicMeta", {})
    topics_title = "专题志"
    parsed_topics = [
        parse_topic_file(fp, i, topic_meta)
        for i, fp in enumerate(topic_files)
    ]
    parsed_topics.sort(key=lambda x: (x["_order"], x["_filename"]))
    unified_topics = []
    for i, item in enumerate(parsed_topics):
        item["id"] = f"topic-{i}"
        item.pop("_order", None)
        item.pop("_filename", None)
        unified_topics.append(item)

    # 3. 人物传
    if people_dir.is_dir() and list(people_dir.glob("*.md")):
        parsed_people = [parse_person_file(fp) for fp in sorted(people_dir.glob("*.md"))]
        parsed_people.sort(key=lambda x: (x["_order"], x["_filename"]))
        people_list = []
        for p in parsed_people:
            p.pop("_order", None)
            p.pop("_filename", None)
            people_list.append(p)
    else:
        people_list = meta.get("people", [])

    all_related = sorted(set(related_1))
    total_chars = sum(s["charCount"] for s in chronicle_sections) + sum(
        t["charCount"] for t in unified_topics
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
            "topicCount": len(unified_topics),
            "bookCount": 0,
            "relatedSeries": all_related,
            "projectLinks": meta.get("projectLinks", []),
        },
        "chronicle": {
            "title": chronicle_title,
            "chapters": chronicle_sections,
        },
        "topics": {
            "title": topics_title,
            "essays": unified_topics,
        },
        "books": [],
        "people": people_list,
    }


def main():
    parser = argparse.ArgumentParser(description="整理私家历史文稿为明文 JSON（加密由 encrypt-envelope.mjs 完成）")
    parser.add_argument("--source-dir", type=Path, help="直接指定本地 3.3 Private History 目录（CI/Actions 用）")
    parser.add_argument("--out", type=Path, required=False, help="输出明文 JSON（交给 encrypt-envelope.mjs 加密，切勿提交）")
    args = parser.parse_args()

    global CONTENT_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir

    archive_data = build_archive_dict()
    stats = (
        f"{archive_data['meta']['chronicleCount']} chronicle chapters, "
        f"{archive_data['meta']['topicCount']} topic essays, "
        f"{len(archive_data['people'])} people, "
        f"{archive_data['meta']['totalChars']:,} total characters."
    )

    if not args.out:
        print(f"[DRY RUN] {stats}\n未指定 --out，未写出文件。")
        return
    args.out.write_text(json.dumps(archive_data, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Wrote plaintext JSON to {args.out} (do not commit): {stats}")


if __name__ == "__main__":
    main()
