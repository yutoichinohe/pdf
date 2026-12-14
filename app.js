// 読むことだけに特化したPDFリーダー
import * as pdfjsLib from './vendor/pdf.min.mjs';

const vendor = (p) => new URL('./vendor/' + p, import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = vendor('pdf.worker.min.mjs');

// ---------- 設定値 ----------
const MAX_CANVAS_PIXELS = 16_000_000; // iOS Safariのcanvas上限(約16.7M)より少し下
const KEEP_BEHIND = 2;  // 前に保持するユニット数
const KEEP_AHEAD = 3;   // 先読みするユニット数
const TAP_EDGE = 0.3;   // 画面の左右何割をめくりゾーンにするか
const DOUBLE_TAP_MS = 260;

// ---------- 要素 ----------
const $ = (id) => document.getElementById(id);
const home = $('home'), reader = $('reader'), stage = $('stage'), spinner = $('spinner');
const fileInput = $('file'), msg = $('msg'), recentList = $('recent');
const slider = $('slider'), pageLabel = $('pagelabel'), backBtn = $('back');
const dirBtn = $('dir'), spreadBtn = $('spread'), titleEl = $('title');
const preview = $('preview'), previewCanvas = $('preview-canvas'), previewLabel = $('preview-label');

// ---------- 状態 ----------
const S = {
  doc: null,
  key: null,
  name: '',
  numPages: 0,
  firstPageSize: null,   // [w, h] (pt)
  units: [],             // 表示単位: [[0],[1,2],...]
  pageToUnit: [],
  unit: 0,
  rtl: true,
  spread: 'auto',        // 'auto' | 'off'
  cover: true,           // 見開き時に1ページ目を単独表示
  cache: new Map(),      // unitIndex -> { el, canvases, hires }
  queue: [],
  running: false,
  active: null,          // { unit, task }
  backPage: null,
  layoutKey: '',
};
const Z = { s: 1, x: 0, y: 0 }; // ズーム状態

// ---------- 保存 ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ---------- アプリ内の保存（最近読んだ本のコピー） ----------
// 「ファイル」アプリには何も作らず、このアプリ専用の保存領域(IndexedDB)にだけ置く
// 保存した本は自分で消すまで残す。容量の上限は目安で、90%を超えると表示が赤くなる（ホーム画面の「上限」で変更可）
const LIBRARY = { maxBytes: store.get('library', {}).maxBytes || 5 * 1024 ** 3 };
const savedBytes = () => store.get('recent', []).filter((r) => r.cached).reduce((a, r) => a + (r.bytes || 0), 0);

const db = {
  p: null,
  open() {
    return (this.p ||= new Promise((res, rej) => {
      const r = indexedDB.open('pdf-reader', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('books');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  },
  async run(mode, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const tx = d.transaction('books', mode);
      const req = fn(tx.objectStore('books'));
      tx.oncomplete = () => res(req?.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  },
  get(k) { return this.run('readonly', (s) => s.get(k)); },
  put(k, v) { return this.run('readwrite', (s) => s.put(v, k)); },
  del(k) { return this.run('readwrite', (s) => s.delete(k)); },
};

function patchRecent(key, patch) {
  const list = store.get('recent', []);
  const r = list.find((x) => x.key === key);
  if (r) { Object.assign(r, patch); store.set('recent', list); }
}

async function keepCopy(key, blob) {
  try {
    navigator.storage?.persist?.().catch(() => {});
    await db.put(key, blob);
    patchRecent(key, { cached: true, bytes: blob.size });
  } catch (e) {
    console.warn('アプリ内に保存できませんでした', e);
    patchRecent(key, { cached: false });
  }
}

async function removeRecent(key) {
  store.set('recent', store.get('recent', []).filter((r) => r.key !== key));
  await db.del(key).catch(() => {});
  renderRecent();
}

async function openRecent(r) {
  if (!r.cached) {
    // コピーが無いもの：Macの本棚にあればそこから取り直し、無ければファイルを選び直し
    const onMac = shelf.books.find((b) => keyOf(b.name, b.size) === r.key);
    if (onMac) openFromShelf(onMac); else fileInput.click();
    return;
  }
  msg.textContent = '読み込み中…';
  try {
    const blob = await db.get(r.key);
    if (!blob) throw new Error('missing');
    await openFile(blob, r.key.slice(0, r.key.lastIndexOf('|')), true);
  } catch (e) {
    console.warn(e);
    patchRecent(r.key, { cached: false });
    renderRecent();
    msg.textContent = 'アプリ内のコピーが見つかりませんでした。「PDFを開く」から選んでください';
  }
}

function renderRecent() {
  const list = store.get('recent', []);
  recentList.replaceChildren();
  renderSaved();
  if (!list.length) return;
  const head = document.createElement('li');
  head.className = 'head';
  head.textContent = '最近読んだもの';
  recentList.append(head);
  for (const r of list.slice(0, 20)) {
    const li = document.createElement('li');
    li.className = r.cached ? 'saved' : 'gone';
    const n = document.createElement('span'); n.className = 'name'; n.textContent = r.name;
    const p = document.createElement('span'); p.className = 'pos';
    const onMac = !r.cached && shelf.books.some((b) => keyOf(b.name, b.size) === r.key);
    p.textContent = (r.cached ? '' : onMac ? `${currentServer()?.name || 'サーバー'}から · ` : '選び直し · ') + `${r.page + 1} / ${r.total}`;
    const x = document.createElement('button'); x.className = 'del'; x.textContent = '✕'; x.setAttribute('aria-label', '一覧から削除');
    x.addEventListener('click', (e) => { e.stopPropagation(); removeRecent(r.key); });
    li.addEventListener('click', () => openRecent(r));
    li.append(n, p, x);
    recentList.append(li);
  }
}

function touchRecent() {
  if (!S.key) return;
  const page = S.units[S.unit]?.[0] ?? 0;
  store.set('doc:' + S.key, { page, rtl: S.rtl, spread: S.spread, cover: S.cover });
  const list = store.get('recent', []);
  const old = list.find((r) => r.key === S.key) || {};
  const rest = list.filter((r) => r.key !== S.key);
  rest.unshift({ ...old, key: S.key, name: S.name, page, total: S.numPages, t: Date.now() });
  // 履歴は30件まで。ただし保存済みの本は上限設定に任せて残す
  store.set('recent', rest.filter((r, i) => i < 30 || r.cached));
}

let saveTimer = 0;
function savePosition() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(touchRecent, 300);
}

// ---------- ローカルに保存済み ----------
const savedList = $('saved-list'), savedTitle = $('saved-title'), savedMsg = $('saved-msg');
const savedForm = $('saved-form'), limGb = $('lim-gb'), storageInfo = $('storage-info');

function bytesText(bytes) {
  const mb = bytes / 1048576;
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
}

function renderSaved() {
  const saved = store.get('recent', []).filter((r) => r.cached);
  const total = saved.reduce((a, r) => a + (r.bytes || 0), 0);
  const ratio = total / LIBRARY.maxBytes;
  savedTitle.textContent = `ローカルに保存済み  ${saved.length}冊・${bytesText(total)} / 上限 ${bytesText(LIBRARY.maxBytes)}（${Math.round(ratio * 100)}%）`
    + (ratio >= 1 ? '  上限を超えています' : ratio >= 0.9 ? '  残りわずか' : '');
  savedTitle.classList.toggle('warn', ratio >= 0.9 && ratio < 1);
  savedTitle.classList.toggle('over', ratio >= 1);
  const open = store.get('savedOpen', false);
  $('saved-toggle').textContent = open ? '閉じる' : '一覧';
  savedList.hidden = !open;
  savedList.replaceChildren();
  if (!open) return;
  if (!saved.length) {
    savedMsg.textContent = 'まだありません。開いた本はここに保存され、オフラインでも読めます';
    return;
  }
  savedMsg.textContent = '';
  for (const r of saved) { // 最後に読んだ順
    const li = document.createElement('li');
    const n = document.createElement('span'); n.className = 'name'; n.textContent = r.name;
    const i = document.createElement('span'); i.className = 'info';
    i.textContent = `${r.page + 1} / ${r.total} · ${bytesText(r.bytes || 0)}` + (r.from ? ` · ${r.from}から` : '');
    const d = document.createElement('button'); d.className = 'del'; d.textContent = '削除';
    d.addEventListener('click', (e) => { e.stopPropagation(); deleteCopy(r.key); });
    li.addEventListener('click', () => openRecent(r));
    li.append(n, i, d);
    savedList.append(li);
  }
  if (saved.length > 1) {
    const li = document.createElement('li');
    li.className = 'all';
    const b = document.createElement('button'); b.className = 'link'; b.textContent = 'すべて削除';
    b.addEventListener('click', async () => {
      if (!confirm(`ローカルに保存した${saved.length}冊のコピーをすべて削除しますか？（読んだ位置とMacの本は残ります）`)) return;
      for (const r of saved) await db.del(r.key).catch(() => {});
      const list = store.get('recent', []);
      for (const r of list) r.cached = false;
      store.set('recent', list);
      renderRecent();
      renderShelf();
    });
    li.append(b);
    savedList.append(li);
  }
}

$('saved-toggle').addEventListener('click', () => {
  store.set('savedOpen', !store.get('savedOpen', false));
  renderSaved();
});

$('saved-setup').addEventListener('click', async () => {
  savedForm.hidden = !savedForm.hidden;
  if (savedForm.hidden) return;
  limGb.value = +(LIBRARY.maxBytes / 1024 ** 3).toFixed(1);
  storageInfo.textContent = '';
  try {
    const { usage, quota } = await navigator.storage.estimate();
    storageInfo.textContent = `このアプリの使用量 ${bytesText(usage || 0)}／この端末が許す上限の目安 ${bytesText(quota || 0)}`;
  } catch {}
});

savedForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const gb = Math.max(0.1, Number(limGb.value) || LIBRARY.maxBytes / 1024 ** 3);
  LIBRARY.maxBytes = Math.round(gb * 1024 ** 3);
  store.set('library', { maxBytes: LIBRARY.maxBytes });
  savedForm.hidden = true;
  renderRecent();
  savedMsg.textContent = '上限を変更しました（保存済みの本は消えません）';
});

// ---------- 本棚サーバー（自宅・職場など） ----------
const keyOf = (name, size) => name.normalize('NFC') + '|' + size;
const shelfMsg = $('shelf-msg'), shelfList = $('shelf-list'), shelfFilter = $('shelf-filter');
const serverPanel = $('server-panel'), serverListEl = $('server-list'), serverForm = $('server-form');
const serverNameIn = $('server-name-in'), serverUrlIn = $('server-url-in'), serverDot = $('server-dot');

// 以前の「Macのアドレス」1件だけの設定を、サーバー一覧に引き継ぐ
if (!store.get('servers', null)) {
  const old = store.get('macUrl', '');
  store.set('servers', old ? [{ id: 's1', name: '自宅', base: old, token: '' }] : []);
  if (old) { store.set('serverId', 's1'); store.set('shelfDir:s1', store.get('shelfDir', '')); }
}

const shelf = { books: [], busy: false, loadedFor: null, dir: '', seq: 0 };
const servers = () => store.get('servers', []);
const currentServer = () => servers().find((x) => x.id === store.get('serverId', '')) || null;
shelf.dir = store.get('shelfDir:' + (currentServer()?.id || ''), '');

// install.sh が表示したアドレス（合言葉 ?t=… 付きのこともある）を、接続先と合言葉に分ける
function parseServerUrl(input) {
  let u = input.trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  try {
    const url = new URL(u);
    const token = url.searchParams.get('t') || '';
    const base = (url.origin + url.pathname).replace(/\/+$/, '');
    return { base, token };
  } catch {
    return null;
  }
}
function apiUrl(server, path, params = {}) {
  const q = new URLSearchParams(params);
  if (server.token) q.set('t', server.token);
  const qs = q.toString();
  return server.base + path + (qs ? '?' + qs : '');
}
const hostOf = (base) => { try { return new URL(base).host; } catch { return base; } };

function renderServerHead() {
  const cur = currentServer();
  $('server-name').textContent = cur ? cur.name : 'サーバーを選ぶ';
}

function renderServerList() {
  const cur = currentServer();
  serverListEl.replaceChildren();
  for (const sv of servers()) {
    const li = document.createElement('li');
    const c = document.createElement('span'); c.className = 'check'; c.textContent = sv.id === cur?.id ? '✓' : '';
    const n = document.createElement('span'); n.className = 'name'; n.textContent = sv.name;
    const h = document.createElement('span'); h.className = 'host'; h.textContent = hostOf(sv.base) + (sv.token ? '（合言葉あり）' : '');
    const ed = document.createElement('button'); ed.textContent = '編集';
    ed.addEventListener('click', (e) => { e.stopPropagation(); openServerForm(sv); });
    const del = document.createElement('button'); del.textContent = '削除';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!confirm(`サーバー「${sv.name}」を一覧から外しますか？（ダウンロード済みの本は残ります）`)) return;
      store.set('servers', servers().filter((x) => x.id !== sv.id));
      if (store.get('serverId', '') === sv.id) selectServer(servers()[0]?.id || '');
      renderServerList();
    });
    li.append(c, n, h, ed, del);
    li.addEventListener('click', () => { selectServer(sv.id); serverPanel.hidden = true; });
    serverListEl.append(li);
  }
  if (!servers().length) {
    const li = document.createElement('li');
    li.style.cursor = 'default';
    li.textContent = 'まだありません';
    li.style.color = '#666';
    serverListEl.append(li);
  }
}

