import { loadArchive } from '/private/envelope.js?v=3';
import { clearSession, readSession } from '/private/session.js?v=1';
import { accessPath } from '/private/routes.js?v=11';
import { verifyContentKey } from '/private/vault.js?v=4';
import { readLocalVault, readPublishedVault } from '/private/vault-store.js?v=1';

const archiveBase = new URL('../', import.meta.url);
const returnKey = 'personal-wiki:return';
const VIEW_NAMES = new Set(['overview', 'wiki', 'chronicle', 'topics', 'people']);
const recordPattern = /^#record-(wiki|chronicle|topics|books|person)-(\d+)$/;

let standaloneLock = null;
let DATA = null;
let appInitialized = false;
let activeView = 'overview';
let activeWikiCategory = '全部';
let activeRelationFilter = '全部';
let currentReaderList = [];
let currentReaderIndex = -1;
let currentReaderType = 'wiki';

// 全库互链索引（解密后自动构建）
let wikiAliasMap = new Map();     // token -> { type: 'wiki', index }
let articleTitleMap = new Map();  // token -> { type: 'topics', index }
let personAliasMap = new Map();   // alias -> personIndex
let projectAliasMap = new Map();  // alias -> projectIndex
let linkRegex = null;

function safeGet(store, key) {
  try { return store.getItem(key); } catch { return null; }
}
function safeSet(store, key, value) {
  try { store.setItem(key, value); } catch {}
}
function safeRemove(store, key) {
  try { store.removeItem(key); } catch {}
}

// ---------- DOM 引用 ----------
const authGate = document.getElementById('authGate');
const archiveApp = document.getElementById('archiveApp');
const lockBtn = document.getElementById('lockBtn');
const wikiSubnav = document.getElementById('wikiSubnav');

const heroSection = document.getElementById('heroSection');
const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');

const readerModal = document.getElementById('readerModal');
const readerClose = document.getElementById('readerClose');
const readerScroll = document.getElementById('readerScroll');
const prevArticleBtn = document.getElementById('prevArticleBtn');
const nextArticleBtn = document.getElementById('nextArticleBtn');

// ---------- 工具函数 ----------
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatChars(n) {
  if (!n) return '待补充';
  return n >= 10000 ? `${(n / 10000).toFixed(2)} 万字` : `${n.toLocaleString()} 字`;
}

// ---------- 规范化归档元信息 ----------
function normalizeArchiveData(archiveData) {
  if (!archiveData || archiveData._normalized) return archiveData;
  const wikiEntries = archiveData.wiki?.entries || [];
  const chapters = archiveData.chronicle?.chapters || [];
  const unifiedTopics = archiveData.topics?.essays || [];
  const people = archiveData.people || [];
  const totalChars =
    wikiEntries.reduce((s, w) => s + (w.charCount || 0), 0) +
    chapters.reduce((s, c) => s + (c.charCount || 0), 0) +
    unifiedTopics.reduce((s, t) => s + (t.charCount || 0), 0);

  archiveData.wiki = archiveData.wiki || { title: '自我词条', entries: wikiEntries };
  archiveData.chronicle = archiveData.chronicle || { title: '编年史', chapters };
  archiveData.topics = archiveData.topics || { title: '专题志', essays: unifiedTopics };
  archiveData.people = people;
  archiveData.meta = archiveData.meta || {};
  archiveData.meta.wikiCount = wikiEntries.length;
  archiveData.meta.chronicleCount = chapters.length;
  archiveData.meta.topicCount = unifiedTopics.length;
  archiveData.meta.peopleCount = people.length;
  archiveData.meta.totalChars = totalChars;
  archiveData._normalized = true;
  return archiveData;
}

