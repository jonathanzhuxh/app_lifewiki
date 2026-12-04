(function () {
  // ---------- 状态 ----------
  const pageView = document.documentElement.dataset.page;
  const archiveBase = new URL("./", document.currentScript.src);
  const returnKey = "private-history:return";
  const recordPages = new Map([
    ["chronicle", "chronicle"], ["topics", "topics"], ["books", "topics"], ["person", "people"],
  ]);
  const recordPattern = /^#record-(chronicle|topics|books|person)-(\d+)$/;
  let standaloneLock = null;
  let DATA = null;
  let appInitialized = false;
  let activeView = "chronicle";
  let activeRelationFilter = "全部";
  let currentReaderList = [];
  let currentReaderIndex = -1;
  let currentReaderType = "chronicle";

  // 互链索引（解密后自动构建）
  let personAliasMap = new Map(); // alias -> personIndex
  let articleTitleMap = new Map(); // title -> { type, index }
  let projectAliasMap = new Map(); // alias -> projectIndex
  let linkRegex = null;

  // ---------- DOM 引用 ----------
  const authGate = document.getElementById("authGate");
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

  // ---------- 解密：与其他私人应用共用 /private/envelope.js（公钥信封加密）----------
  // 发布方（GitHub Actions）仅持有公钥；私钥由 Vault 派生密钥保护，登录后自动解开。
  async function decryptArchive(rawKey) {
    const { loadArchive } = await import("/private/envelope.js?v=1");
    const result = await loadArchive(rawKey, "private-history", archiveBase);
    if (result.status !== "ready") return result;
    return { status: "ready", archive: JSON.parse(result.text) };
  }

  // ---------- 工具函数 ----------
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function formatChars(n) {
    return n >= 10000 ? `${(n / 10000).toFixed(2)} 万字` : `${n.toLocaleString()} 字`;
  }

  // ---------- 统一专题志（合并独立别册并自动去重，保留更完整版本） ----------
  function cleanTitleKey(title) {
    return String(title || "")
      .replace(/^\d+[\.\、\s]+/, "")
      .replace(/[《》「」『』（）()·\s]/g, "")
      .toLowerCase();
  }

  function hasTextOverlap(shorterParas, longerText) {
    if (!shorterParas || !shorterParas.length || !longerText) return false;
    const joined = shorterParas.join("").replace(/\s+/g, "");
    if (joined.length < 40) return false;
    const step = Math.max(18, Math.floor(joined.length / 36));
    let hits = 0;
    let total = 0;
    for (let i = 0; i + 14 <= joined.length; i += step) {
      total++;
      if (longerText.includes(joined.slice(i, i + 14))) hits++;
      if (hits >= 3) return true;
    }
    return total > 0 && hits >= 2 && hits / total >= 0.2;
  }

  function isDuplicateTopic(essay, book) {
    const a = cleanTitleKey(essay.title);
    const b = cleanTitleKey(book.title);
    if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true;
    const pairPatterns = [
      [/极客|数码|硬件/, /极客|数码|硬件/],
      [/波短情长|短波|广播|电波/, /波短情长|短波|广播|电波/],
    ];
    if (pairPatterns.some(([pa, pb]) => pa.test(a) && pb.test(b))) return true;
    const bookText = (book.paragraphs || []).join("").replace(/\s+/g, "");
    const essayText = (essay.paragraphs || []).join("").replace(/\s+/g, "");
    return essayText.length <= bookText.length
      ? hasTextOverlap(essay.paragraphs, bookText)
      : hasTextOverlap(book.paragraphs, essayText);
  }

  function normalizeArchiveData(archiveData) {
    if (!archiveData || archiveData._normalized) return archiveData;
    const essays = Array.isArray(archiveData.topics?.essays) ? [...archiveData.topics.essays] : [];
    const books = Array.isArray(archiveData.books) ? [...archiveData.books] : [];

    if (books.length > 0) {
      const usedBooks = new Set();
      const unified = essays.map((es) => {
        const dupIdx = books.findIndex((bk, idx) => !usedBooks.has(idx) && isDuplicateTopic(es, bk));
        if (dupIdx !== -1) {
          usedBooks.add(dupIdx);
          const bk = books[dupIdx];
          return (bk.charCount || 0) >= (es.charCount || 0) ? bk : es;
        }
        return es;
      });
      books.forEach((bk, idx) => {
        if (!usedBooks.has(idx)) unified.push(bk);
      });
      archiveData.topics = archiveData.topics || { title: "专题志", essays: [] };
      archiveData.topics.essays = unified;
      archiveData.books = [];
    }

    const chapters = archiveData.chronicle?.chapters || [];
    const unifiedTopics = archiveData.topics?.essays || [];
    const totalChars =
      chapters.reduce((s, c) => s + (c.charCount || 0), 0) +
      unifiedTopics.reduce((s, t) => s + (t.charCount || 0), 0);

    archiveData.meta = archiveData.meta || {};
    archiveData.meta.chronicleCount = chapters.length;
    archiveData.meta.topicCount = unifiedTopics.length;
    archiveData.meta.bookCount = 0;
    archiveData.meta.totalChars = totalChars;
    archiveData._normalized = true;
    return archiveData;
  }

  // ---------- 构建三板块互链索引 ----------
  function buildCrossLinkIndex() {
    personAliasMap = new Map();
    articleTitleMap = new Map();
    projectAliasMap = new Map();

    // 1. 注册人物别名
    (DATA.people || []).forEach((p, idx) => {
      const aliases = new Set([p.name, ...(p.aliases || [])]);
      // 自动拆出括号内的别名，如 "竺修（咻咻）" -> "竺修", "咻咻"
      const m = p.name.match(/^(.+?)[（(](.+?)[）)]$/);
      if (m) {
        aliases.add(m[1].trim());
        aliases.add(m[2].trim());
      }
      aliases.forEach((a) => {
        if (a && a.length >= 2) personAliasMap.set(a, idx);
      });
    });

    // 2. 注册文章标题（统一专题志）
    (DATA.topics.essays || []).forEach((es, idx) => {
      articleTitleMap.set(es.title, { type: "topics", index: idx });
      articleTitleMap.set(`《${es.title}》`, { type: "topics", index: idx });
      const clean = es.title.replace(/^\d+\.\s*/, "");
      if (clean.length >= 2) {
        articleTitleMap.set(clean, { type: "topics", index: idx });
        articleTitleMap.set(`《${clean}》`, { type: "topics", index: idx });
      }
    });

    // 2.5 注册关联外部项目与专栏
    (DATA.meta?.projectLinks || []).forEach((proj, idx) => {
      const aliases = new Set([proj.name, ...(proj.aliases || [])]);
      aliases.forEach((a) => {
        if (a && a.length >= 2 && !articleTitleMap.has(a) && !personAliasMap.has(a)) {
          projectAliasMap.set(a, idx);
        }
      });
    });

    // 3. 合并按长度降序生成单次扫描正则（优先匹配长词，避免短词截断）
    const tokens = [
      ...Array.from(articleTitleMap.keys()),
      ...Array.from(personAliasMap.keys()),
      ...Array.from(projectAliasMap.keys()),
    ]
      .filter((t) => t.length >= 2)
      .sort((a, b) => b.length - a.length);

    linkRegex = tokens.length ? new RegExp(`(${tokens.map(escapeRegex).join("|")})`, "g") : null;

    // 4. 为每位人物自动扫描全库出现的篇章，补全双向引用
    const allDocs = [
      ...DATA.chronicle.chapters.map((c, idx) => ({ type: "chronicle", idx, title: c.title, text: c.paragraphs.join("\n") })),
      ...DATA.topics.essays.map((e, idx) => ({ type: "topics", idx, title: e.title, text: e.paragraphs.join("\n") })),
    ];

    (DATA.people || []).forEach((p, idx) => {
      const myAliases = Array.from(personAliasMap.entries())
        .filter(([, pIdx]) => pIdx === idx)
        .map(([alias]) => alias);

      const matchedRefs = [];
      const seen = new Set();
      for (const doc of allDocs) {
        if (myAliases.some((al) => doc.text.includes(al))) {
          const key = `${doc.type}:${doc.idx}`;
          if (!seen.has(key)) {
            seen.add(key);
            matchedRefs.push({ type: doc.type, idx: doc.idx, title: doc.title });
          }
        }
      }
      p._autoRefs = matchedRefs;
    });
  }

  function getMatchedProjects(item) {
    const projects = DATA.meta?.projectLinks || [];
    if (!projects.length || !item) return [];
    const text = `${(item.paragraphs || []).join("\n")}\n${item.personalSummary || ""}`;
    const explicit = new Set(item.relatedProjects || []);
    return projects.filter((proj) => {
      if (explicit.has(proj.name)) return true;
      const aliases = [proj.name, ...(proj.aliases || [])];
      return aliases.some((al) => al && al.length >= 2 && text.includes(al));
    });
  }

  function renderProjectRefLinks(projects) {
    return (projects || [])
      .map(
        (proj) =>
          `<a class="ref-btn project-ref" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener">${escapeHtml(proj.kind || "项目")} · ${escapeHtml(proj.name)} ↗</a>`
      )
      .join("");
  }

  function renderRichParagraph(text, currentTitle) {
    // 先处理加粗，再对非标签文本做互链替换
    const escaped = escapeHtml(text);
    const parts = escaped.split(/(\*\*.+?\*\*)/g);

    return parts
      .map((part) => {
        if (part.startsWith("**") && part.endsWith("**")) {
          const inner = part.slice(2, -2);
          return `<strong>${linkifySegment(inner, currentTitle)}</strong>`;
        }
        return linkifySegment(part, currentTitle);
      })
      .join("");
  }

  function linkifySegment(segment, currentTitle) {
    if (!linkRegex) return segment;
    return segment.replace(linkRegex, (match) => {
      if (articleTitleMap.has(match)) {
        const target = articleTitleMap.get(match);
        // 避免文章内自己链接自己
        const targetObj = DATA.topics.essays[target.index];
        if (!targetObj || targetObj.title === currentTitle) return match;
        return `<button type="button" class="inline-link article-link" data-link-type="topics" data-link-idx="${target.index}" title="跳转至《${escapeHtml(targetObj.title)}》">${match}</button>`;
      }
      if (personAliasMap.has(match)) {
        const pIdx = personAliasMap.get(match);
        const person = DATA.people[pIdx];
        return `<button type="button" class="inline-link person-link" data-person-idx="${pIdx}" title="在人物传中查看 ${escapeHtml(person.name)}">${match}</button>`;
      }
      if (projectAliasMap.has(match)) {
        const proj = (DATA.meta?.projectLinks || [])[projectAliasMap.get(match)];
        if (!proj || !proj.url) return match;
        return `<a class="inline-link project-link" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener" title="打开${escapeHtml(proj.kind || "项目")}：${escapeHtml(proj.name)}">${match}</a>`;
      }
      return match;
    });
  }

  function navigateToRecord(type, index) {
    const normalizedType = type === "books" ? "topics" : type;
    const section = recordPages.get(normalizedType);
    if (!pageView || section === pageView) return false;
    location.assign(new URL(`${section}/#record-${normalizedType}-${index}`, archiveBase));
    return true;
  }

  function openLinkedRecord() {
    const match = location.hash.match(recordPattern);
    if (!match || recordPages.get(match[1]) !== pageView) return;
    const [, rawType, index] = match;
    const type = rawType === "books" ? "topics" : rawType;
    if (type === "person") jumpToPerson(Number(index));
    else openReader(type, Number(index));
  }

  // ---------- 初始化头部与卷首语 ----------
  function initMeta() {
    const epigraphEl = document.getElementById("heroEpigraph");
    const sourceEl = document.getElementById("heroSource");
    const recipientEl = document.getElementById("heroRecipient");
    const subtitleEl = document.getElementById("heroSubtitle");
    const statsEl = document.getElementById("heroStats");

    if (epigraphEl) epigraphEl.textContent = DATA.meta.epigraph ? `“${DATA.meta.epigraph}”` : "";
    if (sourceEl) sourceEl.textContent = DATA.meta.epigraphSource ? `—— ${DATA.meta.epigraphSource}` : "";
    if (recipientEl) recipientEl.textContent = DATA.meta.recipient || "";
    if (subtitleEl) subtitleEl.textContent = DATA.meta.subtitle || "";

    const chapters = DATA.chronicle?.chapters || [];
    const topics = DATA.topics?.essays || [];
    const people = DATA.people || [];
    const chronicleChars = chapters.reduce((s, c) => s + (c.charCount || 0), 0);
    const topicChars = topics.reduce((s, t) => s + (t.charCount || 0), 0);

    if (statsEl) {
      statsEl.textContent =
        `编年史 ${chapters.length} 章 · 专题志 ${topics.length} 篇 · 人物传 ${people.length} 位 · 共 ${formatChars(DATA.meta.totalChars)}`;
    }

    const statChronicle = document.getElementById("statChronicle");
    if (statChronicle) {
      statChronicle.textContent = `${chapters.length} 章 · ${formatChars(chronicleChars)}`;
    }
    const statTopics = document.getElementById("statTopics");
    if (statTopics) {
      statTopics.textContent = `${topics.length} 篇 · ${formatChars(topicChars)}`;
    }
    const statPeople = document.getElementById("statPeople");
    if (statPeople) {
      statPeople.textContent = `${people.length} 位重要人物`;
    }
  }

  // ---------- 视图切换 ----------
  function switchView(viewName) {
    activeView = viewName;
    document.querySelectorAll(".view-section").forEach((el) => el.classList.add("hidden"));
    const target = document.getElementById(`view-${viewName}`);
    if (target) target.classList.remove("hidden");

    if (pageView) {
      document.getElementById("archiveSections").classList.toggle("hidden", viewName === "search");
    } else {
      heroSection.classList.toggle("hidden", viewName === "search");
    }

    navTabs.forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.view === viewName);
    });
  }

  function jumpToPerson(personIdx) {
    if (navigateToRecord("person", personIdx)) return;
    closeReader();
    if (searchInput) searchInput.value = "";
    activeRelationFilter = "全部";
    document.querySelectorAll("#peopleFilters .pill").forEach((b) => {
      b.classList.toggle("active", b.dataset.rel === "全部");
    });
    renderPeople();
    if (!pageView) switchView("people");

    const card = document.getElementById(`person-card-${personIdx}`);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.remove("highlight-flash");
      void card.offsetWidth;
      card.classList.add("highlight-flash");
      setTimeout(() => card.classList.remove("highlight-flash"), 2200);
    }
  }

  // ---------- 板块 1：编年史 ----------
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
        const matchedProjects = getMatchedProjects(ch);
        const projectLinksHtml = matchedProjects.length
          ? `<div class="ref-links card-project-links">${renderProjectRefLinks(matchedProjects)}</div>`
          : "";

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
                  <span>${escapeHtml(ch.location || "")}</span>
                  <span>${formatChars(ch.charCount)}</span>
                </div>
                <h3>${escapeHtml(ch.title)}</h3>
                <p>${escapeHtml(ch.personalSummary)}</p>
                ${projectLinksHtml}
                <span class="read-more-link">阅读全文 →</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");

    container.querySelectorAll(".personal-card").forEach((card) => {
      const open = () => openReader("chronicle", Number(card.dataset.idx));
      card.addEventListener("click", (e) => {
        if (e.target.closest("a.project-ref")) return;
        open();
      });
      card.addEventListener("keydown", (e) => {
        if (e.target.closest("a.project-ref")) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      });
    });
  }

  // ---------- 板块 2：专题志 ----------
  function renderTopics() {
    const grid = document.getElementById("topicsGrid");
    if (!grid) return;
    grid.innerHTML = DATA.topics.essays
      .map(
        (es, idx) => `
          <div class="topic-card" data-idx="${idx}" role="button" tabindex="0">
            <div class="card-body">
              <span class="card-tag">${escapeHtml(es.category || "专题")}</span>
              <h3>${escapeHtml(es.title)}</h3>
              <p class="topic-tagline">${escapeHtml(es.tagline || "")}</p>
            </div>
            <div class="card-footer">
              <span>${formatChars(es.charCount)}${es.toc && es.toc.length ? ` · ${es.toc.length} 章` : ""}</span>
              <span class="read-more-link">阅读 →</span>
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
    if (booksGrid) booksGrid.innerHTML = "";
  }

  // ---------- 板块 3：人物传 ----------
  function renderPeople() {
    const grid = document.getElementById("peopleGrid");
    const list = (DATA.people || [])
      .map((p, origIdx) => ({ ...p, _origIdx: origIdx }))
      .filter((p) => activeRelationFilter === "全部" || p.relation === activeRelationFilter);

    grid.innerHTML = list
      .map((p) => {
        const refs = p._autoRefs || [];
        return `
          <div class="person-card" id="person-card-${p._origIdx}">
            <div class="person-head">
              <h3>${escapeHtml(p.name)}</h3>
              <span class="person-tag">${escapeHtml(p.relation)}</span>
            </div>
            <div class="person-role">${escapeHtml(p.role)}</div>
            <p class="person-note">${escapeHtml(p.note)}</p>
            ${
              refs.length
                ? `<div class="ref-links">
                    ${refs
                      .map(
                        (r) =>
                          `<button type="button" class="ref-btn" data-ref-type="${r.type}" data-ref-idx="${r.idx}">${escapeHtml(r.title)}</button>`
                      )
                      .join("")}
                   </div>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    grid.querySelectorAll(".ref-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        openReader(btn.dataset.refType, Number(btn.dataset.refIdx));
      });
    });
  }

  // ---------- 沉浸式阅读器（含三板块文内互链与底部关联区） ----------
  function openReader(type, index) {
    if (navigateToRecord(type, index)) return;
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
        ? "编年史"
        : type === "topics"
        ? `专题志 · ${item.category || ""}`
        : `专题志 · 独立别册`;
    document.getElementById("readerChars").textContent = formatChars(item.charCount);
    document.getElementById("readerYears").textContent = item.years || item.category || "";
    document.getElementById("readerTitle").textContent = item.title;
    document.getElementById("readerLocation").textContent = item.location || item.tagline || "";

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
          return `<p>${renderRichParagraph(b.text, item.title)}</p>`;
        })
        .join("");
    } else {
      contentEl.innerHTML = item.paragraphs
        .map((p) => `<p>${renderRichParagraph(p, item.title)}</p>`)
        .join("");
    }

    // 绑定正文内互链点击
    contentEl.querySelectorAll(".person-link").forEach((btn) => {
      btn.addEventListener("click", () => jumpToPerson(Number(btn.dataset.personIdx)));
    });
    contentEl.querySelectorAll(".article-link").forEach((btn) => {
      btn.addEventListener("click", () => openReader(btn.dataset.linkType, Number(btn.dataset.linkIdx)));
    });

    // 文末汇总本篇提及的人物与关联项目
    const fullText = item.paragraphs.join("\n");
    const mentionedPeople = (DATA.people || [])
      .map((p, idx) => ({ p, idx }))
      .filter(({ idx }) =>
        Array.from(personAliasMap.entries()).some(([alias, pIdx]) => pIdx === idx && fullText.includes(alias))
      );
    const matchedProjects = getMatchedProjects(item);

    const mentionsBox = document.getElementById("readerMentions");
    const mentionsList = document.getElementById("readerMentionsList");
    if (mentionedPeople.length > 0 || matchedProjects.length > 0) {
      mentionsBox.classList.remove("hidden");
      const peopleHtml = mentionedPeople
        .map(
          ({ p, idx }) =>
            `<button type="button" class="ref-btn person-ref" data-person-idx="${idx}">人物传 · ${escapeHtml(p.name)}</button>`
        )
        .join("");
      const projectsHtml = renderProjectRefLinks(matchedProjects);
      mentionsList.innerHTML = peopleHtml + projectsHtml;
      mentionsList.querySelectorAll("[data-person-idx]").forEach((btn) => {
        btn.addEventListener("click", () => jumpToPerson(Number(btn.dataset.personIdx)));
      });
    } else {
      mentionsBox.classList.add("hidden");
    }

    prevArticleBtn.disabled = index <= 0;
    nextArticleBtn.disabled = index >= currentReaderList.length - 1;

    readerModal.classList.remove("hidden");
    document.body.style.overflow = "hidden";
    readerScroll.scrollTop = 0;
  }

  function closeReader() {
    readerModal?.classList.add("hidden");
    document.body.style.overflow = "";
  }

  // ---------- 全文检索 ----------
  function runSearch(query) {
    const q = query.trim();
    if (!q) {
      if (activeView === "search") switchView(pageView || "chronicle");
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

    scan("chronicle", "编年史", DATA.chronicle.chapters);
    scan("topics", "专题志", DATA.topics.essays);
    scan("books", "独立别册", DATA.books || []);

    // 也检索人物传
    (DATA.people || []).forEach((p, idx) => {
      const hay = `${p.name} ${p.role} ${p.note}`.toLowerCase();
      if (hay.includes(lowerQ)) {
        matches.push({
          type: "person",
          label: "人物传",
          idx,
          title: `${p.name} · ${p.role}`,
          snippet: p.note,
          count: 1,
        });
      }
    });

    switchView("search");
    document.getElementById("searchSummary").textContent = `关键词 “${q}” 共命中 ${matches.length} 项`;

    const resultsEl = document.getElementById("searchResults");
    if (matches.length === 0) {
      resultsEl.innerHTML = `<div class="search-item"><p>未找到包含 “${escapeHtml(q)}” 的内容。</p></div>`;
      return;
    }

    const regex = new RegExp(`(${escapeRegex(q)})`, "gi");
    const highlight = (text) => text.split(regex).map((part, i) =>
      i % 2 === 0 ? escapeHtml(part) : `<mark>${escapeHtml(part)}</mark>`
    ).join("");

    resultsEl.innerHTML = matches
      .map(
        (m, i) => `
          <button type="button" class="search-item" data-match="${i}">
            <span class="search-item-meta">${escapeHtml(m.label)} · 命中 ${m.count} 处</span>
            <span class="search-item-title">${highlight(m.title)}</span>
            <span class="search-item-snippet">${highlight(m.snippet)}</span>
          </button>
        `
      )
      .join("");

    resultsEl.querySelectorAll(".search-item").forEach((el) => {
      el.addEventListener("click", () => {
        const m = matches[Number(el.dataset.match)];
        if (m.type === "person") jumpToPerson(m.idx);
        else openReader(m.type, m.idx);
      });
    });
  }

  // ---------- 渲染入口 ----------
  function mountArchive(archiveData) {
    DATA = normalizeArchiveData(archiveData);
    buildCrossLinkIndex();

    authGate.classList.add("hidden");
    archiveApp.classList.remove("hidden");
    lockBtn.classList.remove("hidden");

    if (!pageView || pageView === "overview") initMeta();
    if (!pageView || pageView === "chronicle") renderChronicle();
    if (!pageView || pageView === "topics") renderTopics();
    if (!pageView || pageView === "people") renderPeople();
    if (!pageView) switchView("chronicle");
    if (pageView) openLinkedRecord();

    if (!appInitialized) {
      bindAppEvents();
      appInitialized = true;
    }
  }

  // ---------- 绑定交互事件 ----------
  function bindAppEvents() {
    navTabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        if (searchInput) searchInput.value = "";
        switchView(tab.dataset.view);
      });
    });

    searchInput?.addEventListener("input", (e) => runSearch(e.target.value));
    clearSearchBtn?.addEventListener("click", () => {
      searchInput.value = "";
      switchView(pageView || "chronicle");
      searchInput.focus();
    });

    document.getElementById("peopleFilters")?.querySelectorAll(".pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeRelationFilter = btn.dataset.rel;
        document
          .querySelectorAll("#peopleFilters .pill")
          .forEach((b) => b.classList.toggle("active", b === btn));
        renderPeople();
      });
    });

    readerClose?.addEventListener("click", closeReader);
    readerModal?.addEventListener("click", (e) => {
      if (e.target === readerModal) closeReader();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && readerModal && !readerModal.classList.contains("hidden")) closeReader();
    });

    prevArticleBtn?.addEventListener("click", () => {
      if (currentReaderIndex > 0) openReader(currentReaderType, currentReaderIndex - 1);
    });
    nextArticleBtn?.addEventListener("click", () => {
      if (currentReaderIndex < currentReaderList.length - 1) {
        openReader(currentReaderType, currentReaderIndex + 1);
      }
    });

    lockBtn?.addEventListener("click", () => standaloneLock?.());
  }

  // ---------- 主题与字号 ----------
  if (themeToggle) {
    const savedTheme = localStorage.getItem("ph_theme_v2") || "light";
    document.documentElement.setAttribute("data-theme", savedTheme);
    themeToggle.textContent = savedTheme === "dark" ? "浅色" : "深色";

    themeToggle.addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("ph_theme_v2", next);
      themeToggle.textContent = next === "dark" ? "浅色" : "深色";
    });
  } else {
    document.documentElement.setAttribute("data-theme", "light");
  }

  const savedSize = localStorage.getItem("ph_size") || "md";
  document.documentElement.setAttribute("data-fontsize", savedSize);
  function selectSize(size) {
    fontBtns.forEach((button) => {
      const selected = button.dataset.size === size;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
  }
  selectSize(savedSize);

  fontBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const size = btn.dataset.size;
      document.documentElement.setAttribute("data-fontsize", size);
      localStorage.setItem("ph_size", size);
      selectSize(size);
    });
  });

  // Standalone Pages view uses the same-origin session without sending a key to a frame.
  async function startStandalone() {
    authGate.classList.remove("hidden");
    const loading = document.getElementById("historyLoading");
    const errorPanel = document.getElementById("historyError");
    const description = errorPanel.querySelector(".auth-desc");
    const showError = message => {
      loading.classList.add("hidden");
      description.textContent = message;
      errorPanel.classList.remove("hidden");
    };
    let session;
    let timer;
    try {
      const [{ readSession, clearSession }, { accessPath }] = await Promise.all([
        import("/private/session.js?v=1"),
        import("/private/routes.js?v=9"),
      ]);
      const conceal = () => {
        clearTimeout(timer);
        DATA = null;
        closeReader();
        readerScroll?.replaceChildren();
        if (searchInput) searchInput.value = "";
        archiveApp.classList.add("hidden");
        archiveApp.replaceChildren();
        authGate.classList.remove("hidden");
        loading.classList.remove("hidden");
        errorPanel.classList.add("hidden");
        personAliasMap.clear();
        articleTitleMap.clear();
        currentReaderList = [];
        linkRegex = null;
      };
      standaloneLock = () => {
        clearSession();
        if (pageView && pageView !== "overview") {
          const hash = recordPattern.test(location.hash) ? location.hash : "";
          sessionStorage.setItem(returnKey, pageView + "/" + hash);
        }
        conceal();
        location.replace(accessPath("history"));
      };
      session = await readSession();
      if (!session || session.expires <= Date.now()) {
        standaloneLock();
        return;
      }
      const pending = sessionStorage.getItem(returnKey);
      sessionStorage.removeItem(returnKey);
      if (pageView === "overview" && pending && /^(chronicle|topics|people)\/(?:#record-(?:chronicle|topics|books|person)-\d+)?$/.test(pending)) {
        location.replace(new URL(pending, archiveBase));
        return;
      }
      const opened = await decryptArchive(session.rawKey);
      if (opened.status !== "ready") {
        showError(opened.status === "missing-key"
          ? "尚未配置档案加密密钥。请在私人领域「档案管理」中生成并上传 private-history-key.json。"
          : "加密档案尚未发布。请在 backup_obsidian 中运行 Sync Private History 工作流。");
        return;
      }
      const archive = opened.archive;
      if (session.expires <= Date.now()) {
        standaloneLock();
        return;
      }
      window.addEventListener("pagehide", conceal, { once: true });
      window.addEventListener("pageshow", event => {
        if (event.persisted) location.reload();
      });
      mountArchive(archive);
      timer = setTimeout(standaloneLock, Math.max(0, session.expires - Date.now()));
    } catch {
      showError("无法解密档案。请确认你打开的是与当前私人领域账号匹配的加密档案。");
    } finally {
      session?.rawKey.fill(0);
    }
  }

  startStandalone();
})();