let editingId = null;
function openServerForm(sv) {
  editingId = sv?.id || null;
  serverNameIn.value = sv?.name || '';
  serverUrlIn.value = sv ? sv.base + (sv.token ? '/?t=' + sv.token : '') : '';
  serverForm.hidden = false;
  $('server-add').hidden = true;
  (sv ? serverUrlIn : serverNameIn).focus();
}
function closeServerForm() {
  serverForm.hidden = true;
  $('server-add').hidden = false;
  editingId = null;
}

$('server-pick').addEventListener('click', () => {
  serverPanel.hidden = !serverPanel.hidden;
  closeServerForm();
  if (!serverPanel.hidden) renderServerList();
});
$('server-add').addEventListener('click', () => openServerForm(null));
$('server-cancel').addEventListener('click', closeServerForm);
serverForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const parsed = parseServerUrl(serverUrlIn.value);
  if (!parsed) { serverUrlIn.focus(); return; }
  const name = serverNameIn.value.trim() || hostOf(parsed.base);
  const list = servers();
  let id = editingId;
  if (id) {
    Object.assign(list.find((x) => x.id === id), { name, ...parsed });
  } else {
    id = 's' + Date.now();
    list.push({ id, name, ...parsed });
  }
  store.set('servers', list);
  closeServerForm();
  serverPanel.hidden = true;
  selectServer(id, true);
});
$('shelf-reload').addEventListener('click', () => loadShelf());
shelfFilter.addEventListener('input', () => renderShelf());

