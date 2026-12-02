(function () {
  // ---------- 状态 ----------
  let DATA = null;
  let isEncryptedMode = false;
  let appInitialized = false;
  let activeView = "chronicle";
  let activeRelationFilter = "全部";
  let currentReaderList = [];
  let currentReaderIndex = -1;
  let currentReaderType = "chronicle";

  // ---------- DOM 引用 ----------
  const authGate = document.getElementById("authGate");
  const authForm = document.getElementById("authForm");
  const authUser = document.getElementById("authUser");
  const authPass = document.getElementById("authPass");
  const authError = document.getElementById("authError");
  const authSubmit = document.getElementById("authSubmit");
  const archiveApp = document.getElementById("archiveApp");
  const lockBtn = document.getElementById("lockBtn");

  const navTabs = document.querySelectorAll(".nav-tab");
  const heroSection = document.getElementById("heroSection");
  const searchInput = document.getElementById("searchInput");
  const clearSearchBtn = document.getElementById("clearSearchBtn");
  const themeToggle = document.getElementById("themeToggle");
  const fontBtns = document.querySelectorAll(".font-controls .tool-btn");

  const readerModal = document.getElementById("readerModal");
  const readerClose = document.getElementById("readerClose");
  const readerScroll = document.getElementById("readerScroll");
  const prevArticleBtn = document.getElementById("prevArticleBtn");
  const nextArticleBtn = document.getElementById("nextArticleBtn");

  // ---------- 加密解密（Web Crypto API） ----------
  function b64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function b64urlToBytes(val) {
    const pad = "=".repeat((4 - (val.length % 4)) % 4);
    return b64ToBytes(val.replaceAll("-", "+").replaceAll("_", "/") + pad);
  }

  async function decryptWithVaultKey(encPayload, rawKeyInput) {
    const rawKey = rawKeyInput instanceof Uint8Array ? rawKeyInput : new Uint8Array(rawKeyInput);
    if (rawKey.length !== 32) throw new Error("无效的 Vault 主密钥");
    const aesKey = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["decrypt"]);
    const iv = b64urlToBytes(encPayload.iv);
    const ct = b64urlToBytes(encPayload.ct);
    const aad = new TextEncoder().encode(encPayload.aad || "jonathan-private-history-v1");
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
      aesKey,
      ct
    );
    rawKey.fill(0);
    return JSON.parse(new TextDecoder().decode(plainBuf));
  }

  function concatBytes(...arrays) {
    const total = arrays.reduce((sum, a) => sum + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) {
      out.set(a, offset);
      offset += a.length;
    }
    return out;
  }

  function timingSafeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  async function decryptArchive(encPayload, username, password) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error(
        "当前浏览器在 file:// 协议下限制了 Web Crypto 解密。请通过 HTTPS（如 GitHub Pages）打开，或在本地运行 `python3 -m http.server 8000` 后访问 http://localhost:8000。"
      );
    }

    const salt = b64ToBytes(encPayload.salt);
    const iv = b64ToBytes(encPayload.iv);
    const expectedMac = b64ToBytes(encPayload.mac);
    const ct = b64ToBytes(encPayload.ct);
    const iterations = encPayload.iter || 310000;

    const passBytes = new TextEncoder().encode(`${username.trim()}::${password}`);
    const baseKey = await crypto.subtle.importKey("raw", passBytes, "PBKDF2", false, [
      "deriveBits",
    ]);

    const derivedBits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      baseKey,
      512 // 64 bytes: 32B AES-256 + 32B HMAC-SHA256
    );
    const keyBytes = new Uint8Array(derivedBits);
    const encKeyBytes = keyBytes.slice(0, 32);
    const macKeyBytes = keyBytes.slice(32, 64);

    // 1. 先验证 HMAC-SHA256 (Encrypt-then-MAC)
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      macKeyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const macInput = concatBytes(salt, iv, ct);
    const actualMac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, macInput));

    if (!timingSafeEqual(actualMac, expectedMac)) {
      throw new Error("用户名或密码不正确，无法解密档案馆。");
    }

    // 2. HMAC 通过后再用 AES-256-CBC 解密
    const aesKey = await crypto.subtle.importKey(
      "raw",
      encKeyBytes,
      { name: "AES-CBC" },
      false,
      ["decrypt"]
    );
    const plainBuf = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, aesKey, ct);
    const plainText = new TextDecoder().decode(plainBuf);
    return JSON.parse(plainText);
  }

  // ---------- 工具函数 ----------
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderInlineMarkdown(text) {
    return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  }

  function formatChars(n) {
    return n >= 10000 ? `${(n / 10000).toFixed(2)} 万字` : `${n.toLocaleString()} 字`;
  }

  // ---------- 初始化头部与卷首语 ----------
  function initMeta() {
    document.getElementById("brandSeal").textContent = (DATA.meta.owner || "史").slice(0, 1);
    document.getElementById("siteTitle").textContent = DATA.meta.title;
    document.getElementById("siteSubtitle").textContent = DATA.meta.subtitle;
    document.getElementById("heroRecipient").textContent = DATA.meta.recipient;
    document.getElementById("heroEpigraph").textContent = `“${DATA.meta.epigraph}”`;
    document.getElementById("heroSource").textContent = `—— ${DATA.meta.epigraphSource}`;
    document.getElementById("heroStats").textContent =
      `已归档 ${DATA.meta.chronicleCount} 篇编年 · ${DATA.meta.topicCount} 篇专题 · ${DATA.meta.bookCount || 0} 本别册 · 共 ${formatChars(DATA.meta.totalChars)}`;
  }

  // ---------- 视图切换 ----------
  function switchView(viewName) {
    activeView = viewName;
    document.querySelectorAll(".view-section").forEach((el) => el.classList.add("hidden"));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.remove("hidden");

    heroSection.classList.toggle("hidden", viewName === "search");

    navTabs.forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.view === viewName);
    });
  }

  // ---------- 视图 1：编年双轨 ----------
  function renderChronicle() {
    const ruler = document.getElementById("yearRuler");
    const container = document.getElementById("dualTimeline");

    ruler.innerHTML = DATA.chronicle.chapters
      .map(
        (ch) =>
          `<button class="ruler-chip" data-target="${ch.id}">${escapeHtml(ch.years || ch.title)}</button>`
      )
      .join("");

    ruler.querySelectorAll(".ruler-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const el = document.getElementById(btn.dataset.target);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });

    container.innerHTML = DATA.chronicle.chapters
      .map((ch, idx) => {
        const historyLis = (ch.historyEvents || [])
          .map((ev) => `<li>${escapeHtml(ev)}</li>`)
          .join("");

        return `
          <div class="timeline-row" id="${ch.id}">
            <div class="timeline-history">
              <div>
                <span class="timeline-years-badge">${escapeHtml(ch.years)}</span>
                ${ch.eraTag ? `<span class="timeline-era-tag">${escapeHtml(ch.eraTag)}</span>` : ""}
              </div>
              <ul class="history-list">${historyLis}</ul>
            </div>

            <div class="timeline-node" aria-hidden="true"></div>

            <div class="timeline-personal-wrap">
              <div class="personal-card" data-idx="${idx}" role="button" tabindex="0">
                <div class="card-top-meta">
                  <span>📍 ${escapeHtml(ch.location || "记忆坐标")}</span>
                  <span>${formatChars(ch.charCount)}</span>
                </div>
                <h3>${escapeHtml(ch.title)}</h3>
                <p>${escapeHtml(ch.personalSummary)}</p>
                <span class="read-more-link">展开完整正文 →</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    container.querySelectorAll(".personal-card").forEach((card) => {
      const open = () => openReader("chronicle", Number(card.dataset.idx));
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    });
  }

  // ---------- 视图 2：专题展馆 ----------
  function renderTopics() {
    const grid = document.getElementById("topicsGrid");
    grid.innerHTML = DATA.topics.essays
      .map(
        (es, idx) => `
          <div class="topic-card" data-idx="${idx}" role="button" tabindex="0">
            <div>
              <div class="topic-card-head">
                <div class="topic-seal">${escapeHtml(es.icon)}</div>
                <div>
                  <div class="topic-cat">${escapeHtml(es.category)}</div>
                  <h3>${escapeHtml(es.title)}</h3>
                </div>
              </div>
              <p class="topic-tagline" style="margin-top:0.9rem;">${escapeHtml(es.tagline)}</p>
            </div>
            <div class="topic-foot">
              <span>${formatChars(es.charCount)}</span>
              <span class="read-more-link">进入展厅阅读 →</span>
            </div>
          </div>
        `
      )
      .join("");

    grid.querySelectorAll(".topic-card").forEach((card) => {
      const open = () => openReader("topics", Number(card.dataset.idx));
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    });

    const booksGrid = document.getElementById("booksGrid");
    const books = DATA.books || [];
    booksGrid.innerHTML = books
      .map(
        (bk, idx) => `
          <div class="topic-card" data-book-idx="${idx}" role="button" tabindex="0">
            <div>
              <div class="topic-card-head">
                <div class="topic-seal" style="background:var(--accent-history-bg);color:var(--accent-history);border-color:color-mix(in srgb, var(--accent-history) 28%, transparent);">${escapeHtml(bk.icon)}</div>
                <div>
                  <div class="topic-cat">${escapeHtml(bk.category)}</div>
                  <h3>${escapeHtml(bk.title)}</h3>
                </div>
              </div>
              <p class="topic-tagline" style="margin-top:0.9rem;">${escapeHtml(bk.tagline)}</p>
            </div>
            <div class="topic-foot">
              <span>${formatChars(bk.charCount)}${bk.toc && bk.toc.length ? ` · ${bk.toc.length} 章` : ""}</span>
              <span class="read-more-link">展开单行本 →</span>
            </div>
          </div>
        `
      )
      .join("");

    booksGrid.querySelectorAll(".topic-card").forEach((card) => {
      const open = () => openReader("books", Number(card.dataset.bookIdx));
      card.addEventListener("click", open);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    });
  }

  // ---------- 视图 3：人物与时代词典 ----------
  function renderPeople() {
    const grid = document.getElementById("peopleGrid");
    const list =
      activeRelationFilter === "全部"
        ? DATA.people
        : DATA.people.filter((p) => p.relation === activeRelationFilter);

    grid.innerHTML = list
      .map(
        (p) => `
          <div class="person-card">
            <div class="person-head">
              <h3>${escapeHtml(p.name)}</h3>
              <span class="person-tag">${escapeHtml(p.relation)}</span>
            </div>
            <div class="person-role">${escapeHtml(p.role)}</div>
            <p>${escapeHtml(p.note)}</p>
            <div class="ref-links">
              ${(p.refs || [])
                .map((r) => `<button class="ref-btn" data-ref="${escapeHtml(r)}">${escapeHtml(r)}</button>`)
                .join("")}
            </div>
          </div>
        `
      )
      .join("");

    grid.querySelectorAll(".ref-btn").forEach((btn) => {
      btn.addEventListener("click", () => openByAnyTitle(btn.dataset.ref));
    });
  }

  function renderGlossary() {
    const grid = document.getElementById("glossaryGrid");
    grid.innerHTML = DATA.glossary
      .map(
        (g) => `
          <div class="glossary-card">
            <div class="glossary-top">
              <h3>${escapeHtml(g.term)}</h3>
              <span class="glossary-era">${escapeHtml(g.era)}</span>
            </div>
            <p>${escapeHtml(g.desc)}</p>
            <span class="person-tag">${escapeHtml(g.category)}</span>
          </div>
        `
      )
      .join("");
  }

  // ---------- 沉浸式阅读器 ----------
  function openReader(type, index) {
    currentReaderType = type;
    currentReaderList =
      type === "chronicle"
        ? DATA.chronicle.chapters
        : type === "topics"
        ? DATA.topics.essays
        : DATA.books || [];
    currentReaderIndex = index;

    const item = currentReaderList[index];
    if (!item) return;

    document.getElementById("readerCrumb").textContent =
      type === "chronicle"
        ? "私家历史 · 编年篇"
        : type === "topics"
        ? `私家历史 · 专题篇 · ${item.category || ""}`
        : `私家历史 · 独立别册 · ${item.category || ""}`;
    document.getElementById("readerChars").textContent = formatChars(item.charCount);
    document.getElementById("readerYears").textContent = item.years || item.category || "";
    document.getElementById("readerTitle").textContent = item.title;
    document.getElementById("readerLocation").textContent = item.location
      ? `📍 ${item.location}`
      : item.tagline || "";

    const eraBox = document.getElementById("readerEraBox");
    const eraList = document.getElementById("readerEraList");
    if (item.historyEvents && item.historyEvents.length > 0) {
      eraBox.classList.remove("hidden");
      eraList.innerHTML = item.historyEvents.map((ev) => `<li>${escapeHtml(ev)}</li>`).join("");
    } else {
      eraBox.classList.add("hidden");
    }

    const tocBox = document.getElementById("readerToc");
    const tocList = document.getElementById("readerTocList");
    if (item.toc && item.toc.length > 0) {
      tocBox.classList.remove("hidden");
      tocList.innerHTML = item.toc
        .map((t) => `<button type="button" class="toc-chip" data-sub="${escapeHtml(t.id)}">${escapeHtml(t.title)}</button>`)
        .join("");
      tocList.querySelectorAll(".toc-chip").forEach((btn) => {
        btn.addEventListener("click", () => {
          const targetEl = document.getElementById(btn.dataset.sub);
          if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      });
    } else {
      tocBox.classList.add("hidden");
    }

    const contentEl = document.getElementById("readerContent");
    if (item.blocks && item.blocks.length > 0) {
      contentEl.innerHTML = item.blocks
        .map((b) => {
          if (b.type === "h2") return `<h2 id="${escapeHtml(b.id || "")}">${escapeHtml(b.text)}</h2>`;
          if (b.type === "h3") return `<h3>${escapeHtml(b.text)}</h3>`;
          return `<p>${renderInlineMarkdown(b.text)}</p>`;
        })
        .join("");
    } else {
      contentEl.innerHTML = item.paragraphs
        .map((p) => `<p>${renderInlineMarkdown(p)}</p>`)
        .join("");
    }

    prevArticleBtn.disabled = index <= 0;
    nextArticleBtn.disabled = index >= currentReaderList.length - 1;

    readerModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    readerScroll.scrollTop = 0;
  }

  function closeReader() {
    readerModal.classList.add("hidden");
    document.body.style.overflow = "";
  }

  function openByAnyTitle(title) {
    const cIdx = DATA.chronicle.chapters.findIndex((item) => item.title === title);
    if (cIdx !== -1) return openReader("chronicle", cIdx);
    const tIdx = DATA.topics.essays.findIndex((item) => item.title === title);
    if (tIdx !== -1) return openReader("topics", tIdx);
  }

  // ---------- 全文检索 ----------
  function runSearch(query) {
    const q = query.trim();
    if (!q) {
      if (activeView === "search") switchView("chronicle");
      return;
    }

    const lowerQ = q.toLowerCase();
    const matches = [];

    const scan = (type, label, items) => {
      items.forEach((item, idx) => {
        const hitParas = item.paragraphs.filter((p) => p.toLowerCase().includes(lowerQ));
        if (item.title.toLowerCase().includes(lowerQ) || hitParas.length > 0) {
          const snippetSource = hitParas[0] || item.paragraphs[0] || "";
          const pos = snippetSource.toLowerCase().indexOf(lowerQ);
          let snippet = snippetSource;
          if (pos > 40) snippet = "…" + snippetSource.slice(pos - 35);
          if (snippet.length > 150) snippet = snippet.slice(0, 150) + "…";
          matches.push({ type, label, idx, title: item.title, snippet, count: hitParas.length || 1 });
        }
      });
    };

    scan("chronicle", "编年篇", DATA.chronicle.chapters);
    scan("topics", "专题篇", DATA.topics.essays);
    scan("books", "独立别册", DATA.books || []);

    switchView("search");
    document.getElementById("searchSummary").textContent = `关键词 “${q}” 共命中 ${matches.length} 篇档案`;

    const resultsEl = document.getElementById("searchResults");
    if (matches.length === 0) {
      resultsEl.innerHTML = `<div class="search-item"><p>未找到包含 “${escapeHtml(q)}” 的记忆片段。</p></div>`;
      return;
    }

    const regex = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gi");

    resultsEl.innerHTML = matches
      .map(
        (m, i) => `
          <div class="search-item" data-match="${i}">
            <div class="search-item-meta">${escapeHtml(m.label)} · 命中 ${m.count} 处</div>
            <h4>${escapeHtml(m.title).replace(regex, "<mark>$1</mark>")}</h4>
            <p>${escapeHtml(m.snippet).replace(regex, "<mark>$1</mark>")}</p>
          </div>
        `
      )
      .join("");

    resultsEl.querySelectorAll(".search-item").forEach((el) => {
      el.addEventListener("click", () => {
        const m = matches[Number(el.dataset.match)];
        openReader(m.type, m.idx);
      });
    });
  }

  // ---------- 渲染入口 ----------
  function mountArchive(archiveData) {
    DATA = archiveData;
    authGate.classList.add("hidden");
    archiveApp.classList.remove("hidden");
    lockBtn.classList.toggle("hidden", !isEncryptedMode);

    initMeta();
    renderChronicle();
    renderTopics();
    renderPeople();
    renderGlossary();
    switchView("chronicle");

    if (!appInitialized) {
      bindAppEvents();
      appInitialized = true;
    }
  }

  function lockArchive() {
    DATA = null;
    closeReader();
    searchInput.value = "";
    document.getElementById("dualTimeline").innerHTML = "";
    document.getElementById("topicsGrid").innerHTML = "";
    document.getElementById("booksGrid").innerHTML = "";
    document.getElementById("peopleGrid").innerHTML = "";
    document.getElementById("glossaryGrid").innerHTML = "";
    archiveApp.classList.add("hidden");
    authGate.classList.remove("hidden");
    authPass.value = "";
    authError.classList.add("hidden");
    authUser.focus();
  }

  // ---------- 绑定交互事件 ----------
  function bindAppEvents() {
    navTabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        searchInput.value = "";
        switchView(tab.dataset.view);
      });
    });

    document.getElementById("brandHome").addEventListener("click", () => {
      searchInput.value = "";
      switchView("chronicle");
    });

    searchInput.addEventListener("input", (e) => runSearch(e.target.value));
    clearSearchBtn.addEventListener("click", () => {
      searchInput.value = "";
      switchView("chronicle");
    });

    document.getElementById("peopleFilters").querySelectorAll(".pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeRelationFilter = btn.dataset.rel;
        document
          .querySelectorAll("#peopleFilters .pill")
          .forEach((b) => b.classList.toggle("active", b === btn));
        renderPeople();
      });
    });

    readerClose.addEventListener("click", closeReader);
    readerModal.addEventListener("click", (e) => {
      if (e.target === readerModal) closeReader();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !readerModal.classList.contains("hidden")) closeReader();
    });

    prevArticleBtn.addEventListener("click", () => {
      if (currentReaderIndex > 0) openReader(currentReaderType, currentReaderIndex - 1);
    });
    nextArticleBtn.addEventListener("click", () => {
      if (currentReaderIndex < currentReaderList.length - 1) {
        openReader(currentReaderType, currentReaderIndex + 1);
      }
    });

    lockBtn.addEventListener("click", lockArchive);
  }

  // ---------- 主题与字号（解锁前后均生效） ----------
  const savedTheme = localStorage.getItem("ph_theme") || "paper";
  document.documentElement.setAttribute("data-theme", savedTheme);
  themeToggle.textContent = savedTheme === "study" ? "纸卷日光" : "书房夜灯";

  themeToggle.addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "study" ? "paper" : "study";
    document.documentElement.setAttribute("data-theme", next);
    localStorage.setItem("ph_theme", next);
    themeToggle.textContent = next === "study" ? "纸卷日光" : "书房夜灯";
  });

  const savedSize = localStorage.getItem("ph_size") || "md";
  document.documentElement.setAttribute("data-fontsize", savedSize);
  fontBtns.forEach((b) => b.classList.toggle("active", b.dataset.size === savedSize));

  fontBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const size = btn.dataset.size;
      document.documentElement.setAttribute("data-fontsize", size);
      localStorage.setItem("ph_size", size);
      fontBtns.forEach((b) => b.classList.toggle("active", b === btn));
    });
  });

  // ---------- 外部登录系统对接钩子 ----------
  // 若你的私人主页已有统一的用户名/密码登录机制，可在登录成功后直接调用：
  // window.ArchiveAuth.unlock(username, password)
  async function unlockWithCredentials(username, password) {
    if (!window.ARCHIVE_DATA_ENC) return false;
    const decrypted = await decryptArchive(window.ARCHIVE_DATA_ENC, username, password);
    mountArchive(decrypted);
    return true;
  }

  window.ArchiveAuth = {
    unlock: unlockWithCredentials,
    lock: lockArchive,
  };

  // ---------- 门禁表单提交 ----------
  authForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    authError.classList.add("hidden");
    authSubmit.disabled = true;
    authSubmit.textContent = "正在本地解密…";

    try {
      await unlockWithCredentials(authUser.value, authPass.value);
    } catch (err) {
      authError.textContent = err.message || "解锁失败，请检查用户名和密码。";
      authError.classList.remove("hidden");
      authPass.select();
    } finally {
      authSubmit.disabled = false;
      authSubmit.textContent = "解锁档案馆";
    }
  });

  // ---------- 启动分发 ----------
  if (window.ARCHIVE_DATA_ENC && window.ARCHIVE_DATA_ENC.v === 2) {
    // Vault 统一密钥模式：等待个人主页父页面传入 32 字节 rawKey 自动解密
    isEncryptedMode = false;
    authGate.classList.remove("hidden");
    authForm.classList.add("hidden");
    document.querySelector(".auth-desc").textContent =
      window.parent && window.parent !== window
        ? "正在使用个人主页登录会话自动解密档案馆…"
        : "此档案馆已绑定个人主页加密密钥，请前往个人主页 /private/login/ 登录后访问。";

    window.addEventListener("message", async (event) => {
      const msg = event.data;
      if (!msg || msg.type !== "jonathan-private-history-unlock" || !msg.rawKey) return;
      try {
        const decrypted = await decryptWithVaultKey(window.ARCHIVE_DATA_ENC, msg.rawKey);
        mountArchive(decrypted);
      } catch (err) {
        document.querySelector(".auth-desc").textContent =
          "自动解密失败：" + (err?.message || "Vault 密钥不匹配，请重新用当前 Vault 密码构建加密包。");
      }
    });

    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "jonathan-private-history-ready" }, "*");
    }
  } else if (window.ARCHIVE_DATA_ENC) {
    isEncryptedMode = true;
    authGate.classList.remove("hidden");
    authUser.focus();
  } else if (window.ARCHIVE_DATA) {
    isEncryptedMode = false;
    mountArchive(window.ARCHIVE_DATA);
  } else {
    authGate.classList.remove("hidden");
    authForm.classList.add("hidden");
    document.querySelector(".auth-desc").innerHTML =
      "档案馆前端已就绪，但尚未注入正式加密数据包。<br/>请在本地运行 <code>python3 build.py --sync-obsidian --encrypt</code> 输入个人主页 Vault 用户名与密码生成并推送 <code>data.enc.js</code>。";
  }
})();
