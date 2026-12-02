'use strict';
/* global Terminal, FitAddon, cc */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : String(k));
  return e;
};

let config = null;
let remoteSessions = [];
const tabs = new Map(); // id(session name) -> tab
let activeView = 'welcome';
let lastTermTab = null; // file manager opens in this tab's project dir

function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show ' + kind;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = ''; }, kind === 'err' ? 6000 : 2500);
}
const errMsg = (e) => String(e && e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const sessionName = (key, task) => (task ? `cc-${key}--${task}` : `cc-${key}`);
function parseSession(name) {
  const m = name.match(/^cc-(.+?)(?:--(.+))?$/);
  return m ? { key: m[1], task: m[2] || null } : null;
}
const projectByKey = (k) => config.projects.find((p) => p.key === k);

// ================================================================ views & tabs
function showView(view) {
  activeView = view;
  if (tabs.has(view)) lastTermTab = view;
  for (const v of $$('.view')) v.classList.toggle('active', v.id === 'view-' + view || v.dataset.tab === view);
  for (const t of $$('#tabs .tab')) t.classList.toggle('active', t.dataset.view === view);
  for (const n of $$('#side .nav[data-view]')) n.classList.toggle('active', n.dataset.view === view);
  renderProjects();
  const tab = tabs.get(view);
  if (tab) { cc.focusWindow(); requestAnimationFrame(() => { fitTab(tab); tab.term.focus(); }); }
  if (view === 'files') Files.onShow();
  if (view === 'usage') Usage.load();
  persistTabs();
}

function renderTabs() {
  const bar = $('#tabs');
  bar.replaceChildren(
    el('div', { class: 'tab fixed', 'data-view': 'files', onclick: () => showView('files') }, '📁 文件'),
    el('div', { class: 'tab fixed', 'data-view': 'usage', onclick: () => showView('usage') }, '📊 用量'),
    el('div', { class: 'tab-sep' }),
    ...[...tabs.values()].map((t) => el('div', {
      class: 'tab', 'data-view': t.id, title: `${t.id}  ${t.dir}`,
      onclick: () => showView(t.id),
      onauxclick: (e) => { if (e.button === 1) closeTab(t.id); },
    }, el('span', { class: 'dot ' + t.state }), t.label, el('span', { class: 'x', title: '关闭标签：只断开连接，VPS 上的会话继续运行', onclick: (e) => { e.stopPropagation(); closeTab(t.id); } }, '×'))),
  );
  for (const t of $$('#tabs .tab')) t.classList.toggle('active', t.dataset.view === activeView);
}

function persistTabs() {
  if (!config) return;
  cc.config.setTabs({
    tabs: [...tabs.values()].map(({ id, key, task, dir, startCmd, label, shell }) => ({ id, key, task, dir, startCmd, label, shell })),
    active: activeView,
  });
}

// Plain shell tabs, each in its own tmux session cc-ssh-1, cc-ssh-2, … (persist like project tabs).
const SSH_RE = /^cc-ssh-(\d+)$/;
const sshLabel = (id) => `💻 SSH ${id.match(SSH_RE)[1]}`;
// Re-attach the first existing shell session that has no tab; otherwise create the next free one.
function openShellTab() {
  const existing = remoteSessions.map((s) => s.name).filter((n) => SSH_RE.test(n) && !tabs.has(n))
    .sort((a, b) => a.match(SSH_RE)[1] - b.match(SSH_RE)[1]);
  if (existing.length) return openTab({ shell: true, id: existing[0] });
  const taken = new Set([...tabs.keys(), ...remoteSessions.map((s) => s.name)]);
  let n = 1;
  while (taken.has(`cc-ssh-${n}`)) n++;
  openTab({ shell: true, id: `cc-ssh-${n}` });
}

function openTab(spec, focus = true) {
  // spec: { key, task, dir, startCmd, label } or { shell: true, id, label }
  const id = spec.shell ? (SSH_RE.test(spec.id) ? spec.id : 'cc-' + spec.id) : sessionName(spec.key, spec.task);
  if (tabs.has(id)) { if (focus) showView(id); return; }
  const proj = spec.shell ? null : projectByKey(spec.key);
  const tab = spec.shell ? {
    id, key: null, task: null, dir: '~', startCmd: '', label: sshLabel(id), shell: true, state: 'connecting',
  } : {
    id, key: spec.key, task: spec.task || null,
    dir: spec.dir || (proj && proj.dir) || '~',
    startCmd: spec.startCmd ?? (proj && proj.startCmd) ?? 'claude',
    label: spec.label || (spec.task ? `${spec.key} · ${spec.task}` : spec.key),
    state: 'connecting',
  };
  const view = el('section', { class: 'view term-view', 'data-tab': id });
  const status = el('div', { class: 'term-status' });
  const host = el('div', { class: 'term-host' });
  // Clear the conversation context: /clear for Claude Code, /new for Codex.
  // Decide at click time from what actually runs in the pane (falls back to the start command).
  const clearBtn = el('button', {
    class: 'mini', title: '清空对话上下文（Claude 发 /clear，Codex 发 /new）',
    onclick: async () => {
      if (tab.state !== 'connected') return toast('还没连上', 'err');
      await refreshSessions();
      const running = (remoteSessions.find((s) => s.name === id) || {}).cmd || '';
      const what = /codex/i.test(running) ? 'codex' : /claude/i.test(running) ? 'claude'
        : /\bcodex\b/.test(tab.startCmd) ? 'codex' : /\bclaude\b/.test(tab.startCmd) ? 'claude' : '';
      if (!what) return toast(`这个会话里跑的是 ${running || '未知程序'}，不是 claude/codex`, 'err');
      cc.term.input(id, what === 'codex' ? '/new' : '/clear');
      setTimeout(() => cc.term.input(id, '\r'), 150); // let the slash-command menu settle first
      tab.term.focus();
    },
  }, '🧹 清空');
  const bar = tab.shell ? el('div', { class: 'term-bar' },
    el('span', { class: 'term-title' }, tab.label),
    el('span', { class: 'muted small' }, `${config.username}@${config.host} · ${id}`),
    el('span', { class: 'spacer' }),
    el('button', { class: 'mini', title: '断开并重新连接', onclick: () => cc.term.reconnect(id) }, '⟳ 重连'),
    el('button', { class: 'mini', title: '把剪贴板里的截图上传到 VPS，并把路径填进终端', onclick: () => pasteImage(tab) }, '🖼 粘贴截图'),
    el('button', { class: 'mini', title: '选 Windows 文件上传到 VPS，并把路径填进终端', onclick: () => pickUpload(tab) }, '📎 发送文件'),
    el('button', { class: 'mini danger', title: '结束 VPS 上的这个 tmux 会话（shell 会退出）', onclick: () => killSession(id) }, '⏻ 结束会话'),
  ) : el('div', { class: 'term-bar' },
    el('span', { class: 'term-title' }, tab.label),
    el('span', { class: 'muted small' }, `${id} · ${tab.dir}`),
    el('span', { class: 'spacer' }),
    clearBtn,
    el('button', { class: 'mini', title: '断开并重新连接', onclick: () => cc.term.reconnect(id) }, '⟳ 重连'),
    el('button', { class: 'mini', title: '把剪贴板里的截图上传到 VPS，并把路径填进对话', onclick: () => pasteImage(tab) }, '🖼 粘贴截图'),
    el('button', { class: 'mini', title: '选 Windows 文件上传到 VPS，并把路径填进对话', onclick: () => pickUpload(tab) }, '📎 发送文件'),
    el('button', { class: 'mini', title: '在文件传输里打开该项目目录', onclick: () => { Files.gotoRemote(tab.dir); showView('files'); } }, '📁 项目文件'),
    el('button', { class: 'mini danger', title: '结束 VPS 上的这个 tmux 会话（里面的 claude/codex 会退出）', onclick: () => killSession(id) }, '⏻ 结束会话'),
  );
  view.append(bar, host, status);
  $('#views').append(view);
  tab.view = view; tab.statusEl = status; tab.host = host;

  const term = new Terminal({
    fontFamily: '"Cascadia Mono", Consolas, "Microsoft YaHei Mono", "Microsoft YaHei", monospace',
    fontSize: config.fontSize || 14,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: true,
    macOptionIsMeta: true,
    rightClickSelectsWord: false,
    theme: { background: '#0f1115', foreground: '#d8dbe2', cursor: '#e6e6e6', selectionBackground: '#3a4a6a' },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  tab.term = term; tab.fit = fit;

  term.onData((d) => cc.term.input(id, d));
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    const k = ev.key.toLowerCase();
    if (ev.ctrlKey && k === 'c' && (ev.shiftKey || term.hasSelection())) {
      if (term.hasSelection()) { navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); }
      ev.preventDefault();
      return false;
    }
    // Shift+Enter -> ESC CR (Meta+Enter): survives ssh+tmux, and Claude Code / Codex insert a newline for it.
    if (ev.key === 'Enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey && !tab.shell) {
      cc.term.input(id, '\x1b\r');
      ev.preventDefault();
      return false;
    }
    // Ctrl+V / Ctrl+Shift+V: let the browser fire a native paste event (handled below).
    if (ev.ctrlKey && k === 'v') return false;
    return true;
  });
  // Paste: text goes through xterm; an image-only clipboard gets uploaded.
  host.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const hasText = !!e.clipboardData?.getData('text/plain');
    if (!hasText && items.some((i) => i.type.startsWith('image/'))) {
      e.preventDefault(); e.stopPropagation();
      pasteImage(tab);
    }
  }, true);
  host.addEventListener('contextmenu', async (e) => {
    e.preventDefault();
    if (term.hasSelection()) { navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); toast('已复制'); return; }
    const text = await cc.clipboardText();
    if (text) term.paste(text);
    else if (await cc.clipboardHasImage()) pasteImage(tab);
  });
  // Clicking the terminal always reclaims keyboard focus (works around stuck focus after drag & drop).
  host.addEventListener('mousedown', () => cc.focusWindow(), true);
  // Keep a Shift+drag selection alive: tmux/Claude enable "report all mouse motion", and xterm.js
  // clears the selection on any reported input. While text is selected, don't report plain hovering.
  host.addEventListener('mousemove', (e) => {
    if (e.buttons === 0 && term.hasSelection()) e.stopPropagation();
  }, true);
  // Drop Windows files onto the terminal.
  host.addEventListener('dragover', (e) => { e.preventDefault(); host.classList.add('drop'); });
  host.addEventListener('dragleave', () => host.classList.remove('drop'));
  host.addEventListener('drop', async (e) => {
    e.preventDefault(); host.classList.remove('drop');
    const inner = e.dataTransfer.getData('application/x-ccdeck');
    if (inner) { // dragged from the VPS file pane: just insert the remote paths
      const { from, paths } = JSON.parse(inner);
      if (from === 'r') term.paste(paths.map(quotePath).join(' ') + ' ');
      return;
    }
    const paths = [...e.dataTransfer.files].map((f) => cc.pathForFile(f)).filter(Boolean);
    if (paths.length) sendFiles(tab, paths);
  });

  new ResizeObserver(() => fitTab(tab)).observe(host);
  tabs.set(id, tab);
  renderTabs();
  requestAnimationFrame(() => {
    if (focus) showView(id);
    try { fit.fit(); } catch {}
    cc.term.open(id, { session: id, dir: tab.dir, startCmd: tab.startCmd }, term.cols, term.rows);
  });
}