// ---------- 构建四板块互链索引 ----------
function buildCrossLinkIndex() {
  wikiAliasMap = new Map();
  articleTitleMap = new Map();
  personAliasMap = new Map();
  projectAliasMap = new Map();

  // 1. 注册人物别名
  (DATA.people || []).forEach((p, idx) => {
    const aliases = new Set([p.name, ...(p.aliases || [])]);
    const m = p.name.match(/^(.+?)[（(](.+?)[）)]$/);
    if (m) {
      aliases.add(m[1].trim());
      aliases.add(m[2].trim());
    }
    aliases.forEach((a) => {
      if (a && a.length >= 2) personAliasMap.set(a, idx);
    });
  });

  // 2. 注册自我词条及别名
  (DATA.wiki?.entries || []).forEach((w, idx) => {
    const tokens = new Set([w.title, `《${w.title}》`, ...(w.aliases || [])]);
    tokens.forEach((t) => {
      if (t && t.length >= 2 && !personAliasMap.has(t)) {
        wikiAliasMap.set(t, { type: 'wiki', index: idx });
      }
    });
  });

  // 3. 注册专题文章标题
  (DATA.topics?.essays || []).forEach((es, idx) => {
    const candidates = [es.title, `《${es.title}》`];
    const clean = es.title.replace(/^\d+\.\s*/, '');
    if (clean.length >= 2) {
      candidates.push(clean, `《${clean}》`);
    }
    candidates.forEach((t) => {
      if (t && t.length >= 2 && !wikiAliasMap.has(t) && !personAliasMap.has(t)) {
        articleTitleMap.set(t, { type: 'topics', index: idx });
      }
    });
  });

  // 4. 注册关联外部项目与专栏
  (DATA.meta?.projectLinks || []).forEach((proj, idx) => {
    const aliases = new Set([proj.name, ...(proj.aliases || [])]);
    aliases.forEach((a) => {
      if (a && a.length >= 2 && !wikiAliasMap.has(a) && !articleTitleMap.has(a) && !personAliasMap.has(a)) {
        projectAliasMap.set(a, idx);
      }
    });
  });

  // 5. 合并按长度降序生成单次扫描正则
  const tokens = [
    ...Array.from(wikiAliasMap.keys()),
    ...Array.from(articleTitleMap.keys()),
    ...Array.from(personAliasMap.keys()),
    ...Array.from(projectAliasMap.keys()),
  ]
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  linkRegex = tokens.length ? new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'g') : null;

  // 6. 汇总全库文档，为人物与自我词条建立双向引用
  const allDocs = [
    ...(DATA.wiki?.entries || []).map((w, idx) => ({
      type: 'wiki', idx, title: w.title, label: '词条', text: (w.paragraphs || []).join('\n'),
    })),
    ...(DATA.chronicle?.chapters || []).map((c, idx) => ({
      type: 'chronicle', idx, title: c.title, label: '编年史', text: (c.paragraphs || []).join('\n'),
    })),
    ...(DATA.topics?.essays || []).map((e, idx) => ({
      type: 'topics', idx, title: e.title, label: '专题志', text: (e.paragraphs || []).join('\n'),
    })),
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

  (DATA.wiki?.entries || []).forEach((w, idx) => {
    const myAliases = Array.from(wikiAliasMap.entries())
      .filter(([, target]) => target.index === idx)
      .map(([alias]) => alias);

    const backlinks = [];
    const seen = new Set();
    for (const doc of allDocs) {
      if (doc.type === 'wiki' && doc.idx === idx) continue;
      if (myAliases.some((al) => doc.text.includes(al))) {
        const key = `${doc.type}:${doc.idx}`;
        if (!seen.has(key)) {
          seen.add(key);
          backlinks.push({ type: doc.type, idx: doc.idx, title: doc.title, label: doc.label });
        }
      }
    }
    w._backlinks = backlinks;
  });
}

function getMatchedProjects(item) {
  const projects = DATA.meta?.projectLinks || [];
  if (!projects.length || !item) return [];
  const text = `${(item.paragraphs || []).join('\n')}\n${item.personalSummary || ''}`;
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
        `<a class="ref-btn project-ref" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(proj.kind || '项目')} · ${escapeHtml(proj.name)} ↗</a>`
    )
    .join('');
}

function linkifySegment(segment, currentTitle) {
  if (!linkRegex) return segment;
  return segment.replace(linkRegex, (match) => {
    if (wikiAliasMap.has(match)) {
      const target = wikiAliasMap.get(match);
      const targetObj = DATA.wiki.entries[target.index];
      if (!targetObj || targetObj.title === currentTitle) return match;
      return `<button type="button" class="inline-link wiki-link" data-link-type="wiki" data-link-idx="${target.index}" title="查看自我词条：${escapeHtml(targetObj.title)}">${match}</button>`;
    }
    if (articleTitleMap.has(match)) {
      const target = articleTitleMap.get(match);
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
      return `<a class="inline-link project-link" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener noreferrer" title="打开${escapeHtml(proj.kind || '项目')}：${escapeHtml(proj.name)}">${match}</a>`;
    }
    return match;
  });
}