function selectServer(id, force = false) {
  const changed = id !== store.get('serverId', '');
  store.set('serverId', id);
  if (changed || force) {
    shelf.books = [];
    shelf.loadedFor = null;
    shelf.dir = store.get('shelfDir:' + id, '');
    shelfFilter.value = '';
  }
  renderServerHead();
  loadShelf();
}

async function loadShelf() {
  const sv = currentServer();
  renderServerHead();
  const seq = ++shelf.seq; // 途中でサーバーを切り替えたら、古い結果は捨てる
  if (!sv) {
    shelf.books = [];
    serverDot.className = 'dot';
    renderShelf();
    renderRecent();
    shelfMsg.textContent = servers().length
      ? '上の ▾ から、今いる場所のサーバーを選んでください'
      : '上の ▾ →「サーバーを追加」で、Macの本棚のアドレスを登録してください';
    return;
  }
  serverDot.className = 'dot wait';
  shelfMsg.textContent = `「${sv.name}」に接続中…`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(apiUrl(sv, '/list'), { signal: ctrl.signal, cache: 'no-store' });
    if (res.status === 401) throw Object.assign(new Error('token'), { kind: 'token' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const j = await res.json();
    if (seq !== shelf.seq) return;
    shelf.books = j.books || [];
    shelf.loadedFor = sv.id;
    serverDot.className = 'dot ok';
    shelfMsg.textContent = shelf.books.length ? '' : '本棚フォルダにPDFがありません';
  } catch (e) {
    if (seq !== shelf.seq) return;
    console.warn(e);
    serverDot.className = 'dot ng';
    const hint = e.kind === 'token'
      ? '合言葉が違います。install.sh が表示したアドレスを「編集」で貼り直してください'
      : sv.token
        ? '同じネットワークにいるか、Macが起きているか、証明書を信頼済みか確認してください'
        : 'Macが起きているか、この端末とMacのTailscaleがオンか確認してください';
    if (shelf.loadedFor !== sv.id) shelf.books = [];
    shelfMsg.textContent = `「${sv.name}」に接続できません。${hint}` + (shelf.books.length ? '（前回の一覧を表示中）' : '');
  } finally {
    clearTimeout(timer);
  }
  renderShelf();
  renderRecent();
}

const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' }); // 2巻 < 10巻 の順に並べる
const dirOf = (path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

function shelfRow(cls, text, info, onClick) {
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const n = document.createElement('span'); n.className = 'name'; n.textContent = text;
  const i = document.createElement('span'); i.className = 'info'; i.textContent = info;
  li.append(n, i);
  if (onClick) li.addEventListener('click', onClick);
  return li;
}

function bookRow(b, saved, showPath) {
  const key = keyOf(b.name, b.size);
  const isSaved = saved.has(key);
  const title = (showPath ? b.path : b.name).replace(/\.pdf$/i, '');
  const li = shelfRow(isSaved ? 'book saved' : 'book', title,
    (isSaved ? '保存済み · ' : '') + formatSize(b.size), null);
  li.addEventListener('click', () => openFromShelf(b, li));
  if (isSaved) {
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '削除';
    del.setAttribute('aria-label', 'ローカルに保存したコピーを削除');
    del.addEventListener('click', (e) => { e.stopPropagation(); deleteCopy(key); });
    li.append(del);
  }
  return li;
}

async function deleteCopy(key) {
  await db.del(key).catch(() => {});
  patchRecent(key, { cached: false }); // 読んだ位置は残す
  renderShelf();
  renderRecent();
}

function renderBreadcrumb() {
  const bc = document.createElement('li');
  bc.className = 'crumbs';
  const parts = shelf.dir ? shelf.dir.split('/') : [];
  const mk = (label, dir) => {
    const a = document.createElement('button');
    a.className = 'crumb';
    a.textContent = label;
    a.addEventListener('click', () => setShelfDir(dir));
    return a;
  };
  bc.append(mk('本棚', ''));
  parts.forEach((p, i) => {
    const sep = document.createElement('span'); sep.className = 'sep'; sep.textContent = '›';
    bc.append(sep, mk(p, parts.slice(0, i + 1).join('/')));
  });
  return bc;
}

function setShelfDir(dir) {
  shelf.dir = dir;
  store.set('shelfDir:' + (currentServer()?.id || ''), dir);
  shelfFilter.value = '';
  renderShelf();
}

function renderShelf() {
  const q = shelfFilter.value.trim().toLowerCase();
  shelfFilter.hidden = shelf.books.length < 8;
  const saved = new Set(store.get('recent', []).filter((r) => r.cached).map((r) => r.key));
  shelfList.replaceChildren();
  if (!shelf.books.length) return;

  // 絞り込み中は、全フォルダから名前で探してパス付きで並べる
  if (q) {
    const hits = shelf.books.filter((b) => b.path.toLowerCase().includes(q))
      .sort((a, b) => collator.compare(a.path, b.path));
    for (const b of hits.slice(0, 300)) shelfList.append(bookRow(b, saved, true));
    if (!hits.length) shelfList.append(shelfRow('empty', '見つかりません', ''));
    return;
  }

  // 今いるフォルダが無くなっていたら一番上へ
  if (shelf.dir && !shelf.books.some((b) => (b.path + '/').startsWith(shelf.dir + '/'))) shelf.dir = '';
  shelfList.append(renderBreadcrumb());

  const prefix = shelf.dir ? shelf.dir + '/' : '';
  const folders = new Map(); // 直下のフォルダ名 -> { count, saved }
  const files = [];
  for (const b of shelf.books) {
    if (!b.path.startsWith(prefix)) continue;
    const rest = b.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) { files.push(b); continue; }
    const name = rest.slice(0, slash);
    const f = folders.get(name) || { count: 0, saved: 0 };
    f.count++;
    if (saved.has(keyOf(b.name, b.size))) f.saved++;
    folders.set(name, f);
  }
  if (shelf.dir) shelfList.append(shelfRow('folder up', '‹ 上のフォルダへ', '', () => setShelfDir(dirOf(shelf.dir))));
  for (const name of [...folders.keys()].sort(collator.compare)) {
    const f = folders.get(name);
    shelfList.append(shelfRow('folder', name, (f.saved ? `保存済み ${f.saved} · ` : '') + `${f.count}冊 ›`,
      () => setShelfDir(prefix + name)));
  }
  files.sort((a, b) => collator.compare(a.name, b.name));
  for (const b of files) shelfList.append(bookRow(b, saved, false));
}

function formatSize(bytes) {
  const mb = bytes / 1048576;
  return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb >= 10 ? Math.round(mb) + ' MB' : mb.toFixed(1) + ' MB';
}

// ダウンロードの進み具合（画面下のバーと、タップした行の背景で表示）
const dl = {
  box: $('dl'), name: $('dl-name'), pct: $('dl-pct'), bar: $('dl-bar'), detail: $('dl-detail'),
  ctrl: null,
};
$('dl-cancel').addEventListener('click', () => dl.ctrl?.abort());

function dlShow(label) {
  dl.name.textContent = label;
  dl.pct.textContent = '0%';
  dl.bar.style.width = '0%';
  dl.detail.textContent = '接続中…';
  dl.box.hidden = false;
  document.body.classList.add('downloading');
}
function dlHide(row) {
  dl.box.hidden = true;
  document.body.classList.remove('downloading');
  if (row) { row.classList.remove('loading'); row.style.removeProperty('--p'); }
}
function dlProgress(got, total, t0, row) {
  const ratio = total ? Math.min(1, got / total) : 0;
  const pct = (ratio * 100).toFixed(0) + '%';
  dl.pct.textContent = pct;
  dl.bar.style.width = (ratio * 100).toFixed(1) + '%';
  if (row) row.style.setProperty('--p', (ratio * 100).toFixed(1) + '%');
  const sec = (performance.now() - t0) / 1000;
  const speed = sec > 0.2 ? got / sec : 0;
  const mb = (n) => (n / 1048576).toFixed(1);
  let text = `${mb(got)} / ${mb(total)} MB`;
  if (speed) {
    text += ` · ${mb(speed)} MB/s`;
    const left = (total - got) / speed;
    if (left >= 1) text += ` · 残り約${left >= 60 ? Math.ceil(left / 60) + '分' : Math.ceil(left) + '秒'}`;
  }
  dl.detail.textContent = text;
}

async function openFromShelf(b, row = null) {
  if (shelf.busy) return;
  const key = keyOf(b.name, b.size);
  const rec = store.get('recent', []).find((r) => r.key === key);
  if (rec?.cached) { openRecent(rec); return; }
  // 容量の上限を超えるときは確認する（自動では消さない）
  if (savedBytes() + b.size > LIBRARY.maxBytes &&
      !confirm(`ダウンロードすると保存容量の上限（${bytesText(LIBRARY.maxBytes)}）を超えます。続けますか？\n（「ローカルに保存済み」から不要な本を削除するか、「上限」を変更できます）`)) return;
  shelf.busy = true;
  const label = b.name.replace(/\.pdf$/i, '');
  dl.ctrl = new AbortController();
  dlShow(label);
  if (row) row.classList.add('loading');
  msg.textContent = '';
  try {
    const sv = currentServer();
    const res = await fetch(apiUrl(sv, '/file', { path: b.path }), { cache: 'no-store', signal: dl.ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('Content-Length')) || b.size;
    const reader = res.body.getReader();
    const chunks = [];
    const t0 = performance.now();
    let got = 0, lastDraw = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      const now = performance.now();
      if (now - lastDraw > 80) { lastDraw = now; dlProgress(got, total, t0, row); }
    }
    dlProgress(got, total, t0, row);
    dl.detail.textContent = '開いています…';
    const blob = new Blob(chunks, { type: 'application/pdf' });
    await openFile(blob, b.name, false);
    patchRecent(S.key, { from: sv.name }); // どのサーバーから持ってきたか
  } catch (e) {
    // 下のバーに結果を少しのあいだ出してから閉じる（一覧を下までスクロールしていても見えるように）
    const aborted = e?.name === 'AbortError';
    if (!aborted) console.error(e);
    dl.pct.textContent = '';
    dl.detail.textContent = aborted ? 'キャンセルしました' : 'ダウンロードできませんでした: ' + (e?.message || e);
    await new Promise((r) => setTimeout(r, aborted ? 1000 : 3000));
  } finally {
    dlHide(row);
    dl.ctrl = null;
    shelf.busy = false;
  }
}

// ---------- 開く / 閉じる ----------
fileInput.addEventListener('change', async () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (f) openFile(f);
});

