#!/usr/bin/env python3
"""
LifeWiki 个人维基归档构建脚本 (零第三方依赖 · Schema v3)

本脚本按 archive_meta.json 配置的自我词条类别（缺省为 traits / philosophy / interests / relationships / spaces / events）、
people/ 人物目录与元数据整理成明文 JSON（--out），**不做加密、不接触任何密码**。
加密由 meta_obsidian 的 `.github/scripts/encrypt-envelope.mjs` 使用公钥信封加密完成：
  CI/本机只持有公钥；私钥由 Vault 派生密钥保护，登录私人领域后在浏览器自动解开。

用法：
  python3 build.py --source-dir "<app/lifewiki 目录>" --out /tmp/archive.json
  python3 build.py --source-dir "<app/lifewiki 目录>" --strict
  node encrypt-envelope.mjs lifewiki lifewiki-key.json /tmp/archive.json lifewiki-data.enc.json
"""

import argparse
import json
import re
import sys
from pathlib import Path

CONTENT_DIR = Path(__file__).parent / "content"
WIKILINK_RE = re.compile(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]")

CATEGORY_DEFS = [
    {"id": "traits", "name": "性格与特质", "desc": "自我底色、处世习惯与跨界角色定位。", "color": "#0f766e"},
    {"id": "philosophy", "name": "观点与哲学", "desc": "历史觉醒、心学信仰、制度构想与工程方法论。", "color": "#0d9488"},
    {"id": "interests", "name": "兴趣爱好", "desc": "地图铁路、航天星舰、J-Pop、体育与养猫日常。", "color": "#059669"},
    {"id": "relationships", "name": "人际关系", "desc": "家族渊源、挚友同频、婚姻育儿与止损边界。", "color": "#475569"},
    {"id": "spaces", "name": "生活空间", "desc": "上海老弄堂、校园与职场版图，以及南洋榜鹅。", "color": "#0284c7"},
    {"id": "events", "name": "人生事件", "desc": "嵌入时代坐标的人生转折、职场攻坚与完整纪实。", "color": "#334155"},
]
CATEGORY_MAP = {c["id"]: c for c in CATEGORY_DEFS}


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


def parse_int(val, default):
    try:
        return int(val) if val is not None and str(val).strip() != "" else default
    except (ValueError, TypeError):
        return default


def parse_bool(val):
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        return val.strip().lower() in ("true", "yes", "1")
    return False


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


