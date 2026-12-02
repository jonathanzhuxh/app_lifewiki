#!/usr/bin/env python3
"""
私家历史档案构建脚本 (零第三方依赖)
与个人主页 jonathanzhuxh.github.io/private/vault.js 100% 共享密钥体系：
  - 使用你现有的个人主页 vault 用户名与密码，从 vault.json 解出 32 字节主密钥 (rawKey)
  - 用这把 rawKey 以 AES-256-GCM 加密全部私家历史文稿生成 data.enc.js
  - 在个人主页 /private/login/ 登录（密码或 Passkey）后，进入 /private/history/ 自动无感解密！

用法：
  # 同步 Obsidian 全部 6 篇文稿，并用个人主页 vault 用户名/密码加密打包
  python3 build.py --sync-obsidian --encrypt

  # 仅使用本地文稿 + 个人主页 vault 用户名/密码加密打包
  python3 build.py --encrypt

  # 生成本地离线明文版 (data.js，仅限本地冷备份，严禁提交到公开仓库)
  python3 build.py --plain
"""

import argparse
import base64
import ctypes
import ctypes.util
import getpass
import hashlib
import json
import os
import re
import ssl
import subprocess
import sys
import unicodedata
import urllib.parse
from pathlib import Path

BASE_DIR = Path(__file__).parent
CONTENT_DIR = BASE_DIR / "content"
ESSAYS_DIR = CONTENT_DIR / "essays"

VAULT_PBKDF2_ITERATIONS = 600_000
VAULT_AAD_PASSWORD = b"jonathan-private-v1/password"
HISTORY_AAD = b"jonathan-private-history-v1"

OBSIDIAN_REPO = "jonathanzhuxh/App_Obsidian_Backup"
OBSIDIAN_PROJECT_DIR = "3-Project/3.3 Private History"
OBSIDIAN_RAW_FOLDER = f"{OBSIDIAN_PROJECT_DIR}/raw"
OBSIDIAN_META_FILE = f"{OBSIDIAN_PROJECT_DIR}/archive_meta.json"
OBSIDIAN_FILES = [
    "私家历史 编年篇.md",
    "私家历史 专题篇.md",
    "时间前进 历史打弯.md",
    "豆腐的故事.md",
    "一位极客的消亡史.md",
    "波短情长.md",
]

HOMEPAGE_REPO = "jonathanzhuxh/jonathanzhuxh.github.io"
LOCAL_VAULT_PATH = BASE_DIR.parent / "jonathanzhuxh.github.io" / "private" / "vault.json"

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


# ---------------- OpenSSL 1.1+ AES-256-GCM (macOS + Linux 通用) ----------------
def _load_libcrypto():
    candidates = [
        os.path.join(os.path.dirname(ssl._ssl.__file__), "..", "..", "libcrypto.1.1.dylib"),
        os.path.join(os.path.dirname(ssl._ssl.__file__), "..", "..", "libcrypto.3.dylib"),
        ctypes.util.find_library("crypto"),
        "libcrypto.so.3",
        "libcrypto.so.1.1",
    ]
    for path in candidates:
        if not path:
            continue
        try:
            lib = ctypes.CDLL(path)
        except OSError:
            continue
        if not hasattr(lib, "EVP_aes_256_gcm"):
            continue
        lib.EVP_CIPHER_CTX_new.restype = ctypes.c_void_p
        lib.EVP_CIPHER_CTX_free.argtypes = [ctypes.c_void_p]
        lib.EVP_aes_256_gcm.restype = ctypes.c_void_p
        lib.EVP_EncryptInit_ex.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p
        ]
        lib.EVP_EncryptUpdate.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int), ctypes.c_char_p, ctypes.c_int
        ]
        lib.EVP_EncryptFinal_ex.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)
        ]
        lib.EVP_DecryptInit_ex.argtypes = [
            ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p
        ]
        lib.EVP_DecryptUpdate.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int), ctypes.c_char_p, ctypes.c_int
        ]
        lib.EVP_DecryptFinal_ex.argtypes = [
            ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)
        ]
        lib.EVP_CIPHER_CTX_ctrl.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_void_p
        ]
        return lib
    raise RuntimeError("未找到支持 AES-256-GCM 的 libcrypto")


_LIBCRYPTO = None
EVP_CTRL_GCM_SET_IVLEN = 0x9
EVP_CTRL_GCM_GET_TAG = 0x10
EVP_CTRL_GCM_SET_TAG = 0x11


def _lib():
    global _LIBCRYPTO
    if _LIBCRYPTO is None:
        _LIBCRYPTO = _load_libcrypto()
    return _LIBCRYPTO


