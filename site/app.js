import { loadArchive } from '/private/envelope.js?v=4';
import { clearSession, readSession } from '/private/session.js?v=1';
import { accessPath } from '/private/routes.js?v=12';
import { verifyContentKey } from '/private/vault.js?v=4';
import { readLocalVault, readPublishedVault } from '/private/vault-store.js?v=1';

const archiveBase = new URL('../', import.meta.url);
const returnKey = 'lifewiki:return';
const LIST_VIEWS = new Set(['me', 'timeline', 'people']);

const DEFAULT_CATEGORIES = [
  { id: 'traits', name: '性格与特质', desc: '自我底色、处世习惯与跨界角色定位。', color: '#0f766e' },
  { id: 'philosophy', name: '观点与哲学', desc: '历史觉醒、心学信仰、制度构想与工程方法论。', color: '#0d9488' },
  { id: 'interests', name: '兴趣爱好', desc: '地图铁路、航天星舰、J-Pop、体育与养猫日常。', color: '#059669' },
  { id: 'relationships', name: '人际关系', desc: '家族渊源、挚友同频、婚姻育儿与止损边界。', color: '#475569' },
  { id: 'spaces', name: '生活空间', desc: '上海老弄堂、校园与职场版图，以及南洋榜鹅。', color: '#0284c7' },
  { id: 'events', name: '人生事件', desc: '嵌入时代坐标的人生转折、职场攻坚与完整纪实。', color: '#334155' },
];
const DEFAULT_CATEGORY_MAP = new Map(DEFAULT_CATEGORIES.map((c) => [c.id, c]));

const PEOPLE_RELATION_ORDER = [
  '家人',
  '亲属',
  '远亲',
  '挚友',
  '朋友',
  '同事',
  '老师',
  '师长',
  '故人',
  '小黑屋',
];

let standaloneLock = null;
let DATA = null;
let appInitialized = false;
let activeView = 'me';
let lastListView = 'me';
let lastListHash = '#me';
let activeCloudCategory = 'all';
let activeCloudMode = 'cloud'; // 'cloud' | 'catalog'
let activeRelationFilter = '全部';

let currentEntryList = [];
let currentEntryIndex = -1;

// 全库三重互链索引（解密后内存构建，锁定时清空）
let entityById = new Map();       // id -> { kind: 'entry'|'person', item, index }
let exactTargetMap = new Map();   // exact title/cloudLabel/alias/id -> target
let entryAliasMap = new Map();    // alias -> target ({ kind: 'entry', item, index })
let personAliasMap = new Map();   // alias -> personIndex
let projectAliasMap = new Map();  // alias -> projectIndex
let eraById = new Map();          // eraId -> eraObj
let categoryById = new Map();     // categoryId -> categoryObj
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
const entryBackBtn = document.getElementById('entryBackBtn');
const entryCatLink = document.getElementById('entryCatLink');
const prevEntryBtn = document.getElementById('prevEntryBtn');
const nextEntryBtn = document.getElementById('nextEntryBtn');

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

function catInfo(catId) {
  return (
    categoryById.get(catId) ||
    DEFAULT_CATEGORY_MAP.get(catId) ||
    (DATA?.meta?.categories || DEFAULT_CATEGORIES)[0] ||
    DEFAULT_CATEGORIES[DEFAULT_CATEGORIES.length - 1]
  );
}

// ---------- 规范化归档数据（支持 Schema v3 并兜底兼容 v2） ----------
function normalizeArchiveData(raw) {
  if (!raw || raw._normalized) return raw;

  if (raw.schemaVersion === 3 || Array.isArray(raw.entries)) {
    const meta = raw.meta || {};
    const rawMetaCats = Array.isArray(meta.categories) ? meta.categories.filter((c) => c && c.id) : [];
    const seenCatIds = new Set();
    const categories = [];
    if (rawMetaCats.length > 0) {
      for (const c of rawMetaCats) {
        if (seenCatIds.has(c.id)) continue;
        seenCatIds.add(c.id);
        const fallback = DEFAULT_CATEGORY_MAP.get(c.id) || { id: c.id, name: c.id, desc: '', color: '#334155' };
        categories.push({ ...fallback, ...c });
      }
    } else {
      categories.push(...DEFAULT_CATEGORIES.map((d) => ({ ...d })));
    }
    const catNameMap = new Map(categories.map((c) => [c.id, c.name]));
    const fallbackCat = catNameMap.has('events') ? 'events' : (categories[0]?.id || 'events');

    const entries = (Array.isArray(raw.entries) ? raw.entries : []).map((e, idx) => {
      const cat = catNameMap.has(e.category) ? e.category : fallbackCat;
      return {
        ...e,
        id: e.id || `${cat}-${String(idx).padStart(3, '0')}`,
        category: cat,
        categoryName: catNameMap.get(cat) || e.categoryName || cat,
        cloudLabel: e.cloudLabel || e.title,
        weight: Math.max(1, Math.min(3, Number(e.weight) || 2)),
        tags: Array.isArray(e.tags) ? e.tags : [],
        aliases: Array.isArray(e.aliases) ? e.aliases : [],
        related: Array.isArray(e.related) ? e.related : [],
        paragraphs: Array.isArray(e.paragraphs) ? e.paragraphs : [],
        wikiLinks: Array.isArray(e.wikiLinks) ? e.wikiLinks : [],
        charCount: Number(e.charCount) || 0,
      };
    });

    const people = (Array.isArray(raw.people) ? raw.people : []).map((p, i) => ({
      ...p,
      id: p.id || `person-${String(i).padStart(3, '0')}`,
      charCount: Number(p.charCount) || stripWikilinks(p.note || '').length,
    }));

    const categoryCounts = {};
    for (const c of categories) {
      categoryCounts[c.id] = entries.filter((e) => e.category === c.id).length;
    }
    const totalChars =
      entries.reduce((s, e) => s + (e.charCount || 0), 0) +
      people.reduce((s, p) => s + (p.charCount || 0), 0);

    raw.entries = entries;
    raw.people = people;
    raw.meta = {
      ...meta,
      categories,
      categoryCounts,
      entryCount: entries.length,
      peopleCount: people.length,
      totalChars,
      eras: Array.isArray(meta.eras) ? meta.eras : [],
      projectLinks: Array.isArray(meta.projectLinks) ? meta.projectLinks : [],
    };
    raw._normalized = true;
    return raw;
  }

  // 平滑兼容 v2 数据（仅作 CI 过渡期兜底）
  const v2Map = { event: 'events', thought: 'philosophy', interest: 'interests', story: 'events' };
  const rawList = [...(raw.cards || []), ...(raw.stories || [])];
  const entries = rawList.map((item, idx) => {
    const cat = v2Map[item.type] || 'events';
    return {
      id: item.id || `${cat}-${String(idx).padStart(3, '0')}`,
      category: cat,
      title: item.title,
      cloudLabel: item.title,
      weight: item.type === 'story' ? 3 : 2,
      year: item.year || '',
      era: cat === 'events' ? (item.era || '') : '',
      location: item.location || '',
      tags: item.facets || [],
      aliases: item.aliases || [],
      related: item.related || [],
      summary: item.summary || item.tagline || '',
      isLongform: item.type === 'story' || (item.charCount || 0) >= 3000,
      isDraft: Boolean(item.isDraft),
      toc: item.toc,
      blocks: item.blocks,
      paragraphs: item.paragraphs || [],
      charCount: item.charCount || 0,
      wikiLinks: item.wikiLinks || [],
    };
  });

  return normalizeArchiveData({
    schemaVersion: 3,
    meta: {
      ...(raw.meta || {}),
      categories: DEFAULT_CATEGORIES,
    },
    entries,
    people: raw.people || [],
  });
}