function fitTab(tab) {
  if (!tab.host.offsetWidth || !tab.host.offsetHeight) return;
  try { tab.fit.fit(); } catch { return; }
  if (tab.term.cols !== tab.lastCols || tab.term.rows !== tab.lastRows) {
    tab.lastCols = tab.term.cols; tab.lastRows = tab.term.rows;
    cc.term.resize(tab.id, tab.term.cols, tab.term.rows);
  }
}

function closeTab(id) {
  const t = tabs.get(id);
  if (!t) return;
  cc.term.close(id);
  t.term.dispose();
  t.view.remove();
  tabs.delete(id);
  renderTabs();
  if (activeView === id) showView(tabs.size ? [...tabs.keys()].pop() : 'welcome');
  else persistTabs();
}

const quotePath = (p) => (/[\s'"$`\\]/.test(p) ? `'${p.replace(/'/g, `'\\''`)}'` : p);

async function pasteImage(tab) {
  try {
    toast('正在上传截图…');
    const p = await cc.inbox.pasteImage(tab.key || 'ssh');
    if (!p) return toast('剪贴板里没有图片', 'err');
    tab.term.paste(quotePath(p) + ' ');
    tab.term.focus();
    toast('截图已上传');
  } catch (e) { toast('上传失败：' + errMsg(e), 'err'); }
}

async function sendFiles(tab, paths) {
  try {
    toast(`正在上传 ${paths.length} 个文件…`);
    const remote = await cc.inbox.upload(tab.key || 'ssh', paths);
    tab.term.paste(remote.map(quotePath).join(' ') + ' ');
    tab.term.focus();
    toast('已上传，路径已填入');
  } catch (e) { toast('上传失败：' + errMsg(e), 'err'); }
}

async function pickUpload(tab) {
  const paths = await cc.pickFiles();
  if (paths && paths.length) sendFiles(tab, paths);
}

cc.term.onData((id, d) => { const t = tabs.get(id); if (t) t.term.write(d); });
cc.term.onStatus((id, state, msg) => {
  const t = tabs.get(id);
  if (!t) return;
  t.state = state;
  t.statusEl.textContent = msg;
  t.statusEl.className = 'term-status ' + (state === 'connected' ? '' : 'show ' + state);
  const dot = $(`#tabs .tab[data-view="${CSS.escape(id)}"] .dot`);
  if (dot) dot.className = 'dot ' + state;
  if (state === 'connected') { setTimeout(() => fitTab(t), 50); setTimeout(refreshSessions, 800); }
  updateConnLine();
});

function updateConnLine() {
  const states = [...tabs.values()].map((t) => t.state);
  const n = states.filter((s) => s === 'connected').length;
  const bad = states.filter((s) => s === 'reconnecting' || s === 'error').length;
  $('#conn-line').textContent = config.host ? `${config.username}@${config.host} · ${n}/${states.length} 已连接${bad ? ` · ${bad} 重连中` : ''}` : '未配置连接';
}

// ================================================================ projects sidebar
async function refreshSessions() {
  if (!config.host) return;
  try { remoteSessions = await cc.sessions.list(); } catch (e) { remoteSessions = []; }
  renderProjects();
}

function renderShells() {
  const names = new Set([...remoteSessions.map((s) => s.name), ...tabs.keys()].filter((n) => SSH_RE.test(n)));
  $('#ssh-sessions').replaceChildren(...[...names].sort((a, b) => a.match(SSH_RE)[1] - b.match(SSH_RE)[1]).map((name) => {
    const open = tabs.get(name);
    const s = remoteSessions.find((x) => x.name === name);
    return el('div', { class: 'sess' + (activeView === name ? ' active' : ''), title: s ? s.cwd : '', onclick: () => openTab({ shell: true, id: name }) },
      el('span', { class: 'dot ' + (open ? open.state : 'idle') }),
      el('span', { class: 'grow' }, sshLabel(name)),
      el('span', { class: 'muted small' }, s ? s.cmd : ''),
      s ? el('span', { class: 'x', title: '结束这个会话（杀掉 VPS 上的 tmux 会话）', onclick: (e) => { e.stopPropagation(); killSession(name); } }, '×') : null);
  }));
}

function renderProjects() {
  if (!config) return;
  renderShells();
  const box = $('#projects');
  box.replaceChildren();
  for (const p of config.projects) {
    const main = sessionName(p.key);
    const sess = remoteSessions.filter((s) => { const ps = parseSession(s.name); return ps && ps.key === p.key; });
    const known = new Set(sess.map((s) => s.name));
    // also show tabs opened locally whose remote session isn't listed yet
    for (const t of tabs.values()) if (t.key === p.key && !known.has(t.id)) sess.push({ name: t.id, pending: true });
    if (!sess.some((s) => s.name === main)) sess.unshift({ name: main, missing: true });
    sess.sort((a, b) => (a.name === main ? -1 : b.name === main ? 1 : a.name.localeCompare(b.name)));

    const rows = sess.map((s) => {
      const ps = parseSession(s.name);
      const open = tabs.get(s.name);
      const label = ps.task ? ps.task : '主对话';
      const meta = s.missing ? '未启动' : s.cmd ? s.cmd : '';
      return el('div', {
        class: 'sess' + (activeView === s.name ? ' active' : ''),
        title: s.cwd || '',
        onclick: () => openTab({ key: p.key, task: ps.task, dir: s.cwd || p.dir }),
      },
      el('span', { class: 'dot ' + (open ? open.state : s.missing ? 'none' : 'idle') }),
      el('span', { class: 'grow' }, label),
      el('span', { class: 'muted small' }, meta),
      !s.missing && !s.pending ? el('span', {
        class: 'x', title: '结束这个会话（杀掉 VPS 上的 tmux 会话）',
        onclick: (e) => { e.stopPropagation(); killSession(s.name); },
      }, '×') : null);
    });
    box.append(el('div', { class: 'proj' },
      el('div', { class: 'proj-head', title: p.dir, onclick: () => openTab({ key: p.key }) },
        el('b', {}, p.name || p.key), el('span', { class: 'muted small' }, p.dir)),
      ...rows,
      el('div', { class: 'sess add', onclick: () => newTask(p) }, '＋ 并行任务')));
  }
}

async function killSession(name) {
  if (!await confirmBox(`结束会话 ${name}？\n\n会杀掉 VPS 上的 tmux 会话（里面的 claude/codex 对话进程会退出）。`)) return;
  try {
    if (tabs.has(name)) closeTab(name);
    await cc.sessions.kill(name);
    toast('已结束 ' + name);
  } catch (e) { toast(errMsg(e), 'err'); }
  refreshSessions();
}

function newTask(p) {
  const dlg = $('#dlg-task');
  $('#t-proj').textContent = p.name || p.key;
  $('#t-name').value = '';
  $('#t-cmd').value = 'claude';
  $('#t-wt').checked = false;
  const upd = () => {
    $('#t-wt-dir').textContent = `${p.dir.replace(/\/+$/, '')}-wt/${$('#t-name').value || '任务名'}`;
    $('#t-wt-hint').hidden = !$('#t-wt').checked;
  };
  $('#t-name').oninput = upd; $('#t-wt').onchange = upd; upd();
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'ok') return;
    const task = $('#t-name').value.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(task)) return toast('任务名只能用英文、数字、_ 和 -', 'err');
    let dir = p.dir;
    if ($('#t-wt').checked) {
      try { toast('正在创建 worktree…'); dir = await cc.worktree.create(p.dir, task); }
      catch (e) { return toast(errMsg(e), 'err'); }
    }
    openTab({ key: p.key, task, dir, startCmd: $('#t-cmd').value });
  };
  dlg.returnValue = '';
  dlg.showModal();
  $('#t-name').focus();
}