function renderRichParagraph(text, currentTitle) {
  const escaped = escapeHtml(text);
  const parts = escaped.split(/(\*\*.+?\*\*)/g);
  return parts
    .map((part) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        const inner = part.slice(2, -2);
        return `<strong>${linkifySegment(inner, currentTitle)}</strong>`;
      }
      return linkifySegment(part, currentTitle);
    })
    .join('');
}

// ---------- 初始化总览头部与统计 ----------
function initMeta() {
  const titleEl = document.getElementById('overview-title');
  const epigraphEl = document.getElementById('heroEpigraph');
  const sourceEl = document.getElementById('heroSource');
  const recipientEl = document.getElementById('heroRecipient');
  const subtitleEl = document.getElementById('heroSubtitle');
  const statsEl = document.getElementById('heroStats');

  if (titleEl && DATA.meta.title) titleEl.textContent = DATA.meta.title;
  if (epigraphEl) epigraphEl.textContent = DATA.meta.epigraph ? `“${DATA.meta.epigraph}”` : '';
  if (sourceEl) sourceEl.textContent = DATA.meta.epigraphSource ? `—— ${DATA.meta.epigraphSource}` : '';
  if (recipientEl) recipientEl.textContent = DATA.meta.recipient || '';
  if (subtitleEl) subtitleEl.textContent = DATA.meta.subtitle || '';

  const wikiEntries = DATA.wiki?.entries || [];
  const chapters = DATA.chronicle?.chapters || [];
  const topics = DATA.topics?.essays || [];
  const people = DATA.people || [];

  const wikiChars = wikiEntries.reduce((s, w) => s + (w.charCount || 0), 0);
  const chronicleChars = chapters.reduce((s, c) => s + (c.charCount || 0), 0);
  const topicChars = topics.reduce((s, t) => s + (t.charCount || 0), 0);

  if (statsEl) {
    statsEl.textContent =
      `自我词条 ${wikiEntries.length} 条 · 编年史 ${chapters.length} 章 · 专题志 ${topics.length} 篇 · 人物传 ${people.length} 位 · 共 ${formatChars(DATA.meta.totalChars)}`;
  }

  const statWiki = document.getElementById('statWiki');
  if (statWiki) {
    statWiki.textContent = wikiChars
      ? `${wikiEntries.length} 条 · ${formatChars(wikiChars)}`
      : `${wikiEntries.length} 条模板`;
  }
  const statChronicle = document.getElementById('statChronicle');
  if (statChronicle) statChronicle.textContent = `${chapters.length} 章 · ${formatChars(chronicleChars)}`;
  const statTopics = document.getElementById('statTopics');
  if (statTopics) statTopics.textContent = `${topics.length} 篇 · ${formatChars(topicChars)}`;
  const statPeople = document.getElementById('statPeople');
  if (statPeople) statPeople.textContent = `${people.length} 位重要人物`;
}

// ---------- 视图切换 ----------
function switchView(viewName, { scroll = true } = {}) {
  activeView = viewName;
  document.querySelectorAll('.view-section').forEach((el) => el.classList.add('hidden'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.remove('hidden');

  if (heroSection) {
    heroSection.classList.toggle('hidden', viewName !== 'overview');
  }

  const navTarget = viewName === 'search' ? 'overview' : viewName;
  wikiSubnav?.querySelectorAll('.wiki-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.nav === navTarget);
  });
  if (window.innerWidth <= 820) {
    wikiSubnav?.querySelector('.wiki-tab.active')?.scrollIntoView({
      inline: 'center',
      block: 'nearest',
      behavior: 'smooth',
    });
  }

  if (scroll) window.scrollTo(0, 0);
}

function jumpToPerson(personIdx) {
  closeReader();
  if (searchInput) searchInput.value = '';
  activeRelationFilter = '全部';
  document.querySelectorAll('#peopleFilters .pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.rel === '全部');
  });
  renderPeople();
  switchView('people', { scroll: false });
  if (location.hash !== '#people') {
    history.replaceState(history.state, '', '#people');
  }

  const card = document.getElementById(`person-card-${personIdx}`);
  if (card) {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    card.classList.remove('highlight-flash');
    void card.offsetWidth;
    card.classList.add('highlight-flash');
    setTimeout(() => card.classList.remove('highlight-flash'), 2200);
  }
}