// 外付けドライブなどで一括読み込みに失敗する場合に備えて、読み方を順に試す
async function readFile(file) {
  try {
    return new Uint8Array(await file.arrayBuffer());
  } catch (e1) {
    console.warn('arrayBuffer failed', e1);
    try {
      const buf = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsArrayBuffer(file);
      });
      return new Uint8Array(buf);
    } catch (e2) {
      console.warn('FileReader failed', e2);
      const out = new Uint8Array(file.size);
      const CHUNK = 8 * 1048576;
      for (let pos = 0; pos < file.size; pos += CHUNK) {
        const part = new Uint8Array(await file.slice(pos, Math.min(pos + CHUNK, file.size)).arrayBuffer());
        out.set(part, pos);
        msg.textContent = `読み込み中… ${Math.round((pos + part.length) / file.size * 100)}%`;
      }
      return out;
    }
  }
}

function looksLikePdf(data) {
  const head = new TextDecoder('latin1').decode(data.subarray(0, 1024));
  return head.includes('%PDF');
}

async function openFile(file, fileName = file.name, fromCache = false) {
  fileName = fileName.normalize('NFC'); // Macのファイル名(濁点が分かれた形)とiPhone・iPadのファイル名をそろえる
  msg.textContent = `読み込み中… ${fileName}（${(file.size / 1048576).toFixed(1)} MB）`;
  try {
    // iOSは選択したファイルを一時コピーとして渡し、時間が経つと消えることがあるため、最初に全体を読み込む
    const data = await readFile(file);
    if (!looksLikePdf(data)) throw new Error('PDFファイルではないようです');
    const loading = pdfjsLib.getDocument({
      data,
      cMapUrl: vendor('cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: vendor('standard_fonts/'),
      wasmUrl: vendor('wasm/'),
      iccUrl: vendor('iccs/'),
      isEvalSupported: false,
      enableXfa: false,
    });
    const doc = await loading.promise;

    closeDoc();
    S.doc = doc;
    S.loading = loading;
    S.name = fileName.replace(/\.pdf$/i, '');
    S.key = keyOf(fileName, file.size);
    S.numPages = doc.numPages;
    const p1 = await doc.getPage(1);
    const vp = p1.getViewport({ scale: 1 });
    S.firstPageSize = [vp.width, vp.height];

    const saved = store.get('doc:' + S.key, null);
    const defaults = store.get('defaults', { rtl: true, spread: 'auto', cover: true });
    S.rtl = saved?.rtl ?? defaults.rtl;
    S.spread = saved?.spread ?? defaults.spread;
    S.cover = saved?.cover ?? defaults.cover;
    const startPage = Math.min(saved?.page ?? 0, S.numPages - 1);

    msg.textContent = '';
    titleEl.textContent = S.name;
    home.hidden = true;
    reader.hidden = false;
    reader.classList.remove('ui');
    S.backPage = null;
    layout(startPage, true);
    touchRecent();
    // 次回「最近読んだもの」からすぐ開けるよう、アプリ内にコピーを置く（裏で実行）
    if (!fromCache) {
      const known = store.get('recent', []).find((r) => r.key === S.key);
      if (!known?.cached) keepCopy(S.key, file);
    }
  } catch (e) {
    console.error(e);
    msg.textContent = '開けませんでした: ' + (e?.name && e.name !== 'Error' ? e.name + ' ' : '') + (e?.message || e);
  }
}

function closeDoc() {
  cancelActive();
  for (const c of S.cache.values()) freeEntry(c);
  S.cache.clear();
  S.queue = [];
  stage.replaceChildren();
  if (S.loading) { S.loading.destroy().catch(() => {}); S.loading = null; }
  S.doc = null;
  S.key = null;
  S.layoutKey = '';
  resetZoom(false);
}

$('close').addEventListener('click', () => {
  clearTimeout(saveTimer);
  touchRecent();
  closeDoc();
  reader.hidden = true;
  home.hidden = false;
  renderRecent();
  renderShelf();
});

// ---------- レイアウト ----------
function stageSize() { return [stage.clientWidth, stage.clientHeight]; }

function isSpread() {
  if (S.spread === 'off') return false;
  const [W, H] = stageSize();
  const [pw, ph] = S.firstPageSize || [1, 1.4];
  // 横長画面で、かつ縦長のページのときだけ見開き
  return W > H && ph > pw;
}

function buildUnits() {
  const n = S.numPages, units = [];
  if (!isSpread()) {
    for (let i = 0; i < n; i++) units.push([i]);
  } else {
    let i = 0;
    if (S.cover && n > 0) { units.push([0]); i = 1; }
    for (; i < n; i += 2) units.push(i + 1 < n ? [i, i + 1] : [i]);
  }
  S.units = units;
  S.pageToUnit = new Array(n);
  units.forEach((u, idx) => u.forEach((p) => (S.pageToUnit[p] = idx)));
}

function layout(page, force = false) {
  const [W, H] = stageSize();
  const key = [W, H, devicePixelRatio, S.rtl, S.spread, S.cover].join(',');
  if (!force && key === S.layoutKey) return;
  S.layoutKey = key;
  cancelActive();
  for (const c of S.cache.values()) freeEntry(c);
  S.cache.clear();
  stage.replaceChildren();
  resetZoom(false);
  buildUnits();
  S.unit = S.pageToUnit[page] ?? 0;
  slider.max = String(S.numPages - 1);
  slider.classList.toggle('rtl', S.rtl);
  updateButtons();
  show();
  plan();
}

let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (S.doc) layout(S.units[S.unit]?.[0] ?? 0);
  }, 150);
});

