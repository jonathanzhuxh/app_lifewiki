import { loadArchive } from '/private/envelope.js?v=3';
import { clearSession, readSession } from '/private/session.js?v=1';
import { accessPath } from '/private/routes.js?v=11';
import { verifyContentKey } from '/private/vault.js?v=4';
import { readLocalVault, readPublishedVault } from '/private/vault-store.js?v=1';

const archiveBase = new URL('../', import.meta.url);
const returnKey = 'personal-wiki:return';
const VIEW_NAMES = new Set(['me', 'timeline', 'people', 'stories']);

const TYPE_META = {
  event: { label: '事件', fullLabel: '事件卡', badgeClass: 'badge-event' },
  thought: { label: '观点', fullLabel: '观点卡', badgeClass: 'badge-thought' },
  interest: { label: '热爱', fullLabel: '热爱卡', badgeClass: 'badge-interest' },
  story: { label: '故事', fullLabel: '长篇故事', badgeClass: 'badge-story' },
  person: { label: '人物', fullLabel: '人物传', badgeClass: 'badge-person' },
};

let standaloneLock = null;
let DATA = null;
let appInitialized = false;
let activeView = 'me';
let activeMeFacet = '全部';
let activeMeType = 'core'; // 'core' (thought+interest) | 'all' | 'thought' | 'interest' | 'event'
let activeTimelineFilter = 'all'; // 'all' | 'event' | 'mind' | 'story'
let activeRelationFilter = '全部';

let currentReaderList = [];
let currentReaderIndex = -1;

// 全库三重互链索引（解密后内存构建，锁定时清空）
let entityById = new Map();       // id -> { kind: 'card'|'story'|'person', item, index }
let exactTargetMap = new Map();   // exact title/alias/id -> target
let cardAliasMap = new Map();     // alias -> target ({ kind: 'card', item, index })
let storyAliasMap = new Map();    // alias -> target ({ kind: 'story', item, index })
let personAliasMap = new Map();   // alias -> personIndex
let projectAliasMap = new Map();  // alias -> projectIndex
let eraById = new Map();          // eraId -> eraObj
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

function stripWikilinks(str) {
  return String(str ?? '').replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, t, l) => (l || t).trim());
}

function formatChars(n) {
  if (!n) return '待补充';
  return n >= 10000 ? `${(n / 10000).toFixed(2)} 万字` : `${n.toLocaleString()} 字`;
}

function typeInfo(type) {
  return TYPE_META[type] || TYPE_META.event;
}

// ---------- 规范化归档数据（支持 Schema v2 并平滑兼容 v1） ----------
function normalizeArchiveData(raw) {
  if (!raw || raw._normalized) return raw;

  if (raw.schemaVersion === 2 || Array.isArray(raw.cards)) {
    const cards = Array.isArray(raw.cards) ? raw.cards : [];
    const people = Array.isArray(raw.people) ? raw.people : [];
    const stories = Array.isArray(raw.stories) ? raw.stories : [];
    const meta = raw.meta || {};

    const eventCount = cards.filter((c) => c.type === 'event').length;
    const thoughtCount = cards.filter((c) => c.type === 'thought').length;
    const interestCount = cards.filter((c) => c.type === 'interest').length;
    const totalChars =
      cards.reduce((s, c) => s + (c.charCount || 0), 0) +
      stories.reduce((s, st) => s + (st.charCount || 0), 0) +
      people.reduce((s, p) => s + (p.charCount || (p.note || '').length), 0);

    raw.cards = cards;
    raw.people = people;
    raw.stories = stories;
    raw.meta = {
      ...meta,
      eventCount,
      thoughtCount,
      interestCount,
      cardCount: cards.length,
      peopleCount: people.length,
      storyCount: stories.length,
      totalChars,
      facets: Array.isArray(meta.facets) ? meta.facets : [],
      eras: Array.isArray(meta.eras) ? meta.eras : [],
      projectLinks: Array.isArray(meta.projectLinks) ? meta.projectLinks : [],
    };
    raw._normalized = true;
    return raw;
  }

  // 平滑兼容旧版 v1 数据（CI 过渡期零报错）
  const chapters = raw.chronicle?.chapters || [];
  const wikiEntries = raw.wiki?.entries || [];
  const essays = raw.topics?.essays || [];
  const people = (raw.people || []).map((p, i) => ({ ...p, id: p.id || `person-${String(i).padStart(3, '0')}` }));

  const eras = chapters.map((ch, i) => ({
    id: `era-${String(i).padStart(2, '0')}`,
    title: ch.title,
    years: ch.years || '',
    eraTag: ch.eraTag || '',
    location: ch.location || '',
    historyEvents: ch.historyEvents || [],
    summary: ch.personalSummary || '',
  }));

  const cards = [
    ...chapters.map((ch, i) => ({
      id: `event-${String(i).padStart(3, '0')}`,
      type: 'event',
      title: ch.title,
      year: ch.years || '',
      era: `era-${String(i).padStart(2, '0')}`,
      location: ch.location || '',
      facets: ['自我与原则'],
      aliases: [],
      related: [],
      summary: ch.personalSummary || '',
      paragraphs: ch.paragraphs || [],
      charCount: ch.charCount || 0,
      wikiLinks: [],
    })),
    ...wikiEntries.map((w, i) => ({
      id: `thought-${String(i).padStart(3, '0')}`,
      type: 'thought',
      title: w.title,
      year: '',
      era: '',
      location: '',
      facets: [w.category || '自我与原则'],
      aliases: w.aliases || [],
      related: [],
      summary: w.summary || '',
      isDraft: Boolean(w.isDraft),
      toc: w.toc,
      blocks: w.blocks,
      paragraphs: w.paragraphs || [],
      charCount: w.charCount || 0,
      wikiLinks: [],
    })),
  ];

  const stories = essays.map((es, i) => ({
    id: `story-${String(i).padStart(3, '0')}`,
    type: 'story',
    title: es.title,
    category: es.category || '专题故事',
    tagline: es.tagline || '',
    year: '',
    era: '',
    facets: [],
    aliases: [],
    related: [],
    toc: es.toc,
    blocks: es.blocks,
    paragraphs: es.paragraphs || [],
    charCount: es.charCount || 0,
    wikiLinks: [],
  }));

  return normalizeArchiveData({
    schemaVersion: 2,
    meta: {
      ...(raw.meta || {}),
      eras,
      facets: [...new Set(cards.flatMap((c) => c.facets))].map((name, i) => ({ id: `f-${i}`, name, desc: '' })),
      projectLinks: raw.meta?.projectLinks || [],
    },
    cards,
    people,
    stories,
  });
}