def parse_entry_file(md_path: Path, category_id: str, idx: int, category_name: str = ""):
    """Parse a LifeWiki entry markdown file from a configured category directory."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)
    heading_title, blocks, paragraphs, toc, char_count, wiki_links = parse_body_blocks(body)

    title = str(fm.get("title") or heading_title or md_path.stem).strip()
    cloud_label = str(fm.get("cloudLabel") or title).strip()
    raw_weight = parse_int(fm.get("weight"), 2)
    weight = max(1, min(3, raw_weight))

    plain_first = strip_wikilink_markup(paragraphs[0]) if paragraphs else ""
    default_summary = (plain_first[:96] + "…") if len(plain_first) > 96 else plain_first

    year_val = str(fm.get("year", "") or "").strip()
    era_val = str(fm.get("era", "") or "").strip()
    location_val = str(fm.get("location", "") or "").strip()
    tags = normalize_list(fm.get("tags"))
    aliases = normalize_list(fm.get("aliases"))
    related = normalize_list(fm.get("related"))

    explicit_longform = fm.get("isLongform")
    if explicit_longform is not None and str(explicit_longform).strip() != "":
        is_longform = parse_bool(explicit_longform)
    else:
        is_longform = char_count >= 3000 or (len(toc) >= 3 and char_count >= 2500)

    entry = {
        "id": make_stable_id(category_id, idx, fm.get("id", "")),
        "category": category_id,
        "categoryName": category_name or CATEGORY_MAP.get(category_id, {}).get("name", category_id),
        "title": title,
        "cloudLabel": cloud_label,
        "weight": weight,
        "year": year_val,
        "era": era_val,
        "location": location_val,
        "tags": tags,
        "aliases": aliases,
        "related": related,
        "summary": str(fm.get("summary", "") or "").strip() or default_summary,
        "updated": str(fm.get("updated", "") or "").strip(),
        "isLongform": is_longform,
        "isDraft": char_count == 0,
        "paragraphs": paragraphs,
        "charCount": char_count,
        "wikiLinks": wiki_links,
        "_order": parse_int(fm.get("order"), 9999),
        "_rawWeight": raw_weight,
        "_filename": md_path.name,
        "_stem": md_path.stem,
    }
    if toc:
        entry["toc"] = toc
    if blocks:
        entry["blocks"] = blocks
    return entry


def parse_person_file(md_path: Path, idx: int):
    """Parse an independent person card from people/."""
    raw = md_path.read_text(encoding="utf-8")
    fm, body = parse_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    name = str(fm.get("name") or (title_match.group(1).strip() if title_match else md_path.stem)).strip()
    if title_match:
        body = body[title_match.end() :].strip()

    paragraphs = [p.strip() for p in body.splitlines() if p.strip()]
    note = " ".join(paragraphs)
    aliases = normalize_list(fm.get("aliases"))
    tags = normalize_list(fm.get("tags"))
    related = normalize_list(fm.get("related"))
    wiki_links = extract_wikilinks(note)

    person = {
        "id": make_stable_id("person", idx, fm.get("id", "")),
        "name": name,
        "relation": str(fm.get("relation", "故人") or "故人").strip(),
        "role": str(fm.get("role", "") or "").strip(),
        "note": note,
        "charCount": len(strip_wikilink_markup(note)),
        "_order": parse_int(fm.get("order"), 9999),
        "_filename": md_path.name,
        "_stem": md_path.stem,
    }
    if aliases:
        person["aliases"] = aliases
    if tags:
        person["tags"] = tags
    if related:
        person["related"] = related
    if wiki_links:
        person["wikiLinks"] = wiki_links
    return person


def sort_key_entry(item):
    year_match = re.search(r"\d{4}", item.get("year") or "")
    year_num = int(year_match.group(0)) if year_match else 9999
    if item["category"] == "events":
        return (year_num, item["_order"], item["_filename"])
    return (item["_order"], year_num, item["_filename"])


# ---------------- 校验与归档构建 ----------------
def validate_archive(archive_data: dict, stems_map: dict):
    warnings = []
    meta = archive_data["meta"]
    valid_eras = {e["id"] for e in meta.get("eras", []) if e.get("id")}
    era_coverage = {e_id: 0 for e_id in valid_eras}

    # 检查全局唯一 ID
    seen_ids = set()
    for item in archive_data["entries"] + archive_data["people"]:
        item_id = item["id"]
        if item_id in seen_ids:
            warnings.append(f"存在重复实体 ID: {item_id}")
        seen_ids.add(item_id)

    # 注册合法目标索引
    known_targets = set(stems_map.keys())
    for e in archive_data["entries"]:
        known_targets.add(e["title"])
        known_targets.add(e["cloudLabel"])
        known_targets.add(e["id"])
        for a in e.get("aliases", []):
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
    for proj in meta.get("projectLinks", []):
        known_targets.add(proj["name"])
        for a in proj.get("aliases", []):
            known_targets.add(a)

    # 校验词条规则
    for e in archive_data["entries"]:
        label = e["title"]
        cat = e["category"]
        era = e.get("era", "")
        if cat == "events":
            if not era:
                warnings.append(f"[events] 「{label}」缺少 era（人生事件必须绑定时代坐标）")
            elif valid_eras and era not in valid_eras:
                warnings.append(f"[events] 「{label}」引用了不存在的 era: {era}")
            else:
                era_coverage[era] += 1
        else:
            if era:
                warnings.append(f"[{cat}] 「{label}」非人生事件却填写了 era={era}（仅 events 绑定时间轴与大历史）")

        if e.get("_rawWeight") not in (1, 2, 3):
            warnings.append(f"[{cat}] 「{label}」的 weight={e.get('_rawWeight')} 不在 1~3 范围内，已自动钳位")

        for wl in e.get("wikiLinks", []):
            tgt = wl["target"]
            if tgt not in known_targets:
                warnings.append(f"[{cat}] 「{label}」存在悬空双链: [[{tgt}]]")
        for rel in e.get("related", []):
            if rel not in known_targets:
                warnings.append(f"[{cat}] 「{label}」存在悬空 related 引用: {rel}")

    for p in archive_data["people"]:
        for wl in p.get("wikiLinks", []):
            tgt = wl["target"]
            if tgt not in known_targets:
                warnings.append(f"[people] 「{p['name']}」存在悬空双链: [[{tgt}]]")
        for rel in p.get("related", []):
            if rel not in known_targets:
                warnings.append(f"[people] 「{p['name']}」存在悬空 related 引用: {rel}")

    # 校验已配置类别与时代覆盖
    for cat_def in meta.get("categories", []):
        cid = cat_def["id"]
        if meta["categoryCounts"].get(cid, 0) == 0:
            warnings.append(f"类别「{cat_def['name']} ({cid})」为空")

    for e_id, cnt in sorted(era_coverage.items()):
        if cnt == 0:
            warnings.append(f"时代 {e_id} 没有任何 events 词条覆盖")

    return warnings


def build_archive_dict():
    meta = json.loads((CONTENT_DIR / "archive_meta.json").read_text(encoding="utf-8"))

    raw_meta_cats = [c for c in meta.get("categories", []) if isinstance(c, dict) and c.get("id")]
    categories = []
    seen_cids = set()
    if raw_meta_cats:
        for c in raw_meta_cats:
            cid = c["id"]
            if cid in seen_cids:
                continue
            seen_cids.add(cid)
            fallback = CATEGORY_MAP.get(cid, {"id": cid, "name": cid, "desc": "", "color": "#334155"})
            categories.append({**fallback, **c})
    else:
        categories = [dict(cdef) for cdef in CATEGORY_DEFS]

    entries = []
    category_counts = {}
    for cdef in categories:
        cid = cdef["id"]
        dir_path = CONTENT_DIR / cid
        files = sorted(fp for fp in dir_path.glob("*.md") if not fp.name.startswith("_")) if dir_path.is_dir() else []
        parsed = [parse_entry_file(fp, cid, i, category_name=cdef["name"]) for i, fp in enumerate(files)]
        parsed.sort(key=sort_key_entry)
        for i, item in enumerate(parsed):
            if re.match(rf"^{re.escape(cid)}-\d+$", item["id"]):
                item["id"] = f"{cid}-{i:03d}"
        category_counts[cid] = len(parsed)
        entries.extend(parsed)

    people_dir = CONTENT_DIR / "people"
    people_files = sorted(fp for fp in people_dir.glob("*.md") if not fp.name.startswith("_")) if people_dir.is_dir() else []
    parsed_people = [parse_person_file(fp, i) for i, fp in enumerate(people_files)]
    parsed_people.sort(key=lambda x: (x["_order"], x["_filename"]))
    for i, p in enumerate(parsed_people):
        if re.match(r"^person-\d+$", p["id"]):
            p["id"] = f"person-{i:03d}"

    stems_map = {}
    for item in entries + parsed_people:
        stems_map[item["_stem"]] = item["id"]

    total_chars = sum(e["charCount"] for e in entries) + sum(p["charCount"] for p in parsed_people)

    archive = {
        "schemaVersion": 3,
        "meta": {
            "title": meta.get("title", "LifeWiki · 我"),
            "subtitle": meta.get("subtitle", ""),
            "owner": meta.get("owner", ""),
            "recipient": meta.get("recipient", ""),
            "epigraph": meta.get("epigraph", ""),
            "epigraphSource": meta.get("epigraphSource", ""),
            "totalChars": total_chars,
            "entryCount": len(entries),
            "peopleCount": len(parsed_people),
            "categoryCounts": category_counts,
            "categories": categories,
            "eras": meta.get("eras", []),
            "projectLinks": meta.get("projectLinks", []),
        },
        "entries": entries,
        "people": parsed_people,
    }

    warnings = validate_archive(archive, stems_map)

    for item in entries + parsed_people:
        item.pop("_order", None)
        item.pop("_rawWeight", None)
        item.pop("_filename", None)
        item.pop("_stem", None)

    return archive, warnings


def main():
    parser = argparse.ArgumentParser(description="整理 LifeWiki v3 个人维基文稿为明文 JSON（加密由 encrypt-envelope.mjs 完成）")
    parser.add_argument("--source-dir", type=Path, help="直接指定本地 app/lifewiki 目录（CI/Actions 用）")
    parser.add_argument("--out", type=Path, required=False, help="输出明文 JSON（交给 encrypt-envelope.mjs 加密，切勿提交）")
    parser.add_argument("--strict", action="store_true", help="存在告警时返回非零退出码")
    args = parser.parse_args()

    global CONTENT_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir

    archive_data, warnings = build_archive_dict()
    m = archive_data["meta"]
    cat_summary = ", ".join(f"{c['id']}:{m['categoryCounts'].get(c['id'], 0)}" for c in m["categories"])
    stats = f"{m['entryCount']} entries ({cat_summary}), {m['peopleCount']} people, {m['totalChars']:,} total characters."

    if warnings:
        print(f"[WARN] 检测到 {len(warnings)} 条校验告警：", file=sys.stderr)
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