// ---------- 描画 ----------
function freeEntry(c) {
  for (const cv of c.canvases) { cv.width = 0; cv.height = 0; } // Safariのcanvasメモリを確実に解放
  c.el.remove();
}

function cancelActive() {
  if (S.active) { try { S.active.task.cancel(); } catch {} S.active = null; }
}

function wantedUnits() {
  const u = S.unit, n = S.units.length, w = [];
  const push = (i) => { if (i >= 0 && i < n && !w.includes(i)) w.push(i); };
  push(u); push(u + 1); push(u + 2); push(u - 1); push(u + 3); push(u - 2);
  return w;
}

function plan() {
  const wanted = wantedUnits();
  // 不要になったものを捨てる
  for (const [i, c] of S.cache) {
    if (!wanted.includes(i) || (c.hires && i !== S.unit)) { freeEntry(c); S.cache.delete(i); }
  }
  if (S.active && S.active.unit !== S.unit && !wanted.includes(S.active.unit)) cancelActive();
  S.queue = wanted.filter((i) => !S.cache.has(i));
  pump();
}

async function pump() {
  if (S.running) return;
  S.running = true;
  try {
    while (S.queue.length) {
      const i = S.queue.shift();
      if (S.cache.has(i)) continue;
      const doc = S.doc;
      const entry = await renderUnit(i, 1).catch((e) => {
        if (!(e instanceof pdfjsLib.RenderingCancelledException)) console.error(e);
        return null;
      });
      if (!entry || doc !== S.doc || !wantedUnits().includes(i)) { if (entry) freeEntry(entry); continue; }
      S.cache.set(i, entry);
      stage.append(entry.el);
      if (i === S.unit) show();
    }
  } finally {
    S.running = false;
  }
}

