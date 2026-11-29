'use strict';
// CCDeck main process: SSH terminals (tmux attach), SFTP file transfer, usage dashboard.
const { app, BrowserWindow, ipcMain, clipboard, dialog, safeStorage, shell, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const crypto = require('crypto');
const { Client } = require('ssh2');

// ---------------------------------------------------------------- config
const CONFIG_PATH = () => path.join(app.getPath('userData'), 'config.json');

const DEFAULT_CONFIG = {
  host: '',
  port: 22,
  username: '',
  keyPath: '',
  useAgent: false,
  passphraseEnc: '',
  passwordEnc: '',
  knownHosts: {},
  tmuxMouse: true,
  fontSize: 14,
  projects: [
    { key: 'stare', name: 'stare', dir: '~/stare' },
    { key: 'yland', name: 'yland', dir: '~/yland' },
    { key: 'tool', name: 'tool', dir: '~/work_backup' },
  ],
  openTabs: [],
  localDir: '',
};

let config = null;

function loadConfig() {
  try {
    config = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_PATH(), 'utf8')) };
  } catch {
    config = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    const home = os.homedir();
    for (const k of ['id_ed25519', 'id_ecdsa', 'id_rsa']) {
      const p = path.join(home, '.ssh', k);
      if (fs.existsSync(p)) { config.keyPath = p; break; }
    }
  }
  return config;
}

function saveConfig() {
  fs.mkdirSync(path.dirname(CONFIG_PATH()), { recursive: true });
  fs.writeFileSync(CONFIG_PATH(), JSON.stringify(config, null, 2));
}

function enc(s) {
  if (!s) return '';
  if (safeStorage.isEncryptionAvailable()) return 'e:' + safeStorage.encryptString(s).toString('base64');
  return 'p:' + Buffer.from(s).toString('base64');
}
function dec(s) {
  if (!s) return '';
  try {
    if (s.startsWith('e:')) return safeStorage.decryptString(Buffer.from(s.slice(2), 'base64'));
    if (s.startsWith('p:')) return Buffer.from(s.slice(2), 'base64').toString();
  } catch {}
  return '';
}

// Public view of config for the renderer (no secrets).
function publicConfig() {
  const { passphraseEnc, passwordEnc, knownHosts, ...rest } = config;
  return { ...rest, hasPassphrase: !!passphraseEnc, hasPassword: !!passwordEnc };
}

// Minimal ~/.ssh/config parser so the user can pick an existing Host entry.
function readSshConfigHosts() {
  const p = path.join(os.homedir(), '.ssh', 'config');
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch { return []; }
  const hosts = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+)\s*=?\s*(.+)$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim().replace(/^"|"$/g, '');
    if (k === 'host') {
      cur = { alias: v.split(/\s+/)[0], host: '', port: 22, username: '', keyPath: '' };
      if (!/[*?]/.test(cur.alias)) hosts.push(cur);
    } else if (cur) {
      if (k === 'hostname') cur.host = v;
      else if (k === 'port') cur.port = parseInt(v, 10) || 22;
      else if (k === 'user') cur.username = v;
      else if (k === 'identityfile') cur.keyPath = v.replace(/^~/, os.homedir()).replace(/\//g, path.sep);
    }
  }
  for (const h of hosts) if (!h.host) h.host = h.alias;
  return hosts;
}

// ---------------------------------------------------------------- ssh
let hostKeyProblem = '';

function connectOptions() {
  if (!config.host || !config.username) throw new Error('还没有配置 VPS 连接，请先打开「设置」。');
  const opts = {
    host: config.host,
    port: Number(config.port) || 22,
    username: config.username,
    readyTimeout: 20000,
    keepaliveInterval: 10000,
    keepaliveCountMax: 3,
    hostVerifier: (key) => {
      const fp = 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
      const id = `${config.host}:${opts.port}`;
      const known = config.knownHosts[id];
      if (!known) { config.knownHosts[id] = fp; saveConfig(); return true; }
      if (known === fp) return true;
      hostKeyProblem = `主机密钥与上次不同！\n记录的: ${known}\n现在的: ${fp}\n如果你确认 VPS 重装过，请在设置里点「重置主机指纹」。`;
      return false;
    },
  };
  if (config.keyPath) {
    try { opts.privateKey = fs.readFileSync(config.keyPath); }
    catch (e) { throw new Error(`读不到私钥文件 ${config.keyPath}: ${e.message}`); }
    const pp = dec(config.passphraseEnc);
    if (pp) opts.passphrase = pp;
  }
  const pw = dec(config.passwordEnc);
  if (pw) opts.password = pw;
  if (config.useAgent) opts.agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK;
  return opts;
}

