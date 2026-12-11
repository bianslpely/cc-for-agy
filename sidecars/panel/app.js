/**
 * cc-for-agy 面板 — 前端
 *
 * 结构：工具函数 → 主机能力 → 状态 → 增量渲染（morph）→ 数据加载 → 各视图渲染 → 交互 → 启动。
 * 渲染方式：每次状态变化都重新生成整页 HTML 字符串，再用 morph 把差异补丁到现有 DOM 上，
 * 这样轮询刷新不会打断点击，也不会丢失输入内容、展开状态和滚动位置。
 * 所有数据进 HTML 前都经过 esc() 或 CCMarkdown（先转义后渲染）。
 * 设计：中性灰阶；暖色只表示「正在运行」，红色只表示「出错 / 需要处理」；正常状态不额外标注。
 */
(() => {
  'use strict';

  const MD = window.CCMarkdown;
  const esc = MD.escape;
  const inl = (t) => MD.inline(t || ''); // 行内 Markdown（先转义再渲染）
  // 宿主里页面可能是 blob: 文档，location.search 为空，查询串由宿主注入到这个全局变量
  const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) || location.search || '';
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : `?${rawSearch}`);
  const RUNNING = new Set(['starting', 'running']);
  const BAD = new Set(['failed', 'crashed', 'timeout']);
  const appEl = document.getElementById('app');
  const toastEl = document.getElementById('toast');

  // ───────────────────────────── 工具函数 ─────────────────────────────

  const ic = (name, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const logo = (cls = '') => `<svg class="logo ${cls}" viewBox="0 0 128 128" aria-hidden="true"><use href="#logo"/></svg>`;
  const nowS = () => Date.now() / 1000;
  const normPath = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const samePath = (a, b) => normPath(a) === normPath(b);
  const own = (obj, k) => (k != null && Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined); // 避开原型属性（如 constructor）
  const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
  const pad2 = (n) => String(n).padStart(2, '0');

  function fmtDur(sec) {
    if (sec == null || !isFinite(sec)) return '—';
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60), s = sec % 60;
    if (m < 60) return `${m}m ${pad2(s)}s`;
    return `${Math.floor(m / 60)}h ${pad2(m % 60)}m`;
  }
  const fmtCost = (v) => (v == null || !isFinite(v) ? '—' : `$${Number(v) < 1 ? Number(v).toFixed(3) : Number(v).toFixed(2)}`);
  const fmtTok = (n) => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const clock = (ts) => { if (!ts) return ''; const d = new Date(ts * 1000); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
  function parseLocal(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso || '');
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) : null;
  }
  function dayLabel(d) {
    if (!d) return '更早';
    const t = new Date(); t.setHours(0, 0, 0, 0);
    const x = new Date(d); x.setHours(0, 0, 0, 0);
    const diff = Math.round((t - x) / 86400000);
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }
  function shortTime(iso) {
    const d = parseLocal(iso);
    if (!d) return '';
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const lbl = dayLabel(d);
    return lbl === '今天' ? hm : `${lbl} ${hm}`;
  }
  function prettyModel(m) {
    if (!m) return '默认模型';
    const x = /^claude-([a-z]+)-(\d+)-(\d+)(.*)$/i.exec(m);
    if (x) return `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}.${x[3]}${x[4] ? x[4].replace(/\[1m\]/i, ' 1M') : ''}`;
    return m.length <= 12 ? m[0].toUpperCase() + m.slice(1) : m;
  }

  /** 重置时间：今天只写时刻，明天写「明天」，更远写日期 */
  function fmtReset(ts) {
    const d = new Date(ts * 1000);
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const a = new Date(d); a.setHours(0, 0, 0, 0);
    const b = new Date(); b.setHours(0, 0, 0, 0);
    const diff = Math.round((a - b) / 86400000);
    return diff === 0 ? hm : diff === 1 ? `明天 ${hm}` : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  }
  function fmtLeft(sec) {
    if (!(sec > 0)) return '';
    const m = Math.round(sec / 60);
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} 小时${m % 60 ? ` ${m % 60} 分` : ''}` : `${Math.round(h / 24)} 天`;
  }
  /** 模型名：优先用 Claude Code 给的显示名（Opus 5.5），否则从模型 id 推一个 */
  function modelName(v) {
    if (!v) return '';
    const m = S.models && S.models.list.find((x) => x.value === v);
    return m && m.displayName ? m.displayName : prettyModel(v);
  }

  /**
   * 自绘下拉菜单（代替原生 select）。items 里每项：{value, label, sub, selected, icon} / {section} / {sep}。
   * 展开状态记在 S.menu，轮询重绘时保持展开；点外面、Esc、选中后收起。
   */
  function dropdown(id, triggerHtml, items, { cls = '', title = '', label = '' } = {}) {
    const open = S.menu === id;
    const list = !open ? '' : `
      <div class="menu" role="listbox" aria-label="${esc(label || title)}" data-key="menu"${S.menuFit && S.menuFit.id === id && S.menuFit.style ? ` style="${esc(S.menuFit.style)}"` : ''}>
        ${items.map((it, i) => {
          if (it.sep) return `<div class="menu-sep" role="separator" data-key="sep:${i}"></div>`;
          if (it.section) return `<div class="menu-sec" data-key="sec:${i}">${esc(it.section)}</div>`;
          return `<button class="menu-item${it.selected ? ' is-on' : ''}${it.current ? ' is-cur' : ''}" role="option" aria-selected="${!!it.selected}" data-action="pick" data-menu="${esc(id)}" data-value="${esc(it.value)}" data-key="it:${esc(it.value)}"${it.title ? ` title="${esc(it.title)}"` : ''}>
            ${it.icon ? ic(it.icon, 'sm menu-ic') : ''}
            <span class="menu-text"><span class="menu-label">${esc(it.label)}</span>${it.sub ? `<span class="menu-sub">${esc(it.sub)}</span>` : ''}</span>
            ${it.selected ? ic('check', 'sm menu-check') : ''}
          </button>`;
        }).join('')}
      </div>`;
    return `<div class="dd ${cls}${open ? ' open' : ''}" data-dd="${esc(id)}" data-key="dd:${esc(id)}">
        <button class="dd-btn" data-action="menu" data-menu="${esc(id)}" aria-haspopup="listbox" aria-expanded="${open}"${title ? ` title="${esc(title)}"` : ''}>${triggerHtml}${ic('down', 'xs dd-caret')}</button>${list}
      </div>`;
  }

  const ROLE = { author: ['实现者', 'pen'], reviewer: ['审查者', 'review'], researcher: ['调研者', 'search'], advisor: ['顾问', 'bulb'] };
  const MODE = { auto: '自动', edit: '可改文件', read: '只读', full: '完全放开' };
  const STATE = { starting: '启动中', running: '运行中', failed: '失败', stopped: '已停止', timeout: '超时', crashed: '已中断', retired: '已退役' };
  // 只有需要注意的汇报才显示；done 是常态，不标注
  const FLAG = { checkpoint: ['阶段汇报', 'warn'], blocked: ['等待决定', 'warn'], failed: ['失败', 'bad'], crashed: ['中断', 'bad'], timeout: ['超时', 'bad'], stopped: ['已停止', ''] };
  const EFFORTS = [
    ['low', '最快、最省额度，适合机械性的小改动。'],
    ['medium', '速度与质量平衡。'],
    ['high', '推荐默认，大多数任务都够用。'],
    ['xhigh', '更深入的推理，速度更慢、消耗更多。'],
    ['max', '最强推理，最慢也最贵，留给真正的难题。'],
  ];
  const RUN_STATES = [['', '全部状态'], ['running', '运行中'], ['finished', '已完成'], ['bad', '失败 / 中断'], ['stopped', '已停止']];
  const roleLabel = (r) => (own(ROLE, r) ? ROLE[r][0] : r || '');
  const modeLabel = (m) => own(MODE, m) || m || '';
  const POST_TAGS = new Set(['done', 'finished', 'checkpoint', 'blocked', 'failed', 'crashed', 'timeout', 'stopped', 'land']); // ccb.py 会写的标签
  const agentName = (a) => (a === 'coordinator' ? '协调者' : a === 'all' ? '全体' : a);

  function avatar(name, role, state, cls = '') {
    if (name === 'coordinator') return `<span class="avatar coord ${cls}" title="协调者 · Antigravity">${ic('orbit')}</span>`;
    const tone = RUNNING.has(state) ? ' live' : BAD.has(state) ? ' bad' : '';
    return `<span class="avatar${tone} ${cls}" title="${esc(name)}">${ic(own(ROLE, role) ? ROLE[role][1] : 'user')}</span>`;
  }
  /** 状态文字：正常（空闲 / 已完成）返回空串，只有运行中和异常才显示 */
  function stateText(state, since) {
    if (RUNNING.has(state)) {
      return `<span class="state live"><span class="pulse"></span>${since ? `<span data-since="${since}">${fmtDur(nowS() - since)}</span>` : esc(STATE[state])}</span>`;
    }
    if (BAD.has(state)) return `<span class="state bad">${esc(STATE[state])}</span>`;
    if (state === 'stopped' || state === 'retired') return `<span class="state">${esc(STATE[state])}</span>`;
    return '';
  }
  function flagText(report, cls = 'p-flag') {
    const f = own(FLAG, report);
    return f ? `<span class="${cls} ${f[1]}">${f[0]}</span>` : '';
  }

  function toolIcon(name) {
    const n = String(name || '');
    if (n === 'Read') return 'file';
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(n)) return 'edit';
    if (/^(Bash|PowerShell|BashOutput|KillShell|KillBash)$/.test(n)) return 'term';
    if (/^(Grep|Glob|LS)$/.test(n)) return 'search';
    if (/^Web(Search|Fetch)$/.test(n)) return 'globe';
    if (n === 'TodoWrite') return 'list';
    if (/^(Task|Agent)$/.test(n)) return 'bot';
    if (n.startsWith('mcp__')) return 'layers';
    return 'tool';
  }
  /** 工具调用的一行摘要：返回 [显示文本, 完整文本] */
  function toolArg(name, input) {
    const i = input && typeof input === 'object' ? input : {};
    const first = (s) => String(s || '').split('\n')[0];
    switch (name) {
      case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
        return [baseName(i.file_path || i.notebook_path), i.file_path || i.notebook_path || ''];
      case 'Bash': case 'PowerShell': return [first(i.command), i.command || ''];
      case 'Grep': return [`${i.pattern || ''}${i.path ? `  ·  ${baseName(i.path)}` : ''}`, `${i.pattern || ''} ${i.path || ''}`];
      case 'Glob': return [i.pattern || '', `${i.pattern || ''} ${i.path || ''}`];
      case 'WebSearch': return [i.query || '', i.query || ''];
      case 'WebFetch': return [String(i.url || '').replace(/^https?:\/\//, ''), i.url || ''];
      case 'TodoWrite': return [`${(i.todos || []).length} 项待办`, ''];
      case 'Task': case 'Agent': return [i.description || first(i.prompt), i.prompt || ''];
      default: {
        const v = Object.values(i).find((x) => typeof x === 'string');
        return [first(v || ''), v || ''];
      }
    }
  }

  // ───────────────────────────── 主机能力 ─────────────────────────────

  const sc = () => window.sidecar || null;
  const inHost = () => !!(sc() && sc().conversationId);
  const canOpenFiles = () => !!(sc() && sc().ui && sc().ui.toggleAuxPane && window.parent !== window);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(`ccp.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(`ccp.${k}`, JSON.stringify(v)); } catch { /* 沙箱里可能不可用 */ } },
  };

  async function request(path, { method = 'GET', query, body } = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    const url = path + (q.toString() ? `?${q}` : '');
    const f = sc() && sc().fetch ? sc().fetch.bind(sc()) : fetch;
    const res = await f(url, method === 'GET' ? { method } : { method, body: JSON.stringify(body || {}), headers: { 'Content-Type': 'application/json' } });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
    return data;
  }
  const getJSON = (path, query) => request(path, { query });
  const postJSON = (path, body) => request(path, { method: 'POST', body });

  async function workspaceUris() {
    if (!sc() || !sc().getWorkspaceUris) return [];
    try { return await Promise.race([sc().getWorkspaceUris(), new Promise((r) => setTimeout(() => r([]), 1500))]); } catch { return []; }
  }
  function openFile(uri) {
    if (!uri) return;
    if (canOpenFiles()) sc().ui.toggleAuxPane({ tabType: 'fileView', uri });
    else toast('在 Antigravity 里打开面板时才能直接打开文件');
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* 沙箱可能禁止，退回旧方法 */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;left:-9999px';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
  let toastTimer;
  function toast(msg, bad = false) {
    toastEl.textContent = msg;
    toastEl.className = `toast show${bad ? ' bad' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, 2600);
  }

  // 根据宿主背景色亮度切换暗色
  function syncTheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #fbfbfa)';
    document.body.appendChild(probe);
    const m = /(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)[ ,]+(\d+(?:\.\d+)?)/.exec(getComputedStyle(probe).color);
    probe.remove();
    if (!m) return;
    const theme = (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 < 0.45 ? 'dark' : 'light';
    if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme;
  }
  /** 单独打开（不在宿主里）时没有宿主主题变量：系统偏好暗色或 ?theme=dark 时套一份暗色后备 */
  function applyStandaloneTheme() {
    if (window.parent !== window) return;
    const want = params.get('theme') || (window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const THEMES = {
      dark: { '--background': '#1c1c1e', '--foreground': '#e8e6e3', '--card': '#26262a', '--muted-foreground': '#9b9893', '--primary': '#6ea1ff', '--primary-foreground': '#0b1020' },
      // 调试用：Antigravity 亮色主题实际注入的变量（含被当作背景色的 --muted），用来复现宿主里的显示效果
      agy: { '--background': '#FFFFFF', '--card': '#FFFFFF', '--foreground': '#0A0A0C', '--muted-foreground': '#71717A', '--border': 'rgb(10 10 12 / 0.06)', '--primary': '#2F75C3', '--primary-foreground': '#FFFFFF', '--secondary': 'rgb(10 10 12 / 0.06)', '--secondary-foreground': '#3F3F46', '--muted': 'rgb(10 10 12 / 0.038)', '--error': '#f05151' },
    };
    const vars = THEMES[want];
    if (!vars) return;
    for (const [k, v] of Object.entries(vars)) document.documentElement.style.setProperty(k, v);
  }

  // ───────────────────────────── 状态 ─────────────────────────────

  const S = {
    info: null,
    cfg: null,
    projects: [],
    projectsAt: 0,
    // 项目和团队默认跟随当前对话（不再记住上次的选择）；手动选择只在本次打开期间有效，切换工作区后恢复跟随
    project: params.get('project') || '',
    pinnedProject: !!params.get('project'),
    team: params.get('team') || '',
    follow: !params.get('project') && !params.get('team'),
    followInfo: null,     // /api/follow 的最近结果
    followAt: 0,
    menu: null,           // 当前展开的下拉菜单 id
    menuFit: null,        // 展开时量出的位置修正 {id, style}
    models: null,         // {list, fetchedAt, error}
    modelsLoading: false,
    quotaAsked: 0,
    tab: store.get('tab', 'members'),
    snap: null,
    etag: null,
    conn: 'wait',
    err: null,
    board: { key: '', posts: [], head: 0, loaded: false },
    boardQ: '',
    boardAgent: '',
    newPosts: 0,
    expandedPosts: new Set(),
    runsName: '',
    runsState: '',
    detail: null,
    open: new Set(),
    showThinking: store.get('showThinking', true),
    composer: '',
    sending: false,
    confirmStop: null,
    customModelOpen: false,
    flashSeq: null,
    scrollPos: {},
    pendingScroll: null, // 'bottom' | {y} | {seq}
    build: null,          // 前端文件版本号（来自 /api/info 和 /api/state）
    stale: false,         // 脚本已更新、当前页面还是旧的
    boardLimit: 200,      // 留言板只渲染最近 N 条
    copyStore: new Map(), // 大段原文的复制内容，按键取，不放进 HTML 属性
  };
  if (!['members', 'board', 'runs', 'settings'].includes(S.tab)) S.tab = 'members';

  const curTeam = () => (S.snap && S.snap.teams ? S.snap.teams.find((t) => t.name === S.team) || null : null);
  const runOf = (team, runId) => (team ? team.runs.find((r) => r.runId === runId) || null : null);
  const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 140;

  // ───────────────────────────── 增量渲染 ─────────────────────────────

  function syncAttrs(from, to) {
    const keep = from.hasAttribute('data-keep');
    const skip = (n) => (keep && n === 'value') || (from.nodeName === 'DETAILS' && n === 'open');
    for (const a of [...from.attributes]) if (!to.hasAttribute(a.name) && !skip(a.name)) from.removeAttribute(a.name);
    for (const a of to.attributes) if (from.getAttribute(a.name) !== a.value && !skip(a.name)) from.setAttribute(a.name, a.value);
  }
  function morph(from, to) {
    if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName
      || (from.nodeType === 1 && from.getAttribute('data-key') !== to.getAttribute('data-key'))) {
      from.replaceWith(to);
      return to;
    }
    if (from.nodeType !== 1) {
      if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
      return from;
    }
    syncAttrs(from, to);
    if (from.hasAttribute('data-keep')) return from; // 输入框：只同步属性，不动内容
    if (from.nodeName === 'INPUT') {
      if (from.type === 'checkbox' || from.type === 'radio') from.checked = to.hasAttribute('checked');
      else if (document.activeElement !== from) from.value = to.getAttribute('value') || '';
      return from;
    }
    morphChildren(from, to);
    if (from.nodeName === 'SELECT') {
      const sel = to.querySelector('option[selected]');
      if (sel && from.value !== sel.value) from.value = sel.value;
    }
    return from;
  }
  function morphChildren(from, to) {
    const newKeys = new Set();
    for (const n of to.childNodes) if (n.nodeType === 1 && n.hasAttribute('data-key')) newKeys.add(n.getAttribute('data-key'));
    const keyed = new Map();
    for (const k of [...from.childNodes]) {
      if (k.nodeType !== 1 || !k.hasAttribute('data-key')) continue;
      const key = k.getAttribute('data-key');
      if (newKeys.has(key) && !keyed.has(key)) keyed.set(key, k);
      else from.removeChild(k); // 新树里没有这个 key（或重复）：先删，后面的节点就不用搬动
    }
    let cursor = from.firstChild;
    for (const nk of [...to.childNodes]) {
      const key = nk.nodeType === 1 ? nk.getAttribute('data-key') : null;
      let match = null;
      if (key) {
        match = keyed.get(key) || null;
        if (match) keyed.delete(key);
      } else if (cursor && !(cursor.nodeType === 1 && cursor.hasAttribute('data-key')) && cursor.nodeName === nk.nodeName) {
        match = cursor;
      }
      if (match && key && match !== cursor) {
        // 游标处无 key 的旧节点不会被这个带 key 的节点复用：先删掉，让匹配节点自然落位
        while (cursor && cursor !== match && !(cursor.nodeType === 1 && cursor.hasAttribute('data-key'))) {
          const next = cursor.nextSibling;
          from.removeChild(cursor);
          cursor = next;
        }
      }
      if (match) {
        if (match === cursor) cursor = cursor.nextSibling;
        else from.insertBefore(match, cursor);
        morph(match, nk);
      } else {
        from.insertBefore(nk, cursor);
      }
    }
    while (cursor) { const next = cursor.nextSibling; from.removeChild(cursor); cursor = next; }
  }

  let rafPending = false;
  function invalidate() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; renderNow(); });
  }
  const scratch = document.createElement('div');
  function renderNow() {
    scratch.innerHTML = renderApp();
    morphChildren(appEl, scratch);
    afterRender();
  }
  function afterRender() {
    // 吸顶元素的高度：列表页是标签栏，详情页是顶部返回栏
    const sticky = appEl.querySelector('.tabbar') || appEl.querySelector('.top.is-sticky');
    document.documentElement.style.setProperty('--cc-top-h', `${sticky ? sticky.offsetHeight : 0}px`);
    const ps = S.pendingScroll;
    S.pendingScroll = null;
    if (ps === 'bottom') window.scrollTo(0, document.documentElement.scrollHeight);
    else if (ps && typeof ps.y === 'number') window.scrollTo(0, ps.y);
    else if (ps && ps.seq != null) {
      const el = document.getElementById(`post-${ps.seq}`);
      if (el) el.scrollIntoView({ block: 'center' });
    }
    autoGrow();
    tick();
    fitMenu();
    const n = S.snap && S.snap.running ? S.snap.running.length : 0;
    try { sc() && sc().ui && sc().ui.setTabTitle && sc().ui.setTabTitle(n ? `cc-for-agy · ${n} 运行中` : null); } catch { /* 旧宿主 */ }
  }
  /** 展开的菜单超出窗口左右边缘时往里挪 */
  // 只在菜单刚展开时量一次，结果记在 S.menuFit 里随 HTML 一起渲染，轮询重绘时不会跳动
  function fitMenu() {
    const menu = appEl.querySelector('.dd.open .menu');
    if (!menu || (S.menuFit && S.menuFit.id === S.menu)) return;
    const r = menu.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    let dx = 0;
    if (r.right > vw - 8) dx = Math.max(8 - r.left, vw - 8 - r.right);
    else if (r.left < 8) dx = 8 - r.left;
    const parts = [];
    if (dx) parts.push(`--cc-shift:${Math.round(dx)}px`);
    // 高度收在窗口内（至少留 220px，再矮就让页面滚动）
    if (r.bottom > window.innerHeight - 12) parts.push(`--cc-menu-h:${Math.max(220, Math.floor(window.innerHeight - r.top - 12))}px`);
    S.menuFit = { id: S.menu, style: parts.join(';') };
    if (parts.length) menu.setAttribute('style', S.menuFit.style);
  }
  function autoGrow() {
    const ta = appEl.querySelector('textarea[data-input="composer"]');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(140, ta.scrollHeight)}px`;
  }
  /** 每秒更新正在计时的文字，不触发整页渲染 */
  function tick() {
    const t = nowS();
    for (const el of appEl.querySelectorAll('[data-since]')) {
      const txt = fmtDur(t - Number(el.dataset.since));
      if (el.textContent !== txt) el.textContent = txt;
    }
  }

  // ───────────────────────────── 数据加载 ─────────────────────────────

  async function refreshProjects() {
    const ws = await workspaceUris();
    const j = await getJSON('/api/projects', { workspaces: JSON.stringify(ws || []) });
    S.projects = j.projects || [];
    S.projectsAt = Date.now();
    const known = S.projects.find((p) => samePath(p.path, S.project));
    if (!S.project || (!known && !S.pinnedProject && !S.follow)) {
      const pick = S.projects.find((p) => p.source === 'workspace' && p.hasData) || S.projects.find((p) => p.hasData) || S.projects[0];
      if (pick && !samePath(pick.path, S.project)) setProject(pick.path, false);
    }
  }
  function resetBoard() {
    S.board = { key: '', posts: [], head: 0, loaded: false };
    S.newPosts = 0;
    S.boardAgent = '';
    S.boardQ = '';
    S.runsName = '';
    S.boardLimit = 200;
    const q = appEl.querySelector('input[data-input="board-q"]');
    if (q) q.value = '';
  }
  function setProject(path, user = true) {
    if (user) S.follow = false;
    if (samePath(path, S.project)) return;
    S.project = path;
    S.snap = null;
    S.etag = null;
    S.detail = null;
    resetBoard();
  }
  function setTeam(name, user = true) {
    if (user) S.follow = false;
    if (name === S.team) return;
    S.team = name;
    S.detail = null;
    resetBoard();
  }
  /** 跟随当前对话：对话里派过工人就看它最近的团队，否则看当前工作区里最近活动的团队 */
  async function doFollow() {
    S.followAt = Date.now();
    const ws = await workspaceUris();
    const conv = (sc() && sc().conversationId) || '';
    const j = await getJSON('/api/follow', { conversation: conv, workspaces: JSON.stringify(ws || []) });
    S.followInfo = j;
    if (!S.follow || S.detail || !j || !j.project) return false; // 正在看某次运行时不打断，返回列表后再跟上
    const before = `${S.project}|${S.team}`;
    setProject(j.project, false);
    if (j.team) setTeam(j.team, false);
    return before !== `${S.project}|${S.team}`;
  }
  function ensureTeam() {
    const teams = (S.snap && S.snap.teams) || [];
    if (!teams.length || teams.some((t) => t.name === S.team)) return;
    const busy = teams.find((t) => t.workers.some((w) => w.current));
    const recent = [...teams].sort((a, b) => String(b.lastPostTime || '').localeCompare(String(a.lastPostTime || '')))[0];
    setTeam((busy || recent || teams[0]).name, false);
  }

  let pollTimer = null;
  async function poll() {
    clearTimeout(pollTimer);
    const before = `${S.conn}|${S.err}|${S.board.head}|${S.projects.length}`;
    let changed = false;
    if (S.follow && !S.detail && (!S.followAt || Date.now() - S.followAt > 4000)) {
      try { if (await doFollow()) changed = true; } catch { S.followAt = Date.now(); }
    }
    if (!S.projectsAt || Date.now() - S.projectsAt > 30000) {
      try { await refreshProjects(); changed = true; } catch { S.projectsAt = Date.now(); } // 项目列表失败不影响当前项目
    }
    try {
      if (S.project) {
        const project = S.project;
        const j = await getJSON('/api/state', { project, etag: S.etag });
        if (project === S.project && !j.unchanged) { // 请求期间切换了项目就丢弃
          S.snap = j;
          S.etag = j.etag || null;
          checkBuild(j.build);
          ensureTeam();
          changed = true;
        }
        if (S.tab === 'board' && !S.detail) await loadBoard();
      }
      S.conn = 'live';
      S.err = null;
    } catch (e) {
      S.conn = 'error';
      S.err = e.message || String(e);
    }
    if (changed || before !== `${S.conn}|${S.err}|${S.board.head}|${S.projects.length}`) invalidate();
    pollTimer = setTimeout(poll, document.hidden ? 15000 : 1500);
  }
  const pollNow = () => { S.etag = null; poll(); };

  /** 面板标签页切走再切回不会重新加载页面：发现前端文件更新时，样式直接热替换，脚本变了就提示刷新 */
  function checkBuild(b) {
    if (!b || typeof b !== 'object') return;
    if (!S.build) { S.build = b; return; }
    if (b.css && b.css !== S.build.css) {
      const link = document.querySelector('link[rel="stylesheet"]');
      if (link) link.setAttribute('href', `/styles.css?v=${encodeURIComponent(b.css)}`);
    }
    if (b.js && b.js !== S.build.js) S.stale = true;
    S.build = b;
  }
  const staleBtn = () => (S.stale ? '<button class="stale" data-key="stale" data-action="reload" title="面板代码已更新，点击重新载入">已更新 · 刷新</button>' : '');

  async function loadBoard() {
    const t = curTeam();
    if (!t) return;
    const key = `${S.project}|${t.name}`;
    if (S.board.key !== key) S.board = { key, posts: [], head: 0, loaded: false };
    if (S.board.loaded && t.boardHead === S.board.head) return;
    if (S.board.loaded && t.boardHead < S.board.head) S.board = { key, posts: [], head: 0, loaded: false }; // 留言板被重写
    const wasNear = nearBottom();
    const j = await getJSON('/api/board', { project: S.project, team: t.name, since: S.board.head });
    if (S.board.key !== key) return;
    const fresh = (j.posts || []).filter((p) => p.seq > S.board.head);
    S.board.posts.push(...fresh);
    S.board.head = Math.max(S.board.head, j.head || 0);
    if (!S.board.loaded) {
      S.board.loaded = true;
      S.pendingScroll = 'bottom';
    } else if (fresh.length) {
      if (wasNear) S.pendingScroll = 'bottom';
      else S.newPosts += fresh.length;
    }
  }

  let detailTimer = null;
  function openRun(team, runId) {
    if (!team || !runId) return;
    if (!S.detail) S.scrollPos[S.tab] = window.scrollY;
    S.detail = { team, runId, sub: 'timeline', run: null, items: [], seq: 0, offset: 0, state: null, loadedAt: 0, fetchedRunning: false, err: null, follow: true, busy: false, again: false, more: false, limit: 400 };
    S.pendingScroll = { y: 0 };
    invalidate();
    detailLoop();
  }
  function closeRun() {
    S.detail = null;
    clearTimeout(detailTimer);
    S.pendingScroll = { y: S.scrollPos[S.tab] || 0 };
    invalidate();
  }
  function mergeItems(d, items) {
    for (const it of items || []) {
      const last = d.items[d.items.length - 1];
      if (it.k === 'thinking' && last && last.k === 'thinking') {
        last.tokens = Math.max(last.tokens || 0, it.tokens || 0);
        last.tsEnd = it.tsEnd || it.ts || last.tsEnd;
        continue;
      }
      d.items.push({ ...it, _id: ++d.seq });
    }
  }
  async function detailLoop() {
    clearTimeout(detailTimer);
    const d = S.detail;
    if (!d) return;
    if (d.busy) { d.again = true; return; } // 同一时间只跑一个循环，避免同一批事件被合并两次
    d.busy = true;
    const wasNear = nearBottom();
    try {
      let more = true, guard = 0;
      while (more && guard++ < 20) {
        const sent = d.offset;
        const j = await getJSON('/api/events', { project: S.project, team: d.team, run: d.runId, offset: sent });
        if (S.detail !== d || d.offset !== sent) return;
        if (j.reset) { d.items = []; d.seq = 0; } // 事件文件被截断或重写：服务端已从头读
        mergeItems(d, j.items);
        d.offset = j.offset;
        d.state = j.state;
        more = !!j.more;
      }
      d.more = more;
      const running = RUNNING.has(d.state);
      if (!d.run || (running && Date.now() - d.loadedAt > 3000) || (!running && d.fetchedRunning)) {
        const run = await getJSON('/api/run', { project: S.project, team: d.team, run: d.runId });
        if (S.detail !== d) return;
        d.run = run;
        d.loadedAt = Date.now();
        d.fetchedRunning = running;
      }
      d.err = null;
    } catch (e) {
      if (S.detail === d) d.err = e.message || String(e);
    } finally {
      d.busy = false;
    }
    if (S.detail !== d) return;
    if (d.follow && wasNear && d.sub === 'timeline' && RUNNING.has(d.state)) S.pendingScroll = 'bottom';
    invalidate();
    if (d.again) { d.again = false; detailLoop(); return; }
    if (RUNNING.has(d.state) || !d.run || d.more) detailTimer = setTimeout(detailLoop, d.more ? 50 : document.hidden ? 5000 : 1000);
  }

  // ───────────────────────────── 渲染：外框 ─────────────────────────────

  function renderApp() {
    if (S.detail) return renderDetail();
    return renderTop() + (S.err ? `<div class="error-banner" data-key="err-banner">${ic('alert', 'sm')}<span>${esc(S.err)}</span></div>` : '') + renderView();
  }

  /** 顶部「项目 / 团队」菜单：第一项是跟随当前对话，下面是团队和项目 */
  function wherePicker(projName, teams) {
    const fi = S.followInfo;
    const why = fi && fi.by === 'conversation' ? '这个对话派出的工人' : fi && fi.by === 'workspace' ? '当前工作区最近的团队' : '最近活动的团队';
    const items = [{
      value: '@follow', label: '跟随当前对话', icon: 'orbit', selected: S.follow,
      sub: fi && fi.project ? `${why} · ${baseName(fi.project)}${fi.team ? ` / ${fi.team}` : ''}` : '还没有协作记录',
    }];
    if (teams.length) {
      items.push({ sep: true }, { section: '团队' });
      const latest = (t) => (t.runs[0] && t.runs[0].runId) || '';
      for (const t of [...teams].sort((a, b) => latest(b).localeCompare(latest(a)))) {
        const n = t.workers.filter((w) => w.current).length;
        items.push({ value: `t:${t.name}`, label: t.name, current: t.name === S.team, selected: !S.follow && t.name === S.team,
          sub: `${t.workers.length} 名工人${n ? ` · ${n} 运行中` : ''}` });
      }
    }
    const projs = S.projects.filter((p) => p.hasData || samePath(p.path, S.project));
    if (projs.length > 1) {
      items.push({ sep: true }, { section: '项目' });
      for (const p of projs) {
        items.push({ value: `p:${p.path}`, label: p.name, title: p.path, current: samePath(p.path, S.project), selected: !S.follow && samePath(p.path, S.project),
          sub: `${p.path}${p.running ? ` · ${p.running} 运行中` : ''}` });
      }
    }
    const trig = `<span class="ellipsis">${esc(projName)}${S.team ? `<span class="dd-sep">/</span>${esc(S.team)}` : ''}</span>`;
    return dropdown('where', trig, items, { cls: 'where', label: '切换项目和团队', title: `${S.follow ? '跟随当前对话\n' : ''}${S.project}` });
  }

  /** 额度：5 小时窗口的用量和重置时间；本周用量放在提示里；点击重新查询 */
  function quotaStat(q) {
    q = q || {};
    const s = q.session;
    const now = nowS();
    const passed = !!(s && s.resetsTs && s.resetsTs <= now);
    const pct = s && s.pct != null && !passed ? Math.round(s.pct) : null;
    const tip = [];
    if (s) tip.push(passed ? '5 小时窗口已经重置，正在重新查询' : `5 小时窗口已用 ${pct}%${s.resetsTs ? `，${fmtReset(s.resetsTs)} 重置（还有 ${fmtLeft(s.resetsTs - now)}）` : ''}`);
    for (const w of q.weeks || []) tip.push(`本周${w.label ? `（${w.label}）` : ''}已用 ${Math.round(w.pct)}%${w.resetsTs ? `，${fmtReset(w.resetsTs)} 重置` : ''}`);
    const upd = Math.max(Number(q.fetchedTs) || 0, s && s.source === 'run' ? Number(s.ts) || 0 : 0);
    tip.push(q.refreshing ? '正在向 Claude Code 查询…' : `${upd ? `${clock(upd).slice(0, 5)} 更新 · ` : ''}点击重新查询`);
    if (q.error && !q.refreshing) tip.push(`上次查询失败：${q.error}`);
    const cls = pct == null ? '' : pct >= 95 ? 'is-bad' : pct >= 80 ? 'is-warn' : '';
    const reset = s && s.resetsTs && !passed ? `<span class="q-reset">${esc(fmtReset(s.resetsTs))} 重置</span>` : '';
    return `<button class="q ${cls}${q.refreshing ? ' is-busy' : ''}" data-action="quota" title="${esc(tip.join('\n'))}">额度<b>${pct == null ? '—' : `${pct}%`}</b>${reset}</button>`;
  }

  function renderTop() {
    const snap = S.snap;
    const team = curTeam();
    const running = snap && snap.running ? snap.running.length : 0;
    const maxP = (snap && snap.maxParallel) || 3;
    const proj = S.projects.find((p) => samePath(p.path, S.project));
    const projName = (snap && snap.projectName) || (proj && proj.name) || baseName(S.project) || '未选择项目';
    const teams = (snap && snap.teams) || [];
    const liveCls = S.conn === 'live' ? 'on' : S.conn === 'error' ? 'err' : '';
    const liveTip = S.conn === 'live' ? '实时更新中' : S.conn === 'error' ? '连接中断' : '连接中';

    let stats = '';
    if (snap && !snap.empty && team) {
      const cost = team.workers.reduce((s, w) => s + (w.totalCostUsd || 0), 0);
      const estimating = team.workers.some((w) => w.current);
      const cfg = snap.config || S.cfg || {};
      stats = `
        <div class="stats">
          <span class="${running ? 'is-live' : ''}">运行中<b>${running}/${maxP}</b></span>
          <span title="${esc(`这个团队的累计费用（按 API 单价折算）${estimating ? '。运行中的部分按会话记录实时估算，结束后以 Claude Code 的结算为准' : ''}`)}">费用<b>${estimating ? '≈' : ''}${fmtCost(cost)}</b></span>
          ${quotaStat(snap.quota)}
          <button data-action="tab" data-tab="settings" title="修改默认思考强度和模型">强度<b class="mono">${esc(cfg.effort || 'high')}</b>${cfg.model ? `<b>${esc(modelName(cfg.model))}</b>` : ''}</button>
        </div>`;
    }
    const tabs = [['members', '成员', running > 0], ['board', '留言板', false], ['runs', '运行记录', false], ['settings', '设置', false]]
      .map(([id, label, pip]) => `<button class="tab" role="tab" data-action="tab" data-tab="${id}" aria-selected="${S.tab === id}">${label}${pip ? '<span class="pip" title="有工人在运行"></span>' : ''}</button>`).join('');

    return `
      <header class="top" data-key="top">
        <div class="brand">
          ${logo()}
          <h1 class="brand-name">cc-for-agy</h1>
          ${wherePicker(projName, teams)}
          ${staleBtn()}
          <span class="conn ${liveCls}" title="${liveTip}" role="status" aria-label="${liveTip}"></span>
        </div>
        ${stats}
      </header>
      <nav class="tabbar" data-key="tabbar"><div class="tabs" role="tablist" aria-label="面板">${tabs}</div></nav>`;
  }

  function renderView() {
    if (S.tab === 'settings') return `<main class="view" data-key="v-settings">${renderSettings()}</main>`;
    if (!S.snap) return `<main class="view" data-key="v-loading"><div class="empty-mini">正在读取…</div></main>`;
    if (S.snap.empty || !curTeam()) return `<main class="view" data-key="v-empty">${renderEmpty()}</main>`;
    if (S.tab === 'board') return renderBoard();
    if (S.tab === 'runs') return `<main class="view" data-key="v-runs">${renderRuns()}</main>`;
    return `<main class="view" data-key="v-members">${renderMembers()}</main>`;
  }

  function renderEmpty() {
    const others = S.projects.filter((p) => p.hasData && !samePath(p.path, S.project));
    return `
      <div class="empty">
        ${logo()}
        <h2>还没有协作记录</h2>
        <p>让 Antigravity 用 <code>cc-for-agy</code> 技能派出 Claude Code，这里会实时显示它们在做什么。</p>
        ${others.length ? `
          <div class="proj-list">
            <div class="day">最近的项目</div>
            ${others.map((p) => `
              <button class="proj" data-action="project" data-path="${esc(p.path)}" data-key="proj:${esc(p.path)}">
                ${ic('folder', 'sm')}
                <span class="grow"><div class="proj-name">${esc(p.name)}${p.running ? ` <span class="state live">${p.running} 运行中</span>` : ''}</div><div class="proj-path">${esc(p.path)}</div></span>
                ${ic('chev', 'sm')}
              </button>`).join('')}
          </div>` : ''}
      </div>`;
  }

  // ───────────────────────────── 渲染：成员 ─────────────────────────────

  function activityHtml(cur) {
    if (cur.thinkingTokens > 0) return `${ic('spark', 'sm')}<span class="shimmer ellipsis">思考中 · 约 ${fmtTok(cur.thinkingTokens)} tokens</span>`;
    const a = cur.activity;
    if (!a) return `${ic('spark', 'sm')}<span class="shimmer ellipsis">正在启动…</span>`;
    if (a.kind === 'tool') {
      const m = /^(\S+)\s+(.*)$/.exec(a.text) || [null, a.text, ''];
      const arg = /^[A-Za-z]:\\|^\//.test(m[2]) ? baseName(m[2]) : m[2];
      return `${ic(toolIcon(m[1]), 'sm')}<span class="ellipsis shimmer" title="${esc(a.text)}"><b>${esc(m[1])}</b>&nbsp;&nbsp;${esc(arg)}</span>`;
    }
    const label = { init: '会话已建立', start: '正在启动', result: '正在收尾', retry: 'API 重试中', limit: '触发额度限制', toolerr: '工具报错', stop: '正在停止' }[a.kind];
    const text = a.kind === 'say' ? a.text : label ? label + (a.kind === 'toolerr' ? `：${a.text}` : '') : a.text;
    return `${ic(a.kind === 'say' ? 'chat' : 'spark', 'sm')}<span class="ellipsis shimmer" title="${esc(a.text)}">${esc(text)}</span>`;
  }

  function renderMembers() {
    const team = curTeam();
    if (!team.workers.length) return '<div class="empty-mini">这个团队还没有工人</div>';
    return team.workers.map((w) => {
      const key = `w:${team.name}:${w.name}`;
      const isRun = !!w.current;
      const lastRun = runOf(team, w.lastRun);
      const run = isRun ? runOf(team, w.current.runId) : lastRun;
      const st = w.state || 'unknown';
      const right = isRun ? stateText(st, run && run.createdTs) : (stateText(st) || (lastRun ? `<span class="w-time">${esc(shortTime(lastRun.endedAt || lastRun.createdAt))}</span>` : ''));
      const line = isRun
        ? `<div class="w-line activity">${activityHtml(w.current)}</div>`
        : (lastRun && lastRun.summary ? `<div class="w-line">${flagText(w.lastReport)}${own(FLAG, w.lastReport) ? ' ' : ''}${inl(lastRun.summary)}</div>` : '');
      const meta = [prettyModel(w.model), w.effort, w.totalCostUsd > 0 ? `${isRun ? '≈' : ''}${fmtCost(w.totalCostUsd)}` : ''].filter(Boolean).map(esc).join(' · ');
      const confirm = S.confirmStop === key;
      return `
        <article class="worker" data-key="${esc(key)}" data-action="open-run" data-team="${esc(team.name)}" data-run="${esc((run && run.runId) || w.lastRun || '')}" tabindex="0" aria-label="${esc(w.name)}">
          ${avatar(w.name, w.role, st)}
          <div class="w-main">
            <div class="w-head"><span class="w-name">${esc(w.name)}</span><span class="w-role">${esc(roleLabel(w.role))}</span>${right}</div>
            ${line}
            <div class="w-meta">${meta}</div>
          </div>
          <div class="w-actions${confirm || isRun ? ' pinned' : ''}">
            <button class="icon-btn" data-action="message" data-name="${esc(w.name)}" title="给协调者留言，提到 ${esc(w.name)}">${ic('msg', 'sm')}</button>
            ${isRun ? `<button class="icon-btn danger${confirm ? ' confirm' : ''}" data-action="stop" data-key="${esc(key)}" data-team="${esc(team.name)}" data-name="${esc(w.name)}" title="停止（会话保留，可续接）">${ic('stop', 'sm')}${confirm ? '确认停止' : ''}</button>` : ''}
          </div>
        </article>`;
    }).join('');
  }

  // ───────────────────────────── 渲染：留言板 ─────────────────────────────

  const mdCache = new Map();
  function md(text, key) {
    const k = key ? `${key}\u0001${text.length}` : null;
    if (k && mdCache.has(k)) return mdCache.get(k);
    const html = MD.render(text, { decorate });
    if (k) {
      if (mdCache.size > 800) mdCache.clear();
      mdCache.set(k, html);
    }
    return html;
  }
  function decorate(html) {
    return html
      .replace(/(^|[^\w&#/-])@([a-z][a-z0-9_-]{0,31})(?![\w-])/gi, (m, pre, n) => `${pre}<span class="mention">@${n}</span>`)
      .replace(/(^|[^\w&#/])#(\d{1,6})(?!\d)/g, (m, pre, n) => `${pre}<button class="seqref" data-action="goto-post" data-seq="${n}">#${n}</button>`);
  }
  function splitPost(text) {
    let s = String(text || '');
    let to = [];
    const lead = /^\s*((?:@[a-z][a-z0-9_-]*[ \t]*)+)\n?/i.exec(s);
    if (lead) {
      to = (lead[1].match(/@[a-z][a-z0-9_-]*/gi) || []).map((x) => x.slice(1).toLowerCase());
      s = s.slice(lead[0].length);
    }
    let tag = null;
    const tm = /^\s*\[([a-z]+)\]\s*/i.exec(s);
    if (tm && POST_TAGS.has(tm[1].toLowerCase())) { tag = tm[1].toLowerCase(); s = s.slice(tm[0].length); }
    let runId = null;
    const rm = /\n?（run ([0-9]{8}-[0-9]{6}-[a-z0-9_-]+) · [^）]*）\s*$/i.exec(s);
    if (rm) { runId = rm[1]; s = s.slice(0, rm.index); }
    return { to, tag, body: s.trim(), runId };
  }

  function renderBoard() {
    const team = curTeam();
    const q = S.boardQ.trim().toLowerCase();
    const agents = [...new Set(S.board.posts.map((p) => p.agent))];
    if (S.boardAgent && !agents.includes(S.boardAgent)) S.boardAgent = ''; // 筛选值已不存在：自动清除
    const matched = S.board.posts.filter((p) => (!S.boardAgent || p.agent === S.boardAgent) && (!q || String(p.text).toLowerCase().includes(q)));
    const hidden = Math.max(0, matched.length - S.boardLimit);
    const posts = hidden ? matched.slice(hidden) : matched;
    const roles = Object.fromEntries(team.workers.map((w) => [w.name, w.role]));
    let prev = null;
    const items = posts.map((p) => {
      const sp = splitPost(p.text);
      const recips = (sp.to.length ? sp.to : (p.mentions || [])).filter((x) => x !== p.agent);
      const t0 = parseLocal(p.time);
      const cont = !q && prev && prev.agent === p.agent && !sp.tag && t0 && prev.t && (t0 - prev.t) < 10 * 60 * 1000;
      prev = { agent: p.agent, t: t0 };
      const long = sp.body.length > 480 || sp.body.split('\n').length > 8;
      const expanded = S.expandedPosts.has(`${S.board.key}:${p.seq}`);
      return `
        <div class="post${cont ? ' cont' : ''}${S.flashSeq === p.seq ? ' flash' : ''}" id="post-${p.seq}" data-key="p:${p.seq}">
          ${avatar(p.agent, roles[p.agent], null, 'sm')}
          <div class="p-body">
            ${cont ? '' : `
            <div class="p-head">
              <span class="p-name">${esc(agentName(p.agent))}</span>
              ${recips.length ? `<span class="p-to">→ ${recips.map((r) => esc(agentName(r))).join('、')}</span>` : ''}
              ${flagText(sp.tag)}
              <span class="p-meta"><button data-action="copy" data-text="#${p.seq}" title="复制引用编号">#${p.seq}</button><span>${esc(shortTime(p.time))}</span></span>
            </div>`}
            <div class="p-text${long && !expanded ? ' clamp' : ''}">${md(sp.body || ' ', `post:${S.board.key}:${p.seq}`)}</div>
            ${long || sp.runId ? `<div class="p-foot">
              ${long ? `<button class="link" data-action="more" data-seq="${p.seq}">${expanded ? '收起' : '展开'}</button>` : ''}
              ${sp.runId ? `<button class="link" data-action="open-run" data-team="${esc(team.name)}" data-run="${esc(sp.runId)}">查看运行${ic('chev', 'xs')}</button>` : ''}
            </div>` : ''}
          </div>
        </div>`;
    }).join('');

    const canSend = inHost();
    return `
      <main class="view" data-key="v-board">
        <div class="board-tools">
          <label class="field">${ic('search', 'sm')}<input data-keep data-input="board-q" placeholder="搜索" value="${esc(S.boardQ)}"></label>
          ${agents.length > 1 ? dropdown('board-agent', `<span class="ellipsis">${esc(S.boardAgent ? agentName(S.boardAgent) : '全部')}</span>`,
            [{ value: '', label: '全部', selected: !S.boardAgent }, { sep: true }, ...agents.map((a) => ({ value: a, label: agentName(a), selected: a === S.boardAgent }))],
            { cls: 'chip-dd end', label: '按发送者筛选' }) : ''}
        </div>
        ${hidden ? `<div class="p-foot" data-key="earlier" style="justify-content:center;margin:6px 0"><button class="link" data-action="earlier">显示更早的 ${hidden} 条</button></div>` : ''}
        <div class="posts">${items || `<div class="empty-mini">${S.board.loaded ? (q || S.boardAgent ? '没有符合条件的留言' : '还没有留言') : '正在读取…'}</div>`}</div>
        ${S.newPosts ? `<button class="jump" data-key="jump" data-action="jump">${ic('down', 'sm')}${S.newPosts} 条新留言</button>` : ''}
        <div class="composer-wrap" data-key="composer">
          <div class="composer">
            <textarea data-keep data-input="composer" rows="1" placeholder="${canSend ? '给协调者留言，Ctrl+Enter 发送' : '在 Antigravity 里打开面板后可以给协调者留言'}"${canSend ? '' : ' disabled'}>${esc(S.composer)}</textarea>
            <button class="send" data-action="send" title="发送"${canSend && S.composer.trim() && !S.sending ? '' : ' disabled'}>${ic('send', 'sm')}</button>
          </div>
        </div>
      </main>`;
  }

  // ───────────────────────────── 渲染：运行记录 ─────────────────────────────

  function renderRuns() {
    const team = curTeam();
    const names = [...new Set(team.runs.map((r) => r.name))];
    if (S.runsName && !names.includes(S.runsName)) S.runsName = '';
    const runs = team.runs.filter((r) => (!S.runsName || r.name === S.runsName)
      && (!S.runsState || (S.runsState === 'running' ? RUNNING.has(r.state) : S.runsState === 'bad' ? BAD.has(r.state) : r.state === S.runsState)));
    const costOf = (r) => (RUNNING.has(r.state) ? r.liveCostUsd : r.costUsd);
    const total = runs.reduce((s, r) => s + (costOf(r) || 0), 0);
    const roles = Object.fromEntries(team.workers.map((w) => [w.name, w.role]));
    let lastDay = null;
    const out = [];
    for (const r of runs) {
      const day = dayLabel(parseLocal(r.createdAt));
      if (day !== lastDay) { out.push(`<div class="day" data-key="d:${esc(day)}">${esc(day)}</div>`); lastDay = day; }
      const isRun = RUNNING.has(r.state);
      const d = parseLocal(r.createdAt);
      out.push(`
        <button class="run" data-key="r:${esc(r.runId)}" data-action="open-run" data-team="${esc(team.name)}" data-run="${esc(r.runId)}">
          ${avatar(r.name, roles[r.name] || r.role, r.state, 'sm')}
          <div class="r-main">
            <div class="r-head">
              <span class="r-name">${esc(r.name)}</span>
              ${r.kind === 'send' ? '<span class="r-kind">追问</span>' : ''}
              ${isRun ? stateText(r.state) : (stateText(r.state) || flagText(r.reportStatus, 'state'))}
            </div>
            <div class="r-sum">${inl(r.summary || r.error || (isRun ? '正在工作…' : '没有摘要'))}</div>
          </div>
          <div class="r-side">
            <div><b${isRun ? ` data-since="${r.createdTs}"` : ''}>${isRun ? fmtDur(nowS() - r.createdTs) : fmtDur(r.elapsedS)}</b></div>
            ${costOf(r) ? `<div>${isRun ? '≈' : ''}${fmtCost(costOf(r))}</div>` : ''}
            <div>${d ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : ''}</div>
          </div>
        </button>`);
    }
    return `
      <div class="filters">
        ${names.length > 1 ? dropdown('runs-name', `<span class="ellipsis">${esc(S.runsName || '全部工人')}</span>`,
          [{ value: '', label: '全部工人', selected: !S.runsName }, { sep: true }, ...names.map((n) => ({ value: n, label: n, selected: n === S.runsName }))],
          { cls: 'chip-dd', label: '按工人筛选' }) : ''}
        ${dropdown('runs-state', `<span class="ellipsis">${esc((RUN_STATES.find(([v]) => v === S.runsState) || RUN_STATES[0])[1])}</span>`,
          RUN_STATES.map(([v, l], i) => (i === 1 ? [{ sep: true }] : []).concat({ value: v, label: l, selected: v === S.runsState })).flat(),
          { cls: 'chip-dd', label: '按状态筛选' })}
        <span class="total num">${runs.length} 次 · ${fmtCost(total)}</span>
      </div>
      ${out.join('') || '<div class="empty-mini">没有符合条件的运行</div>'}`;
  }

  // ───────────────────────────── 渲染：运行详情 ─────────────────────────────

  function renderDetail() {
    const d = S.detail;
    const team = ((S.snap && S.snap.teams) || []).find((t) => t.name === d.team);
    const sum = (d.run && d.run.summary) || runOf(team, d.runId) || {};
    const state = d.state || sum.state || 'unknown';
    const isRun = RUNNING.has(state);
    const worker = team ? team.workers.find((w) => w.name === sum.name) : null;
    const files = (d.run && d.run.files) || {};
    const key = `w:${d.team}:${sum.name}`;
    const confirm = S.confirmStop === key;
    const skill = S.info && S.info.skillDir ? `${S.info.skillDir}\\scripts\\ccb.py` : 'ccb.py';
    const resume = `python "${skill}" send --cwd "${S.project}" --team ${d.team} --name ${sum.name || '<工人>'} --message-file "<追问.md>"`;
    const created = parseLocal(sum.createdAt);
    const meta = [
      prettyModel(sum.model), sum.effort, modeLabel(sum.mode),
      isRun ? null : fmtDur(sum.elapsedS), sum.turns != null ? `${sum.turns} 轮` : null,
      isRun ? (sum.liveCostUsd ? `≈${fmtCost(sum.liveCostUsd)}` : null) : sum.costUsd ? fmtCost(sum.costUsd) : null,
    ].filter(Boolean).map(esc).join(' · ');
    const denied = sum.permissionDenials ? `<span class="dotsep"></span><span style="color:var(--cc-bad)">${sum.permissionDenials} 次工具调用被拒绝</span>` : '';
    const actions = [
      isRun && sum.name ? `<button class="btn danger${confirm ? ' confirm' : ''}" data-action="stop" data-key="${esc(key)}" data-team="${esc(d.team)}" data-name="${esc(sum.name)}">${ic('stop', 'sm')}${confirm ? '确认停止' : '停止'}</button>` : '',
      `<button class="btn" data-action="copy" data-text="${esc(resume)}" title="${esc(resume)}">${ic('copy', 'sm')}复制续接命令</button>`,
      canOpenFiles() && files['result.md'] ? `<button class="btn ghost" data-action="open-file" data-uri="${esc(files['result.md'].uri)}">${ic('open', 'sm')}打开结果</button>` : '',
    ].join('');

    const subs = [['timeline', '时间线'], ['prompt', '任务'], ['result', '结果'], ['meta', '详情']];
    let body;
    if (d.err && !d.run) body = `<div class="error-banner" style="margin:0">${ic('alert', 'sm')}${esc(d.err)}</div>`;
    else if (d.sub === 'timeline') body = renderTimeline(d, isRun);
    else if (!d.run) body = '<div class="empty-mini">正在读取…</div>';
    else if (d.sub === 'prompt') body = renderDoc(d.run.prompt, files['prompt.md'], `prompt:${d.runId}`);
    else if (d.sub === 'result') body = renderResult(d, files);
    else body = renderMeta(d);

    return `
      <header class="top is-sticky" data-key="top-detail">
        <div class="d-bar">
          <button class="d-back" data-action="back" title="返回（Esc）" aria-label="返回">${ic('back')}</button>
          ${avatar(sum.name || '?', (worker && worker.role) || sum.role, state, 'sm')}
          <div class="d-title">
            <span class="d-name">${esc(sum.name || '运行')}</span>
            <span class="d-sub">${sum.kind === 'send' ? '追问 · ' : ''}${created ? esc(shortTime(sum.createdAt)) : esc(d.runId)}</span>
          </div>
          ${staleBtn()}
          ${stateText(state, isRun ? sum.createdTs : null) || flagText(sum.reportStatus, 'state')}
        </div>
      </header>
      <section class="d-hero" data-key="d-hero">
        <p class="d-summary${sum.summary || sum.error ? '' : ' is-empty'}">${inl(sum.summary || sum.error || (isRun ? '正在工作，结束后这里显示汇报摘要。' : '没有摘要'))}</p>
        <div class="d-meta">${meta}${denied}</div>
        <div class="d-actions">${actions}</div>
      </section>
      <div class="seg-wrap" data-key="d-seg">
        <div class="seg" role="tablist">${subs.map(([id, l]) => `<button role="tab" data-action="sub" data-sub="${id}" aria-selected="${d.sub === id}">${l}</button>`).join('')}</div>
      </div>
      <section class="d-body" data-key="d-body-${d.sub}">${body}</section>`;
  }

  function renderDoc(doc, file, cacheKey) {
    if (!doc) return '<div class="empty-mini">没有这份文件</div>';
    S.copyStore.set(cacheKey, doc.text);
    if (S.copyStore.size > 20) S.copyStore.delete(S.copyStore.keys().next().value);
    return `
      <div class="doc-meta">
        <span>${doc.length} 字${doc.truncated ? '，只显示前一部分' : ''}</span>
        <span class="grow"></span>
        <button class="btn ghost" data-action="copy" data-copy="${esc(cacheKey)}">${ic('copy', 'sm')}复制</button>
        ${canOpenFiles() && file ? `<button class="btn ghost" data-action="open-file" data-uri="${esc(file.uri)}">${ic('open', 'sm')}打开</button>` : ''}
      </div>
      <div class="doc">${md(doc.text, cacheKey)}</div>`;
  }
  function renderResult(d, files) {
    let html = renderDoc(d.run.result, files['result.md'], `result:${d.runId}:${d.run.result ? d.run.result.length : 0}`);
    if (d.run.structured) html += `<div class="block" style="margin-top:18px"><div class="block-h">结构化输出</div><pre class="code">${esc(JSON.stringify(d.run.structured, null, 2))}</pre></div>`;
    return html;
  }
  function renderMeta(d) {
    const r = d.run;
    const m = r.meta || {};
    const rows = [
      ['运行 ID', m.run_id], ['团队 / 工人', `${m.team} / ${m.name}`], ['类型', m.kind === 'send' ? '追问（续接会话）' : '新任务'],
      ['角色', roleLabel(m.role)], ['权限档位', `${m.mode}（${modeLabel(m.mode)}）`], ['请求的模型', m.model || '默认'],
      ['实际模型', m.model_used], ['思考强度', m.effort || '默认'], ['会话 ID', m.session_id], ['续接自', m.resumed_session],
      ['工作目录', r.cwd || m.cwd], ['工作树', m.worktree], ['开始', m.created_at], ['结束', m.ended_at],
      ['超时', m.timeout_min ? `${m.timeout_min} 分钟` : null], ['退出码', m.exit_code],
      ['留言板', [m.board_seq_brief, m.board_seq_result].filter((x) => x != null).map((x) => `#${x}`).join(' → ')],
      ['被拒绝的工具', (m.permission_denials || []).join('、')], ['错误', m.error], ['记录目录', r.dir],
    ].filter(([, v]) => v !== undefined && v !== null && v !== '');
    const prog = (r.progress || []).map((p) => `${p.time} ${String(p.kind).padEnd(7)} ${p.text}`).join('\n');
    return `
      <div class="block"><dl class="kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl></div>
      ${r.argv ? `<div class="block"><div class="block-h">启动参数<button class="btn ghost" data-action="copy" data-text="${esc(r.argv.join(' '))}">${ic('copy', 'sm')}复制</button></div><div class="argv">${r.argv.map((a) => `<span>${esc(a)}</span>`).join('')}</div></div>` : ''}
      ${r.protocol ? `<div class="block"><details class="fold" data-key="fold-proto"><summary>${ic('chev', 'xs')}附加给工人的协作协议</summary><pre class="code">${esc(r.protocol)}</pre></details></div>` : ''}
      ${prog ? `<div class="block"><details class="fold" data-key="fold-prog"><summary>${ic('chev', 'xs')}progress.log</summary><pre class="code">${esc(prog)}</pre></details></div>` : ''}
      ${r.stderr && r.stderr.trim() ? `<div class="block"><details class="fold" data-key="fold-err" open><summary>${ic('chev', 'xs')}stderr</summary><pre class="code err">${esc(r.stderr)}</pre></details></div>` : ''}`;
  }

  // ───────────────────────────── 渲染：时间线 ─────────────────────────────

  function renderToolInput(name, input) {
    const i = input && typeof input === 'object' ? input : {};
    if ((name === 'Bash' || name === 'PowerShell') && i.command) {
      return `${i.description ? `<div class="tl-sub">${esc(i.description)}</div>` : ''}<pre class="code">$ ${esc(i.command)}</pre>`;
    }
    if (name === 'Edit' && (i.old_string != null || i.new_string != null)) {
      return `<div class="tl-sub mono">${esc(i.file_path || '')}</div><pre class="code del">${esc(i.old_string || '')}</pre><pre class="code add">${esc(i.new_string || '')}</pre>`;
    }
    if (name === 'MultiEdit' && Array.isArray(i.edits)) {
      return `<div class="tl-sub mono">${esc(i.file_path || '')}</div>${i.edits.filter((e) => e && typeof e === 'object').map((e) => `<pre class="code del">${esc(e.old_string || '')}</pre><pre class="code add">${esc(e.new_string || '')}</pre>`).join('')}`;
    }
    if (name === 'Write' && i.content != null) return `<div class="tl-sub mono">${esc(i.file_path || '')}</div><pre class="code">${esc(i.content)}</pre>`;
    if (name === 'TodoWrite' && Array.isArray(i.todos)) {
      return `<div class="md"><ul>${i.todos.filter((t) => t && typeof t === 'object').map((t) => `<li class="md-task"><span class="md-check">${t.status === 'completed' ? '☑' : t.status === 'in_progress' ? '◐' : '☐'}</span>${esc(t.content || t.activeForm || '')}</li>`).join('')}</ul></div>`;
    }
    return `<pre class="code">${esc(JSON.stringify(i, null, 2))}</pre>`;
  }

  function renderTimeline(d, isRun) {
    const results = new Map();
    const toolIds = new Set();
    for (const it of d.items) {
      if (it.k === 'result_of') results.set(it.id, it);
      if (it.k === 'tool') toolIds.add(it.id);
    }
    const deniedIds = new Set(d.items.filter((it) => it.k === 'denied' && toolIds.has(it.toolUseId)).map((it) => it.toolUseId));
    const lastIdx = d.items.length - 1;
    const firstIdx = Math.max(0, d.items.length - d.limit); // 只渲染最近 d.limit 条
    const rows = [];
    if (firstIdx > 0) rows.push(`<li class="tl-item k-quiet" data-key="tl-earlier"><span class="tl-node">${ic('clock')}</span><div class="tl-content"><button class="link" data-action="tl-earlier">显示更早的 ${firstIdx} 条</button></div></li>`);
    d.items.forEach((it, idx) => {
      if (idx < firstIdx) return;
      const key = esc(`e:${d.runId}:${it._id}`);
      const open = S.open.has(key);
      const time = it.ts ? `<span class="tl-time">${clock(it.ts)}</span>` : '';
      const li = (cls, node, head, detail = '', toggle = false) => `
        <li class="tl-item ${cls}${open ? ' open' : ''}" data-key="${key}">
          <span class="tl-node">${ic(node)}</span>
          <div class="tl-content">
            ${toggle ? `<button class="tl-head" data-action="toggle" data-id="${key}" aria-expanded="${open}">${head}${time}${ic('chev', 'xs tl-caret')}</button>` : `<div class="tl-head">${head}${time}</div>`}
            ${detail}
          </div>
        </li>`;
      switch (it.k) {
        case 'init': {
          const head = `<span class="tl-title">开始 · ${esc(prettyModel(it.model))} · ${esc(it.permissionMode || '')}</span>`;
          const detail = open ? `<div class="tl-detail"><dl class="kv"><dt>会话</dt><dd class="mono">${esc(it.sessionId || '')}</dd><dt>目录</dt><dd class="mono">${esc(it.cwd || '')}</dd><dt>工具</dt><dd>${esc(String(it.tools || 0))} 个</dd>${it.version ? `<dt>版本</dt><dd>Claude Code ${esc(it.version)}</dd>` : ''}${it.mcp && it.mcp.length ? `<dt>MCP</dt><dd>${esc(it.mcp.join('、'))}</dd>` : ''}</dl></div>` : '';
          rows.push(li('k-quiet', 'play', head, detail, true));
          break;
        }
        case 'thinking': {
          if (!S.showThinking) break;
          const active = isRun && idx === lastIdx;
          const dur = it.tsEnd && it.ts ? Math.max(0, it.tsEnd - it.ts) : null;
          const txt = active ? `思考中 · 约 ${fmtTok(it.tokens)} tokens` : `思考${dur != null && dur >= 1 ? ` ${fmtDur(dur)}` : ''} · 约 ${fmtTok(it.tokens)} tokens`;
          rows.push(li(`k-quiet k-thinking${active ? ' active' : ''}`, 'spark', `<span class="tl-title${active ? ' shimmer' : ''}">${txt}</span>`));
          break;
        }
        case 'thought':
          if (!S.showThinking) break;
          rows.push(li('k-quiet', 'spark', '<span class="tl-title">思考内容</span>', `<div class="tl-detail"><div class="md muted">${esc(it.text)}</div></div>`));
          break;
        case 'text':
          rows.push(`
            <li class="tl-item k-text" data-key="${key}">
              <span class="tl-node">${ic('chat')}</span>
              <div class="tl-content"><div class="tl-body">${md(it.text, key)}</div></div>
            </li>`);
          break;
        case 'tool': {
          const res = results.get(it.id);
          const [arg, full] = toolArg(it.name, it.input);
          const pending = !res && isRun;
          const err = res && res.error;
          const denied = deniedIds.has(it.id);
          const head = `<span class="tl-title${pending ? ' shimmer' : ''}" title="${esc(full)}"><b>${esc(it.name)}</b><span class="tl-arg">${esc(arg)}</span></span>${denied ? '<span class="tl-flag">被拒绝</span>' : err ? '<span class="tl-flag">出错</span>' : ''}`;
          const detail = open ? `
            <div class="tl-detail">
              ${renderToolInput(it.name, it.input)}
              ${res ? `<div><div class="tl-sub">${err ? '错误' : '结果'} · ${res.text ? res.text.length : 0} 字</div><pre class="code${err ? ' err' : ''}">${esc(res.text || '（空）')}</pre></div>` : `<div class="tl-sub">${pending ? '等待结果…' : '没有结果'}</div>`}
            </div>` : '';
          rows.push(li(`k-tool${err || denied ? ' err' : ''}${pending ? ' pending' : ''}`, toolIcon(it.name), head, detail, true));
          break;
        }
        case 'result_of':
          if (!toolIds.has(it.id)) rows.push(li('k-quiet', 'tool', `<span class="tl-title">工具结果 · ${(it.text || '').length} 字</span>`, open ? `<div class="tl-detail"><pre class="code">${esc(it.text || '')}</pre></div>` : '', true));
          break;
        case 'denied':
          if (!deniedIds.has(it.toolUseId)) rows.push(li('k-alert', 'shield', `<span class="tl-title">权限拒绝 · ${esc(it.tool || '')}</span>`, open ? `<div class="tl-detail"><div class="tl-sub">${esc(it.message || '')}</div></div>` : '', true));
          break;
        case 'retry':
          rows.push(li('k-quiet', 'alert', `<span class="tl-title">API 重试 · 第 ${esc(String(it.attempt || '?'))} 次${Number(it.delayMs) > 0 ? `，${(Number(it.delayMs) / 1000).toFixed(1)}s 后` : ''}</span>`));
          break;
        case 'limit':
          rows.push(li('k-alert', 'alert', `<span class="tl-title">触发额度限制 · ${esc(it.type || '')}</span>`));
          break;
        case 'final': {
          const u = it.usage || {};
          const think = u.output_tokens_details && u.output_tokens_details.thinking_tokens;
          const ok = !it.isError && it.subtype === 'success';
          const parts = [
            it.turns != null ? `${it.turns} 轮` : '', it.durationMs ? fmtDur(it.durationMs / 1000) : '', it.costUsd ? fmtCost(it.costUsd) : '',
            u.output_tokens != null ? `输出 ${fmtTok(u.output_tokens)}${think ? `（思考 ${fmtTok(think)}）` : ''}` : '',
            u.cache_read_input_tokens ? `缓存读 ${fmtTok(u.cache_read_input_tokens)}` : '',
          ].filter(Boolean).join(' · ');
          rows.push(`
            <li class="tl-item k-final${ok ? '' : ' k-alert'}" data-key="${key}">
              <span class="tl-node">${ic(ok ? 'flag' : 'alert')}</span>
              <div class="tl-content">
                <div class="tl-head"><span class="tl-title"><b>${ok ? '结束' : `结束：${esc(it.subtype || '失败')}`}</b></span>${time}</div>
                <div class="tl-final">${esc(parts)}</div>
              </div>
            </li>`);
          break;
        }
        default:
          rows.push(li('k-quiet', 'tool', `<span class="tl-title">${esc(it.text || it.k)}</span>`));
      }
    });
    const last = d.items[lastIdx];
    const working = isRun && (!last || (last.k !== 'thinking' && !(last.k === 'tool' && !results.has(last.id))));
    const toolCount = d.items.filter((x) => x.k === 'tool').length;
    return `
      <div class="tl-tools">
        <label class="toggle"><input type="checkbox" data-change="show-thinking"${S.showThinking ? ' checked' : ''}>思考</label>
        ${isRun ? `<label class="toggle"><input type="checkbox" data-change="tl-follow"${d.follow ? ' checked' : ''}>跟随</label>` : ''}
        <span class="grow"></span>
        ${toolCount ? `<span>${toolCount} 次工具调用</span>` : ''}
      </div>
      ${rows.length ? `<ol class="tl">${rows.join('')}</ol>` : `<div class="empty-mini">${d.run || d.offset ? '还没有事件' : '正在读取…'}</div>`}
      ${working ? '<div class="tl-live"><span class="state live"><span class="pulse"></span></span><span class="shimmer">正在工作…</span></div>' : ''}`;
  }

  // ───────────────────────────── 渲染：设置 ─────────────────────────────

  function renderSettings() {
    const cfg = (S.snap && S.snap.config) || S.cfg || { effort: 'high', model: null };
    const effort = cfg.effort || 'high';
    const model = cfg.model || '';
    const info = S.info || {};
    const desc = (EFFORTS.find(([e]) => e === effort) || EFFORTS[2])[1];
    if (!S.models && !S.modelsLoading) loadModels();
    const list = (S.models && S.models.list) || [];
    const def = list.find((m) => m.value === 'default');
    const defName = def && def.resolvedModel ? prettyModel(def.resolvedModel) : '';
    const cur = model ? list.find((m) => m.value === model) : null;
    const isCustom = !!model && !cur;
    const items = [
      { value: '', label: '跟随 Claude Code', sub: defName ? `账号当前的默认模型，目前是 ${defName}` : '账号当前的默认模型', selected: !model },
      { sep: true },
      ...list.filter((m) => m.value !== 'default').map((m) => ({ value: m.value, label: m.displayName || m.value, sub: m.description || m.resolvedModel || '', selected: m.value === model, title: m.resolvedModel || m.value })),
      ...(list.length ? [{ sep: true }] : []),
      { value: '@custom', label: isCustom ? `自定义：${model}` : '自定义模型名…', icon: 'edit', selected: isCustom },
    ];
    const trigText = !model ? `跟随 Claude Code${defName ? ` · ${defName}` : ''}` : cur ? cur.displayName || model : model;
    const target = model ? cur : def;
    const targetName = target ? (model ? target.displayName : defName) || '' : '';
    let effortNote = '';
    if (target && target.supportsEffort === false) effortNote = `${targetName} 不支持调节思考强度，这一项对它不起作用。`;
    else if (target && Array.isArray(target.supportedEffortLevels) && target.supportedEffortLevels.length && !target.supportedEffortLevels.includes(effort)) {
      effortNote = `${targetName} 只支持 ${target.supportedEffortLevels.join(' / ')}。`;
    }
    const m = S.models;
    const src = S.modelsLoading ? '正在向 Claude Code 读取模型列表…'
      : m && m.error && !list.length ? `读取模型列表失败：${m.error}`
      : m ? `列表来自 Claude Code${m.fetchedAt ? ` · ${shortTime(m.fetchedAt)} 读取` : ''}` : '';
    return `
      <section class="set">
        <h2 class="set-h">默认思考强度</h2>
        <div class="effort" role="radiogroup" aria-label="默认思考强度">
          ${EFFORTS.map(([e, tip], i) => `
            <button role="radio" aria-checked="${e === effort}" data-action="effort" data-value="${e}" title="${esc(tip)}">
              <span class="bars">${[4, 6, 8, 11, 14].map((h, k) => `<i class="${k <= i ? 'on' : ''}" style="height:${h}px"></i>`).join('')}</span>
              <span class="effort-name">${e}</span>
            </button>`).join('')}
        </div>
        <p class="hint">${esc(desc)}${effortNote ? `<br><span class="note">${esc(effortNote)}</span>` : ''}</p>
      </section>
      <section class="set">
        <h2 class="set-h">默认模型</h2>
        ${dropdown('model', `<span class="ellipsis">${esc(trigText)}</span>`, items, { cls: 'wide', label: '默认模型' })}
        ${cur && cur.description ? `<p class="hint">${esc(cur.description)}<span class="mono faint"> · ${esc(cur.resolvedModel || cur.value)}</span></p>` : ''}
        ${S.customModelOpen || isCustom ? `
          <div class="custom-model">
            <label class="field"><input data-keep data-input="custom-model" placeholder="完整模型名，如 claude-opus-5-5" value="${esc(isCustom ? model : '')}"></label>
            <button class="btn" data-action="model-save">保存</button>
          </div>` : ''}
        ${src ? `<p class="src">${esc(src)}${S.modelsLoading ? '' : '<button data-action="models-refresh">重新读取</button>'}</p>` : ''}
      </section>
      <div class="foot">
        对之后派出的工人生效；派活时写了 <code>--effort</code> / <code>--model</code> 的以命令为准。<button data-action="reset-config">恢复默认</button><br>
        面板 ${esc(info.version || '—')} · ${info.ccbExists ? 'ccb.py 已连接' : '<span style="color:var(--cc-bad)">找不到 ccb.py</span>'}
      </div>`;
  }

  /** 模型列表：Claude Code 账号实际可选的模型（服务端缓存 24 小时） */
  async function loadModels(refresh = false) {
    if (S.modelsLoading) return;
    S.modelsLoading = true;
    invalidate();
    try {
      const j = await getJSON('/api/models', refresh ? { refresh: 1 } : {});
      S.models = { list: Array.isArray(j.models) ? j.models : [], fetchedAt: j.fetchedAt || null, error: j.error || null };
      if (refresh && !j.error) toast(`已读取 ${S.models.list.length} 个模型`);
    } catch (e) {
      S.models = { list: (S.models && S.models.list) || [], fetchedAt: S.models && S.models.fetchedAt, error: e.message || String(e) };
    }
    S.modelsLoading = false;
    invalidate();
  }

  async function saveConfig(patch, okMsg) {
    try {
      const j = await postJSON('/api/config', patch);
      S.cfg = j.defaults;
      if (S.snap) S.snap.config = j.defaults;
      S.etag = null;
      toast(okMsg || '已保存');
    } catch (e) {
      toast(`保存失败：${e.message}`, true);
    }
    invalidate();
  }

  // ───────────────────────────── 交互 ─────────────────────────────

  /** 聚焦展开菜单里的一项；exact=false 时优先聚焦已选中的那一项 */
  function focusMenuItem(i, exact = false) {
    const items = [...appEl.querySelectorAll('.dd.open .menu-item')];
    if (!items.length) return;
    const on = exact ? null : items.find((x) => x.classList.contains('is-on'));
    (on || items[Math.max(0, Math.min(items.length - 1, i))]).focus();
  }
  async function pickMenu(id, v) {
    S.menu = null;
    const back = () => requestAnimationFrame(() => { const b = appEl.querySelector(`.dd[data-dd="${CSS.escape(id)}"] .dd-btn`); if (b) b.focus(); });
    switch (id) {
      case 'where':
        if (v === '@follow') {
          S.follow = true;
          S.followAt = 0;
          toast('已切换为跟随当前对话');
        } else if (v.startsWith('t:')) {
          setTeam(v.slice(2), true);
        } else if (v.startsWith('p:')) {
          const changed = !samePath(v.slice(2), S.project);
          setProject(v.slice(2), true);
          if (changed) S.team = ''; // 新项目的数据到了以后由 ensureTeam 选最近活动的团队
        }
        pollNow();
        break;
      case 'board-agent': S.boardAgent = v; break;
      case 'runs-name': S.runsName = v; break;
      case 'runs-state': S.runsState = v; break;
      case 'model':
        if (v === '@custom') {
          S.customModelOpen = true;
          invalidate();
          requestAnimationFrame(() => { const i = appEl.querySelector('input[data-input="custom-model"]'); if (i) i.focus(); });
          return;
        }
        S.customModelOpen = false;
        await saveConfig({ model: v || null }, v ? `默认模型：${modelName(v)}` : '默认模型：跟随 Claude Code');
        break;
      default: break;
    }
    invalidate();
    back();
  }
  /** 点击额度：让服务端立即重新查询（约 30 秒，不消耗额度） */
  async function askQuota() {
    const q = S.snap && S.snap.quota;
    if (q && q.refreshing) { toast('正在查询额度…'); return; }
    if (Date.now() - S.quotaAsked < 20000) return;
    S.quotaAsked = Date.now();
    try {
      await postJSON('/api/usage', { force: true });
      toast('正在向 Claude Code 查询额度，约半分钟');
    } catch (e) {
      toast(`查询失败：${e.message}`, true);
    }
    pollNow();
  }

  function setTab(tab) {
    if (S.detail) { S.detail = null; clearTimeout(detailTimer); }
    if (tab !== S.tab) {
      S.scrollPos[S.tab] = window.scrollY;
      S.tab = tab;
      store.set('tab', tab);
      S.pendingScroll = tab === 'board' ? 'bottom' : { y: S.scrollPos[tab] || 0 };
      if (tab === 'board') { S.newPosts = 0; loadBoard().then(invalidate).catch(() => {}); }
    }
    invalidate();
  }

  let confirmTimer;
  async function doStop(el) {
    const key = el.dataset.key;
    if (S.confirmStop !== key) {
      S.confirmStop = key;
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => { S.confirmStop = null; invalidate(); }, 4000);
      invalidate();
      return;
    }
    S.confirmStop = null;
    toast(`正在停止 ${el.dataset.name}…`);
    try {
      const r = await postJSON('/api/stop', { project: S.project, team: el.dataset.team, name: el.dataset.name });
      toast(r.message || (r.ok ? '已停止' : '停止失败'), !r.ok);
    } catch (e) {
      toast(`停止失败：${e.message}`, true);
    }
    pollNow();
    if (S.detail) detailLoop();
  }

  async function doSend() {
    const text = S.composer.trim();
    if (!text || S.sending) return;
    if (!inHost()) { toast('在 Antigravity 里打开面板后才能给协调者留言'); return; }
    S.sending = true;
    invalidate();
    try {
      await sc().agent.sendMessage(`【来自 cc-for-agy 面板】${text}`);
      S.composer = '';
      const ta = appEl.querySelector('textarea[data-input="composer"]');
      if (ta) ta.value = '';
      toast('已发给协调者');
    } catch (e) {
      toast(`发送失败：${e.message}`, true);
    }
    S.sending = false;
    invalidate();
  }

  function gotoPost(seq) {
    const n = Number(seq);
    if (S.detail) { S.detail = null; clearTimeout(detailTimer); }
    if (S.tab !== 'board') { S.scrollPos[S.tab] = window.scrollY; S.tab = 'board'; store.set('tab', 'board'); }
    S.boardQ = '';
    S.boardAgent = '';
    S.boardLimit = Math.max(S.boardLimit, S.board.posts.length); // 确保目标帖子被渲染
    const q = appEl.querySelector('input[data-input="board-q"]');
    if (q) q.value = '';
    S.flashSeq = n;
    S.pendingScroll = { seq: n };
    loadBoard().then(() => { S.pendingScroll = { seq: n }; invalidate(); }).catch(() => {});
    setTimeout(() => { if (S.flashSeq === n) { S.flashSeq = null; invalidate(); } }, 1600);
    invalidate();
  }

  document.addEventListener('click', async (e) => {
    const link = e.target.closest('.md-link');
    if (link && appEl.contains(link)) {
      e.preventDefault();
      const href = link.getAttribute('data-href');
      if (href && /^https:\/\//i.test(href)) window.open(href, '_blank', 'noopener,noreferrer');
      return;
    }
    if (S.menu && !e.target.closest(`.dd[data-dd="${CSS.escape(S.menu)}"]`)) { S.menu = null; invalidate(); }
    const el = e.target.closest('[data-action]');
    if (!el || !appEl.contains(el)) return;
    switch (el.dataset.action) {
      case 'menu': {
        const id = el.dataset.menu;
        S.menu = S.menu === id ? null : id;
        S.menuFit = null;
        invalidate();
        if (S.menu) requestAnimationFrame(() => focusMenuItem(0));
        break;
      }
      case 'pick': await pickMenu(el.dataset.menu, el.dataset.value || ''); break;
      case 'quota': await askQuota(); break;
      case 'models-refresh': loadModels(true); break;
      case 'tab': setTab(el.dataset.tab); break;
      case 'open-run': if (el.dataset.run) openRun(el.dataset.team, el.dataset.run); break;
      case 'back': closeRun(); break;
      case 'sub':
        if (S.detail) {
          S.detail.sub = el.dataset.sub;
          S.pendingScroll = el.dataset.sub === 'timeline' && RUNNING.has(S.detail.state) ? 'bottom' : { y: 0 };
          invalidate();
        }
        break;
      case 'toggle': {
        const k = el.dataset.id;
        if (S.open.has(k)) S.open.delete(k); else S.open.add(k);
        invalidate();
        break;
      }
      case 'stop': await doStop(el); break;
      case 'message': {
        S.composer = `@${el.dataset.name} `;
        setTab('board');
        requestAnimationFrame(() => {
          const t = appEl.querySelector('textarea[data-input="composer"]');
          if (t && !t.disabled) { t.value = S.composer; t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
        });
        break;
      }
      case 'send': await doSend(); break;
      case 'copy': {
        const ok = await copyText(el.dataset.copy ? (S.copyStore.get(el.dataset.copy) || '') : (el.dataset.text || ''));
        toast(ok ? '已复制' : '复制失败，请手动选择', !ok);
        break;
      }
      case 'open-file': openFile(el.dataset.uri); break;
      case 'goto-post': gotoPost(el.dataset.seq); break;
      case 'more': {
        const k = `${S.board.key}:${el.dataset.seq}`;
        if (S.expandedPosts.has(k)) S.expandedPosts.delete(k); else S.expandedPosts.add(k);
        invalidate();
        break;
      }
      case 'earlier': S.boardLimit += 200; invalidate(); break;
      case 'tl-earlier': if (S.detail) { S.detail.limit += 400; invalidate(); } break;
      case 'jump': S.newPosts = 0; S.pendingScroll = 'bottom'; invalidate(); break;
      case 'project': setProject(el.dataset.path); pollNow(); invalidate(); break;
      case 'effort': await saveConfig({ effort: el.dataset.value }, `默认思考强度：${el.dataset.value}`); break;
      case 'model-save': {
        const i = appEl.querySelector('input[data-input="custom-model"]');
        const v = i ? i.value.trim() : '';
        if (!v) { toast('请输入模型名', true); break; }
        S.customModelOpen = false;
        await saveConfig({ model: v }, `默认模型：${v}`);
        break;
      }
      case 'reset-config': S.customModelOpen = false; await saveConfig({ reset: true }, '已恢复默认'); break;
      case 'reload': location.reload(); break;
      default: break;
    }
  });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.dataset.input) return;
    if (el.dataset.input === 'composer') {
      S.composer = el.value;
      autoGrow();
      const btn = appEl.querySelector('.send');
      if (btn) btn.disabled = !(inHost() && S.composer.trim() && !S.sending);
    } else if (el.dataset.input === 'board-q') {
      S.boardQ = el.value;
      invalidate();
    }
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.dataset.change) return;
    switch (el.dataset.change) {
      case 'show-thinking': S.showThinking = el.checked; store.set('showThinking', el.checked); break;
      case 'tl-follow': if (S.detail) { S.detail.follow = el.checked; if (el.checked) S.pendingScroll = 'bottom'; } break;
      default: break;
    }
    invalidate();
  });

  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (S.menu) {
      const id = S.menu;
      if (e.key === 'Escape') {
        e.preventDefault();
        S.menu = null;
        invalidate();
        requestAnimationFrame(() => { const b = appEl.querySelector(`.dd[data-dd="${CSS.escape(id)}"] .dd-btn`); if (b) b.focus(); });
        return;
      }
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        e.preventDefault();
        const items = [...appEl.querySelectorAll('.dd.open .menu-item')];
        const i = items.indexOf(document.activeElement);
        const n = items.length;
        if (n) focusMenuItem(e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n, true);
        return;
      }
      if (e.key === 'Tab') { S.menu = null; invalidate(); }
    } else if (el instanceof HTMLElement && el.classList.contains('dd-btn') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      S.menu = el.dataset.menu;
      S.menuFit = null;
      invalidate();
      requestAnimationFrame(() => focusMenuItem(0));
      return;
    }
    if (el instanceof HTMLElement && el.dataset.input === 'composer' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      doSend();
      return;
    }
    if (e.key === 'Escape' && S.detail && !(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) { closeRun(); return; }
    if (el instanceof HTMLElement && el.classList.contains('tab') && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      const tabs = [...appEl.querySelectorAll('.tab')];
      const next = tabs[(tabs.indexOf(el) + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      setTab(next.dataset.tab);
      requestAnimationFrame(() => { const t = appEl.querySelector(`.tab[data-tab="${next.dataset.tab}"]`); if (t) t.focus(); });
      return;
    }
    if (el instanceof HTMLElement && el.classList.contains('worker') && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      if (el.dataset.run) openRun(el.dataset.team, el.dataset.run);
    }
  });

  window.addEventListener('scroll', () => {
    if (S.tab === 'board' && !S.detail && S.newPosts && nearBottom()) { S.newPosts = 0; invalidate(); }
  }, { passive: true });

  document.addEventListener('visibilitychange', () => { if (!document.hidden) { poll(); if (S.detail) detailLoop(); } });

  // ───────────────────────────── 启动 ─────────────────────────────

  async function init() {
    applyStandaloneTheme();
    syncTheme();
    new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    // 切换工作区（通常意味着换了对话）：手动选择作废，恢复跟随
    if (sc() && sc().onWorkspaceChange) sc().onWorkspaceChange(() => { S.projectsAt = 0; S.followAt = 0; if (!S.pinnedProject) { S.follow = true; poll(); } });
    try { S.info = await getJSON('/api/info'); S.build = (S.info && S.info.build) || null; } catch { S.info = null; }
    try { S.cfg = (await getJSON('/api/config')).defaults; } catch { S.cfg = null; }
    // 深链：?tab=board|runs|settings|members、?team=xxx、?run=<runId>（可在聊天里直接链到某次运行）
    const qTab = params.get('tab');
    if (['members', 'board', 'runs', 'settings'].includes(qTab)) S.tab = qTab;
    if (params.get('team')) S.team = params.get('team');
    await poll();
    loadModels(); // 读缓存很快；第一次要向 Claude Code 查询约 3 秒，后台进行
    const qRun = params.get('run');
    if (qRun && S.snap && S.snap.teams) {
      const t = S.snap.teams.find((x) => x.runs.some((r) => r.runId === qRun));
      if (t) {
        setTeam(t.name, false);
        openRun(t.name, qRun);
        const sub = params.get('sub');
        if (['timeline', 'prompt', 'result', 'meta'].includes(sub)) S.detail.sub = sub;
      }
    }
    setInterval(tick, 1000);
  }
  init();
})();