// ユニット(1〜2ページ)を描画して要素を返す
async function renderUnit(i, zoom, existingEl) {
  const pages = S.units[i];
  const [W, H] = stageSize();
  const spread = pages.length === 2 || (isSpread());
  const slotW = spread ? W / 2 : W;
  const el = existingEl || document.createElement('div');
  el.className = 'unit';
  el.hidden = true;
  el.style.flexDirection = S.rtl ? 'row-reverse' : 'row';
  const canvases = [];
  for (const p of pages) {
    const page = await S.doc.getPage(p + 1);
    const vp1 = page.getViewport({ scale: 1 });
    const fit = Math.min(slotW / vp1.width, H / vp1.height);
    let ratio = devicePixelRatio * zoom;
    const cssW = vp1.width * fit, cssH = vp1.height * fit;
    const px = cssW * ratio * cssH * ratio;
    if (px > MAX_CANVAS_PIXELS) ratio *= Math.sqrt(MAX_CANVAS_PIXELS / px);
    const viewport = page.getViewport({ scale: fit * ratio });
    const cv = document.createElement('canvas');
    cv.width = Math.floor(viewport.width);
    cv.height = Math.floor(viewport.height);
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    const task = page.render({ canvas: cv, viewport });
    S.active = { unit: i, task };
    try {
      await task.promise;
    } catch (e) {
      for (const c of canvases.concat(cv)) { c.width = 0; c.height = 0; }
      throw e;
    } finally {
      if (S.active?.task === task) S.active = null;
    }
    canvases.push(cv);
  }
  el.append(...canvases);
  return { el, canvases, hires: zoom > 1 };
}

function show() {
  for (const [i, c] of S.cache) c.el.hidden = i !== S.unit;
  const cur = S.cache.get(S.unit);
  spinner.hidden = !!cur;
  if (cur) applyZoom();
  updatePageUI();
}

// ---------- 移動 ----------
function go(i) {
  i = Math.max(0, Math.min(S.units.length - 1, i));
  if (i === S.unit) return;
  resetZoom(false);
  S.unit = i;
  show();
  plan();
  savePosition();
}
const next = () => go(S.unit + 1);
const prev = () => go(S.unit - 1);
const leftAction = () => (S.rtl ? next() : prev());   // 画面左側の操作
const rightAction = () => (S.rtl ? prev() : next());  // 画面右側の操作

function jumpToPage(p) {
  const target = S.pageToUnit[p];
  if (target === S.unit) return;
  S.backPage = S.units[S.unit][0];
  go(target);
  updateButtons();
}

backBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (S.backPage == null) return;
  const p = S.backPage;
  S.backPage = S.units[S.unit][0];
  go(S.pageToUnit[p]);
  updateButtons();
});

// ---------- UI ----------
function pageText(unitIdx) {
  const u = S.units[unitIdx] || [0];
  const a = u[0] + 1, b = u[u.length - 1] + 1;
  return (a === b ? `${a}` : `${a}-${b}`) + ` / ${S.numPages}`;
}

function updatePageUI() {
  if (!dragging) slider.value = String(S.units[S.unit]?.[0] ?? 0);
  pageLabel.textContent = pageText(S.unit);
}

function updateButtons() {
  dirBtn.textContent = S.rtl ? '右綴じ' : '左綴じ';
  spreadBtn.textContent = S.spread === 'auto' ? '見開き: 自動' : '見開き: なし';
  if (S.backPage != null) {
    backBtn.hidden = false;
    backBtn.textContent = `↩ ${S.backPage + 1}`;
  } else {
    backBtn.hidden = true;
  }
}