def aes_gcm_encrypt(key: bytes, iv: bytes, plaintext: bytes, aad: bytes) -> bytes:
    """Returns ciphertext || 16-byte GCM tag (same layout as Web Crypto API)."""
    lib = _lib()
    ctx = lib.EVP_CIPHER_CTX_new()
    try:
        assert lib.EVP_EncryptInit_ex(ctx, lib.EVP_aes_256_gcm(), None, None, None) == 1
        assert lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, len(iv), None) == 1
        assert lib.EVP_EncryptInit_ex(ctx, None, None, key, iv) == 1

        out_len = ctypes.c_int(0)
        if aad:
            assert lib.EVP_EncryptUpdate(ctx, None, ctypes.byref(out_len), aad, len(aad)) == 1

        out_buf = ctypes.create_string_buffer(len(plaintext) + 16)
        assert lib.EVP_EncryptUpdate(ctx, out_buf, ctypes.byref(out_len), plaintext, len(plaintext)) == 1
        total = out_len.value

        final_buf = ctypes.create_string_buffer(16)
        final_len = ctypes.c_int(0)
        assert lib.EVP_EncryptFinal_ex(ctx, final_buf, ctypes.byref(final_len)) == 1

        tag_buf = ctypes.create_string_buffer(16)
        assert lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, 16, tag_buf) == 1

        return out_buf.raw[:total] + final_buf.raw[: final_len.value] + tag_buf.raw[:16]
    finally:
        lib.EVP_CIPHER_CTX_free(ctx)


def aes_gcm_decrypt(key: bytes, iv: bytes, ciphertext_with_tag: bytes, aad: bytes) -> bytes:
    """Decrypts Web Crypto API layout (ciphertext || 16-byte GCM tag)."""
    if len(ciphertext_with_tag) < 16:
        raise ValueError("Invalid GCM ciphertext")
    ct = ciphertext_with_tag[:-16]
    tag = ciphertext_with_tag[-16:]

    lib = _lib()
    ctx = lib.EVP_CIPHER_CTX_new()
    try:
        assert lib.EVP_DecryptInit_ex(ctx, lib.EVP_aes_256_gcm(), None, None, None) == 1
        assert lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, len(iv), None) == 1
        assert lib.EVP_DecryptInit_ex(ctx, None, None, key, iv) == 1

        out_len = ctypes.c_int(0)
        if aad:
            assert lib.EVP_DecryptUpdate(ctx, None, ctypes.byref(out_len), aad, len(aad)) == 1

        out_buf = ctypes.create_string_buffer(len(ct) + 16)
        assert lib.EVP_DecryptUpdate(ctx, out_buf, ctypes.byref(out_len), ct, len(ct)) == 1
        total = out_len.value

        tag_buf = ctypes.create_string_buffer(tag, 16)
        assert lib.EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, 16, tag_buf) == 1

        final_buf = ctypes.create_string_buffer(16)
        final_len = ctypes.c_int(0)
        if lib.EVP_DecryptFinal_ex(ctx, final_buf, ctypes.byref(final_len)) != 1:
            raise ValueError("用户名或密码错误（无法解开个人主页 vault.json）")

        return out_buf.raw[:total] + final_buf.raw[: final_len.value]
    finally:
        lib.EVP_CIPHER_CTX_free(ctx)


def b64url_decode(val: str) -> bytes:
    pad = "=" * ((4 - len(val) % 4) % 4)
    return base64.urlsafe_b64decode(val + pad)