// ---------- 板块 1：自我词条 ----------
function renderWikiFilters() {
  const container = document.getElementById('wikiFilters');
  if (!container) return;
  const defaults = ['特质与自我', '观念与立场', '兴趣与热爱', '审美与原则'];
  const existing = (DATA.wiki?.entries || []).map((w) => w.category).filter(Boolean);
  const categories = ['全部', ...new Set([...defaults, ...existing].filter((c) => c === '全部' || existing.includes(c)))];

  if (!categories.includes(activeWikiCategory)) activeWikiCategory = '全部';
  container.innerHTML = categories
    .map(
      (cat) =>
        `<button type="button" class="pill ${cat === activeWikiCategory ? 'active' : ''}" data-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`
    )
    .join('');

  container.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeWikiCategory = btn.dataset.cat;
      container.querySelectorAll('.pill').forEach((b) => b.classList.toggle('active', b === btn));
      renderWiki();
    });
  });
}

function renderWiki() {
  const grid = document.getElementById('wikiGrid');
  if (!grid) return;
  const list = (DATA.wiki?.entries || [])
    .map((w, origIdx) => ({ ...w, _origIdx: origIdx }))
    .filter((w) => activeWikiCategory === '全部' || w.category === activeWikiCategory);

  if (!list.length) {
    grid.innerHTML = '<div class="search-item"><p>暂无自我词条，请在 <code>meta_obsidian/app/personal_wiki/wiki/</code> 中添加。</p></div>';
    return;
  }

  grid.innerHTML = list
    .map((w) => {
      const aliasesHtml = (w.aliases || []).length
        ? `<div class="wiki-alias-list">${w.aliases.map((a) => `<span class="wiki-alias">${escapeHtml(a)}</span>`).join('')}</div>`
        : '';
      return `
        <div class="wiki-card" data-idx="${w._origIdx}" role="button" tabindex="0">
          <div class="card-body">
            <div class="wiki-card-head">
              <span class="card-tag">${escapeHtml(w.category || '自我')}</span>
              ${w.isDraft ? '<span class="wiki-draft-badge">待补充</span>' : ''}
            </div>
            <h3>${escapeHtml(w.title)}</h3>
            <p class="wiki-summary">${escapeHtml(w.summary || '')}</p>
            ${aliasesHtml}
          </div>
          <div class="card-footer">
            <span>${w.isDraft ? `${(w.toc || []).length} 个结构节` : `${formatChars(w.charCount)}${w.updated ? ` · ${escapeHtml(w.updated)}` : ''}`}</span>
            <span class="read-more-link">打开词条 →</span>
          </div>
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.wiki-card').forEach((card) => {
    const open = () => openReader('wiki', Number(card.dataset.idx));
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

// ---------- 板块 2：编年史 ----------
function renderChronicle() {
  const ruler = document.getElementById('yearRuler');
  const container = document.getElementById('dualTimeline');
  if (!ruler || !container) return;

  ruler.innerHTML = DATA.chronicle.chapters
    .map(
      (ch) =>
        `<button type="button" class="ruler-chip" data-target="${escapeHtml(ch.id)}">${escapeHtml(ch.years || ch.title)}</button>`
    )
    .join('');

  ruler.querySelectorAll('.ruler-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById(btn.dataset.target);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  container.innerHTML = DATA.chronicle.chapters
    .map((ch, idx) => {
      const historyLis = (ch.historyEvents || [])
        .map((ev) => `<li>${escapeHtml(ev)}</li>`)
        .join('');
      const matchedProjects = getMatchedProjects(ch);
      const projectLinksHtml = matchedProjects.length
        ? `<div class="ref-links card-project-links">${renderProjectRefLinks(matchedProjects)}</div>`
        : '';

      return `
        <div class="timeline-row" id="${escapeHtml(ch.id)}">
          <div class="timeline-history">
            <div>
              <span class="timeline-years-badge">${escapeHtml(ch.years)}</span>
              ${ch.eraTag ? `<span class="timeline-era-tag">${escapeHtml(ch.eraTag)}</span>` : ''}
            </div>
            <ul class="history-list">${historyLis}</ul>
          </div>

          <div class="timeline-node" aria-hidden="true"></div>

          <div class="timeline-personal-wrap">
            <div class="personal-card" data-idx="${idx}" role="button" tabindex="0">
              <div class="card-top-meta">
                <span>${escapeHtml(ch.location || '')}</span>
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
    .join('');

  container.querySelectorAll('.personal-card').forEach((card) => {
    const open = () => openReader('chronicle', Number(card.dataset.idx));
    card.addEventListener('click', (e) => {
      if (e.target.closest('a.project-ref')) return;
      open();
    });
    card.addEventListener('keydown', (e) => {
      if (e.target.closest('a.project-ref')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

// ---------- 板块 3：专题志 ----------
function renderTopics() {
  const grid = document.getElementById('topicsGrid');
  if (!grid) return;
  grid.innerHTML = DATA.topics.essays
    .map(
      (es, idx) => `
        <div class="topic-card" data-idx="${idx}" role="button" tabindex="0">
          <div class="card-body">
            <span class="card-tag">${escapeHtml(es.category || '专题')}</span>
            <h3>${escapeHtml(es.title)}</h3>
            <p class="topic-tagline">${escapeHtml(es.tagline || '')}</p>
          </div>
          <div class="card-footer">
            <span>${formatChars(es.charCount)}${es.toc && es.toc.length ? ` · ${es.toc.length} 章` : ''}</span>
            <span class="read-more-link">阅读 →</span>
          </div>
        </div>
      `
    )
    .join('');

  grid.querySelectorAll('.topic-card').forEach((card) => {
    const open = () => openReader('topics', Number(card.dataset.idx));
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

// ---------- 板块 4：人物传 ----------
function renderPeople() {
  const grid = document.getElementById('peopleGrid');
  if (!grid) return;
  const list = (DATA.people || [])
    .map((p, origIdx) => ({ ...p, _origIdx: origIdx }))
    .filter((p) => activeRelationFilter === '全部' || p.relation === activeRelationFilter);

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
                        `<button type="button" class="ref-btn" data-ref-type="${escapeHtml(r.type)}" data-ref-idx="${r.idx}">${escapeHtml(r.title)}</button>`
                    )
                    .join('')}
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.ref-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      openReader(btn.dataset.refType, Number(btn.dataset.refIdx));
    });
  });
}

// ---------- 沉浸式阅读器（支持词条/编年史/专题与全库互链） ----------
function renderReaderBlocks(blocks, title) {
  const html = [];
  let listOpen = false;
  const closeList = () => {
    if (listOpen) {
      html.push('</ul>');
      listOpen = false;
    }
  };
  for (const b of blocks) {
    if (b.type === 'li') {
      if (!listOpen) {
        html.push('<ul class="reader-list">');
        listOpen = true;
      }
      html.push(`<li>${renderRichParagraph(b.text, title)}</li>`);
      continue;
    }
    closeList();
    if (b.type === 'h2') {
      html.push(`<h2 id="${escapeHtml(b.id || '')}">${escapeHtml(b.text)}</h2>`);
    } else if (b.type === 'h3') {
      html.push(`<h3>${escapeHtml(b.text)}</h3>`);
    } else {
      html.push(`<p>${renderRichParagraph(b.text, title)}</p>`);
    }
  }
  closeList();
  return html.join('');
}

function openReader(type, index) {
  currentReaderType = type;
  if (type === 'wiki') currentReaderList = DATA.wiki.entries;
  else if (type === 'chronicle') currentReaderList = DATA.chronicle.chapters;
  else currentReaderList = DATA.topics.essays;

  currentReaderIndex = index;
  const item = currentReaderList[index];
  if (!item) return;

  const crumbText =
    type === 'wiki'
      ? `自我词条 · ${item.category || '自我'}`
      : type === 'chronicle'
        ? '编年史'
        : `专题志 · ${item.category || ''}`;

  document.getElementById('readerCrumb').textContent = crumbText;
  document.getElementById('readerChars').textContent = item.isDraft ? '待补充' : formatChars(item.charCount);
  document.getElementById('readerYears').textContent =
    type === 'wiki' ? (item.updated ? `更新于 ${item.updated}` : item.category || '') : (item.years || item.category || '');
  document.getElementById('readerTitle').textContent = item.title;
  document.getElementById('readerLocation').textContent =
    type === 'wiki' ? (item.summary || '') : (item.location || item.tagline || '');

  const eraBox = document.getElementById('readerEraBox');
  const eraList = document.getElementById('readerEraList');
  if (item.historyEvents && item.historyEvents.length > 0) {
    eraBox.classList.remove('hidden');
    eraList.innerHTML = item.historyEvents.map((ev) => `<li>${escapeHtml(ev)}</li>`).join('');
  } else {
    eraBox.classList.add('hidden');
  }

  const tocBox = document.getElementById('readerToc');
  const tocList = document.getElementById('readerTocList');
  if (item.toc && item.toc.length > 0) {
    tocBox.classList.remove('hidden');
    tocList.innerHTML = item.toc
      .map((t) => `<button type="button" class="toc-chip" data-sub="${escapeHtml(t.id)}">${escapeHtml(t.title)}</button>`)
      .join('');
    tocList.querySelectorAll('.toc-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetEl = document.getElementById(btn.dataset.sub);
        if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
  } else {
    tocBox.classList.add('hidden');
  }

  const contentEl = document.getElementById('readerContent');
  const draftNotice = item.isDraft
    ? '<p class="reader-draft-note">该词条模板已就绪，正文待你在 Obsidian（<code>app/personal_wiki/wiki/</code>）中补充。</p>'
    : '';

  if (item.blocks && item.blocks.length > 0) {
    contentEl.innerHTML = draftNotice + renderReaderBlocks(item.blocks, item.title);
  } else {
    contentEl.innerHTML = draftNotice + (item.paragraphs || [])
      .map((p) => `<p>${renderRichParagraph(p, item.title)}</p>`)
      .join('');
  }

  contentEl.querySelectorAll('.person-link').forEach((btn) => {
    btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
  });
  contentEl.querySelectorAll('.wiki-link, .article-link').forEach((btn) => {
    btn.addEventListener('click', () => openReader(btn.dataset.linkType, Number(btn.dataset.linkIdx)));
  });

  // 文末汇总关联词条、提及人物、反向引用与外部项目
  const fullText = (item.paragraphs || []).join('\n');
  const mentionedPeople = (DATA.people || [])
    .map((p, idx) => ({ p, idx }))
    .filter(({ idx }) =>
      Array.from(personAliasMap.entries()).some(([alias, pIdx]) => pIdx === idx && fullText.includes(alias))
    );
  const mentionedWikis = (DATA.wiki?.entries || [])
    .map((w, idx) => ({ w, idx }))
    .filter(({ w, idx }) =>
      !(type === 'wiki' && idx === index) &&
      Array.from(wikiAliasMap.entries()).some(([alias, target]) => target.index === idx && fullText.includes(alias))
    );
  const backlinks = type === 'wiki' ? (item._backlinks || []) : [];
  const matchedProjects = getMatchedProjects(item);

  const mentionsBox = document.getElementById('readerMentions');
  const mentionsList = document.getElementById('readerMentionsList');
  if (mentionedWikis.length > 0 || mentionedPeople.length > 0 || backlinks.length > 0 || matchedProjects.length > 0) {
    mentionsBox.classList.remove('hidden');
    const wikiHtml = mentionedWikis
      .map(
        ({ w, idx }) =>
          `<button type="button" class="ref-btn wiki-ref" data-link-type="wiki" data-link-idx="${idx}">词条 · ${escapeHtml(w.title)}</button>`
      )
      .join('');
    const peopleHtml = mentionedPeople
      .map(
        ({ p, idx }) =>
          `<button type="button" class="ref-btn person-ref" data-person-idx="${idx}">人物传 · ${escapeHtml(p.name)}</button>`
      )
      .join('');
    const backlinksHtml = backlinks
      .map(
        (b) =>
          `<button type="button" class="ref-btn" data-link-type="${escapeHtml(b.type)}" data-link-idx="${b.idx}">反链 · ${escapeHtml(b.label)} · ${escapeHtml(b.title)}</button>`
      )
      .join('');
    const projectsHtml = renderProjectRefLinks(matchedProjects);
    mentionsList.innerHTML = wikiHtml + peopleHtml + backlinksHtml + projectsHtml;

    mentionsList.querySelectorAll('[data-person-idx]').forEach((btn) => {
      btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
    });
    mentionsList.querySelectorAll('[data-link-type]').forEach((btn) => {
      btn.addEventListener('click', () => openReader(btn.dataset.linkType, Number(btn.dataset.linkIdx)));
    });
  } else {
    mentionsBox.classList.add('hidden');
  }

  prevArticleBtn.disabled = index <= 0;
  nextArticleBtn.disabled = index >= currentReaderList.length - 1;

  readerModal.classList.remove('hidden');
  document.body.classList.add('reader-open');
  readerScroll.scrollTop = 0;
}

function closeReader() {
  readerModal?.classList.add('hidden');
  document.body.classList.remove('reader-open');
}

// ---------- 全文检索 ----------
function runSearch(query) {
  const q = query.trim();
  if (!q) {
    if (activeView === 'search') applyRouteFromHash({ scroll: false });
    return;
  }

  const lowerQ = q.toLowerCase();
  const matches = [];

  const scan = (type, label, items, summaryProp) => {
    items.forEach((item, idx) => {
      const hitParas = (item.paragraphs || []).filter((p) => p.toLowerCase().includes(lowerQ));
      const metaHay = `${item.title} ${item[summaryProp] || ''} ${(item.aliases || []).join(' ')}`.toLowerCase();
      if (metaHay.includes(lowerQ) || hitParas.length > 0) {
        const snippetSource = hitParas[0] || item[summaryProp] || (item.paragraphs || [])[0] || '';
        const pos = snippetSource.toLowerCase().indexOf(lowerQ);
        let snippet = snippetSource;
        if (pos > 40) snippet = '…' + snippetSource.slice(pos - 35);
        if (snippet.length > 150) snippet = snippet.slice(0, 150) + '…';
        matches.push({ type, label, idx, title: item.title, snippet, count: hitParas.length || 1 });
      }
    });
  };

  scan('wiki', '自我词条', DATA.wiki?.entries || [], 'summary');
  scan('chronicle', '编年史', DATA.chronicle?.chapters || [], 'personalSummary');
  scan('topics', '专题志', DATA.topics?.essays || [], 'tagline');

  (DATA.people || []).forEach((p, idx) => {
    const hay = `${p.name} ${p.role} ${p.note} ${(p.aliases || []).join(' ')}`.toLowerCase();
    if (hay.includes(lowerQ)) {
      matches.push({
        type: 'person',
        label: '人物传',
        idx,
        title: `${p.name} · ${p.role}`,
        snippet: p.note,
        count: 1,
      });
    }
  });

  switchView('search');
  document.getElementById('searchSummary').textContent = `关键词 “${q}” 共命中 ${matches.length} 项`;

  const resultsEl = document.getElementById('searchResults');
  if (matches.length === 0) {
    resultsEl.innerHTML = `<div class="search-item"><p>未找到包含 “${escapeHtml(q)}” 的内容。</p></div>`;
    return;
  }

  const regex = new RegExp(`(${escapeRegex(q)})`, 'gi');
  const highlight = (text) =>
    text
      .split(regex)
      .map((part, i) => (i % 2 === 0 ? escapeHtml(part) : `<mark>${escapeHtml(part)}</mark>`))
      .join('');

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
    .join('');

  resultsEl.querySelectorAll('.search-item').forEach((el) => {
    el.addEventListener('click', () => {
      const m = matches[Number(el.dataset.match)];
      if (m.type === 'person') jumpToPerson(m.idx);
      else openReader(m.type, m.idx);
    });
  });
}

// ---------- Hash 路由 ----------
function applyRouteFromHash({ scroll = true } = {}) {
  const hash = location.hash;
  const rec = hash.match(recordPattern);
  if (rec) {
    const rawType = rec[1];
    const index = Number(rec[2]);
    const type = rawType === 'books' ? 'topics' : rawType;
    if (type === 'person') {
      jumpToPerson(index);
    } else if (VIEW_NAMES.has(type)) {
      switchView(type, { scroll });
      openReader(type, index);
    }
    return;
  }

  const target = hash.slice(1).toLowerCase();
  if (VIEW_NAMES.has(target)) {
    closeReader();
    if (searchInput && target !== 'overview') searchInput.value = '';
    switchView(target, { scroll });
  } else {
    closeReader();
    switchView('overview', { scroll });
  }
}

// ---------- 渲染入口 ----------
function mountArchive(archiveData) {
  DATA = normalizeArchiveData(archiveData);
  buildCrossLinkIndex();

  authGate.classList.add('hidden');
  archiveApp.classList.remove('hidden');
  lockBtn.classList.remove('hidden');

  initMeta();
  renderWikiFilters();
  renderWiki();
  renderChronicle();
  renderTopics();
  renderPeople();

  if (!appInitialized) {
    bindAppEvents();
    appInitialized = true;
  }

  applyRouteFromHash({ scroll: false });
}

// ---------- 绑定交互事件 ----------
function bindAppEvents() {
  searchInput?.addEventListener('input', (e) => runSearch(e.target.value));
  clearSearchBtn?.addEventListener('click', () => {
    searchInput.value = '';
    switchView('overview');
    searchInput.focus();
  });

  document.getElementById('peopleFilters')?.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeRelationFilter = btn.dataset.rel;
      document
        .querySelectorAll('#peopleFilters .pill')
        .forEach((b) => b.classList.toggle('active', b === btn));
      renderPeople();
    });
  });

  readerClose?.addEventListener('click', closeReader);
  readerModal?.addEventListener('click', (e) => {
    if (e.target === readerModal) closeReader();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && readerModal && !readerModal.classList.contains('hidden')) closeReader();
  });

  prevArticleBtn?.addEventListener('click', () => {
    if (currentReaderIndex > 0) openReader(currentReaderType, currentReaderIndex - 1);
  });
  nextArticleBtn?.addEventListener('click', () => {
    if (currentReaderIndex < currentReaderList.length - 1) {
      openReader(currentReaderType, currentReaderIndex + 1);
    }
  });

  window.addEventListener('hashchange', () => {
    if (DATA) applyRouteFromHash({ scroll: true });
  });

  lockBtn?.addEventListener('click', () => standaloneLock?.());
}

// ---------- 启动与会话校验 ----------
async function startStandalone() {
  authGate.classList.remove('hidden');
  const loading = document.getElementById('wikiLoading');
  const errorPanel = document.getElementById('wikiError');
  const description = errorPanel.querySelector('.auth-desc');
  const showError = (message) => {
    loading.classList.add('hidden');
    description.textContent = message;
    errorPanel.classList.remove('hidden');
  };

  let concealed = false;
  let session;
  let timer;
  const conceal = () => {
    clearTimeout(timer);
    concealed = true;
    DATA = null;
    closeReader();
    readerScroll?.replaceChildren();
    if (searchInput) searchInput.value = '';
    archiveApp.classList.add('hidden');
    archiveApp.replaceChildren();
    authGate.classList.remove('hidden');
    loading.classList.remove('hidden');
    errorPanel.classList.add('hidden');
    wikiAliasMap.clear();
    personAliasMap.clear();
    articleTitleMap.clear();
    projectAliasMap.clear();
    currentReaderList = [];
    linkRegex = null;
  };

  window.addEventListener('pagehide', conceal);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });

  try {
    const verify = async (key) => {
      const local = readLocalVault();
      if (local && await verifyContentKey(local.vault, key)) return true;
      const published = await readPublishedVault();
      return Boolean(published && await verifyContentKey(published, key));
    };

    standaloneLock = () => {
      clearSession();
      if (location.hash && location.hash !== '#overview') {
        safeSet(sessionStorage, returnKey, location.hash);
      }
      conceal();
      location.replace(accessPath('wiki'));
    };

    session = await readSession();
    if (concealed) return;
    if (!session || !await verify(session.rawKey) || session.expires <= Date.now()) {
      if (!concealed) standaloneLock();
      return;
    }
    if (concealed) return;

    const pending = safeGet(sessionStorage, returnKey);
    safeRemove(sessionStorage, returnKey);
    if (!location.hash && pending && /^#(?:overview|wiki|chronicle|topics|people|record-(?:wiki|chronicle|topics|books|person)-\d+)$/.test(pending)) {
      history.replaceState(history.state, '', pending);
    }

    const opened = await loadArchive(session.rawKey, 'personal-wiki', archiveBase);
    if (concealed) return;
    if (opened.status !== 'ready') {
      showError(
        opened.status === 'missing-key'
          ? '尚未配置档案加密密钥。请在私人领域「Profile」中生成并上传 personal-wiki-key.json。'
          : '加密档案尚未发布。请在 meta_obsidian 中运行 Sync Personal Wiki 工作流。'
      );
      return;
    }

    const archive = JSON.parse(opened.text);
    if (session.expires <= Date.now()) {
      standaloneLock();
      return;
    }
    mountArchive(archive);
    timer = setTimeout(standaloneLock, Math.max(0, session.expires - Date.now()));
  } catch {
    if (!concealed) showError('无法解密档案。请确认你打开的是与当前私人领域账号匹配的加密档案。');
  } finally {
    session?.rawKey.fill(0);
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(new URL('../sw.js', import.meta.url).href, { scope: archiveBase.href }).catch(() => {});
}

startStandalone();