// ---------- 构建三重互链索引 ----------
function buildCrossLinkIndex() {
  entityById = new Map();
  exactTargetMap = new Map();
  cardAliasMap = new Map();
  storyAliasMap = new Map();
  personAliasMap = new Map();
  projectAliasMap = new Map();
  eraById = new Map();

  (DATA.meta.eras || []).forEach((era) => {
    if (era?.id) eraById.set(era.id, era);
  });

  // 1. 人物注册（优先匹配）
  (DATA.people || []).forEach((p, idx) => {
    const ref = { kind: 'person', item: p, index: idx };
    entityById.set(p.id, ref);
    const aliases = new Set([p.id, p.name, ...(p.aliases || [])]);
    const m = p.name.match(/^(.+?)[（(](.+?)[）)]$/);
    if (m) {
      aliases.add(m[1].trim());
      aliases.add(m[2].trim());
    }
    aliases.forEach((a) => {
      if (!a) return;
      if (!exactTargetMap.has(a)) exactTargetMap.set(a, ref);
      if (a.length >= 2 && a !== p.id) personAliasMap.set(a, idx);
    });
  });

  // 2. 故事注册
  (DATA.stories || []).forEach((st, idx) => {
    const ref = { kind: 'story', item: st, index: idx };
    entityById.set(st.id, ref);
    const tokens = new Set([st.id, st.title, `《${st.title}》`, ...(st.aliases || [])]);
    tokens.forEach((t) => {
      if (!t) return;
      if (!exactTargetMap.has(t)) exactTargetMap.set(t, ref);
      if (t.length >= 2 && t !== st.id && !personAliasMap.has(t)) {
        storyAliasMap.set(t, ref);
      }
    });
  });

  // 3. 原子卡片注册（观点、热爱、事件）
  (DATA.cards || []).forEach((c, idx) => {
    const ref = { kind: 'card', item: c, index: idx };
    entityById.set(c.id, ref);
    const tokens = new Set([c.id, c.title, `《${c.title}》`, ...(c.aliases || [])]);
    tokens.forEach((t) => {
      if (!t) return;
      if (!exactTargetMap.has(t)) exactTargetMap.set(t, ref);
      if (t.length >= 2 && t !== c.id && !personAliasMap.has(t) && !storyAliasMap.has(t)) {
        cardAliasMap.set(t, ref);
      }
    });
  });

  // 4. 关联外部项目与专栏
  (DATA.meta.projectLinks || []).forEach((proj, idx) => {
    const ref = { kind: 'project', item: proj, index: idx };
    const aliases = new Set([proj.name, ...(proj.aliases || [])]);
    aliases.forEach((a) => {
      if (!a) return;
      if (!exactTargetMap.has(a)) exactTargetMap.set(a, ref);
      if (a.length >= 2 && !personAliasMap.has(a) && !storyAliasMap.has(a) && !cardAliasMap.has(a)) {
        projectAliasMap.set(a, idx);
      }
    });
  });

  // 5. 合并最长优先自动互链正则
  const tokens = [
    ...Array.from(personAliasMap.keys()),
    ...Array.from(storyAliasMap.keys()),
    ...Array.from(cardAliasMap.keys()),
    ...Array.from(projectAliasMap.keys()),
  ]
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  linkRegex = tokens.length ? new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'g') : null;

  // 6. 构建双向引用图（显式 [[双链]] + related + 自动别名）
  const readableDocs = [
    ...(DATA.cards || []).map((c, idx) => ({
      kind: 'card',
      type: c.type,
      id: c.id,
      idx,
      title: c.title,
      item: c,
      plainText: stripWikilinks((c.paragraphs || []).join('\n')),
      rawLinks: [...(c.wikiLinks || []).map((w) => w.target), ...(c.related || [])],
    })),
    ...(DATA.stories || []).map((st, idx) => ({
      kind: 'story',
      type: 'story',
      id: st.id,
      idx,
      title: st.title,
      item: st,
      plainText: stripWikilinks((st.paragraphs || []).join('\n')),
      rawLinks: [...(st.wikiLinks || []).map((w) => w.target), ...(st.related || [])],
    })),
  ];

  // 清空旧反链
  readableDocs.forEach((d) => {
    d.item._explicitRefs = [];
    d.item._backlinks = [];
  });
  const backlinkMap = new Map(); // targetId -> Map(sourceId -> docRef)
  const addBacklink = (targetId, sourceDoc) => {
    if (!targetId || targetId === sourceDoc.id) return;
    if (!backlinkMap.has(targetId)) backlinkMap.set(targetId, new Map());
    backlinkMap.get(targetId).set(sourceDoc.id, {
      kind: sourceDoc.kind,
      type: sourceDoc.type,
      id: sourceDoc.id,
      idx: sourceDoc.idx,
      title: sourceDoc.title,
    });
  };

  for (const doc of readableDocs) {
    const seenOut = new Set();
    // 显式 [[双链]] + related
    for (const rawTarget of doc.rawLinks) {
      const target = exactTargetMap.get(rawTarget);
      if (!target || target.kind === 'project') continue;
      if (target.kind === 'person') continue;
      if (target.item.id === doc.id || seenOut.has(target.item.id)) continue;
      seenOut.add(target.item.id);
      doc.item._explicitRefs.push({
        kind: target.kind,
        type: target.item.type,
        id: target.item.id,
        idx: target.index,
        title: target.item.title,
      });
      addBacklink(target.item.id, doc);
    }

    // 自动词条/故事别名命中也记为反向引用（避免漏掉自然行文引用）
    for (const [alias, target] of [...storyAliasMap.entries(), ...cardAliasMap.entries()]) {
      if (target.item.id === doc.id) continue;
      if (doc.plainText.includes(alias)) {
        addBacklink(target.item.id, doc);
      }
    }
  }

  readableDocs.forEach((doc) => {
    const incoming = backlinkMap.get(doc.id);
    doc.item._backlinks = incoming ? Array.from(incoming.values()) : [];
  });

  // 为人物传构建全库自动反链（显式引用 + 自动别名命中）
  const personAliasesByIdx = new Map();
  for (const [alias, pIdx] of personAliasMap.entries()) {
    if (!personAliasesByIdx.has(pIdx)) personAliasesByIdx.set(pIdx, []);
    personAliasesByIdx.get(pIdx).push(alias);
  }

  (DATA.people || []).forEach((p, pIdx) => {
    const myAliases = personAliasesByIdx.get(pIdx) || [p.name];
    const matchedRefs = [];
    const seen = new Set();
    for (const doc of readableDocs) {
      const hitExplicit = doc.rawLinks.some((t) => {
        const resolved = exactTargetMap.get(t);
        return resolved && resolved.kind === 'person' && resolved.index === pIdx;
      });
      const hitText = myAliases.some((al) => doc.plainText.includes(al));
      if (hitExplicit || hitText) {
        if (!seen.has(doc.id)) {
          seen.add(doc.id);
          matchedRefs.push({
            kind: doc.kind,
            type: doc.type,
            id: doc.id,
            idx: doc.idx,
            title: doc.title,
          });
        }
      }
    }
    p._autoRefs = matchedRefs;
  });
}