def b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def load_vault_json(vault_path: Path = None) -> dict:
    if vault_path and vault_path.exists():
        return json.loads(vault_path.read_text(encoding="utf-8"))
    if LOCAL_VAULT_PATH.exists():
        return json.loads(LOCAL_VAULT_PATH.read_text(encoding="utf-8"))
    proc = subprocess.run(
        ["gh", "api", f"repos/{HOMEPAGE_REPO}/contents/private/vault.json", "--jq", ".content"],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(base64.b64decode(proc.stdout.strip()).decode("utf-8"))


def unlock_vault_raw_key(vault: dict, username: str, password: str) -> bytes:
    """100% matches jonathanzhuxh.github.io/private/vault.js passwordKey + open()."""
    norm_user = unicodedata.normalize("NFC", username).strip()
    # JS JSON.stringify([norm_user, password]) uses no spaces after comma
    material = json.dumps([norm_user, password], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    salt = b64url_decode(vault["password"]["salt"])
    pw_key = hashlib.pbkdf2_hmac("sha256", material, salt, VAULT_PBKDF2_ITERATIONS, dklen=32)

    iv = b64url_decode(vault["password"]["box"]["iv"])
    ct = b64url_decode(vault["password"]["box"]["ciphertext"])
    raw_key = aes_gcm_decrypt(pw_key, iv, ct, VAULT_AAD_PASSWORD)
    if len(raw_key) != 32:
        raise ValueError("Invalid vault rawKey length")
    return raw_key


# ---------------- Obsidian 同步与 Markdown 解析 ----------------
def _gh_list_dir(remote_folder: str):
    folder_enc = urllib.parse.quote(remote_folder)
    proc = subprocess.run(
        ["gh", "api", f"repos/{OBSIDIAN_REPO}/contents/{folder_enc}"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    items = json.loads(proc.stdout)
    return items if isinstance(items, list) else None


def _gh_download_file(remote_path: str, local_path: Path):
    path_enc = urllib.parse.quote(remote_path)
    proc = subprocess.run(
        ["gh", "api", f"repos/{OBSIDIAN_REPO}/contents/{path_enc}", "--jq", ".content"],
        capture_output=True,
        text=True,
        check=True,
    )
    raw_bytes = base64.b64decode(proc.stdout.strip())
    local_path.parent.mkdir(parents=True, exist_ok=True)
    local_path.write_bytes(raw_bytes)
    print(f"[SYNC] {remote_path} ({len(raw_bytes):,} bytes)")


def sync_from_obsidian():
    CONTENT_DIR.mkdir(parents=True, exist_ok=True)
    structured_folders = ["chronicle", "topics", "people"]
    has_structured = False

    for sub in structured_folders:
        remote_sub = f"{OBSIDIAN_PROJECT_DIR}/{sub}"
        items = _gh_list_dir(remote_sub)
        if not items:
            continue
        has_structured = True
        local_sub = CONTENT_DIR / sub
        local_sub.mkdir(parents=True, exist_ok=True)
        for item in items:
            if item.get("type") == "file" and item["name"].endswith(".md"):
                _gh_download_file(item["path"], local_sub / item["name"])

    if not has_structured:
        ESSAYS_DIR.mkdir(parents=True, exist_ok=True)
        for name in OBSIDIAN_FILES:
            _gh_download_file(f"{OBSIDIAN_RAW_FOLDER}/{name}", ESSAYS_DIR / name)

    _gh_download_file(OBSIDIAN_META_FILE, CONTENT_DIR / "archive_meta.json")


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


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', " ", name).strip()
    return cleaned or "untitled"


def migrate_to_folders(source_dir: Path):
    """将旧版 raw/ + archive_meta.json 拆分为 chronicle/、topics/、people/ 三个独立文件夹。"""
    global CONTENT_DIR, ESSAYS_DIR
    CONTENT_DIR = source_dir
    ESSAYS_DIR = source_dir / "raw"

    meta = json.loads((CONTENT_DIR / "archive_meta.json").read_text(encoding="utf-8"))
    chronicle_dir = source_dir / "chronicle"
    topics_dir = source_dir / "topics"
    people_dir = source_dir / "people"
    chronicle_dir.mkdir(parents=True, exist_ok=True)
    topics_dir.mkdir(parents=True, exist_ok=True)
    people_dir.mkdir(parents=True, exist_ok=True)

    # 1. 复制编年史
    chronicle_src = resolve_md("私家历史 编年篇.md", "私家历史_编年篇.md")
    (chronicle_dir / "私家历史 编年篇.md").write_text(
        chronicle_src.read_text(encoding="utf-8"), encoding="utf-8"
    )
    print(f"[MIGRATE] chronicle/私家历史 编年篇.md")

    # 2. 拆分并去重专题志
    topic_meta = meta.get("topicMeta", {})
    _, topic_sections, _ = parse_markdown_sections(resolve_md("私家历史 专题篇.md", "私家历史_专题篇.md"))
    for i, sec in enumerate(topic_sections):
        extra = topic_meta.get(sec["title"], {})
        sec.update(
            {
                "icon": extra.get("icon", "篇"),
                "category": extra.get("category", "专题"),
                "tagline": extra.get("tagline", ""),
            }
        )

    standalones = []
    standalone_raw_map = {}
    for idx, fname in enumerate(["时间前进 历史打弯.md", "豆腐的故事.md", "一位极客的消亡史.md", "波短情长.md"]):
        fp = ESSAYS_DIR / fname
        if fp.exists():
            item = parse_topic_file(fp, idx, topic_meta)
            standalones.append(item)
            standalone_raw_map[item["title"]] = fp.read_text(encoding="utf-8")

    unified = merge_and_dedup_topics(topic_sections, standalones)
    for order, item in enumerate(unified, start=1):
        title = item["title"]
        clean_title = re.sub(r"^\d+[\.\、\s]+", "", title)
        fname = f"{order:02d} {_safe_filename(clean_title)}.md"
        fm_lines = [
            "---",
            f"title: {clean_title}",
            f"category: {item.get('category', '专题')}",
            f"tagline: {item.get('tagline', '')}",
            f"order: {order}",
            "---",
            "",
        ]
        if title in standalone_raw_map:
            body = strip_frontmatter(standalone_raw_map[title]).strip()
            if not re.match(r"^#\s+", body):
                body = f"# {clean_title}\n\n{body}"
        else:
            body = f"# {clean_title}\n\n" + "\n\n".join(item.get("paragraphs", []))
        (topics_dir / fname).write_text("\n".join(fm_lines) + body + "\n", encoding="utf-8")
        print(f"[MIGRATE] topics/{fname}")

    # 3. 拆分人物传
    for order, p in enumerate(meta.get("people", []), start=1):
        name = p["name"]
        fname = f"{order:02d} {_safe_filename(name)}.md"
        fm_lines = [
            "---",
            f"name: {name}",
            f"relation: {p.get('relation', '故人')}",
            f"role: {p.get('role', '')}",
            f"order: {order}",
        ]
        if p.get("aliases"):
            aliases_str = ", ".join(p["aliases"])
            fm_lines.append(f"aliases: [{aliases_str}]")
        fm_lines.extend(["---", "", f"# {name}", "", p.get("note", ""), ""])
        (people_dir / fname).write_text("\n".join(fm_lines), encoding="utf-8")
        print(f"[MIGRATE] people/{fname}")

    print(f"[DONE] 已生成 chronicle/、topics/ ({len(unified)} 篇)、people/ ({len(meta.get('people', []))} 位)，原 raw/ 已保留。")


def encrypt_with_vault_key(plaintext_bytes: bytes, raw_key: bytes) -> dict:
    iv = os.urandom(12)
    ct_with_tag = aes_gcm_encrypt(raw_key, iv, plaintext_bytes, HISTORY_AAD)
    return {
        "v": 2,
        "alg": "VAULT-RAWKEY+AES-256-GCM",
        "aad": HISTORY_AAD.decode("ascii"),
        "iv": b64url_encode(iv),
        "ct": b64url_encode(ct_with_tag),
    }


def main():
    parser = argparse.ArgumentParser(description="构建私家历史数字档案馆（复用个人主页 vault 密钥）")
    parser.add_argument("--sync-obsidian", action="store_true", help="先从 App_Obsidian_Backup 拉取最新文稿")
    parser.add_argument("--source-dir", type=Path, help="直接指定本地 3.3 Private History 目录（CI/Actions 用）")
    parser.add_argument("--migrate", type=Path, help="将指定目录的旧版 raw/ 拆分为 chronicle/、topics/、people/ 三个文件夹")
    parser.add_argument("--vault", type=Path, help="指定 vault.json 路径（默认自动读取个人主页仓库）")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--encrypt", action="store_true", help="用个人主页 vault 密钥加密生成 data.enc.js")
    mode.add_argument("--plain", action="store_true", help="生成离线明文版 data.js（仅限本地备份）")
    args = parser.parse_args()

    if args.migrate:
        migrate_to_folders(args.migrate)
        return

    global CONTENT_DIR, ESSAYS_DIR
    if args.source_dir:
        CONTENT_DIR = args.source_dir
        ESSAYS_DIR = args.source_dir / "raw"
    elif args.sync_obsidian:
        sync_from_obsidian()

    archive_data = build_archive_dict()
    stats = (
        f"{archive_data['meta']['chronicleCount']} chronicle chapters, "
        f"{archive_data['meta']['topicCount']} topic essays, "
        f"{len(archive_data['people'])} people, "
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

    vault = load_vault_json(args.vault)
    username = os.environ.get("VAULT_USER") or input("请输入个人主页 Vault 用户名: ").strip()
    password = os.environ.get("VAULT_PASS") or getpass.getpass("请输入个人主页 Vault 密码: ")
    if not username or not password:
        print("错误：用户名和密码均不能为空。", file=sys.stderr)
        sys.exit(1)

    try:
        raw_key = unlock_vault_raw_key(vault, username, password)
    except Exception as exc:
        print(f"验证失败：{exc}", file=sys.stderr)
        sys.exit(1)

    plaintext = json.dumps(archive_data, ensure_ascii=False).encode("utf-8")
    encrypted = encrypt_with_vault_key(plaintext, raw_key)

    out_path = BASE_DIR / "data.enc.js"
    js_content = (
        "// AES-256-GCM encrypted with homepage vault content key.\n"
        "// Automatically unlocked after signing in at /private/login/ (password or passkey).\n"
        f"window.ARCHIVE_DATA_ENC = {json.dumps(encrypted, ensure_ascii=True, indent=2)};\n"
    )
    out_path.write_text(js_content, encoding="utf-8")

    plain_path = BASE_DIR / "data.js"
    if plain_path.exists():
        plain_path.unlink()

    print(f"[ENCRYPTED · VAULT KEY] Built {out_path}: {stats}")


if __name__ == "__main__":
    main()
