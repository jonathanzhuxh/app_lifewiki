#!/usr/bin/env python3
"""
LifeWiki 个人维基归档构建脚本 (零第三方依赖 · Schema v2)

本脚本只负责把五目录结构（events / thoughts / interests / people / stories）与
archive_meta.json 整理成明文 JSON（--out），**不做加密、不接触任何密码**。
加密由 meta_obsidian 的 `.github/scripts/encrypt-envelope.mjs` 使用公钥信封加密完成：
  CI/本机只持有公钥；私钥由 Vault 派生密钥保护，登录私人领域后在浏览器自动解开。

用法：
  python3 build.py --source-dir "<app/personal_wiki 目录>" --out /tmp/archive.json
  python3 build.py --source-dir "<app/personal_wiki 目录>" --strict
  node encrypt-envelope.mjs personal-wiki personal-wiki-key.json /tmp/archive.json personal-wiki-data.enc.json
"""

import argparse
import json
import re
import sys
from pathlib import Path

CONTENT_DIR = Path(__file__).parent / "content"
WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]")


# ---------------- Frontmatter & Markdown 解析 ----------------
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


def normalize_list(val):
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    if isinstance(val, str) and val.strip():
        return [x.strip() for x in val.split(",") if x.strip()]
    return []


def parse_order(val, default=9999):
    try:
        return int(val) if val is not None and str(val).strip() != "" else default
    except (ValueError, TypeError):
        return default


def extract_wikilinks(text: str):
    links = []
    seen = set()
    for m in WIKILINK_RE.finditer(text or ""):
        target = m.group(1).strip()
        label = (m.group(2) or target).strip()
        if target and (target, label) not in seen:
            seen.add((target, label))
            links.append({"target": target, "label": label})
    return links


def strip_wikilink_markup(text: str) -> str:
    """Convert [[Target|Label]] -> Label and [[Target]] -> Target for plain-text char counting."""
    return WIKILINK_RE.sub(lambda m: (m.group(2) or m.group(1)).strip(), text or "")


def parse_body_blocks(body: str):
    """Parse markdown body into structured blocks, paragraphs, and TOC."""
    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    heading_title = title_match.group(1).strip() if title_match else ""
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
        if s == "---":
            blocks.append({"type": "hr"})
        elif s.startswith("## "):
            heading = s[3:].strip()
            sec_id = f"sub-{len(toc)}"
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
    wiki_links = extract_wikilinks("\n".join(paragraphs))
    return heading_title, blocks, paragraphs, toc, char_count, wiki_links


def make_stable_id(prefix: str, idx: int, explicit_id: str = "") -> str:
    if explicit_id:
        clean = re.sub(r"[^A-Za-z0-9_-]+", "-", explicit_id.strip()).strip("-")
        if clean:
            return clean
    return f"{prefix}-{idx:03d}"


def parse_card_file(md_path: Path, card_type: str, idx: int):
    """Parse an atomic LifeWiki card from events/, thoughts/, or interests/."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)
    heading_title, blocks, paragraphs, toc, char_count, wiki_links = parse_body_blocks(body)

    title = fm.get("title") or heading_title or md_path.stem
    plain_first = strip_wikilink_markup(paragraphs[0]) if paragraphs else ""
    default_summary = (plain_first[:90] + "…") if len(plain_first) > 90 else plain_first

    year_val = str(fm.get("year", "") or "").strip()
    era_val = str(fm.get("era", "") or "").strip()
    facets = normalize_list(fm.get("facets"))
    aliases = normalize_list(fm.get("aliases"))
    related = normalize_list(fm.get("related"))

    card = {
        "id": make_stable_id(card_type, idx, fm.get("id", "")),
        "type": card_type,
        "title": title,
        "year": year_val,
        "era": era_val,
        "location": str(fm.get("location", "") or "").strip(),
        "facets": facets,
        "aliases": aliases,
        "related": related,
        "summary": str(fm.get("summary", "") or "").strip() or default_summary,
        "updated": str(fm.get("updated", "") or "").strip(),
        "isDraft": char_count == 0,
        "paragraphs": paragraphs,
        "charCount": char_count,
        "wikiLinks": wiki_links,
        "_order": parse_order(fm.get("order")),
        "_filename": md_path.name,
        "_stem": md_path.stem,
    }
    if toc:
        card["toc"] = toc
    if blocks:
        card["blocks"] = blocks
    return card


def parse_person_file(md_path: Path, idx: int):
    """Parse a person card from people/."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    name = fm.get("name") or (title_match.group(1).strip() if title_match else md_path.stem)
    if title_match:
        body = body[title_match.end() :].strip()

    paragraphs = [p.strip() for p in body.splitlines() if p.strip()]
    note = " ".join(paragraphs)
    aliases = normalize_list(fm.get("aliases"))
    facets = normalize_list(fm.get("facets"))
    related = normalize_list(fm.get("related"))
    wiki_links = extract_wikilinks(note)

    person = {
        "id": make_stable_id("person", idx, fm.get("id", "")),
        "name": name,
        "relation": str(fm.get("relation", "故人") or "故人").strip(),
        "role": str(fm.get("role", "") or "").strip(),
        "note": note,
        "charCount": len(strip_wikilink_markup(note)),
        "_order": parse_order(fm.get("order")),
        "_filename": md_path.name,
        "_stem": md_path.stem,
    }
    if aliases:
        person["aliases"] = aliases
    if facets:
        person["facets"] = facets
    if related:
        person["related"] = related
    if wiki_links:
        person["wikiLinks"] = wiki_links
    return person