function getMatchedProjects(item) {
  const projects = DATA.meta.projectLinks || [];
  if (!projects.length || !item) return [];
  const text = `${stripWikilinks((item.paragraphs || []).join('\n'))}\n${item.summary || item.tagline || ''}`;
  const explicit = new Set(item.related || []);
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

// ---------- 两阶段安全富文本与互链渲染 ----------
function renderExplicitTarget(targetName, labelText, selfId) {
  const target = exactTargetMap.get(targetName);
  const safeLabel = escapeHtml(labelText);
  if (!target) return `<span class="unresolved-link">${safeLabel}</span>`;
  if (target.kind === 'project') {
    const proj = target.item;
    if (!proj?.url) return safeLabel;
    return `<a class="inline-link project-link" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener noreferrer" title="打开${escapeHtml(proj.kind || '项目')}：${escapeHtml(proj.name)}">${safeLabel}</a>`;
  }
  if (target.item.id === selfId) return safeLabel;
  if (target.kind === 'person') {
    return `<button type="button" class="inline-link person-link" data-person-idx="${target.index}" title="在人物传中查看 ${escapeHtml(target.item.name)}">${safeLabel}</button>`;
  }
  const tMeta = typeInfo(target.item.type);
  return `<button type="button" class="inline-link wiki-link" data-open-id="${escapeHtml(target.item.id)}" title="打开${tMeta.fullLabel}：${escapeHtml(target.item.title)}">${safeLabel}</button>`;
}

function linkifyPlainSegment(escapedSegment, selfId) {
  if (!linkRegex || !escapedSegment) return escapedSegment;
  return escapedSegment.replace(linkRegex, (match) => {
    if (personAliasMap.has(match)) {
      const pIdx = personAliasMap.get(match);
      const person = DATA.people[pIdx];
      if (!person || person.id === selfId) return match;
      return `<button type="button" class="inline-link person-link" data-person-idx="${pIdx}" title="在人物传中查看 ${escapeHtml(person.name)}">${match}</button>`;
    }
    if (storyAliasMap.has(match)) {
      const target = storyAliasMap.get(match);
      if (!target || target.item.id === selfId) return match;
      return `<button type="button" class="inline-link article-link" data-open-id="${escapeHtml(target.item.id)}" title="阅读故事《${escapeHtml(target.item.title)}》">${match}</button>`;
    }
    if (cardAliasMap.has(match)) {
      const target = cardAliasMap.get(match);
      if (!target || target.item.id === selfId) return match;
      const tMeta = typeInfo(target.item.type);
      return `<button type="button" class="inline-link wiki-link" data-open-id="${escapeHtml(target.item.id)}" title="打开${tMeta.fullLabel}：${escapeHtml(target.item.title)}">${match}</button>`;
    }
    if (projectAliasMap.has(match)) {
      const proj = DATA.meta.projectLinks[projectAliasMap.get(match)];
      if (!proj?.url) return match;
      return `<a class="inline-link project-link" href="${escapeHtml(proj.url)}" target="_blank" rel="noopener noreferrer" title="打开${escapeHtml(proj.kind || '项目')}：${escapeHtml(proj.name)}">${match}</a>`;
    }
    return match;
  });
}

function renderFormattedPlain(rawChunk, selfId) {
  const escaped = escapeHtml(rawChunk);
  // 支持 **加粗** 与整段/行内 *斜体*
  const parts = escaped.split(/(\*\*.+?\*\*|\*[^*\n]+?\*)/g);
  return parts
    .map((part) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return `<strong>${linkifyPlainSegment(part.slice(2, -2), selfId)}</strong>`;
      }
      if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
        return `<em>${linkifyPlainSegment(part.slice(1, -1), selfId)}</em>`;
      }
      return linkifyPlainSegment(part, selfId);
    })
    .join('');
}