// ---------- 构建全库三重互链索引 ----------
function buildCrossLinkIndex() {
  entityById = new Map();
  exactTargetMap = new Map();
  entryAliasMap = new Map();
  personAliasMap = new Map();
  projectAliasMap = new Map();
  eraById = new Map();
  categoryById = new Map();

  (DATA.meta.categories || DEFAULT_CATEGORIES).forEach((cat) => {
    if (cat?.id) categoryById.set(cat.id, cat);
  });
  (DATA.meta.eras || []).forEach((era) => {
    if (era?.id) eraById.set(era.id, era);
  });

  // 1. 人物注册（优先匹配文内人名）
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

  // 2. 六大类词条注册
  (DATA.entries || []).forEach((e, idx) => {
    const ref = { kind: 'entry', item: e, index: idx };
    entityById.set(e.id, ref);
    const tokens = new Set([e.id, e.title, e.cloudLabel, `《${e.title}》`, ...(e.aliases || [])]);
    tokens.forEach((t) => {
      if (!t) return;
      if (!exactTargetMap.has(t)) exactTargetMap.set(t, ref);
      if (t.length >= 2 && t !== e.id && !personAliasMap.has(t)) {
        entryAliasMap.set(t, ref);
      }
    });
  });

  // 3. 关联外部项目与专栏
  (DATA.meta.projectLinks || []).forEach((proj, idx) => {
    const ref = { kind: 'project', item: proj, index: idx };
    const aliases = new Set([proj.name, ...(proj.aliases || [])]);
    aliases.forEach((a) => {
      if (!a) return;
      if (!exactTargetMap.has(a)) exactTargetMap.set(a, ref);
      if (a.length >= 2 && !personAliasMap.has(a) && !entryAliasMap.has(a)) {
        projectAliasMap.set(a, idx);
      }
    });
  });

  // 4. 最长优先自动互链正则
  const tokens = [
    ...Array.from(personAliasMap.keys()),
    ...Array.from(entryAliasMap.keys()),
    ...Array.from(projectAliasMap.keys()),
  ]
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length);

  linkRegex = tokens.length ? new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'g') : null;

  // 5. 构建双向引用图与人物自动反链
  const docs = (DATA.entries || []).map((e, idx) => ({
    id: e.id,
    idx,
    title: e.title,
    category: e.category,
    categoryName: e.categoryName,
    item: e,
    plainText: stripWikilinks((e.paragraphs || []).join('\n')),
    rawLinks: [...(e.wikiLinks || []).map((w) => w.target), ...(e.related || [])],
  }));

  docs.forEach((d) => {
    d.item._explicitRefs = [];
    d.item._backlinks = [];
  });

  const backlinkMap = new Map();
  const addBacklink = (targetId, sourceDoc) => {
    if (!targetId || targetId === sourceDoc.id) return;
    if (!backlinkMap.has(targetId)) backlinkMap.set(targetId, new Map());
    backlinkMap.get(targetId).set(sourceDoc.id, {
      id: sourceDoc.id,
      idx: sourceDoc.idx,
      title: sourceDoc.title,
      category: sourceDoc.category,
      categoryName: sourceDoc.categoryName,
    });
  };

  for (const doc of docs) {
    const seenOut = new Set();
    for (const rawTarget of doc.rawLinks) {
      const target = exactTargetMap.get(rawTarget);
      if (!target || target.kind !== 'entry') continue;
      if (target.item.id === doc.id || seenOut.has(target.item.id)) continue;
      seenOut.add(target.item.id);
      doc.item._explicitRefs.push({
        id: target.item.id,
        idx: target.index,
        title: target.item.title,
        category: target.item.category,
        categoryName: target.item.categoryName,
      });
      addBacklink(target.item.id, doc);
    }

    for (const [alias, target] of entryAliasMap.entries()) {
      if (target.item.id === doc.id) continue;
      if (doc.plainText.includes(alias)) {
        addBacklink(target.item.id, doc);
      }
    }
  }

  docs.forEach((doc) => {
    const incoming = backlinkMap.get(doc.id);
    doc.item._backlinks = incoming ? Array.from(incoming.values()) : [];
  });

  const personAliasesByIdx = new Map();
  for (const [alias, pIdx] of personAliasMap.entries()) {
    if (!personAliasesByIdx.has(pIdx)) personAliasesByIdx.set(pIdx, []);
    personAliasesByIdx.get(pIdx).push(alias);
  }

  (DATA.people || []).forEach((p, pIdx) => {
    const myAliases = personAliasesByIdx.get(pIdx) || [p.name];
    const matchedRefs = [];
    const seen = new Set();
    for (const doc of docs) {
      const hitExplicit = doc.rawLinks.some((t) => {
        const resolved = exactTargetMap.get(t);
        return resolved && resolved.kind === 'person' && resolved.index === pIdx;
      });
      const hitText = myAliases.some((al) => doc.plainText.includes(al));
      if ((hitExplicit || hitText) && !seen.has(doc.id)) {
        seen.add(doc.id);
        matchedRefs.push({
          id: doc.id,
          idx: doc.idx,
          title: doc.title,
          category: doc.category,
          categoryName: doc.categoryName,
        });
      }
    }
    p._autoRefs = matchedRefs;
  });
}