function friendlyError(err) {
  if (hostKeyProblem) { const m = hostKeyProblem; hostKeyProblem = ''; return m; }
  const msg = err && err.message ? err.message : String(err);
  if (/authentication methods failed/i.test(msg)) return '认证失败：检查用户名、私钥或密码。';
  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return '找不到主机（网络或主机名问题）。';
  if (/ECONNREFUSED/.test(msg)) return '连接被拒绝（端口不对或 sshd 未运行）。';
  if (/Timed out|ETIMEDOUT/i.test(msg)) return '连接超时。';
  if (/passphrase/i.test(msg)) return '私钥有密码保护，请在设置里填写私钥密码。';
  return msg;
}

// One auxiliary connection shared by SFTP / exec, recreated on demand.
let aux = null; // { client, ready: Promise, sftp: Promise|null, home }

function getAux() {
  if (aux) return aux.ready;
  const client = new Client();
  const entry = { client, sftp: null, home: null };
  entry.ready = new Promise((resolve, reject) => {
    client.once('ready', () => resolve(entry));
    client.once('error', (e) => { if (aux === entry) aux = null; reject(new Error(friendlyError(e))); });
    client.on('close', () => { if (aux === entry) aux = null; });
  });
  aux = entry;
  try { client.connect(connectOptions()); } catch (e) { aux = null; return Promise.reject(e); }
  return entry.ready;
}

function resetAux() {
  if (aux) { try { aux.client.end(); } catch {} aux = null; }
}

async function getSftp() {
  const a = await getAux();
  if (!a.sftp) {
    a.sftp = new Promise((resolve, reject) => {
      a.client.sftp((err, s) => {
        if (err) { a.sftp = null; return reject(err); }
        s.on('close', () => { a.sftp = null; });
        resolve(s);
      });
    });
  }
  return a.sftp;
}

async function remoteHome() {
  const a = await getAux();
  if (!a.home) {
    const s = await getSftp();
    a.home = await new Promise((res, rej) => s.realpath('.', (e, p) => (e ? rej(e) : res(p))));
  }
  return a.home;
}

async function expandRemote(p) {
  if (!p || p === '~') return remoteHome();
  if (p.startsWith('~/')) return path.posix.join(await remoteHome(), p.slice(2));
  return p;
}

async function runExec(cmd, stdinText) {
  const a = await getAux();
  return new Promise((resolve, reject) => {
    a.client.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let out = '', errOut = '', code = null;
      stream.on('data', (d) => { out += d; });
      stream.stderr.on('data', (d) => { errOut += d; });
      stream.on('exit', (c) => { code = c; });
      stream.on('close', () => resolve({ code, stdout: out, stderr: errOut }));
      if (stdinText != null) stream.end(stdinText); else stream.end();
    });
  });
}

const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
// "~/x" -> "$HOME"/'x' so the remote shell expands home.
const dirExpr = (d) => {
  if (!d || d === '~') return '"$HOME"';
  if (d.startsWith('~/')) return '"$HOME"/' + shq(d.slice(2));
  return shq(d);
};

// ---------------------------------------------------------------- terminals
const terms = new Map(); // id -> state