function renderRichParagraph(text, selfId) {
  const str = String(text ?? '');
  const tokens = str.split(/(\[\[[^\]|]+(?:\|[^\]]+)?\]\])/g);
  return tokens
    .map((tok) => {
      const m = tok.match(/^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/);
      if (m) {
        const target = m[1].trim();
        const label = (m[2] || target).trim();
        return renderExplicitTarget(target, label, selfId);
      }
      return renderFormattedPlain(tok, selfId);
    })
    .join('');
}

// ---------- 初始化头部统计 ----------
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

  if (statsEl) {
    const m = DATA.meta;
    statsEl.textContent =
      `事件 ${m.eventCount} · 观点 ${m.thoughtCount} · 热爱 ${m.interestCount} · 人物 ${m.peopleCount} · 故事 ${m.storyCount} · 共 ${formatChars(m.totalChars)}`;
  }
}

// ---------- 视图切换 ----------
function switchView(viewName, { scroll = true } = {}) {
  activeView = viewName;
  document.querySelectorAll('.view-section').forEach((el) => el.classList.add('hidden'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.remove('hidden');

  const navTarget = viewName === 'search' ? 'me' : viewName;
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

function jumpToFacet(facetName) {
  closeReader();
  if (searchInput) searchInput.value = '';
  activeMeFacet = facetName;
  activeMeType = 'all';
  syncMeFilterButtons();
  renderMeCards();
  switchView('me', { scroll: false });
  if (location.hash !== '#me') {
    history.replaceState(history.state, '', '#me');
  }
  document.getElementById('meCardsContainer')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- 板块 1：关于我（横向切面并联视图） ----------
function cardMatchesMeType(card, typeFilter) {
  if (typeFilter === 'all') return true;
  if (typeFilter === 'core') return card.type === 'thought' || card.type === 'interest';
  return card.type === typeFilter;
}

function syncMeFilterButtons() {
  document.querySelectorAll('#meFacetFilters .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.facet === activeMeFacet);
  });
  document.querySelectorAll('#meTypeFilters .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.type === activeMeType);
  });
}

function renderMeFacetFilters() {
  const container = document.getElementById('meFacetFilters');
  if (!container) return;

  const configured = (DATA.meta.facets || []).map((f) => f.name);
  const dynamic = [...new Set((DATA.cards || []).flatMap((c) => c.facets || []))];
  const facetNames = [...new Set([...configured, ...dynamic])];

  const countForFacet = (name) =>
    (DATA.cards || []).filter((c) => (c.facets || []).includes(name)).length;

  const pills = [
    `<button type="button" class="pill ${activeMeFacet === '全部' ? 'active' : ''}" data-facet="全部">全部切面</button>`,
    ...facetNames.map(
      (name) =>
        `<button type="button" class="pill ${activeMeFacet === name ? 'active' : ''}" data-facet="${escapeHtml(name)}">${escapeHtml(name)} <span class="pill-count">${countForFacet(name)}</span></button>`
    ),
  ];

  container.innerHTML = pills.join('');
  container.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextFacet = btn.dataset.facet;
      activeMeFacet = nextFacet;
      // 切到具体横向切面时，默认展示该切面下的全部关联卡片（观点+热爱+事件）以便并联讨论
      if (nextFacet !== '全部' && activeMeType === 'core') {
        activeMeType = 'all';
      } else if (nextFacet === '全部' && activeMeType === 'all') {
        activeMeType = 'core';
      }
      syncMeFilterButtons();
      renderMeCards();
    });
  });
}

function renderCardTile(card) {
  const tMeta = typeInfo(card.type);
  const eraObj = card.era ? eraById.get(card.era) : null;
  const timeLabel = card.year || eraObj?.years || '';
  const linkCount = (card._explicitRefs?.length || 0) + (card._backlinks?.length || 0);
  const facetChips = (card.facets || [])
    .slice(0, 2)
    .map((f) => `<span class="wiki-alias">${escapeHtml(f)}</span>`)
    .join('');

  return `
    <div class="wiki-card life-card" data-open-id="${escapeHtml(card.id)}" role="button" tabindex="0">
      <div class="card-body">
        <div class="wiki-card-head">
          <span class="card-tag ${tMeta.badgeClass}">${escapeHtml(tMeta.label)}</span>
          <div class="card-head-right">
            ${timeLabel ? `<span class="card-year-chip">${escapeHtml(timeLabel)}</span>` : ''}
            ${card.isDraft ? '<span class="wiki-draft-badge">待补充</span>' : ''}
          </div>
        </div>
        <h3>${escapeHtml(card.title)}</h3>
        <p class="wiki-summary">${escapeHtml(card.summary || '')}</p>
        ${facetChips ? `<div class="wiki-alias-list">${facetChips}</div>` : ''}
      </div>
      <div class="card-footer">
        <span>${formatChars(card.charCount)}${linkCount ? ` · ${linkCount} 条关联` : ''}</span>
        <span class="read-more-link">展开卡片 →</span>
      </div>
    </div>
  `;
}