function getMatchedProjects(item) {
  const projects = DATA.meta.projectLinks || [];
  if (!projects.length || !item) return [];
  const text = `${stripWikilinks((item.paragraphs || []).join('\n'))}\n${item.summary || ''}`;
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
    return `<button type="button" class="inline-link person-link" data-person-idx="${target.index}" title="查看人物：${escapeHtml(target.item.name)}">${safeLabel}</button>`;
  }
  return `<button type="button" class="inline-link wiki-link" data-open-id="${escapeHtml(target.item.id)}" title="${escapeHtml(target.item.categoryName)} · ${escapeHtml(target.item.title)}">${safeLabel}</button>`;
}

function linkifyPlainSegment(escapedSegment, selfId) {
  if (!linkRegex || !escapedSegment) return escapedSegment;
  return escapedSegment.replace(linkRegex, (match) => {
    if (personAliasMap.has(match)) {
      const pIdx = personAliasMap.get(match);
      const person = DATA.people[pIdx];
      if (!person || person.id === selfId) return match;
      return `<button type="button" class="inline-link person-link" data-person-idx="${pIdx}" title="查看人物：${escapeHtml(person.name)}">${match}</button>`;
    }
    if (entryAliasMap.has(match)) {
      const target = entryAliasMap.get(match);
      if (!target || target.item.id === selfId) return match;
      return `<button type="button" class="inline-link wiki-link" data-open-id="${escapeHtml(target.item.id)}" title="${escapeHtml(target.item.categoryName)} · ${escapeHtml(target.item.title)}">${match}</button>`;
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
  if (!rawChunk) return '';
  const escaped = escapeHtml(rawChunk);
  const parts = escaped.split(/(`[^`\n]+?`|\*[^*\n]+?\*)/g);
  return parts
    .map((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        return `<code>${part.slice(1, -1)}</code>`;
      }
      if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
        return `<em>${linkifyPlainSegment(part.slice(1, -1), selfId)}</em>`;
      }
      return linkifyPlainSegment(part, selfId);
    })
    .join('');
}

function renderInlineTokens(chunk, selfId) {
  if (!chunk) return '';
  const tokens = chunk.split(/(\[\[[^\]|]+(?:\|[^\]]+)?\]\])/g);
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

function renderRichParagraph(text, selfId) {
  const str = String(text ?? '');
  const boldParts = str.split(/(\*\*[^*\n]+?\*\*)/g);
  return boldParts
    .map((part) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return `<strong>${renderInlineTokens(part.slice(2, -2), selfId)}</strong>`;
      }
      return renderInlineTokens(part, selfId);
    })
    .join('');
}

// ---------- 初始化头部统计 ----------
function initMeta() {
  const titleEl = document.getElementById('overview-title');
  const subtitleEl = document.getElementById('heroSubtitle');
  const statsEl = document.getElementById('heroStats');
  const epigraphWrap = document.getElementById('heroEpigraphWrap');
  const epigraphEl = document.getElementById('heroEpigraph');
  const sourceEl = document.getElementById('heroSource');

  if (titleEl && DATA.meta.title) titleEl.textContent = DATA.meta.title;
  if (subtitleEl) subtitleEl.textContent = DATA.meta.subtitle || '';
  if (epigraphEl) epigraphEl.textContent = DATA.meta.epigraph ? `“${DATA.meta.epigraph}”` : '';
  if (sourceEl) sourceEl.textContent = DATA.meta.epigraphSource ? `—— ${DATA.meta.epigraphSource}` : '';
  if (epigraphWrap) epigraphWrap.classList.toggle('hidden', !DATA.meta.epigraph);

  if (statsEl) {
    statsEl.textContent =
      `${DATA.meta.entryCount} 篇词条 · ${DATA.meta.peopleCount} 位人物 · ${formatChars(DATA.meta.totalChars)}`;
  }

  const eventsName = catInfo('events')?.name || '人生阶段';
  const timelineTitleEl = document.getElementById('timelineTitle');
  const timelineLegendEl = document.getElementById('timelinePersonalLegend');
  if (timelineTitleEl) timelineTitleEl.textContent = `时间轴 · 时代背景与${eventsName}`;
  if (timelineLegendEl) timelineLegendEl.textContent = eventsName;
}

// ---------- 视图切换与路由 ----------
function switchView(viewName, { scroll = true } = {}) {
  activeView = viewName;
  document.querySelectorAll('.view-section').forEach((el) => el.classList.add('hidden'));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.remove('hidden');

  if (LIST_VIEWS.has(viewName)) {
    lastListView = viewName;
    lastListHash = `#${viewName}`;
  }

  const navTarget = viewName === 'entry'
    ? (lastListView === 'timeline' ? 'timeline' : 'me')
    : viewName === 'search'
      ? 'me'
      : viewName;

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

function navigateToEntry(id, contextIds = null) {
  const ref = entityById.get(id);
  if (!ref) return;
  if (ref.kind === 'person') {
    jumpToPerson(ref.index);
    return;
  }
  if (Array.isArray(contextIds) && contextIds.includes(id)) {
    currentEntryList = contextIds.slice();
  } else {
    currentEntryList = (DATA.entries || [])
      .filter((e) => e.category === ref.item.category)
      .map((e) => e.id);
  }
  const targetHash = `#entry/${encodeURIComponent(id)}`;
  if (location.hash === targetHash) {
    renderEntryPage(id);
    switchView('entry', { scroll: true });
  } else {
    location.hash = targetHash;
  }
}

function jumpToPerson(personIdx) {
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

function jumpToEra(eraId) {
  if (!eraId) return;
  switchView('timeline', { scroll: false });
  if (location.hash !== '#timeline') {
    history.replaceState(history.state, '', '#timeline');
  }
  const el = document.getElementById(eraId);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    el.classList.remove('highlight-flash');
    void el.offsetWidth;
    el.classList.add('highlight-flash');
    setTimeout(() => el.classList.remove('highlight-flash'), 2000);
  }
}

function jumpToCategoryInCloud(catId) {
  activeCloudCategory = catId || 'all';
  syncCloudControls();
  applyCloudHighlight();
  renderCatalog();
  if (location.hash !== '#me') {
    location.hash = '#me';
  } else {
    switchView('me', { scroll: true });
  }
}

// ---------- 板块 1：关于我（多元词条云 + 目录双模） ----------
function seededRandom(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function buildInterleavedCloudEntries(entries) {
  const categories = DATA.meta.categories || DEFAULT_CATEGORIES;
  const buckets = new Map();
  const rand = seededRandom(20261207 + entries.length);

  for (const c of categories) buckets.set(c.id, []);
  for (const e of entries) {
    if (!buckets.has(e.category)) buckets.set(e.category, []);
    buckets.get(e.category).push(e);
  }

  for (const arr of buckets.values()) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
  }

  const ordered = [];
  const catOrder = categories.map((c) => c.id);
  let remaining = true;
  let offset = 0;
  while (remaining) {
    remaining = false;
    const rotated = catOrder.slice(offset % catOrder.length).concat(catOrder.slice(0, offset % catOrder.length));
    for (const cid of rotated) {
      const bucket = buckets.get(cid);
      if (bucket && bucket.length) {
        ordered.push(bucket.shift());
        remaining = true;
      }
    }
    offset += 2;
  }
  return ordered;
}

function renderCloudCategoryFilters() {
  const container = document.getElementById('cloudCatFilters');
  if (!container) return;

  const categories = DATA.meta.categories || DEFAULT_CATEGORIES;
  const counts = DATA.meta.categoryCounts || {};
  if (activeCloudCategory !== 'all' && !categoryById.has(activeCloudCategory)) {
    activeCloudCategory = 'all';
  }

  const pills = [
    `<button type="button" class="pill ${activeCloudCategory === 'all' ? 'active' : ''}" data-cat="all">全貌 <span class="pill-count">${DATA.entries.length}</span></button>`,
    ...categories.map(
      (cat) =>
        `<button type="button" class="pill cat-${escapeHtml(cat.id)} ${activeCloudCategory === cat.id ? 'active' : ''}" data-cat="${escapeHtml(cat.id)}"><i class="cat-dot" aria-hidden="true"></i>${escapeHtml(cat.name)} <span class="pill-count">${counts[cat.id] || 0}</span></button>`
    ),
  ];

  container.innerHTML = pills.join('');
  container.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCloudCategory = btn.dataset.cat;
      syncCloudControls();
      applyCloudHighlight();
      renderCatalog();
    });
  });
}