function sendTo(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function attachCommand({ session, dir, startCmd }) {
  const parts = [
    'export LANG="${LANG:-C.UTF-8}"',
    `S=${shq(session)}`,
    `D=${dirExpr(dir)}`,
    'if ! tmux has-session -t "=$S" 2>/dev/null; then ' +
      '[ -d "$D" ] || { echo "目录不存在: $D"; sleep 8; exit 3; }; ' +
      'tmux -u new-session -d -s "$S" -c "$D" || exit 4; ' +
      (startCmd ? `tmux send-keys -t "=$S:" ${shq(startCmd)} Enter; ` : '') +
    'fi',
  ];
  if (config.tmuxMouse) parts.push('tmux set-option -t "=$S:" mouse on >/dev/null 2>&1');
  parts.push('tmux set-option -s focus-events on >/dev/null 2>&1'); // Claude Code wants focus reporting
  parts.push('exec tmux -u attach-session -t "=$S"');
  return parts.join('; ');
}

function termStatus(id, state, msg) {
  const t = terms.get(id);
  if (t) t.state = state;
  sendTo('term:status', id, state, msg);
}

function termConnect(id) {
  const t = terms.get(id);
  if (!t || t.closed) return;
  clearTimeout(t.timer);
  t.exited = false;
  const client = new Client();
  t.client = client;
  t.stream = null;
  termStatus(id, 'connecting', t.attempt ? `第 ${t.attempt} 次重连…` : '连接中…');

  client.on('ready', () => {
    client.exec(attachCommand(t.spec), { pty: { term: 'xterm-256color', cols: t.cols, rows: t.rows } }, (err, stream) => {
      if (err) { termStatus(id, 'error', friendlyError(err)); client.end(); return; }
      t.stream = stream;
      t.attempt = 0;
      termStatus(id, 'connected', '');
      stream.on('data', (d) => sendTo('term:data', id, d.toString('utf8')));
      stream.stderr.on('data', (d) => sendTo('term:data', id, d.toString('utf8')));
      stream.on('exit', (code) => { t.exited = true; t.exitCode = code; });
      stream.on('close', () => { t.stream = null; client.end(); });
    });
  });
  client.on('error', (e) => {
    t.lastError = friendlyError(e);
  });
  client.on('close', () => {
    if (t.client !== client) return;
    t.stream = null;
    if (t.closed) return;
    if (t.exited) {
      // tmux attach ended normally: detached (prefix d) or session killed. Don't loop.
      termStatus(id, 'ended', '会话已退出/已分离。按回车重新连接（会话不存在则新建）。');
      return;
    }
    t.attempt = (t.attempt || 0) + 1;
    const delay = Math.min(10000, 1000 * Math.pow(2, Math.min(t.attempt - 1, 4)));
    const why = t.lastError ? `（${t.lastError}）` : '';
    termStatus(id, 'reconnecting', `连接断开${why}，${Math.round(delay / 1000)} 秒后自动重连…`);
    t.lastError = '';
    t.timer = setTimeout(() => termConnect(id), delay);
  });
  try { client.connect(connectOptions()); }
  catch (e) { termStatus(id, 'error', e.message); }
}

ipcMain.handle('term:open', (_e, id, spec, cols, rows) => {
  const old = terms.get(id);
  if (old) { old.closed = true; clearTimeout(old.timer); try { old.client && old.client.end(); } catch {} }
  terms.set(id, { spec, cols: cols || 120, rows: rows || 30, attempt: 0, closed: false });
  termConnect(id);
});

ipcMain.on('term:input', (_e, id, data) => {
  const t = terms.get(id);
  if (!t) return;
  if (t.stream) { t.stream.write(data); return; }
  // Not connected: Enter after "ended"/"error" triggers a reconnect right away.
  if (data === '\r' && t.state !== 'connecting') { t.attempt = 0; const c = t.client; t.client = null; try { c && c.end(); } catch {} termConnect(id); }
});

ipcMain.on('term:resize', (_e, id, cols, rows) => {
  const t = terms.get(id);
  if (!t || !cols || !rows) return;
  t.cols = cols; t.rows = rows;
  if (t.stream) t.stream.setWindow(rows, cols, 0, 0);
});

ipcMain.handle('term:reconnect', (_e, id) => {
  const t = terms.get(id);
  if (!t) return;
  t.attempt = 0;
  const c = t.client;
  t.client = null; // ignore old client's close
  try { c && c.end(); } catch {}
  termConnect(id);
});

ipcMain.handle('term:close', (_e, id) => {
  const t = terms.get(id);
  if (!t) return;
  t.closed = true;
  clearTimeout(t.timer);
  try { t.client && t.client.end(); } catch {}
  terms.delete(id);
});

// ---------------------------------------------------------------- sessions
ipcMain.handle('sessions:list', async () => {
  const r = await runExec("tmux ls -F '#{session_name}\t#{session_attached}\t#{session_created}\t#{pane_current_command}\t#{pane_current_path}' 2>/dev/null; true");
  return r.stdout.split('\n').filter(Boolean).map((l) => {
    const [name, attached, created, cmd, cwd] = l.split('\t');
    return { name, attached: Number(attached), created: Number(created) * 1000, cmd, cwd };
  });
});

ipcMain.handle('sessions:kill', async (_e, name) => {
  await runExec(`tmux kill-session -t ${shq('=' + name)}`);
});

// Create a git worktree for a parallel task. Returns the worktree dir (with ~).
ipcMain.handle('worktree:create', async (_e, projDir, task) => {
  const dir = projDir.replace(/\/+$/, '') + '-wt/' + task;
  const cmd = [
    'set -e',
    `cd ${dirExpr(projDir)}`,
    'git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "该项目目录不是 git 仓库，不能建 worktree" >&2; exit 2; }',
    `T=${dirExpr(dir)}`,
    'if [ -d "$T" ]; then echo exists; exit 0; fi',
    'mkdir -p "$(dirname "$T")"',
    `git worktree add -b ${shq('ccdeck/' + task)} "$T" 2>&1 || git worktree add "$T" ${shq('ccdeck/' + task)} 2>&1`,
  ].join('\n');
  const r = await runExec('bash -s', cmd);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || 'worktree 创建失败');
  return dir;
});