function renderMeCards() {
  const container = document.getElementById('meCardsContainer');
  if (!container) return;

  const allCards = DATA.cards || [];
  const filtered = allCards.filter((c) => {
    const matchType = cardMatchesMeType(c, activeMeType);
    const matchFacet = activeMeFacet === '全部' || (c.facets || []).includes(activeMeFacet);
    return matchType && matchFacet;
  });

  if (!filtered.length) {
    container.innerHTML =
      '<div class="search-item"><p>当前筛选下暂无卡片，可切换「卡片类型」查看包含事件在内的全部关联卡片。</p></div>';
    return;
  }

  // 构建阅读上下文序列
  const facetDefs = DATA.meta.facets || [];
  const facetDescMap = new Map(facetDefs.map((f) => [f.name, f.desc || '']));
  const orderedFacets = facetDefs.map((f) => f.name);
  const extraFacets = [...new Set(filtered.flatMap((c) => c.facets || []))].filter((n) => !orderedFacets.includes(n));

  let contextIds = [];
  if (activeMeFacet === '全部') {
    const sections = [];
    const seenInAnyGroup = new Set();
    const groups = [...orderedFacets, ...extraFacets];

    for (const fname of groups) {
      const groupCards = filtered.filter((c) => (c.facets || []).includes(fname));
      if (!groupCards.length) continue;
      groupCards.forEach((c) => seenInAnyGroup.add(c.id));
      contextIds.push(...groupCards.map((c) => c.id));
      const desc = facetDescMap.get(fname) || '';
      sections.push(`
        <section class="facet-group">
          <div class="facet-group-head">
            <div class="facet-group-title-wrap">
              <h2 class="facet-group-title">${escapeHtml(fname)}</h2>
              ${desc ? `<p class="facet-group-desc">${escapeHtml(desc)}</p>` : ''}
            </div>
            <button type="button" class="ghost-btn facet-expand-btn" data-jump-facet="${escapeHtml(fname)}">并联查看该切面全部 →</button>
          </div>
          <div class="cards-grid">
            ${groupCards.map(renderCardTile).join('')}
          </div>
        </section>
      `);
    }

    const ungrouped = filtered.filter((c) => !seenInAnyGroup.has(c.id));
    if (ungrouped.length) {
      contextIds.push(...ungrouped.map((c) => c.id));
      sections.push(`
        <section class="facet-group">
          <div class="facet-group-head">
            <h2 class="facet-group-title">其他卡片</h2>
          </div>
          <div class="cards-grid">
            ${ungrouped.map(renderCardTile).join('')}
          </div>
        </section>
      `);
    }

    container.innerHTML = sections.join('');
  } else {
    contextIds = filtered.map((c) => c.id);
    const desc = facetDescMap.get(activeMeFacet) || '';
    container.innerHTML = `
      <section class="facet-group">
        <div class="facet-group-head">
          <div class="facet-group-title-wrap">
            <h2 class="facet-group-title">${escapeHtml(activeMeFacet)} · 共 ${filtered.length} 张卡片</h2>
            ${desc ? `<p class="facet-group-desc">${escapeHtml(desc)}</p>` : ''}
          </div>
        </div>
        <div class="cards-grid">
          ${filtered.map(renderCardTile).join('')}
        </div>
      </section>
    `;
  }

  // 去重上下文阅读队列
  const uniqueContext = [...new Set(contextIds)];
  bindCardOpenHandlers(container, uniqueContext);

  container.querySelectorAll('.facet-expand-btn').forEach((btn) => {
    btn.addEventListener('click', () => jumpToFacet(btn.dataset.jumpFacet));
  });
}

// ---------- 板块 2：时间轴（15 时代双轨骨架 + 卡片流） ----------
function itemMatchesTimelineFilter(item, filter) {
  if (filter === 'all') return true;
  if (filter === 'event') return item.type === 'event';
  if (filter === 'mind') return item.type === 'thought' || item.type === 'interest';
  if (filter === 'story') return item.type === 'story';
  return true;
}