function syncCloudControls() {
  document.querySelectorAll('#cloudCatFilters .pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.cat === activeCloudCategory);
  });
  document.querySelectorAll('#cloudModeToggle .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === activeCloudMode);
  });
  document.getElementById('lifeCloudWrap')?.classList.toggle('hidden', activeCloudMode !== 'cloud');
  document.getElementById('lifeCatalog')?.classList.toggle('hidden', activeCloudMode !== 'catalog');
}

function applyCloudHighlight() {
  const cloud = document.getElementById('lifeCloud');
  if (!cloud) return;
  cloud.querySelectorAll('.cloud-item').forEach((btn) => {
    const match = activeCloudCategory === 'all' || btn.dataset.cat === activeCloudCategory;
    btn.classList.toggle('is-dimmed', !match);
    btn.classList.toggle('is-highlighted', activeCloudCategory !== 'all' && match);
  });
}

function setCloudPreview(entry) {
  const bar = document.getElementById('cloudPreviewBar');
  if (!bar) return;
  if (!entry) {
    bar.innerHTML =
      '<span class="cloud-preview-hint">悬停或点击任意词条进入整页维基漫游；人物传记请见顶部「人物」栏。</span>';
    return;
  }
  const cat = catInfo(entry.category);
  bar.innerHTML = `
    <span class="preview-cat-chip cat-${escapeHtml(cat.id)}"><i class="cat-dot" aria-hidden="true"></i>${escapeHtml(cat.name)}</span>
    ${entry.year ? `<span class="preview-year">${escapeHtml(entry.year)}</span>` : ''}
    <strong class="preview-title">${escapeHtml(entry.title)}</strong>
    <span class="preview-summary">${escapeHtml(entry.summary || '')}</span>
  `;
}