// ================================================================ file manager
const fmtSize = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(2) + ' GB');
const fmtTime = (ms) => { if (!ms) return ''; const d = new Date(ms); const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

class Pane {
  constructor(root, kind) {
    this.root = root; this.kind = kind; // 'r' remote | 'l' local
    this.path = null; this.entries = []; this.sel = new Set(); this.anchor = null;
    this.list = $('.list', root); this.pathInput = $('.path', root); this.foot = $('.pane-foot', root);
    this.places = $('.places', root);
    this.showHidden = false;
    $('.act-up', root).onclick = () => this.up();
    $('.act-refresh', root).onclick = () => this.load(this.path);
    $('.act-mkdir', root).onclick = () => this.mkdir();
    $('.act-hidden', root).onchange = (e) => { this.showHidden = e.target.checked; this.render(); };
    const del = $('.act-delete', root); if (del) del.onclick = () => this.del();
    const rev = $('.act-reveal', root); if (rev) rev.onclick = () => cc.lfs.reveal(this.selPaths()[0] || this.path);
    this.pathInput.onkeydown = (e) => { if (e.key === 'Enter') this.load(this.pathInput.value.trim()); };
    this.places.onchange = () => { if (this.places.value) this.load(this.places.value); this.places.selectedIndex = 0; };
    this.list.onkeydown = (e) => {
      if (e.key === 'Backspace') this.up();
      if (e.key === 'a' && e.ctrlKey) { e.preventDefault(); this.visible().forEach((x) => this.sel.add(x.name)); this.render(); }
      if (e.key === 'Delete' && this.kind === 'r') this.del();
      if (e.key === 'F5') this.load(this.path);
    };
    // drop target: other pane, or Windows Explorer (remote pane only)
    this.list.addEventListener('dragover', (e) => { e.preventDefault(); this.list.classList.add('drop'); });
    this.list.addEventListener('dragleave', (e) => { if (!this.list.contains(e.relatedTarget)) this.list.classList.remove('drop'); });
    this.list.addEventListener('drop', (e) => this.onDrop(e, null));
  }
  sep() { return this.kind === 'r' || cc.platform !== 'win32' ? '/' : '\\'; }
  join(dir, name) { return /[\\/]$/.test(dir) ? dir + name : dir + this.sep() + name; }
  parent(p) {
    if (this.kind === 'l' && /^[A-Za-z]:\\?$/.test(p)) return '::drives';
    if (p === '/' || p === '::drives') return p;
    const s = p.replace(/[\\/]+$/, '');
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    if (i < 0) return p;
    const r = s.slice(0, i);
    if (this.kind === 'l' && /^[A-Za-z]:$/.test(r)) return r + '\\';
    return r || '/';
  }
  visible() { return this.entries.filter((e) => this.showHidden || !e.name.startsWith('.')); }
  selPaths() { return [...this.sel].map((n) => this.join(this.path, n)); }
  async load(p) {
    try {
      const r = this.kind === 'r' ? await cc.rfs.list(p) : await cc.lfs.list(p);
      if (r.path !== this.path) { this.sel.clear(); this.anchor = null; }
      this.path = r.path; this.home = r.home;
      this.entries = r.entries.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh'));
      this.pathInput.value = r.path === '::drives' ? '此电脑' : r.path;
      this.render();
    } catch (e) { toast(errMsg(e), 'err'); }
  }
  up() { if (this.path) this.load(this.parent(this.path)); }
  render() {
    const vis = this.visible();
    this.list.replaceChildren(el('div', { class: 'row head' }, el('span', { class: 'n' }, '名称'), el('span', { class: 's' }, '大小'), el('span', { class: 't' }, '修改时间')));
    vis.forEach((e, idx) => {
      const row = el('div', {
        class: 'row' + (this.sel.has(e.name) ? ' sel' : '') + (e.isDir ? ' dir' : ''),
        draggable: 'true',
        onclick: (ev) => this.click(ev, e, idx, vis),
        ondblclick: () => this.open(e),
        ondragstart: (ev) => {
          if (!this.sel.has(e.name)) { this.sel = new Set([e.name]); this.render(); }
          ev.dataTransfer.setData('application/x-ccdeck', JSON.stringify({ from: this.kind, paths: this.selPaths() }));
          ev.dataTransfer.effectAllowed = 'copy';
        },
      },
      el('span', { class: 'n' }, (e.isDir ? '📁 ' : '📄 ') + e.name + (e.isLink ? ' ↪' : '')),
      el('span', { class: 's' }, e.isDir ? '' : fmtSize(e.size)),
      el('span', { class: 't' }, fmtTime(e.mtime)));
      if (e.isDir) {
        row.addEventListener('dragover', (ev) => { ev.preventDefault(); row.classList.add('drop'); });
        row.addEventListener('dragleave', () => row.classList.remove('drop'));
        row.addEventListener('drop', (ev) => { ev.stopPropagation(); row.classList.remove('drop'); this.onDrop(ev, this.join(this.path, e.name)); });
      }
      this.list.append(row);
    });
    const n = this.sel.size;
    this.foot.textContent = `${vis.length} 项` + (n ? ` · 已选 ${n}` : '') + (this.entries.length > vis.length ? ` · ${this.entries.length - vis.length} 个隐藏` : '');
  }
  click(ev, e, idx, vis) {
    if (ev.shiftKey && this.anchor != null) {
      const [a, b] = [Math.min(this.anchor, idx), Math.max(this.anchor, idx)];
      if (!ev.ctrlKey) this.sel.clear();
      for (let i = a; i <= b; i++) this.sel.add(vis[i].name);
    } else if (ev.ctrlKey) {
      this.sel.has(e.name) ? this.sel.delete(e.name) : this.sel.add(e.name);
      this.anchor = idx;
    } else { this.sel = new Set([e.name]); this.anchor = idx; }
    this.render();
    this.list.focus();
  }
  open(e) {
    const p = this.path === '::drives' ? e.name : this.join(this.path, e.name);
    if (e.isDir) return this.load(p);
    if (this.kind === 'l') cc.lfs.open(p);
    else { this.sel = new Set([e.name]); Files.download(); }
  }
  async mkdir() {
    const name = await promptText('新建文件夹名称');
    if (!name) return;
    try { await (this.kind === 'r' ? cc.rfs.mkdir(this.path, name) : cc.lfs.mkdir(this.path, name)); this.load(this.path); }
    catch (e) { toast(errMsg(e), 'err'); }
  }
  async del() {
    const ps = this.selPaths();
    if (!ps.length) return;
    if (!await confirmBox(`在 VPS 上永久删除这 ${ps.length} 项？\n\n${ps.slice(0, 8).join('\n')}${ps.length > 8 ? '\n…' : ''}`)) return;
    try { await cc.rfs.del(ps); this.load(this.path); } catch (e) { toast(errMsg(e), 'err'); }
  }
  onDrop(ev, targetDir) {
    ev.preventDefault();
    this.list.classList.remove('drop');
    const inner = ev.dataTransfer.getData('application/x-ccdeck');
    if (inner) {
      const { from, paths } = JSON.parse(inner);
      if (from === this.kind) return; // same pane: no move support
      return Files.transfer(from === 'r' ? 'download' : 'upload', paths, targetDir || this.path, !targetDir);
    }
    if (this.kind === 'r') {
      const paths = [...ev.dataTransfer.files].map((f) => cc.pathForFile(f)).filter(Boolean);
      if (paths.length) Files.transfer('upload', paths, targetDir || this.path, !targetDir);
    }
  }
}

const Files = {
  r: null, l: null, inited: false, pendingRemote: null, busy: false,
  async init() {
    this.r = new Pane($('#pane-r'), 'r');
    this.l = new Pane($('#pane-l'), 'l');
    $('#btn-download').onclick = () => this.download();
    $('#btn-upload').onclick = () => this.upload();
    const places = await cc.lfs.places();
    this.l.places.replaceChildren(el('option', { value: '' }, '跳转…'), ...places.map(([n, p]) => el('option', { value: p }, n)));
    this.inited = true;
  },
  fillRemotePlaces() {
    this.r.places.replaceChildren(el('option', { value: '' }, '跳转…'), el('option', { value: '~' }, '主目录 ~'),
      el('option', { value: '~/.ccdeck/inbox' }, '收件箱（粘贴/拖入的文件）'),
      ...config.projects.map((p) => el('option', { value: p.dir }, `项目 ${p.name || p.key}  ${p.dir}`)));
  },
  async onShow() {
    if (!this.inited) await this.init();
    this.fillRemotePlaces();
    if (!this.l.path) this.l.load('');
    if (this.pendingRemote) { const p = this.pendingRemote; this.pendingRemote = null; this.r.load(p); }
    else if (!this.r.path && config.host) {
      const t = tabs.get(lastTermTab);
      this.r.load(t ? t.dir : (config.projects[0] && config.projects[0].dir) || '~');
    }
  },
  gotoRemote(dir) { this.pendingRemote = dir; },
  download() { this.transfer('download', this.r.selPaths(), this.l.path, true); },
  upload() { this.transfer('upload', this.l.selPaths(), this.r.path, true); },
  async transfer(kind, paths, dest, checkConflict) {
    if (!paths.length) return toast(kind === 'download' ? '先在左边（VPS）选中要下载的文件' : '先在右边（本机）选中要上传的文件', 'err');
    if (!dest || dest === '::drives') return toast('目标目录无效', 'err');
    if (this.busy) return toast('还有传输在进行中', 'err');
    const target = kind === 'download' ? this.l : this.r;
    if (checkConflict) {
      const names = new Set(target.entries.map((e) => e.name));
      const clash = paths.map((p) => p.split(/[\\/]/).pop()).filter((n) => names.has(n));
      if (clash.length && !await confirmBox(`目标目录已有同名项，将被覆盖：\n${clash.slice(0, 8).join('\n')}${clash.length > 8 ? '\n…' : ''}\n\n继续？`)) return;
    }
    this.busy = true;
    try {
      const r = kind === 'download' ? await cc.xfer.download(paths, dest) : await cc.xfer.upload(paths, dest);
      toast(`${kind === 'download' ? '下载' : '上传'}完成：${r.files} 个文件，${fmtSize(r.bytes)}`);
    } catch (e) { toast('传输失败：' + errMsg(e), 'err'); $('#xfer-bar').textContent = '传输失败：' + errMsg(e); }
    this.busy = false;
    target.load(target.path);
  },
};

cc.xfer.onProgress((p) => {
  const bar = $('#xfer-bar');
  const pct = p.total ? Math.floor((p.bytes / p.total) * 100) : 100;
  const verb = p.kind === 'download' ? '下载' : '上传';
  bar.textContent = p.done ? `${verb}完成 · ${p.files} 个文件 · ${fmtSize(p.total)}` : `${verb}中 ${pct}% · ${p.files}/${p.nfiles} · ${fmtSize(p.bytes)} / ${fmtSize(p.total)} · ${p.name || ''}`;
  bar.style.setProperty('--pct', pct + '%');
  bar.classList.toggle('active', !p.done);
});

// In-page confirm. Native confirm()/alert() leave Electron on Windows unable to take keyboard
// input until the window is re-activated, so never use them.
function confirmBox(message, okText = '确定') {
  return new Promise((resolve) => {
    const d = el('dialog', {}, el('form', { method: 'dialog' },
      el('p', { class: 'confirm-msg' }, message),
      el('div', { class: 'row end' }, el('button', { value: 'cancel' }, '取消'), el('button', { value: 'ok', class: 'primary' }, okText))));
    document.body.append(d);
    d.onclose = () => { resolve(d.returnValue === 'ok'); d.remove(); refocus(); };
    d.showModal();
    $('button.primary', d).focus();
  });
}

// Put keyboard focus back on the active terminal (also re-focuses the web contents itself).
function refocus() {
  const t = tabs.get(activeView);
  if (!t) return;
  cc.focusWindow();
  requestAnimationFrame(() => t.term.focus());
}

function promptText(title) {
  return new Promise((resolve) => {
    const d = el('dialog', {}, el('form', { method: 'dialog' },
      el('h3', {}, title), el('input', { name: 'v', required: true }),
      el('div', { class: 'row end' }, el('button', { value: 'cancel', formnovalidate: true }, '取消'), el('button', { value: 'ok', class: 'primary' }, '确定'))));
    document.body.append(d);
    d.onclose = () => { resolve(d.returnValue === 'ok' ? $('input', d).value.trim() : null); d.remove(); refocus(); };
    d.showModal();
  });
}

// ================================================================ usage
const Usage = {
  loading: false,
  async load() {
    if (this.loading || !config.host) return;
    this.loading = true;
    $('#usage-time').textContent = '查询中…';
    try { this.render(await cc.usage()); $('#usage-time').textContent = '更新于 ' + new Date().toLocaleTimeString(); }
    catch (e) { $('#usage-time').textContent = ''; $('#usage-body').replaceChildren(el('div', { class: 'card err' }, '查询失败：' + errMsg(e))); }
    this.loading = false;
  },
  bar(label, pct, resetMs, note) {
    const now = Date.now();
    const expired = resetMs && resetMs < now;
    const used = expired ? 0 : Math.min(100, Math.max(0, Math.round(pct)));
    const left = 100 - used; // bar shows what's LEFT: colored = remaining, track = used
    const lvl = used >= 90 ? 'crit' : used >= 70 ? 'warn' : 'ok';
    return el('div', { class: 'meter' },
      el('div', { class: 'meter-top' }, el('span', {}, label), el('b', { class: lvl }, expired ? '已重置 · 剩 100%' : `剩 ${left}%`)),
      el('div', { class: 'meter-track' }, el('div', { class: 'meter-fill ' + lvl, style: `width:${left}%` })),
      el('div', { class: 'muted small' }, resetMs ? (expired ? `窗口在 ${fmtTime(resetMs)} 重置过了` : `${rel(resetMs - now)}后重置 · ${fmtTime(resetMs)}`) : '', note ? ' · ' + note : ''));
  },
  render(d) {
    const cards = [];
    // Claude
    const names = { five_hour: '5 小时窗口', seven_day: '7 天 · 全部模型', seven_day_opus: '7 天 · Opus', seven_day_sonnet: '7 天 · Sonnet', seven_day_oauth_apps: '7 天 · 第三方应用' };
    const cl = el('div', { class: 'card' }, el('h3', {}, 'Claude ', el('span', { class: 'muted small' }, d.claude_plan ? `（${d.claude_plan}）` : '')));
    if (d.claude) {
      for (const [k, v] of Object.entries(d.claude)) {
        if (v && typeof v === 'object' && typeof v.utilization === 'number') cl.append(this.bar(names[k] || k, v.utilization, v.resets_at ? Date.parse(v.resets_at) : 0));
      }
      const ex = d.claude.extra_usage;
      if (ex && ex.is_enabled) cl.append(el('div', { class: 'small muted' }, `额外用量：已用 ${ex.used_credits ?? '-'} / ${ex.monthly_limit ?? '-'} ${ex.currency || ''}`));
    } else cl.append(el('div', { class: 'err small' }, d.claude_error || '无数据'));
    cards.push(cl);
    // Codex
    const cx = el('div', { class: 'card' }, el('h3', {}, 'Codex'));
    if (d.codex) {
      const rl = d.codex.rate_limits;
      const win = (w) => (w.window_minutes >= 1440 ? `${Math.round(w.window_minutes / 1440)} 天窗口` : `${Math.round(w.window_minutes / 60)} 小时窗口`);
      for (const w of [rl.primary, rl.secondary]) if (w) cx.append(this.bar(win(w), w.used_percent, (w.resets_at || 0) * 1000));
      const ts = Date.parse(d.codex.timestamp);
      cx.append(el('div', { class: 'small muted' }, `数据来自最近一次 codex 调用（${rel(Date.now() - ts)}前）。Codex 只在使用时记录额度，之后没再用的话这里不会变。`));
      if (rl.credits && rl.credits.has_credits) cx.append(el('div', { class: 'small' }, `credits 余额：${rl.credits.balance}`));
    } else cx.append(el('div', { class: 'err small' }, d.codex_error || '无数据'));
    cards.push(cx);
    $('#usage-body').replaceChildren(...cards);
  },
};
function rel(ms) {
  ms = Math.max(0, ms);
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} 小时 ${m % 60} 分`;
  return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
}

// ================================================================ settings
async function openSettings() {
  const dlg = $('#dlg-settings');
  $('#s-host').value = config.host; $('#s-port').value = config.port; $('#s-user').value = config.username;
  $('#s-key').value = config.keyPath; $('#s-agent').checked = !!config.useAgent;
  $('#s-pass').value = ''; $('#s-pw').value = '';
  $('#s-pass').placeholder = config.hasPassphrase ? '已保存（留空=不修改，填一个空格=清除）' : '没有就留空';
  $('#s-pw').placeholder = config.hasPassword ? '已保存（留空=不修改，填一个空格=清除）' : '用私钥就留空';
  $('#s-mouse').checked = !!config.tmuxMouse; $('#s-font').value = config.fontSize;
  $('#s-test-out').textContent = '';
  const hosts = await cc.config.sshHosts();
  $('#s-import').replaceChildren(el('option', { value: '' }, hosts.length ? '—' : '（没找到 ~/.ssh/config）'), ...hosts.map((h, i) => el('option', { value: i }, `${h.alias}  (${h.username}@${h.host})`)));
  $('#s-import').onchange = () => {
    const h = hosts[$('#s-import').value];
    if (!h) return;
    $('#s-host').value = h.host; $('#s-port').value = h.port; if (h.username) $('#s-user').value = h.username; if (h.keyPath) $('#s-key').value = h.keyPath;
  };
  renderProjEditor(config.projects);
  dlg.returnValue = '';
  dlg.showModal();
}

function renderProjEditor(list) {
  const box = $('#s-projects');
  box.replaceChildren(el('div', { class: 'prow head small muted' }, el('span', {}, '标识'), el('span', {}, '显示名'), el('span', {}, '目录（VPS）'), el('span', {}, '启动命令'), el('span', {})),
    ...list.map((p) => el('div', { class: 'prow' },
      el('input', { class: 'p-key', value: p.key, pattern: '[A-Za-z0-9_]+', required: true }),
      el('input', { class: 'p-name', value: p.name || '' }),
      el('input', { class: 'p-dir', value: p.dir, required: true }),
      el('input', { class: 'p-cmd', value: p.startCmd ?? 'claude' }),
      el('button', { type: 'button', class: 'mini', onclick: (e) => e.target.closest('.prow').remove() }, '×'))));
}

function readProjEditor() {
  return $$('#s-projects .prow:not(.head)').map((r) => ({
    key: $('.p-key', r).value.trim(), name: $('.p-name', r).value.trim(), dir: $('.p-dir', r).value.trim(), startCmd: $('.p-cmd', r).value.trim(),
  })).filter((p) => p.key && p.dir);
}

function settingsPatch() {
  const patch = {
    host: $('#s-host').value.trim(), port: Number($('#s-port').value) || 22, username: $('#s-user').value.trim(),
    keyPath: $('#s-key').value.trim(), useAgent: $('#s-agent').checked,
    tmuxMouse: $('#s-mouse').checked, fontSize: Number($('#s-font').value) || 14,
    projects: readProjEditor(),
  };
  const pp = $('#s-pass').value, pw = $('#s-pw').value;
  if (pp) patch.passphrase = pp.trim() ? pp : '';
  if (pw) patch.password = pw.trim() ? pw : '';
  return patch;
}

function bindSettings() {
  $('#btn-settings').onclick = openSettings;
  $('#s-key-pick').onclick = async () => { const p = await cc.config.pickKey(); if (p) $('#s-key').value = p; };
  $('#s-add-proj').onclick = () => renderProjEditor([...readProjEditor(), { key: '', name: '', dir: '~/', startCmd: 'claude' }]);
  $('#s-resethk').onclick = async () => { await cc.config.resetHostKey(); $('#s-test-out').textContent = '已清除，下次连接会重新记录指纹'; };
  $('#s-test').onclick = async () => {
    const out = $('#s-test-out');
    out.textContent = '连接中…'; out.className = 'small';
    try {
      config = await cc.config.save(settingsPatch());
      const h = await cc.config.test();
      out.textContent = '✓ 连接成功：' + h; out.className = 'small ok';
    } catch (e) { out.textContent = '✗ ' + errMsg(e); out.className = 'small err'; }
  };
  $('#dlg-settings').addEventListener('close', async () => {
    if ($('#dlg-settings').returnValue !== 'ok') return;
    const wasHost = config.host;
    config = await cc.config.save(settingsPatch());
    for (const t of tabs.values()) t.term.options.fontSize = config.fontSize;
    $('#welcome-setup').hidden = !!config.host;
    renderProjects(); updateConnLine();
    if (Files.inited) Files.fillRemotePlaces();
    await refreshSessions();
    if (!wasHost && config.host) openTab({ key: config.projects[0].key });
    else for (const t of tabs.values()) if (t.state !== 'connected') cc.term.reconnect(t.id);
  });
}

// Reconnect offline tabs right away (window focus / network back) instead of waiting for backoff.
// A detached ('ended') tab is only re-attached if its session still exists, so we never
// silently recreate a session that was killed elsewhere.
let reconnecting = false;
async function reconnectOffline() {
  if (reconnecting || !config || !config.host) return;
  reconnecting = true;
  try {
    await refreshSessions();
    const alive = new Set(remoteSessions.map((s) => s.name));
    for (const t of tabs.values()) {
      if (t.state === 'error' || t.state === 'reconnecting' || (t.state === 'ended' && alive.has(t.id))) cc.term.reconnect(t.id);
    }
  } finally { reconnecting = false; }
}

// ================================================================ boot
async function boot() {
  config = await cc.config.get();
  bindSettings();
  $('#btn-refresh-sessions').onclick = refreshSessions;
  $('#btn-ssh').onclick = () => { if (!config.host) return toast('先在「设置」里配置 VPS 连接', 'err'); openShellTab(); };
  // Collapsible sidebar (remembered per machine).
  const setSide = (collapsed) => {
    document.body.classList.toggle('side-collapsed', collapsed);
    try { localStorage.setItem('sideCollapsed', collapsed ? '1' : ''); } catch {}
  };
  try { setSide(localStorage.getItem('sideCollapsed') === '1'); } catch {}
  $('#btn-side').onclick = () => setSide(!document.body.classList.contains('side-collapsed'));
  for (const n of $$('#side .nav[data-view]')) n.onclick = () => showView(n.dataset.view);
  $('#btn-usage-refresh').onclick = () => Usage.load();
  // Stop files dropped outside drop zones from navigating the window.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());
  window.addEventListener('focus', reconnectOffline);
  window.addEventListener('online', reconnectOffline);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reconnectOffline(); });
  setInterval(refreshSessions, 20000);

  renderTabs();
  renderProjects();
  updateConnLine();
  $('#welcome-setup').hidden = !!config.host;
  const saved = config.openTabs && config.openTabs.tabs ? config.openTabs : { tabs: [], active: 'welcome' };
  if (!config.host) { showView('welcome'); openSettings(); return; }
  for (const t of saved.tabs) openTab(t, false);
  showView(saved.active && (tabs.has(saved.active) || ['files', 'usage'].includes(saved.active)) ? saved.active : (tabs.size ? [...tabs.keys()][0] : 'welcome'));
  refreshSessions();
}

boot();