def parse_story_file(md_path: Path, idx: int):
    """Parse a preserved long-form story from stories/."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)
    heading_title, blocks, paragraphs, toc, char_count, wiki_links = parse_body_blocks(body)

    title = fm.get("title") or heading_title or md_path.stem
    plain_first = strip_wikilink_markup(paragraphs[0]) if paragraphs else ""
    default_tagline = (plain_first[:90] + "…") if len(plain_first) > 90 else plain_first

    story = {
        "id": make_stable_id("story", idx, fm.get("id", "")),
        "type": "story",
        "title": title,
        "category": str(fm.get("category", "专题故事") or "专题故事").strip(),
        "tagline": str(fm.get("tagline", "") or "").strip() or default_tagline,
        "year": str(fm.get("year", "") or "").strip(),
        "era": str(fm.get("era", "") or "").strip(),
        "location": str(fm.get("location", "") or "").strip(),
        "facets": normalize_list(fm.get("facets")),
        "aliases": normalize_list(fm.get("aliases")),
        "related": normalize_list(fm.get("related")),
        "paragraphs": paragraphs,
        "charCount": char_count,
        "wikiLinks": wiki_links,
        "_order": parse_order(fm.get("order")),
        "_filename": md_path.name,
        "_stem": md_path.stem,
    }
    if toc:
        story["toc"] = toc
    if blocks:
        story["blocks"] = blocks
    return story


def sort_key_year_order(item):
    year_match = re.search(r"\d{4}", item.get("year") or "")
    year_num = int(year_match.group(0)) if year_match else 9999
    return (item["_order"], year_num, item["_filename"])


# ---------------- 校验与归档构建 ----------------
def validate_archive(archive_data: dict, stems_map: dict):
    warnings = []
    valid_eras = {e["id"] for e in archive_data["meta"].get("eras", []) if e.get("id")}
    valid_facets = {f["name"] for f in archive_data["meta"].get("facets", []) if f.get("name")}

    known_targets = set(stems_map.keys())
    for c in archive_data["cards"]:
        known_targets.add(c["title"])
        known_targets.add(c["id"])
        for a in c.get("aliases", []):
            known_targets.add(a)
    for s in archive_data["stories"]:
        known_targets.add(s["title"])
        known_targets.add(s["id"])
        for a in s.get("aliases", []):
            known_targets.add(a)
    for p in archive_data["people"]:
        known_targets.add(p["name"])
        known_targets.add(p["id"])
        m = re.match(r"^(.+?)[（(](.+?)[）)]$", p["name"])
        if m:
            known_targets.add(m.group(1).strip())
            known_targets.add(m.group(2).strip())
        for a in p.get("aliases", []):
            known_targets.add(a)
    for proj in archive_data["meta"].get("projectLinks", []):
        known_targets.add(proj["name"])
        for a in proj.get("aliases", []):
            known_targets.add(a)

    def check_item(kind, label, item):
        era = item.get("era", "")
        if era and valid_eras and era not in valid_eras:
            warnings.append(f"[{kind}] 「{label}」引用了不存在的 era: {era}")
        for fac in item.get("facets", []):
            if valid_facets and fac not in valid_facets:
                warnings.append(f"[{kind}] 「{label}」使用了未定义的 facet: {fac}")
        for wl in item.get("wikiLinks", []):
            tgt = wl["target"]
            if tgt not in known_targets:
                warnings.append(f"[{kind}] 「{label}」存在悬空双链: [[{tgt}]]")
        for rel in item.get("related", []):
            if rel not in known_targets:
                warnings.append(f"[{kind}] 「{label}」存在悬空 related 引用: {rel}")

    for c in archive_data["cards"]:
        check_item(c["type"], c["title"], c)
    for s in archive_data["stories"]:
        check_item("story", s["title"], s)
    for p in archive_data["people"]:
        check_item("person", p["name"], p)

    return warnings


def build_archive_dict():
    meta = json.loads((CONTENT_DIR / "archive_meta.json").read_text(encoding="utf-8"))

    events_dir = CONTENT_DIR / "events"
    thoughts_dir = CONTENT_DIR / "thoughts"
    interests_dir = CONTENT_DIR / "interests"
    people_dir = CONTENT_DIR / "people"
    stories_dir = CONTENT_DIR / "stories"

    def load_cards(directory: Path, card_type: str):
        if not directory.is_dir():
            return []
        files = sorted(fp for fp in directory.glob("*.md") if not fp.name.startswith("_"))
        parsed = [parse_card_file(fp, card_type, i) for i, fp in enumerate(files)]
        parsed.sort(key=sort_key_year_order)
        for i, item in enumerate(parsed):
            if re.match(rf"^{re.escape(card_type)}-\d+$", item["id"]):
                item["id"] = f"{card_type}-{i:03d}"
        return parsed

    events = load_cards(events_dir, "event")
    thoughts = load_cards(thoughts_dir, "thought")
    interests = load_cards(interests_dir, "interest")

    all_cards = events + thoughts + interests

    # 人物传
    people_files = sorted(fp for fp in people_dir.glob("*.md") if not fp.name.startswith("_")) if people_dir.is_dir() else []
    parsed_people = [parse_person_file(fp, i) for i, fp in enumerate(people_files)]
    parsed_people.sort(key=lambda x: (x["_order"], x["_filename"]))
    for i, p in enumerate(parsed_people):
        if re.match(r"^person-\d+$", p["id"]):
            p["id"] = f"person-{i:03d}"

    # 专题故事
    story_files = sorted(fp for fp in stories_dir.glob("*.md") if not fp.name.startswith("_")) if stories_dir.is_dir() else []
    parsed_stories = [parse_story_file(fp, i) for i, fp in enumerate(story_files)]
    parsed_stories.sort(key=lambda x: (x["_order"], x["_filename"]))
    for i, s in enumerate(parsed_stories):
        if re.match(r"^story-\d+$", s["id"]):
            s["id"] = f"story-{i:03d}"

    stems_map = {}
    for item in all_cards + parsed_stories:
        stems_map[item["_stem"]] = item["id"]
    for p in parsed_people:
        stems_map[p["_stem"]] = p["id"]

    # 清理内部排序键
    for item in all_cards + parsed_stories + parsed_people:
        item.pop("_order", None)
        item.pop("_filename", None)
        item.pop("_stem", None)

    total_chars = (
        sum(c["charCount"] for c in all_cards)
        + sum(s["charCount"] for s in parsed_stories)
        + sum(p["charCount"] for p in parsed_people)
    )

    archive = {
        "schemaVersion": 2,
        "meta": {
            "title": meta.get("title", "个人维基"),
            "subtitle": meta.get("subtitle", ""),
            "owner": meta.get("owner", ""),
            "recipient": meta.get("recipient", ""),
            "epigraph": meta.get("epigraph", ""),
            "epigraphSource": meta.get("epigraphSource", ""),
            "totalChars": total_chars,
            "eventCount": len(events),
            "thoughtCount": len(thoughts),
            "interestCount": len(interests),
            "cardCount": len(all_cards),
            "peopleCount": len(parsed_people),
            "storyCount": len(parsed_stories),
            "facets": meta.get("facets", []),
            "eras": meta.get("eras", []),
            "projectLinks": meta.get("projectLinks", []),
        },
        "cards": all_cards,
        "people": parsed_people,
        "stories": parsed_stories,
    }

    warnings = validate_archive(archive, stems_map)
    return archive, warnings


def main():
    parser = argparse.ArgumentParser(description="整理 LifeWiki 个人维基文稿为明文 JSON（加密由 encrypt-envelope.mjs 完成）")
    parser.add_argument("--source-dir", type=Path, help="直接指定本地 app/personal_wiki 目录（CI/Actions 用）")
    parser.add_argument("--out", type=Path, required=False, help="输出明文 JSON（交给 encrypt-envelope.mjs 加密，切勿提交）")
    parser.add_argument("--strict", action="store_true", help="存在悬空双链或无效 era/facet 时返回非零退出码")
    args = parser.parse_args()

    global CONTENT_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir

    archive_data, warnings = build_archive_dict()
    m = archive_data["meta"]
    stats = (
        f"{m['eventCount']} events, {m['thoughtCount']} thoughts, {m['interestCount']} interests, "
        f"{m['peopleCount']} people, {m['storyCount']} stories, "
        f"{m['totalChars']:,} total characters."
    )

    if warnings:
        print(f"[WARN] 检测到 {len(warnings)} 条引用告警：", file=sys.stderr)
        for w in warnings:
            print(f"  - {w}", file=sys.stderr)
        if args.strict:
            sys.exit(1)

    if not args.out:
        print(f"[DRY RUN] {stats}\n未指定 --out，未写出文件。")
        return

    args.out.write_text(json.dumps(archive_data, ensure_ascii=False), encoding="utf-8")
    print(f"[OK] Wrote plaintext JSON to {args.out} (do not commit): {stats}")


if __name__ == "__main__":
    main()