function renderCloud() {
  const cloud = document.getElementById('lifeCloud');
  if (!cloud) return;

  const entries = buildInterleavedCloudEntries(DATA.entries || []);
  const contextIds = entries.map((e) => e.id);

  cloud.innerHTML = entries
    .map((e) => {
      const cat = catInfo(e.category);
      return `<button type="button" class="cloud-item weight-${e.weight} cat-${escapeHtml(cat.id)}" data-id="${escapeHtml(e.id)}" data-cat="${escapeHtml(e.category)}">${escapeHtml(e.cloudLabel || e.title)}</button>`;
    })
    .join('');

  cloud.querySelectorAll('.cloud-item').forEach((btn) => {
    const id = btn.dataset.id;
    const ref = entityById.get(id);
    const entry = ref?.item;
    btn.addEventListener('mouseenter', () => setCloudPreview(entry));
    btn.addEventListener('focus', () => setCloudPreview(entry));
    btn.addEventListener('click', () => navigateToEntry(id, contextIds));
  });

  cloud.addEventListener('mouseleave', () => setCloudPreview(null));
  applyCloudHighlight();
}

function renderCatalog() {
  const catalog = document.getElementById('lifeCatalog');
  if (!catalog) return;

  const categories = (DATA.meta.categories || DEFAULT_CATEGORIES).filter(
    (cat) => activeCloudCategory === 'all' || cat.id === activeCloudCategory
  );

  const sections = [];
  const contextIds = [];
  for (const cat of categories) {
    const list = (DATA.entries || []).filter((e) => e.category === cat.id);
    if (!list.length) continue;
    list.forEach((e) => contextIds.push(e.id));
    sections.push(`
      <section class="facet-group">
        <div class="facet-group-head">
          <div class="facet-group-title-wrap">
            <h2 class="facet-group-title cat-${escapeHtml(cat.id)}"><i class="cat-dot cat-dot-lg" aria-hidden="true"></i>${escapeHtml(cat.name)} · ${list.length}</h2>
            <p class="facet-group-desc">${escapeHtml(cat.desc || '')}</p>
          </div>
        </div>
        <div class="cards-grid">
          ${list
            .map(
              (e) => `
              <div class="wiki-card life-card" data-open-id="${escapeHtml(e.id)}" role="button" tabindex="0">
                <div class="card-body">
                  <div class="wiki-card-head">
                    <span class="card-tag cat-badge cat-${escapeHtml(cat.id)}">${escapeHtml(cat.name)}</span>
                    <div class="card-head-right">
                      ${e.year ? `<span class="card-year-chip">${escapeHtml(e.year)}</span>` : ''}
                      ${e.isLongform ? `<span class="wiki-draft-badge">长篇${e.toc?.length ? ` · ${e.toc.length}章` : ''}</span>` : ''}
                    </div>
                  </div>
                  <h3>${escapeHtml(e.title)}</h3>
                  <p class="wiki-summary">${escapeHtml(e.summary || '')}</p>
                </div>
                <div class="card-footer">
                  <span>${formatChars(e.charCount)}</span>
                  <span class="read-more-link">进入词条 →</span>
                </div>
              </div>
            `
            )
            .join('')}
        </div>
      </section>
    `);
  }

  catalog.innerHTML = sections.join('');
  bindEntryOpenHandlers(catalog, contextIds);
}

// ---------- 板块 2：时间轴（仅人生事件 + 15 时代大历史） ----------
function renderTimeline() {
  const ruler = document.getElementById('yearRuler');
  const container = document.getElementById('dualTimeline');
  if (!ruler || !container) return;

  const eras = DATA.meta.eras || [];
  const events = (DATA.entries || []).filter((e) => e.category === 'events');

  const rows = eras.map((era) => {
    const items = events.filter((e) => e.era === era.id);
    return { era, items };
  });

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
            .map(
              (it) => `
              <div class="timeline-mini-card" data-open-id="${escapeHtml(it.id)}" role="button" tabindex="0">
                <div class="card-top-meta">
                  <div class="timeline-mini-badges">
                    ${it.year ? `<span class="card-year-chip">${escapeHtml(it.year)}</span>` : ''}
                    ${it.location ? `<span class="mini-loc">${escapeHtml(it.location)}</span>` : ''}
                    ${it.isLongform ? `<span class="wiki-draft-badge">长篇${it.toc?.length ? ` · ${it.toc.length}章` : ''}</span>` : ''}
                  </div>
                  <span>${formatChars(it.charCount)}</span>
                </div>
                <h3>${escapeHtml(it.title)}</h3>
                <p>${escapeHtml(it.summary || '')}</p>
              </div>
            `
            )
            .join('')
        : '<div class="timeline-empty-note">该时代暂无记录。</div>';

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

  bindEntryOpenHandlers(container, timelineContextIds);
}

