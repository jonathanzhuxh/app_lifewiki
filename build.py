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
import os
import re
import sys
import unicodedata
from pathlib import Path

BASE_DIR = Path(__file__).parent
CONTENT_DIR = BASE_DIR / "content"
ESSAYS_DIR = CONTENT_DIR / "essays"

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
    fallback_meta = STANDALONE_META.get(md_path.name, {})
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
        "icon": fm.get("icon") or extra.get("icon") or fallback_meta.get("icon", "篇"),
        "category": fm.get("category") or extra.get("category") or fallback_meta.get("category", "专题"),
        "tagline": fm.get("tagline") or extra.get("tagline") or fallback_meta.get("tagline") or default_tagline,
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


def _clean_title_key(title: str) -> str:
    s = re.sub(r"^\d+[\.\、\s]+", "", str(title or ""))
    s = re.sub(r"[《》「」『』（）()·\s]", "", s)
    return s.lower()


def _has_text_overlap(shorter_paras, longer_text: str) -> bool:
    joined = re.sub(r"\s+", "", "".join(shorter_paras or []))
    if len(joined) < 40 or not longer_text:
        return False
    step = max(18, len(joined) // 36)
    hits = 0
    total = 0
    for i in range(0, len(joined) - 13, step):
        total += 1
        if joined[i : i + 14] in longer_text:
            hits += 1
        if hits >= 3:
            return True
    return total > 0 and hits >= 2 and (hits / total) >= 0.2


def _is_duplicate_topic(essay: dict, book: dict) -> bool:
    a = _clean_title_key(essay.get("title", ""))
    b = _clean_title_key(book.get("title", ""))
    if len(a) >= 2 and len(b) >= 2 and (a in b or b in a):
        return True
    pair_patterns = [
        (r"极客|数码|硬件", r"极客|数码|硬件"),
        (r"波短情长|短波|广播|电波", r"波短情长|短波|广播|电波"),
    ]
    for pa, pb in pair_patterns:
        if re.search(pa, a) and re.search(pb, b):
            return True
    essay_text = re.sub(r"\s+", "", "".join(essay.get("paragraphs", [])))
    book_text = re.sub(r"\s+", "", "".join(book.get("paragraphs", [])))
    if len(essay_text) <= len(book_text):
        return _has_text_overlap(essay.get("paragraphs", []), book_text)
    return _has_text_overlap(book.get("paragraphs", []), essay_text)


def merge_and_dedup_topics(essays: list, standalones: list) -> list:
    used = set()
    unified = []
    for es in essays:
        dup_idx = None
        for i, bk in enumerate(standalones):
            if i not in used and _is_duplicate_topic(es, bk):
                dup_idx = i
                break
        if dup_idx is not None:
            used.add(dup_idx)
            bk = standalones[dup_idx]
            unified.append(bk if bk.get("charCount", 0) >= es.get("charCount", 0) else es)
        else:
            unified.append(es)

    for i, bk in enumerate(standalones):
        if i not in used:
            unified.append(bk)

    for i, item in enumerate(unified):
        item["id"] = f"topic-{i}"
        item.pop("_order", None)
        item.pop("_filename", None)
    return unified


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
    chronicle_dir = CONTENT_DIR / "chronicle"
    topics_dir = CONTENT_DIR / "topics"
    people_dir = CONTENT_DIR / "people"

    # 1. 编年史（优先读取 chronicle/ 文件夹，兼容旧版 raw/）
    chronicle_title = "私家历史 编年篇"
    chronicle_sections = []
    related_1 = []
    if chronicle_dir.is_dir() and list(chronicle_dir.glob("*.md")):
        for md_file in sorted(chronicle_dir.glob("*.md")):
            t, secs, rel = parse_markdown_sections(md_file)
            chronicle_title = t
            chronicle_sections.extend(secs)
            related_1.extend(rel)
    else:
        chronicle_title, chronicle_sections, related_1 = parse_markdown_sections(
            resolve_md("私家历史 编年篇.md", "私家历史_编年篇.md")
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
                "personalSummary": extra.get(
                    "personalSummary",
                    sec["paragraphs"][0][:90] + "…" if sec["paragraphs"] else "",
                ),
                "relatedProjects": extra.get("relatedProjects", []),
            }
        )

    # 2. 专题志（优先读取 topics/ 独立 md 文件夹；旧版 raw/ 则自动合并单行本并去重）
    topic_meta = meta.get("topicMeta", {})
    topics_title = "专题志"
    related_2 = []
    if topics_dir.is_dir() and list(topics_dir.glob("*.md")):
        parsed = [
            parse_topic_file(fp, i, topic_meta)
            for i, fp in enumerate(sorted(topics_dir.glob("*.md")))
        ]
        parsed.sort(key=lambda x: (x["_order"], x["_filename"]))
        unified_topics = []
        for i, item in enumerate(parsed):
            item["id"] = f"topic-{i}"
            item.pop("_order", None)
            item.pop("_filename", None)
            unified_topics.append(item)
    else:
        topics_title, topic_sections, related_2 = parse_markdown_sections(
            resolve_md("私家历史 专题篇.md", "私家历史_专题篇.md")
        )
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

        standalones = []
        for idx, fname in enumerate(
            ["时间前进 历史打弯.md", "豆腐的故事.md", "一位极客的消亡史.md", "波短情长.md"]
        ):
            fp = ESSAYS_DIR / fname
            if fp.exists():
                standalones.append(parse_topic_file(fp, idx, topic_meta))

        unified_topics = merge_and_dedup_topics(topic_sections, standalones)

    # 3. 人物传（优先读取 people/ 文件夹，若无则回退 archive_meta.json["people"]）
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

    all_related = sorted(set(related_1 + related_2))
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

    global CONTENT_DIR, ESSAYS_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir
        ESSAYS_DIR = args.source_dir / "raw"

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