function renderTimeline() {
  const ruler = document.getElementById('yearRuler');
  const container = document.getElementById('dualTimeline');
  if (!ruler || !container) return;

  const eras = DATA.meta.eras || [];
  const allTimed = [
    ...(DATA.cards || []).filter((c) => c.era),
    ...(DATA.stories || []).filter((s) => s.era),
  ];

  // 按 era 分组并过滤
  const rows = eras
    .map((era) => {
      const items = allTimed
        .filter((item) => item.era === era.id && itemMatchesTimelineFilter(item, activeTimelineFilter))
        .sort((a, b) => {
          // 同年代下事件优先，其次故事/观点/热爱，保持原文件序
          const rank = { event: 0, story: 1, thought: 2, interest: 3 };
          const yA = parseInt((a.year || '').match(/\d{4}/)?.[0] || '9999', 10);
          const yB = parseInt((b.year || '').match(/\d{4}/)?.[0] || '9999', 10);
          if (yA !== yB) return yA - yB;
          return (rank[a.type] ?? 9) - (rank[b.type] ?? 9);
        });
      return { era, items };
    })
    .filter(({ items }) => activeTimelineFilter === 'all' || activeTimelineFilter === 'event' || items.length > 0);

  ruler.innerHTML = rows
    .map(
      ({ era }) =>
        `<button type="button" class="ruler-chip" data-target="${escapeHtml(era.id)}">${escapeHtml(era.years || era.title)}</button>`
    )
    .join('');

  ruler.querySelectorAll('.ruler-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById(btn.dataset.target);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  const timelineContextIds = [];

  container.innerHTML = rows
    .map(({ era, items }) => {
      items.forEach((it) => timelineContextIds.push(it.id));
      const historyLis = (era.historyEvents || [])
        .map((ev) => `<li>${escapeHtml(ev)}</li>`)
        .join('');

      const cardsHtml = items.length
        ? items
            .map((it) => {
              const tMeta = typeInfo(it.type);
              const desc = it.summary || it.tagline || '';
              return `
                <div class="timeline-mini-card" data-open-id="${escapeHtml(it.id)}" role="button" tabindex="0">
                  <div class="card-top-meta">
                    <div class="timeline-mini-badges">
                      <span class="card-tag ${tMeta.badgeClass}">${escapeHtml(tMeta.label)}</span>
                      ${it.year ? `<span class="card-year-chip">${escapeHtml(it.year)}</span>` : ''}
                      ${it.location ? `<span class="mini-loc">${escapeHtml(it.location)}</span>` : ''}
                    </div>
                    <span>${formatChars(it.charCount)}</span>
                  </div>
                  <h3>${escapeHtml(it.title)}</h3>
                  <p>${escapeHtml(desc)}</p>
                </div>
              `;
            })
            .join('')
        : '<div class="timeline-empty-note">该时代暂无此类型卡片。</div>';

      return `
        <div class="timeline-row" id="${escapeHtml(era.id)}">
          <div class="timeline-history">
            <div>
              <span class="timeline-years-badge">${escapeHtml(era.years)}</span>
              ${era.eraTag ? `<span class="timeline-era-tag">${escapeHtml(era.eraTag)}</span>` : ''}
            </div>
            <div class="timeline-era-title">${escapeHtml(era.title)}</div>
            ${era.location ? `<div class="timeline-era-loc">${escapeHtml(era.location)}</div>` : ''}
            <ul class="history-list">${historyLis}</ul>
          </div>

          <div class="timeline-node" aria-hidden="true"></div>

          <div class="timeline-personal-wrap">
            <div class="timeline-card-stack">
              ${cardsHtml}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  bindCardOpenHandlers(container, timelineContextIds);
}

// ---------- 板块 3：人物 ----------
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
          <p class="person-note">${renderRichParagraph(p.note, p.id)}</p>
          ${
            refs.length
              ? `<div class="ref-links">
                  ${refs
                    .map((r) => {
                      const tMeta = typeInfo(r.type);
                      return `<button type="button" class="ref-btn" data-open-id="${escapeHtml(r.id)}">${escapeHtml(tMeta.label)} · ${escapeHtml(r.title)}</button>`;
                    })
                    .join('')}
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  grid.querySelectorAll('.person-link').forEach((btn) => {
    btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
  });
  grid.querySelectorAll('[data-open-id]').forEach((btn) => {
    btn.addEventListener('click', () => openReaderById(btn.dataset.openId));
  });
}

// ---------- 板块 4：故事 ----------
function renderStories() {
  const grid = document.getElementById('storiesGrid');
  if (!grid) return;
  const stories = DATA.stories || [];
  const contextIds = stories.map((s) => s.id);

  grid.innerHTML = stories
    .map(
      (es) => `
        <div class="topic-card" data-open-id="${escapeHtml(es.id)}" role="button" tabindex="0">
          <div class="card-body">
            <div class="wiki-card-head">
              <span class="card-tag badge-story">${escapeHtml(es.category || '专题故事')}</span>
              ${es.year ? `<span class="card-year-chip">${escapeHtml(es.year)}</span>` : ''}
            </div>
            <h3>${escapeHtml(es.title)}</h3>
            <p class="topic-tagline">${escapeHtml(es.tagline || '')}</p>
          </div>
          <div class="card-footer">
            <span>${formatChars(es.charCount)}${es.toc && es.toc.length ? ` · ${es.toc.length} 章` : ''}</span>
            <span class="read-more-link">阅读长文 →</span>
          </div>
        </div>
      `
    )
    .join('');

  bindCardOpenHandlers(grid, contextIds);
}

function bindCardOpenHandlers(root, contextIds) {
  root.querySelectorAll('[data-open-id]').forEach((el) => {
    const open = () => openReaderById(el.dataset.openId, contextIds);
    el.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) return;
      open();
    });
    el.addEventListener('keydown', (e) => {
      if (e.target.closest('a, button')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

// ---------- 极简阅读器（支持卡片/故事与三重互链） ----------
function renderReaderBlocks(blocks, selfId) {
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
      html.push(`<li>${renderRichParagraph(b.text, selfId)}</li>`);
      continue;
    }
    closeList();
    if (b.type === 'h2') {
      html.push(`<h2 id="${escapeHtml(b.id || '')}">${escapeHtml(b.text)}</h2>`);
    } else if (b.type === 'h3') {
      html.push(`<h3>${escapeHtml(b.text)}</h3>`);
    } else if (b.type === 'quote') {
      html.push(`<blockquote class="reader-quote">${renderRichParagraph(b.text, selfId)}</blockquote>`);
    } else if (b.type === 'hr') {
      html.push('<hr class="reader-hr">');
    } else {
      html.push(`<p>${renderRichParagraph(b.text, selfId)}</p>`);
    }
  }
  closeList();
  return html.join('');
}

function openReaderById(id, contextIds = null) {
  const entry = entityById.get(id);
  if (!entry) return;
  if (entry.kind === 'person') {
    jumpToPerson(entry.index);
    return;
  }

  if (Array.isArray(contextIds) && contextIds.includes(id)) {
    currentReaderList = contextIds.slice();
  } else if (!currentReaderList.includes(id)) {
    currentReaderList =
      entry.kind === 'story'
        ? (DATA.stories || []).map((s) => s.id)
        : (DATA.cards || []).filter((c) => c.type === entry.item.type).map((c) => c.id);
  }

  currentReaderIndex = currentReaderList.indexOf(id);
  const item = entry.item;
  const tMeta = typeInfo(item.type);
  const eraObj = item.era ? eraById.get(item.era) : null;

  document.getElementById('readerCrumb').textContent =
    entry.kind === 'story' ? `故事 · ${item.category || '专题故事'}` : tMeta.fullLabel;
  document.getElementById('readerChars').textContent = item.isDraft ? '待补充' : formatChars(item.charCount);

  const timeParts = [item.year, eraObj ? `${eraObj.title}（${eraObj.years}）` : ''].filter(Boolean);
  document.getElementById('readerYears').textContent =
    timeParts.join(' · ') || (item.updated ? `更新于 ${item.updated}` : '');
  document.getElementById('readerTitle').textContent = item.title;
  document.getElementById('readerLocation').textContent =
    [item.location, entry.kind === 'story' ? item.tagline : ''].filter(Boolean).join(' · ');

  // 切面胶囊（可点击直接回「关于我」并联浏览）
  const facetsEl = document.getElementById('readerFacets');
  if (item.facets && item.facets.length > 0) {
    facetsEl.classList.remove('hidden');
    facetsEl.innerHTML = item.facets
      .map((f) => `<button type="button" class="reader-facet-chip" data-jump-facet="${escapeHtml(f)}"># ${escapeHtml(f)}</button>`)
      .join('');
    facetsEl.querySelectorAll('[data-jump-facet]').forEach((btn) => {
      btn.addEventListener('click', () => jumpToFacet(btn.dataset.jumpFacet));
    });
  } else {
    facetsEl.classList.add('hidden');
    facetsEl.innerHTML = '';
  }

  // 同时代大历史背景
  const eraBox = document.getElementById('readerEraBox');
  const eraList = document.getElementById('readerEraList');
  if (eraObj && eraObj.historyEvents && eraObj.historyEvents.length > 0) {
    eraBox.classList.remove('hidden');
    eraList.innerHTML = eraObj.historyEvents.map((ev) => `<li>${escapeHtml(ev)}</li>`).join('');
  } else {
    eraBox.classList.add('hidden');
  }

  // 章节目录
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

  // 正文渲染
  const contentEl = document.getElementById('readerContent');
  const draftNotice = item.isDraft
    ? '<p class="reader-draft-note">该卡片骨架已就绪，正文待你在 Obsidian 中补充。</p>'
    : '';

  if (item.blocks && item.blocks.length > 0) {
    contentEl.innerHTML = draftNotice + renderReaderBlocks(item.blocks, item.id);
  } else {
    contentEl.innerHTML =
      draftNotice +
      (item.paragraphs || []).map((p) => `<p>${renderRichParagraph(p, item.id)}</p>`).join('');
  }

  contentEl.querySelectorAll('.person-link').forEach((btn) => {
    btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
  });
  contentEl.querySelectorAll('[data-open-id]').forEach((btn) => {
    btn.addEventListener('click', () => openReaderById(btn.dataset.openId));
  });

  // 文末三重双向关联汇总
  const plainText = stripWikilinks((item.paragraphs || []).join('\n'));
  const explicitRefs = item._explicitRefs || [];
  const backlinks = (item._backlinks || []).filter((b) => !explicitRefs.some((e) => e.id === b.id));
  const mentionedPeople = (DATA.people || [])
    .map((p, idx) => ({ p, idx }))
    .filter(({ idx }) =>
      Array.from(personAliasMap.entries()).some(([alias, pIdx]) => pIdx === idx && plainText.includes(alias)) ||
      (item.wikiLinks || []).some((wl) => {
        const resolved = exactTargetMap.get(wl.target);
        return resolved && resolved.kind === 'person' && resolved.index === idx;
      })
    );
  const matchedProjects = getMatchedProjects(item);

  const mentionsBox = document.getElementById('readerMentions');
  const mentionsList = document.getElementById('readerMentionsList');
  if (explicitRefs.length || backlinks.length || mentionedPeople.length || matchedProjects.length) {
    mentionsBox.classList.remove('hidden');
    const outHtml = explicitRefs
      .map(
        (r) =>
          `<button type="button" class="ref-btn wiki-ref" data-open-id="${escapeHtml(r.id)}">关联 · ${escapeHtml(typeInfo(r.type).label)} · ${escapeHtml(r.title)}</button>`
      )
      .join('');
    const backHtml = backlinks
      .map(
        (b) =>
          `<button type="button" class="ref-btn" data-open-id="${escapeHtml(b.id)}">反链 · ${escapeHtml(typeInfo(b.type).label)} · ${escapeHtml(b.title)}</button>`
      )
      .join('');
    const peopleHtml = mentionedPeople
      .map(
        ({ p, idx }) =>
          `<button type="button" class="ref-btn person-ref" data-person-idx="${idx}">人物 · ${escapeHtml(p.name)}</button>`
      )
      .join('');
    const projectsHtml = renderProjectRefLinks(matchedProjects);

    mentionsList.innerHTML = outHtml + backHtml + peopleHtml + projectsHtml;
    mentionsList.querySelectorAll('[data-person-idx]').forEach((btn) => {
      btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
    });
    mentionsList.querySelectorAll('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', () => openReaderById(btn.dataset.openId));
    });
  } else {
    mentionsBox.classList.add('hidden');
  }

  prevArticleBtn.disabled = currentReaderIndex <= 0;
  nextArticleBtn.disabled = currentReaderIndex < 0 || currentReaderIndex >= currentReaderList.length - 1;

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

  const scanItems = (items) => {
    items.forEach((item) => {
      const tMeta = typeInfo(item.type);
      const plainParas = (item.paragraphs || []).map(stripWikilinks);
      const hitParas = plainParas.filter((p) => p.toLowerCase().includes(lowerQ));
      const metaHay = [
        item.title,
        item.summary || item.tagline || '',
        item.year || '',
        item.location || '',
        ...(item.facets || []),
        ...(item.aliases || []),
      ]
        .join(' ')
        .toLowerCase();
      if (metaHay.includes(lowerQ) || hitParas.length > 0) {
        const snippetSource = hitParas[0] || item.summary || item.tagline || plainParas[0] || '';
        const pos = snippetSource.toLowerCase().indexOf(lowerQ);
        let snippet = snippetSource;
        if (pos > 40) snippet = '…' + snippetSource.slice(pos - 35);
        if (snippet.length > 150) snippet = snippet.slice(0, 150) + '…';
        matches.push({
          kind: item.type === 'story' ? 'story' : 'card',
          id: item.id,
          label: tMeta.fullLabel,
          title: item.title,
          snippet,
          count: hitParas.length || 1,
        });
      }
    });
  };

  scanItems(DATA.cards || []);
  scanItems(DATA.stories || []);

  (DATA.people || []).forEach((p, idx) => {
    const plainNote = stripWikilinks(p.note);
    const hay = `${p.name} ${p.role} ${plainNote} ${(p.aliases || []).join(' ')}`.toLowerCase();
    if (hay.includes(lowerQ)) {
      matches.push({
        kind: 'person',
        idx,
        id: p.id,
        label: '人物传',
        title: `${p.name}${p.role ? ` · ${p.role}` : ''}`,
        snippet: plainNote,
        count: 1,
      });
    }
  });

  switchView('search');
  document.getElementById('searchSummary').textContent = `关键词 “${q}” 共命中 ${matches.length} 项`;

  const resultsEl = document.getElementById('searchResults');
  if (!matches.length) {
    resultsEl.innerHTML = `<div class="search-item"><p>未找到包含 “${escapeHtml(q)}” 的内容。</p></div>`;
    return;
  }

  const regex = new RegExp(`(${escapeRegex(q)})`, 'gi');
  const highlight = (text) =>
    text
      .split(regex)
      .map((part, i) => (i % 2 === 0 ? escapeHtml(part) : `<mark>${escapeHtml(part)}</mark>`))
      .join('');

  const matchCardIds = matches.filter((m) => m.kind !== 'person').map((m) => m.id);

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
      if (m.kind === 'person') jumpToPerson(m.idx);
      else openReaderById(m.id, matchCardIds);
    });
  });
}