// ---------- 板块 3：人物 ----------
function renderPeopleFilters() {
  const container = document.getElementById('peopleFilters');
  if (!container) return;

  const people = DATA.people || [];
  const counts = new Map();
  for (const p of people) {
    const rel = String(p.relation || '故人').trim() || '故人';
    counts.set(rel, (counts.get(rel) || 0) + 1);
  }

  const orderedRelations = [];
  const seen = new Set();
  for (const rel of PEOPLE_RELATION_ORDER) {
    if (counts.has(rel)) {
      orderedRelations.push(rel);
      seen.add(rel);
    }
  }
  for (const rel of counts.keys()) {
    if (!seen.has(rel)) {
      orderedRelations.push(rel);
      seen.add(rel);
    }
  }

  if (activeRelationFilter !== '全部' && !counts.has(activeRelationFilter)) {
    activeRelationFilter = '全部';
  }

  const pills = [
    `<button type="button" class="pill ${activeRelationFilter === '全部' ? 'active' : ''}" data-rel="全部">全部 <span class="pill-count">${people.length}</span></button>`,
    ...orderedRelations.map(
      (rel) =>
        `<button type="button" class="pill ${activeRelationFilter === rel ? 'active' : ''}" data-rel="${escapeHtml(rel)}">${escapeHtml(rel)} <span class="pill-count">${counts.get(rel)}</span></button>`
    ),
  ];

  container.innerHTML = pills.join('');
  container.querySelectorAll('.pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeRelationFilter = btn.dataset.rel || '全部';
      container.querySelectorAll('.pill').forEach((b) => b.classList.toggle('active', b === btn));
      renderPeople();
    });
  });
}

function renderPeople() {
  const grid = document.getElementById('peopleGrid');
  if (!grid) return;
  const list = (DATA.people || [])
    .map((p, origIdx) => ({ ...p, _origIdx: origIdx }))
    .filter((p) => {
      if (activeRelationFilter === '全部') return true;
      const rel = String(p.relation || '故人').trim() || '故人';
      return rel === activeRelationFilter;
    });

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
                    .map(
                      (r) =>
                        `<button type="button" class="ref-btn" data-open-id="${escapeHtml(r.id)}">${escapeHtml(r.categoryName)} · ${escapeHtml(r.title)}</button>`
                    )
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
    btn.addEventListener('click', () => navigateToEntry(btn.dataset.openId));
  });
}