function setUI(on) {
  reader.classList.toggle('ui', on);
  if (on) updatePageUI();
  else preview.hidden = true;
}
const uiVisible = () => reader.classList.contains('ui');

function saveDefaults() { store.set('defaults', { rtl: S.rtl, spread: S.spread, cover: S.cover }); }

dirBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  S.rtl = !S.rtl;
  saveDefaults();
  layout(S.units[S.unit][0], true);
  savePosition();
});
spreadBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  S.spread = S.spread === 'auto' ? 'off' : 'auto';
  saveDefaults();
  layout(S.units[S.unit][0], true);
  savePosition();
});

// スライダー：ドラッグ中は番号とプレビューだけ、離したら移動
let dragging = false, previewTimer = 0, previewTask = null;
slider.addEventListener('input', () => {
  dragging = true;
  const p = Number(slider.value);
  pageLabel.textContent = `${p + 1} / ${S.numPages}`;
  previewLabel.textContent = `${p + 1}`;
  preview.hidden = false;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => renderPreview(p), 40);
});
slider.addEventListener('change', () => {
  dragging = false;
  clearTimeout(previewTimer);
  if (previewTask) { try { previewTask.cancel(); } catch {} previewTask = null; }
  preview.hidden = true;
  jumpToPage(Number(slider.value));
  updatePageUI();
});
for (const ev of ['pointerdown', 'touchstart']) slider.addEventListener(ev, (e) => e.stopPropagation());

async function renderPreview(p) {
  if (!S.doc) return;
  if (previewTask) {
    const t = previewTask;
    previewTask = null;
    try { t.cancel(); await t.promise; } catch {}
  }
  if (previewTask) return; // 待っている間に次の描画が始まった
  try {
    const page = await S.doc.getPage(p + 1);
    if (Number(slider.value) !== p || !dragging) return;
    const vp1 = page.getViewport({ scale: 1 });
    const boxW = 150, boxH = 200;
    const fit = Math.min(boxW / vp1.width, boxH / vp1.height);
    const r = devicePixelRatio;
    const viewport = page.getViewport({ scale: fit * r });
    previewCanvas.width = Math.floor(viewport.width);
    previewCanvas.height = Math.floor(viewport.height);
    previewCanvas.style.width = vp1.width * fit + 'px';
    previewCanvas.style.height = vp1.height * fit + 'px';
    previewTask = page.render({ canvas: previewCanvas, viewport });
    await previewTask.promise;
  } catch (e) {
    if (!(e instanceof pdfjsLib.RenderingCancelledException)) console.error(e);
  }
}

// ---------- ズーム ----------
function clampZoom() {
  const [W, H] = stageSize();
  Z.s = Math.max(1, Math.min(6, Z.s));
  Z.x = Math.min(0, Math.max(W * (1 - Z.s), Z.x));
  Z.y = Math.min(0, Math.max(H * (1 - Z.s), Z.y));
}
function applyZoom() {
  const c = S.cache.get(S.unit);
  if (!c) return;
  c.el.style.transform = Z.s === 1 ? '' : `translate(${Z.x}px, ${Z.y}px) scale(${Z.s})`;
}
function resetZoom(apply = true) {
  const wasZoomed = Z.s !== 1;
  Z.s = 1; Z.x = 0; Z.y = 0;
  applyZoom();
  clearTimeout(hiresTimer);
  // 高解像度版は通常版に戻す
  if (wasZoomed) {
    const c = S.cache.get(S.unit);
    if (c?.hires) { freeEntry(c); S.cache.delete(S.unit); if (apply) { show(); plan(); } }
  }
}

let hiresTimer = 0;
function scheduleHires() {
  clearTimeout(hiresTimer);
  hiresTimer = setTimeout(async () => {
    const i = S.unit, zoom = Z.s;
    if (zoom <= 1.05) return;
    const old = S.cache.get(i);
    if (!old) return;
    cancelActive();
    try {
      const entry = await renderUnit(i, zoom);
      if (S.unit !== i || Math.abs(Z.s - zoom) > 0.01 || S.cache.get(i) !== old) { freeEntry(entry); return; }
      freeEntry(old);
      S.cache.set(i, entry);
      stage.append(entry.el);
      show();
    } catch (e) {
      if (!(e instanceof pdfjsLib.RenderingCancelledException)) console.error(e);
    }
    plan();
  }, 250);
}

function zoomAt(s, cx, cy) {
  // (cx, cy) の位置を固定したまま倍率を変える
  const px = (cx - Z.x) / Z.s, py = (cy - Z.y) / Z.s;
  Z.s = s;
  Z.x = cx - px * s;
  Z.y = cy - py * s;
  clampZoom();
  applyZoom();
}

// ---------- タッチ操作 ----------
const pts = new Map();
let g = null;
let lastCenterTap = null, centerTimer = 0;