// ---------- Hash 路由（含旧书签平滑兼容） ----------
function applyRouteFromHash({ scroll = true } = {}) {
  const hash = location.hash;

  // 新版卡片/故事/人物直达路由
  const direct = hash.match(/^#(card|story|person)-([A-Za-z0-9_-]+)$/);
  if (direct) {
    const kind = direct[1];
    const id = direct[2];
    const fullId = entityById.has(id) ? id : `${kind}-${id}`;
    if (entityById.has(fullId)) {
      const target = entityById.get(fullId);
      if (target.kind === 'person') {
        jumpToPerson(target.index);
      } else {
        const view = target.kind === 'story' ? 'stories' : target.item.type === 'event' ? 'timeline' : 'me';
        switchView(view, { scroll });
        openReaderById(fullId);
      }
      return;
    }
  }

  const raw = hash.slice(1).toLowerCase();
  const aliasRoute = {
    overview: 'me',
    wiki: 'me',
    chronicle: 'timeline',
    topics: 'stories',
  };
  const target = aliasRoute[raw] || raw;

  if (VIEW_NAMES.has(target)) {
    closeReader();
    if (searchInput && target !== 'me') searchInput.value = '';
    switchView(target, { scroll });
  } else {
    closeReader();
    switchView('me', { scroll });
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
  renderMeFacetFilters();
  syncMeFilterButtons();
  renderMeCards();
  renderTimeline();
  renderPeople();
  renderStories();

  if (!appInitialized) {
    bindAppEvents();
    appInitialized = true;
  }

  applyRouteFromHash({ scroll: false });
}

// ---------- 交互事件绑定 ----------
function bindAppEvents() {
  searchInput?.addEventListener('input', (e) => runSearch(e.target.value));
  clearSearchBtn?.addEventListener('click', () => {
    searchInput.value = '';
    switchView('me');
    searchInput.focus();
  });

  document.getElementById('meTypeFilters')?.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeMeType = btn.dataset.type;
      syncMeFilterButtons();
      renderMeCards();
    });
  });

  document.getElementById('timelineTypeFilters')?.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTimelineFilter = btn.dataset.tfilter;
      document
        .querySelectorAll('#timelineTypeFilters .pill')
        .forEach((b) => b.classList.toggle('active', b === btn));
      renderTimeline();
    });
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
    if (e.key === 'Escape' && readerModal && !readerModal.classList.contains('hidden')) {
      closeReader();
    } else if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
      if (readerModal?.classList.contains('hidden')) {
        e.preventDefault();
        switchView('me', { scroll: false });
        searchInput?.focus();
      }
    }
  });

  prevArticleBtn?.addEventListener('click', () => {
    if (currentReaderIndex > 0) openReaderById(currentReaderList[currentReaderIndex - 1], currentReaderList);
  });
  nextArticleBtn?.addEventListener('click', () => {
    if (currentReaderIndex >= 0 && currentReaderIndex < currentReaderList.length - 1) {
      openReaderById(currentReaderList[currentReaderIndex + 1], currentReaderList);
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
    entityById.clear();
    exactTargetMap.clear();
    cardAliasMap.clear();
    storyAliasMap.clear();
    personAliasMap.clear();
    projectAliasMap.clear();
    eraById.clear();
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
      if (location.hash && location.hash !== '#me') {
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
    if (!location.hash && pending && /^#(?:me|overview|wiki|timeline|chronicle|people|stories|topics|(?:card|story|person)-[A-Za-z0-9_-]+)$/.test(pending)) {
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