function bindEntryOpenHandlers(root, contextIds) {
  root.querySelectorAll('[data-open-id]').forEach((el) => {
    const open = () => navigateToEntry(el.dataset.openId, contextIds);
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

// ---------- 整页 Wiki 词条视图（无弹窗） ----------
function renderEntryBlocks(blocks, selfId) {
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

function renderEntryPage(id) {
  const ref = entityById.get(id);
  if (!ref || ref.kind !== 'entry') return false;

  const entry = ref.item;
  const cat = catInfo(entry.category);
  const eraObj = entry.category === 'events' && entry.era ? eraById.get(entry.era) : null;

  if (!currentEntryList.includes(id)) {
    currentEntryList = (DATA.entries || [])
      .filter((e) => e.category === entry.category)
      .map((e) => e.id);
  }
  currentEntryIndex = currentEntryList.indexOf(id);

  // 面包屑与头部
  entryCatLink.dataset.cat = entry.category;
  entryCatLink.className = `crumb-cat-btn cat-${escapeHtml(cat.id)}`;
  entryCatLink.innerHTML = `<i class="cat-dot" aria-hidden="true"></i>${escapeHtml(cat.name)}`;
  document.getElementById('entryChars').textContent = entry.isDraft ? '待补充' : formatChars(entry.charCount);

  const kickerParts = [
    `<span class="card-tag cat-badge cat-${escapeHtml(cat.id)}">${escapeHtml(cat.name)}</span>`,
  ];
  if (entry.year) kickerParts.push(`<span class="card-year-chip">${escapeHtml(entry.year)}</span>`);
  if (entry.isLongform) {
    kickerParts.push(`<span class="wiki-draft-badge">长篇纪实${entry.toc?.length ? ` · ${entry.toc.length} 章` : ''}</span>`);
  }
  document.getElementById('entryKicker').innerHTML = kickerParts.join('');
  document.getElementById('entryTitle').textContent = entry.title;

  const leadEl = document.getElementById('entryLead');
  leadEl.textContent = entry.summary || '';
  leadEl.classList.toggle('hidden', !entry.summary);

  // 章节目录
  const tocBox = document.getElementById('entryToc');
  const tocList = document.getElementById('entryTocList');
  if (entry.toc && entry.toc.length > 0) {
    tocBox.classList.remove('hidden');
    tocList.innerHTML = entry.toc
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
    tocList.innerHTML = '';
  }

  // 正文渲染
  const contentEl = document.getElementById('entryContent');
  const draftNotice = entry.isDraft
    ? '<p class="reader-draft-note">该词条骨架已就绪，可在对话中补充素材由 AI 执笔完善。</p>'
    : '';

  if (entry.blocks && entry.blocks.length > 0) {
    contentEl.innerHTML = draftNotice + renderEntryBlocks(entry.blocks, entry.id);
  } else {
    contentEl.innerHTML =
      draftNotice +
      (entry.paragraphs || []).map((p) => `<p>${renderRichParagraph(p, entry.id)}</p>`).join('');
  }

  contentEl.querySelectorAll('.person-link').forEach((btn) => {
    btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
  });
  contentEl.querySelectorAll('[data-open-id]').forEach((btn) => {
    btn.addEventListener('click', () => navigateToEntry(btn.dataset.openId));
  });

  // 右侧百科 Infobox
  const infoboxEl = document.getElementById('entryInfobox');
  const metaRows = [
    `<div class="infobox-row"><dt>维度</dt><dd><button type="button" class="infobox-link" data-jump-cat="${escapeHtml(entry.category)}">${escapeHtml(cat.name)}</button></dd></div>`,
  ];
  if (entry.year) metaRows.push(`<div class="infobox-row"><dt>时间</dt><dd>${escapeHtml(entry.year)}</dd></div>`);
  if (eraObj) {
    metaRows.push(
      `<div class="infobox-row"><dt>时代</dt><dd><button type="button" class="infobox-link" data-jump-era="${escapeHtml(eraObj.id)}">${escapeHtml(eraObj.title)}（${escapeHtml(eraObj.years)}）</button></dd></div>`
    );
  }
  if (entry.location) metaRows.push(`<div class="infobox-row"><dt>地点</dt><dd>${escapeHtml(entry.location)}</dd></div>`);
  metaRows.push(`<div class="infobox-row"><dt>篇幅</dt><dd>${escapeHtml(formatChars(entry.charCount))}</dd></div>`);
  if (entry.updated) metaRows.push(`<div class="infobox-row"><dt>修订</dt><dd>${escapeHtml(entry.updated)}</dd></div>`);

  const tagsHtml = entry.tags && entry.tags.length
    ? `<div class="infobox-section">
         <div class="infobox-section-title">关键词</div>
         <div class="infobox-tags">${entry.tags.map((t) => `<span class="wiki-alias">${escapeHtml(t)}</span>`).join('')}</div>
       </div>`
    : '';

  const historyHtml = eraObj && eraObj.historyEvents && eraObj.historyEvents.length
    ? `<div class="infobox-section infobox-history">
         <div class="infobox-section-title">同时代大历史</div>
         <ul>${eraObj.historyEvents.map((ev) => `<li>${escapeHtml(ev)}</li>`).join('')}</ul>
       </div>`
    : '';

  const sameCatPeers = (DATA.entries || [])
    .filter((e) => e.category === entry.category && e.id !== entry.id)
    .slice(0, 6);
  const peersHtml = sameCatPeers.length
    ? `<div class="infobox-section">
         <div class="infobox-section-title">同维度词条</div>
         <div class="infobox-peer-list">
           ${sameCatPeers
             .map((p) => `<button type="button" class="infobox-peer-btn" data-open-id="${escapeHtml(p.id)}">${escapeHtml(p.title)}</button>`)
             .join('')}
         </div>
       </div>`
    : '';

  infoboxEl.innerHTML = `
    <div class="infobox-head cat-${escapeHtml(cat.id)}">
      <span class="infobox-head-badge">${escapeHtml(cat.name)}</span>
      <div class="infobox-head-title">${escapeHtml(entry.cloudLabel || entry.title)}</div>
    </div>
    <dl class="infobox-dl">${metaRows.join('')}</dl>
    ${tagsHtml}
    ${historyHtml}
    ${peersHtml}
  `;

  infoboxEl.querySelectorAll('[data-jump-cat]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToCategoryInCloud(btn.dataset.jumpCat));
  });
  infoboxEl.querySelectorAll('[data-jump-era]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToEra(btn.dataset.jumpEra));
  });
  infoboxEl.querySelectorAll('[data-open-id]').forEach((btn) => {
    btn.addEventListener('click', () => navigateToEntry(btn.dataset.openId));
  });

  // 文末双向关系区
  const plainText = stripWikilinks((entry.paragraphs || []).join('\n'));
  const explicitRefs = entry._explicitRefs || [];
  const backlinks = (entry._backlinks || []).filter((b) => !explicitRefs.some((e) => e.id === b.id));
  const mentionedPeople = (DATA.people || [])
    .map((p, idx) => ({ p, idx }))
    .filter(({ idx }) =>
      Array.from(personAliasMap.entries()).some(([alias, pIdx]) => pIdx === idx && plainText.includes(alias)) ||
      (entry.wikiLinks || []).some((wl) => {
        const resolved = exactTargetMap.get(wl.target);
        return resolved && resolved.kind === 'person' && resolved.index === idx;
      })
    );
  const matchedProjects = getMatchedProjects(entry);

  const relBox = document.getElementById('entryRelations');
  const relList = document.getElementById('entryRelationsList');
  if (explicitRefs.length || backlinks.length || mentionedPeople.length || matchedProjects.length) {
    relBox.classList.remove('hidden');
    const outHtml = explicitRefs
      .map(
        (r) =>
          `<button type="button" class="ref-btn wiki-ref" data-open-id="${escapeHtml(r.id)}">关联 · ${escapeHtml(r.categoryName)} · ${escapeHtml(r.title)}</button>`
      )
      .join('');
    const backHtml = backlinks
      .map(
        (b) =>
          `<button type="button" class="ref-btn" data-open-id="${escapeHtml(b.id)}">反链 · ${escapeHtml(b.categoryName)} · ${escapeHtml(b.title)}</button>`
      )
      .join('');
    const peopleHtml = mentionedPeople
      .map(
        ({ p, idx }) =>
          `<button type="button" class="ref-btn person-ref" data-person-idx="${idx}">人物 · ${escapeHtml(p.name)}</button>`
      )
      .join('');
    const projectsHtml = renderProjectRefLinks(matchedProjects);

    relList.innerHTML = outHtml + backHtml + peopleHtml + projectsHtml;
    relList.querySelectorAll('[data-person-idx]').forEach((btn) => {
      btn.addEventListener('click', () => jumpToPerson(Number(btn.dataset.personIdx)));
    });
    relList.querySelectorAll('[data-open-id]').forEach((btn) => {
      btn.addEventListener('click', () => navigateToEntry(btn.dataset.openId));
    });
  } else {
    relBox.classList.add('hidden');
    relList.innerHTML = '';
  }

  prevEntryBtn.disabled = currentEntryIndex <= 0;
  nextEntryBtn.disabled = currentEntryIndex < 0 || currentEntryIndex >= currentEntryList.length - 1;
  return true;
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

  (DATA.entries || []).forEach((item) => {
    const plainParas = (item.paragraphs || []).map(stripWikilinks);
    const hitParas = plainParas.filter((p) => p.toLowerCase().includes(lowerQ));
    const metaHay = [
      item.title,
      item.cloudLabel,
      item.summary || '',
      item.year || '',
      item.location || '',
      item.categoryName || '',
      ...(item.tags || []),
      ...(item.aliases || []),
    ]
      .join(' ')
      .toLowerCase();

    if (metaHay.includes(lowerQ) || hitParas.length > 0) {
      const snippetSource = hitParas[0] || item.summary || plainParas[0] || '';
      const pos = snippetSource.toLowerCase().indexOf(lowerQ);
      let snippet = snippetSource;
      if (pos > 40) snippet = '…' + snippetSource.slice(pos - 35);
      if (snippet.length > 150) snippet = snippet.slice(0, 150) + '…';
      matches.push({
        kind: 'entry',
        id: item.id,
        label: item.categoryName,
        title: item.title,
        snippet,
        count: hitParas.length || 1,
      });
    }
  });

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

  const matchEntryIds = matches.filter((m) => m.kind === 'entry').map((m) => m.id);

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
      else navigateToEntry(m.id, matchEntryIds);
    });
  });
}