// ---------------------------------------------------------------- files
async function rstat(s, p) {
  return new Promise((res, rej) => s.stat(p, (e, st) => (e ? rej(e) : res(st))));
}

ipcMain.handle('rfs:list', async (_e, p) => {
  const s = await getSftp();
  const abs = await expandRemote(p || '~');
  const list = await new Promise((res, rej) => s.readdir(abs, (e, l) => (e ? rej(new Error(`${abs}: ${e.message}`)) : res(l))));
  const entries = await Promise.all(list.map(async (it) => {
    let a = it.attrs;
    let isLink = a.isSymbolicLink();
    if (isLink) { try { a = await rstat(s, path.posix.join(abs, it.filename)); } catch {} }
    return { name: it.filename, isDir: a.isDirectory(), size: a.size, mtime: a.mtime * 1000, isLink };
  }));
  return { path: abs, home: await remoteHome(), entries };
});

ipcMain.handle('rfs:mkdir', async (_e, dir, name) => {
  const s = await getSftp();
  const p = path.posix.join(await expandRemote(dir), name);
  await new Promise((res, rej) => s.mkdir(p, (e) => (e ? rej(e) : res())));
});

ipcMain.handle('rfs:delete', async (_e, paths) => {
  const args = paths.map(shq).join(' ');
  const r = await runExec(`rm -rf -- ${args}`);
  if (r.code !== 0) throw new Error(r.stderr.trim());
});

ipcMain.handle('lfs:list', async (_e, p) => {
  if (!p) p = config.localDir || app.getPath('downloads');
  if (p === '::drives') {
    const drives = [];
    for (let c = 67; c <= 90; c++) { const d = String.fromCharCode(c) + ':\\'; if (fs.existsSync(d)) drives.push(d); }
    return { path: '::drives', entries: drives.map((d) => ({ name: d, isDir: true, size: 0, mtime: 0 })) };
  }
  const abs = path.resolve(p);
  const dirents = await fsp.readdir(abs, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    try {
      const st = await fsp.stat(path.join(abs, d.name));
      entries.push({ name: d.name, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs });
    } catch { /* locked system files etc. */ }
  }
  config.localDir = abs; saveConfig();
  return { path: abs, entries };
});

ipcMain.handle('lfs:places', () => {
  const g = (k) => { try { return app.getPath(k); } catch { return null; } };
  return [
    ['下载', g('downloads')], ['桌面', g('desktop')], ['文档', g('documents')], ['主目录', g('home')], ['所有磁盘', '::drives'],
  ].filter(([, p]) => p);
});

ipcMain.handle('lfs:mkdir', async (_e, dir, name) => { await fsp.mkdir(path.join(dir, name)); });
ipcMain.handle('lfs:open', async (_e, p) => shell.openPath(p));
ipcMain.handle('lfs:reveal', async (_e, p) => shell.showItemInFolder(p));

// --- transfers (recursive), progress reported to renderer
let xferSeq = 0;

function fastGet(s, r, l, onStep) {
  return new Promise((res, rej) => s.fastGet(r, l, { step: (t) => onStep(t) }, (e) => (e ? rej(e) : res())));
}
function fastPut(s, l, r, onStep) {
  return new Promise((res, rej) => s.fastPut(l, r, { step: (t) => onStep(t) }, (e) => (e ? rej(e) : res())));
}
function rmkdir(s, p) {
  return new Promise((res) => s.mkdir(p, () => res())); // ignore "exists"
}
async function rmkdirp(s, p) {
  let cur = p.startsWith('/') ? '' : '.';
  for (const part of p.split('/').filter(Boolean)) { cur += '/' + part; await rmkdir(s, cur); }
}
function rreaddir(s, p) {
  return new Promise((res, rej) => s.readdir(p, (e, l) => (e ? rej(e) : res(l))));
}