function local(e) {
  const r = stage.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

stage.addEventListener('pointerdown', (e) => {
  stage.setPointerCapture(e.pointerId);
  pts.set(e.pointerId, local(e));
  if (pts.size === 1) {
    const p = local(e);
    g = { type: 'one', sx: p.x, sy: p.y, t: performance.now(), moved: false, zx: Z.x, zy: Z.y };
  } else if (pts.size === 2) {
    const [a, b] = [...pts.values()];
    g = { type: 'pinch', d0: dist(a, b) || 1, m0: mid(a, b), s0: Z.s, x0: Z.x, y0: Z.y };
  }
});

stage.addEventListener('pointermove', (e) => {
  if (!pts.has(e.pointerId) || !g) return;
  pts.set(e.pointerId, local(e));
  if (g.type === 'pinch' && pts.size >= 2) {
    const [a, b] = [...pts.values()];
    const m = mid(a, b);
    const s = Math.max(1, Math.min(6, g.s0 * dist(a, b) / g.d0));
    const px = (g.m0.x - g.x0) / g.s0, py = (g.m0.y - g.y0) / g.s0;
    Z.s = s; Z.x = m.x - px * s; Z.y = m.y - py * s;
    clampZoom();
    applyZoom();
  } else if (g.type === 'one') {
    const p = pts.get(e.pointerId);
    const dx = p.x - g.sx, dy = p.y - g.sy;
    if (Math.hypot(dx, dy) > 10) g.moved = true;
    if (Z.s > 1 && g.moved) {
      Z.x = g.zx + dx; Z.y = g.zy + dy;
      clampZoom();
      applyZoom();
    }
  }
});

function endPointer(e, cancelled) {
  if (!pts.has(e.pointerId)) return;
  const p = pts.get(e.pointerId);
  pts.delete(e.pointerId);
  if (!g) return;
  if (g.type === 'pinch' || g.type === 'pinchEnd') {
    // 指が1本ずつ離れても、最後の指が離れた時点で確定する
    if (pts.size === 0) {
      if (Z.s < 1.05) resetZoom(); else scheduleHires();
      g = null;
    } else {
      g = { type: 'pinchEnd' };
    }
    return;
  }
  if (g.type === 'one' && !cancelled) {
    const dx = p.x - g.sx, dy = p.y - g.sy, dt = performance.now() - g.t;
    if (!g.moved && dt < 500) tap(p.x, p.y);
    else if (g.moved && Z.s === 1 && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      if (uiVisible()) setUI(false);
      dx < 0 ? rightAction() : leftAction();
    } else if (g.moved && Z.s > 1) {
      scheduleHires();
    }
  }
  if (pts.size === 0) g = null;
}
stage.addEventListener('pointerup', (e) => endPointer(e, false));
stage.addEventListener('pointercancel', (e) => endPointer(e, true));

function tap(x, y) {
  if (uiVisible()) { setUI(false); return; }
  const [W] = stageSize();
  const r = x / W;
  if (r < TAP_EDGE) { leftAction(); return; }
  if (r > 1 - TAP_EDGE) { rightAction(); return; }
  // 中央：シングルタップでメニュー、ダブルタップでズーム
  const now = performance.now();
  if (lastCenterTap && now - lastCenterTap.t < DOUBLE_TAP_MS && Math.hypot(x - lastCenterTap.x, y - lastCenterTap.y) < 40) {
    clearTimeout(centerTimer);
    lastCenterTap = null;
    if (Z.s > 1) resetZoom();
    else { zoomAt(2.5, x, y); scheduleHires(); }
    return;
  }
  lastCenterTap = { t: now, x, y };
  clearTimeout(centerTimer);
  centerTimer = setTimeout(() => { lastCenterTap = null; setUI(true); }, DOUBLE_TAP_MS);
}

// iOSのダブルタップ拡大・ピンチによるページ拡大を抑止
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());

// ---------- キーボード ----------
document.addEventListener('keydown', (e) => {
  if (reader.hidden) return;
  switch (e.key) {
    case 'ArrowLeft': leftAction(); break;
    case 'ArrowRight': rightAction(); break;
    case ' ': case 'PageDown': case 'ArrowDown': next(); break;
    case 'PageUp': case 'ArrowUp': prev(); break;
    case 'Home': go(0); break;
    case 'End': go(S.units.length - 1); break;
    case 'Escape': setUI(!uiVisible()); break;
    default: return;
  }
  e.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(saveTimer); touchRecent(); }
  else if (!home.hidden) loadShelf(); // ホーム画面に戻ってきたら本棚を更新
});

renderRecent();
loadShelf();

// ---------- アプリの更新 ----------
// iOSはホーム画面のアプリを終了させずに再開するので、起動時だけでなく、アプリに戻ってきたときにも新しい版を確認する。
// 新しい版が入ったら、ホーム画面に「新しい版があります」を出す（読書中は邪魔しない）。
const updateBtn = $('update'), verEl = $('ver'), checkBtn = $('check-update');
const sw = navigator.serviceWorker;
const hadController = !!sw?.controller;

function askVersion() { sw?.controller?.postMessage({ type: 'version' }); }

// 右下には「今表示している画面の版」を出す。新しい版が届いても、切り替えるまでは書き換えない
let pageVersion = null;
function showUpdateReady(newVersion) {
  updateBtn.hidden = false;
  if (pageVersion && newVersion && newVersion !== pageVersion) {
    verEl.textContent = `版 ${pageVersion}（新しい版 ${newVersion} が届いています）`;
  }
}
sw?.addEventListener('message', (e) => {
  if (e.data?.type === 'update-ready') showUpdateReady();
  if (e.data?.type === 'version') {
    if (!pageVersion) { pageVersion = e.data.version; verEl.textContent = '版 ' + pageVersion; }
    else if (e.data.version !== pageVersion) showUpdateReady(e.data.version);
  }
});
// 新しい版のサービスワーカーが有効になった＝新しい版が届いた
sw?.addEventListener('controllerchange', () => {
  if (hadController) updateBtn.hidden = false;
  askVersion(); // 届いた版の番号を聞く（表示中の版の番号は変えない）
});
updateBtn.addEventListener('click', () => location.reload());

let checkPromise = null;
function checkForUpdate(manual = false) {
  if (!sw) return;
  if (manual) checkBtn.textContent = '確認中…';
  // 確認中にもう一度呼ばれたら、同じ確認の結果を使う
  checkPromise ||= (async () => {
    try {
      const reg = await sw.getRegistration();
      await reg?.update();
      return { ok: true, incoming: !!(reg?.installing || reg?.waiting) };
    } catch {
      return { ok: false };
    } finally {
      setTimeout(() => { checkPromise = null; }, 0);
    }
  })();
  checkPromise.then((r) => {
    if (!manual) return;
    checkBtn.textContent = !r.ok ? '確認できませんでした'
      : r.incoming ? '新しい版を取り込み中…'
      : updateBtn.hidden ? '最新です' : '新しい版があります';
    setTimeout(() => { checkBtn.textContent = '更新を確認'; }, 2500);
  });
}
checkBtn.addEventListener('click', () => checkForUpdate(true));
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
askVersion();
checkForUpdate();

// テスト用フック
window.__reader = { S, Z, go, jumpToPage, openFile, LIBRARY, db, shelf, loadShelf, selectServer, parseServerUrl };