// ---------- Hash 路由（整页切换 + 旧书签兼容） ----------
function applyRouteFromHash({ scroll = true } = {}) {
  const hash = location.hash;

  const entryMatch = hash.match(/^#entry\/(.+)$/);
  if (entryMatch) {
    const id = decodeURIComponent(entryMatch[1]);
    if (renderEntryPage(id)) {
      switchView('entry', { scroll });
      return;
    }
  }

  const personMatch = hash.match(/^#person\/(.+)$/);
  if (personMatch) {
    const id = decodeURIComponent(personMatch[1]);
    const ref = entityById.get(id);
    if (ref && ref.kind === 'person') {
      jumpToPerson(ref.index);
      return;
    }
  }

  // 兼容直接以 #<id> 访问
  const direct = hash.match(/^#((?:traits|philosophy|interests|relationships|spaces|events|person)-[A-Za-z0-9_-]+)$/);
  if (direct && entityById.has(direct[1])) {
    const ref = entityById.get(direct[1]);
    if (ref.kind === 'person') {
      jumpToPerson(ref.index);
    } else if (renderEntryPage(ref.item.id)) {
      switchView('entry', { scroll });
    }
    return;
  }

  const raw = hash.slice(1).toLowerCase();
  const aliasRoute = {
    overview: 'me',
    wiki: 'me',
    chronicle: 'timeline',
    stories: 'timeline',
    topics: 'me',
  };
  const target = aliasRoute[raw] || raw;

  if (LIST_VIEWS.has(target)) {
    if (searchInput && target !== 'me') searchInput.value = '';
    switchView(target, { scroll });
  } else {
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
  renderCloudCategoryFilters();
  syncCloudControls();
  renderCloud();
  renderCatalog();
  renderTimeline();
  renderPeopleFilters();
  renderPeople();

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

  document.getElementById('cloudModeToggle')?.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeCloudMode = btn.dataset.mode;
      syncCloudControls();
    });
  });

  entryBackBtn?.addEventListener('click', () => {
    location.hash = lastListHash || '#me';
  });

  entryCatLink?.addEventListener('click', () => {
    jumpToCategoryInCloud(entryCatLink.dataset.cat || 'all');
  });

  prevEntryBtn?.addEventListener('click', () => {
    if (currentEntryIndex > 0) navigateToEntry(currentEntryList[currentEntryIndex - 1], currentEntryList);
  });
  nextEntryBtn?.addEventListener('click', () => {
    if (currentEntryIndex >= 0 && currentEntryIndex < currentEntryList.length - 1) {
      navigateToEntry(currentEntryList[currentEntryIndex + 1], currentEntryList);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
      e.preventDefault();
      if (activeView !== 'me') location.hash = '#me';
      setTimeout(() => searchInput?.focus(), 0);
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
    if (searchInput) searchInput.value = '';
    archiveApp.classList.add('hidden');
    archiveApp.replaceChildren();
    authGate.classList.remove('hidden');
    loading.classList.remove('hidden');
    errorPanel.classList.add('hidden');
    entityById.clear();
    exactTargetMap.clear();
    entryAliasMap.clear();
    personAliasMap.clear();
    projectAliasMap.clear();
    eraById.clear();
    categoryById.clear();
    currentEntryList = [];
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
      location.replace(accessPath('lifewiki'));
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
    if (
      !location.hash &&
      pending &&
      /^#(?:me|overview|wiki|timeline|chronicle|people|stories|topics|(?:entry|person)\/[A-Za-z0-9_%-]+|(?:traits|philosophy|interests|relationships|spaces|events|person)-[A-Za-z0-9_-]+)$/.test(pending)
    ) {
      history.replaceState(history.state, '', pending);
    }

    const opened = await loadArchive(session.rawKey, 'lifewiki', archiveBase);
    if (concealed) return;
    if (opened.status !== 'ready') {
      showError(
        opened.status === 'missing-key'
          ? '尚未配置档案加密密钥。请在私人领域「Profile」中生成并上传 lifewiki-key.json。'
          : '加密档案尚未发布。请在 meta_obsidian 中运行 Sync LifeWiki 工作流。'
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