async function planDownload(s, rpath, ldir, out) {
  const st = await rstat(s, rpath);
  const name = path.posix.basename(rpath);
  const lp = path.join(ldir, name);
  if (st.isDirectory()) {
    out.push({ dir: true, local: lp });
    for (const it of await rreaddir(s, rpath)) await planDownload(s, path.posix.join(rpath, it.filename), lp, out);
  } else out.push({ remote: rpath, local: lp, size: st.size });
}

async function planUpload(lpath, rdir, out) {
  const st = await fsp.stat(lpath);
  const rp = path.posix.join(rdir, path.basename(lpath));
  if (st.isDirectory()) {
    out.push({ dir: true, remote: rp });
    for (const n of await fsp.readdir(lpath)) await planUpload(path.join(lpath, n), rp, out);
  } else out.push({ local: lpath, remote: rp, size: st.size });
}

async function runTransfer(kind, items) {
  const id = ++xferSeq;
  const s = await getSftp();
  const total = items.reduce((a, b) => a + (b.size || 0), 0);
  let doneBytes = 0, files = 0;
  const nfiles = items.filter((i) => !i.dir).length;
  let last = 0;
  const report = (name, cur, force) => {
    const now = Date.now();
    if (!force && now - last < 150) return;
    last = now;
    sendTo('xfer:progress', { id, kind, name, files, nfiles, bytes: doneBytes + cur, total });
  };
  for (const it of items) {
    if (it.dir) {
      if (kind === 'download') await fsp.mkdir(it.local, { recursive: true });
      else await rmkdir(s, it.remote);
      continue;
    }
    const name = path.basename(it.local);
    if (kind === 'download') await fastGet(s, it.remote, it.local, (t) => report(name, t));
    else await fastPut(s, it.local, it.remote, (t) => report(name, t));
    doneBytes += it.size; files++;
    report(name, 0, true);
  }
  sendTo('xfer:progress', { id, kind, done: true, files, nfiles, bytes: total, total });
  return { files, bytes: total };
}

ipcMain.handle('xfer:download', async (_e, remotePaths, localDir) => {
  const s = await getSftp();
  const items = [];
  for (const r of remotePaths) await planDownload(s, await expandRemote(r), localDir, items);
  return runTransfer('download', items);
});

ipcMain.handle('xfer:upload', async (_e, localPaths, remoteDir) => {
  const rdir = await expandRemote(remoteDir);
  await rmkdirp(await getSftp(), rdir);
  const items = [];
  for (const l of localPaths) await planUpload(l, rdir, items);
  return runTransfer('upload', items);
});

// --- inbox: files pasted / dropped onto a terminal go to ~/.ccdeck/inbox/<project>/
async function inboxDir(project) {
  const s = await getSftp();
  const home = await remoteHome();
  const dir = path.posix.join(home, '.ccdeck', 'inbox', project.replace(/[^\w.-]/g, '_'));
  await rmkdirp(s, dir);
  return dir;
}

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

