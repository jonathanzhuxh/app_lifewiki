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
def sync_from_obsidian():
    ESSAYS_DIR.mkdir(parents=True, exist_ok=True)
    folder_enc = urllib.parse.quote(OBSIDIAN_RAW_FOLDER)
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

    meta_enc = urllib.parse.quote(OBSIDIAN_META_FILE)
    proc = subprocess.run(
        ["gh", "api", f"repos/{OBSIDIAN_REPO}/contents/{meta_enc}", "--jq", ".content"],
        capture_output=True,
        text=True,
        check=True,
    )
    meta_bytes = base64.b64decode(proc.stdout.strip())
    (CONTENT_DIR / "archive_meta.json").write_bytes(meta_bytes)
    print(f"[SYNC] archive_meta.json ({len(meta_bytes):,} bytes)")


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
    raw = md_path.read_text(encoding="utf-8")
    body = strip_frontmatter(raw)

    title_match = re.search(r"^#\s+(.+)$", body, re.MULTILINE)
    doc_title = title_match.group(1).strip() if title_match else md_path.stem
    if title_match:
        body = body[title_match.end():].strip()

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
    }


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
    parser.add_argument("--vault", type=Path, help="指定 vault.json 路径（默认自动读取个人主页仓库）")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--encrypt", action="store_true", help="用个人主页 vault 密钥加密生成 data.enc.js")
    mode.add_argument("--plain", action="store_true", help="生成离线明文版 data.js（仅限本地备份）")
    args = parser.parse_args()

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