ipcMain.handle('clipboard:hasImage', () => !clipboard.readImage().isEmpty());
ipcMain.handle('clipboard:readText', () => clipboard.readText());
ipcMain.on('win:focus', () => {
  if (!win || win.isDestroyed() || !win.isFocused()) return; // never steal focus from other apps
  win.webContents.focus();
});
ipcMain.handle('dialog:pickFiles', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('inbox:pasteImage', async (_e, project) => {
  const img = clipboard.readImage();
  if (img.isEmpty()) return null;
  const s = await getSftp();
  const dir = await inboxDir(project);
  const p = path.posix.join(dir, `paste-${stamp()}.png`);
  await new Promise((res, rej) => s.writeFile(p, img.toPNG(), (e) => (e ? rej(e) : res())));
  return p;
});

ipcMain.handle('inbox:upload', async (_e, project, localPaths) => {
  const dir = await inboxDir(project);
  const items = [];
  for (const l of localPaths) await planUpload(l, dir, items);
  await runTransfer('upload', items);
  return localPaths.map((l) => path.posix.join(dir, path.basename(l)));
});

// ---------------------------------------------------------------- usage
const USAGE_SCRIPT = String.raw`
import json, os, glob, time, urllib.request
out = {"now": time.time()}
home = os.path.expanduser("~")
# Claude subscription limits (same endpoint Claude Code's /usage reads)
try:
    c = json.load(open(os.path.join(home, ".claude", ".credentials.json")))["claudeAiOauth"]
    out["claude_plan"] = c.get("subscriptionType")
    out["claude_token_expires"] = (c.get("expiresAt") or 0) / 1000
    req = urllib.request.Request("https://api.anthropic.com/api/oauth/usage", headers={
        "Authorization": "Bearer " + c["accessToken"],
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code",
    })
    out["claude"] = json.loads(urllib.request.urlopen(req, timeout=15).read().decode())
except urllib.error.HTTPError as e:
    out["claude_error"] = "HTTP %s%s" % (e.code, "（登录令牌过期：在任意 Claude 会话里发一条消息让它自动刷新，然后再刷新这里）" if e.code == 401 else "")
except Exception as e:
    out["claude_error"] = repr(e)
# Codex: newest rate_limits snapshot written into session logs
try:
    files = sorted(glob.glob(os.path.join(home, ".codex", "sessions", "**", "*.jsonl"), recursive=True), key=os.path.getmtime, reverse=True)[:15]
    found = None
    for f in files:
        with open(f, "rb") as fh:
            lines = fh.read().decode("utf-8", "replace").splitlines()
        for line in reversed(lines):
            if '"rate_limits"' not in line:
                continue
            try:
                d = json.loads(line)
            except Exception:
                continue
            rl = (d.get("payload") or {}).get("rate_limits")
            if rl and rl.get("primary"):
                found = {"rate_limits": rl, "timestamp": d.get("timestamp"), "file": f}
                break
        if found:
            break
    if found:
        out["codex"] = found
    else:
        out["codex_error"] = "没在 ~/.codex/sessions 里找到额度记录（用一次 codex 后就会有）"
except Exception as e:
    out["codex_error"] = repr(e)
print(json.dumps(out))
`;

ipcMain.handle('usage:get', async () => {
  const r = await runExec('python3 -', USAGE_SCRIPT);
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'usage 脚本失败');
  return JSON.parse(r.stdout);
});

// ---------------------------------------------------------------- config ipc
ipcMain.handle('config:get', () => publicConfig());
ipcMain.handle('config:sshHosts', () => readSshConfigHosts());
ipcMain.handle('config:save', (_e, patch) => {
  const { passphrase, password, ...rest } = patch;
  Object.assign(config, rest);
  if (passphrase !== undefined) config.passphraseEnc = enc(passphrase);
  if (password !== undefined) config.passwordEnc = enc(password);
  saveConfig();
  resetAux();
  return publicConfig();
});
ipcMain.handle('config:setTabs', (_e, tabs) => { config.openTabs = tabs; saveConfig(); });
ipcMain.handle('config:resetHostKey', () => {
  delete config.knownHosts[`${config.host}:${Number(config.port) || 22}`];
  saveConfig();
});
ipcMain.handle('config:pickKey', async () => {
  const r = await dialog.showOpenDialog(win, { defaultPath: path.join(os.homedir(), '.ssh'), properties: ['openFile', 'showHiddenFiles'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('conn:test', async () => {
  resetAux();
  const r = await runExec('echo ok; hostname');
  return r.stdout.trim().split('\n').pop();
});

// ---------------------------------------------------------------- window
let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    backgroundColor: '#15171c',
    title: 'CCDeck',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
    if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'r' && input.shift) win.reload();
  });
  // Never navigate away (e.g. a dropped file outside a drop zone).
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(() => {
  loadConfig();
  createWindow();
  // After sleep the old TCP connections are dead but keepalive needs ~30s to notice:
  // reconnect every terminal right away.
  powerMonitor.on('resume', () => {
    setTimeout(() => {
      resetAux();
      for (const [id, t] of terms) {
        if (t.closed) continue;
        t.attempt = 0;
        const c = t.client;
        t.client = null;
        try { c && c.end(); } catch {}
        termConnect(id);
      }
    }, 1500);
  });
});

app.on('window-all-closed', () => {
  for (const t of terms.values()) { t.closed = true; try { t.client && t.client.end(); } catch {} }
  resetAux();
  app.quit();
});
