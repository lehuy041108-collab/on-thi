// Bản web tự do: không cần đăng nhập. Tick, ghi chú, ảnh lưu trên máy đang dùng,
// và nếu đã nối thì đồng bộ giữa các máy qua gist bí mật trên GitHub của chủ web.
// Lịch và danh sách file đọc từ data.json, nên cập nhật data.json là web tự đổi.
(() => {
  'use strict';
  const KEY = 'onthi-v1';
  const FIXED = ['days', 'materials'];
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
  const store = { days: {}, materials: {}, progress: {}, extra: {}, notes: {}, files: {}, ...saved };
  const SYNCED = ['progress', 'extra', 'notes', 'files'];
  // times[c][id] = lúc sửa cuối (ms). Mục đã xoá vẫn giữ mốc giờ để máy kia biết mà xoá theo.
  let times = {};
  try { times = JSON.parse(localStorage.getItem('onthi-gio')) || {}; } catch {}
  for (const c of SYNCED) {
    times[c] ||= {};
    for (const [id, d] of Object.entries(store[c])) times[c][id] ||= d.updatedAt || d.createdAt || 1;
  }
  const listeners = {};
  const urls = new Map();

  const idb = new Promise((ok, no) => {
    const r = indexedDB.open('onthi-anh', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('anh');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
  idb.catch(() => {});
  const run = async (mode, fn) => {
    const db = await idb;
    return new Promise((ok, no) => {
      const tx = db.transaction('anh', mode);
      const req = fn(tx.objectStore('anh'));
      tx.oncomplete = () => ok(req.result);
      tx.onerror = tx.onabort = () => no(tx.error || new Error('hết bộ nhớ'));
    });
  };

  const persist = () => {
    const out = {};
    for (const c of ['progress', 'extra', 'notes', 'files']) out[c] = store[c];
    localStorage.setItem(KEY, JSON.stringify(out));
    localStorage.setItem('onthi-gio', JSON.stringify(times));
  };
  const snap = c => ({
    docs: Object.entries(store[c]).map(([id, d]) => ({ id, exists: true, data: () => d })),
    metadata: { fromCache: false, hasPendingWrites: false }
  });
  const emit = c => (listeners[c] || []).forEach(f => f(snap(c)));
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const doc = path => {
    const [c, id] = path.split('/');
    const change = async fn => {
      if (FIXED.includes(c)) throw new Error('không sửa được');
      const before = store[c];
      const beforeT = times[c][id];
      store[c] = { ...before };
      fn(store[c]);
      times[c][id] = Math.max(Date.now(), (beforeT || 0) + 1);
      try { persist(); } catch { store[c] = before; times[c][id] = beforeT; throw new Error('bộ nhớ trình duyệt đầy hoặc bị chặn'); }
      emit(c);
      cloud.soon();
    };
    return {
      set: d => change(o => { o[id] = JSON.parse(JSON.stringify(d)); }),
      delete: () => change(o => { delete o[id]; })
    };
  };

  const ready = (async () => {
    const res = await fetch('data.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`không tải được lịch (mã ${res.status})`);
    const data = await res.json();
    store.days = data.days;
    store.materials = data.materials;
    for (const f of Object.values(store.files)) {
      try {
        const blob = await run('readonly', s => s.get(f.assetId));
        if (blob) urls.set(f.assetId, URL.createObjectURL(blob));
      } catch {}
    }
  })();

  // Ảnh chụp điện thoại rất nặng: thu về cạnh dài 1800 px trước khi lưu
  async function shrink(blob) {
    if (!/^image\/(jpeg|png|webp)$/.test(blob.type) || blob.size < 600000) return blob;
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
      const k = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(bmp.width * k);
      cv.height = Math.round(bmp.height * k);
      const g = cv.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, cv.width, cv.height);
      g.drawImage(bmp, 0, 0, cv.width, cv.height);
      const out = await new Promise(ok => cv.toBlob(ok, 'image/jpeg', 0.8));
      return out && out.size < blob.size ? out : blob;
    } catch { return blob; }
  }
  const toB64 = blob => new Promise((ok, no) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(',')[1]);
    r.onerror = () => no(r.error);
    r.readAsDataURL(blob);
  });
  const fromB64 = (b64, type) => new Blob([Uint8Array.from(atob(b64), ch => ch.charCodeAt(0))], { type });

  // ---------- Đồng bộ giữa các máy ----------
  const cloud = (() => {
    const API = 'https://api.github.com/gists';
    const FILE = 'on-thi-du-lieu.json';
    const NOTE = 'Du lieu web on thi, dung xoa';
    const MAX_FILE = 7e6;
    const get = k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } };
    let token = get('onthi-ma');
    let gid = get('onthi-kho');
    let etag = '';
    let busy = false;
    let again = false;
    let timer = 0;
    let label = token ? 'Đang đồng bộ...' : 'Chưa nối máy khác';
    let problem = '';

    function say(text, err = '') {
      label = text;
      problem = err;
      const pill = document.getElementById('sync-status');
      if (pill && !/^Đang tải|^Đang kết nối/.test(pill.textContent)) pill.textContent = text;
      document.dispatchEvent(new Event('onthi-sync'));
    }
    async function call(url, opt = {}) {
      const res = await fetch(url, {
        cache: 'no-store', ...opt,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, ...opt.headers }
      });
      if (res.ok || res.status === 304) return res;
      const e = new Error(res.status === 401 ? 'Mã kết nối sai hoặc đã hết hạn'
        : res.status === 403 || res.status === 429 ? 'GitHub tạm chặn hoặc mã thiếu quyền gist'
        : res.status === 404 ? 'Không thấy kho dữ liệu, hoặc mã thiếu quyền gist' : `GitHub báo lỗi ${res.status}`);
      e.status = res.status;
      throw e;
    }
    const post = (files, description) => call(API, { method: 'POST', body: JSON.stringify({ description, public: false, files }) }).then(r => r.json());
    const setGid = id => { gid = id; etag = ''; localStorage.setItem('onthi-kho', id); };

    const pack = () => {
      const out = { v: 1 };
      for (const c of SYNCED) {
        out[c] = {};
        for (const [id, t] of Object.entries(times[c])) out[c][id] = store[c][id] ? { t, d: store[c][id] } : { t };
      }
      return out;
    };
    // Mục nào sửa sau thì giữ. Trả về true nếu máy này có thứ mới hơn kho chung.
    function merge(remote) {
      let ahead = false;
      for (const c of SYNCED) {
        const r = remote?.[c] || {};
        let changed = false;
        const next = { ...store[c] };
        for (const [id, e] of Object.entries(r)) {
          const mine = times[c][id] || 0;
          if (e.t > mine) {
            times[c][id] = e.t;
            if (e.d) next[id] = e.d; else delete next[id];
            changed = true;
          }
        }
        for (const [id, t] of Object.entries(times[c])) if (t > (r[id]?.t || 0)) ahead = true;
        if (changed) { store[c] = next; persist(); emit(c); }
      }
      return ahead;
    }
    async function findStore() {
      const list = await (await call(`${API}?per_page=100`)).json();
      const mine = list.filter(g => g.files?.[FILE]).sort((a, b) => a.created_at < b.created_at ? -1 : 1);
      setGid(mine.length ? mine[0].id : (await post({ [FILE]: { content: JSON.stringify({ v: 1 }) } }, NOTE)).id);
    }
    const readFile = async f => f.truncated ? (await fetch(f.raw_url, { cache: 'no-store' })).text() : f.content;

    async function pushFiles() {
      for (const [id, f] of Object.entries(store.files)) {
        if (f.gist) continue;
        const blob = await run('readonly', s => s.get(f.assetId)).catch(() => null);
        if (!blob || blob.size > MAX_FILE) continue;
        const g = await post({ 'tep.txt': { content: await toB64(blob) } }, 'Tep bai lam cua web on thi');
        if (!store.files[id]) { dropFile(g.id); continue; }
        store.files = { ...store.files, [id]: { ...store.files[id], gist: g.id } };
        times.files[id] = Math.max(Date.now(), times.files[id] + 1);
        persist();
        emit('files');
      }
    }
    const failed = new Set();
    async function pullFiles() {
      let got = false;
      for (const f of Object.values(store.files)) {
        if (urls.has(f.assetId) || !f.gist || failed.has(f.gist)) continue;
        try {
          const g = await (await call(`${API}/${f.gist}`)).json();
          const blob = fromB64(await readFile(Object.values(g.files)[0]), f.contentType || 'image/jpeg');
          await run('readwrite', s => s.put(blob, f.assetId)).catch(() => {});
          urls.set(f.assetId, URL.createObjectURL(blob));
          got = true;
        } catch (e) { if (e.status === 404) failed.add(f.gist); else throw e; }
      }
      if (got) emit('files');
    }
    function dropFile(id) { if (token) call(`${API}/${id}`, { method: 'DELETE' }).catch(() => {}); }

    async function sync() {
      if (!token) return;
      if (busy) { again = true; return; }
      busy = true;
      clearTimeout(timer);
      try {
        await ready;
        if (!gid) await findStore();
        await pushFiles();
        let res;
        try { res = await call(`${API}/${gid}`, etag ? { headers: { 'If-None-Match': etag } } : {}); }
        catch (e) {
          if (e.status !== 404) throw e;
          await findStore();
          res = await call(`${API}/${gid}`);
        }
        if (res.status !== 304) {
          const g = await res.json();
          const text = g.files[FILE] ? await readFile(g.files[FILE]) : '{}';
          etag = res.headers.get('etag') || '';
          remote = JSON.parse(text);
        }
        if (merge(remote)) {
          const body = pack();
          await call(`${API}/${gid}`, { method: 'PATCH', body: JSON.stringify({ files: { [FILE]: { content: JSON.stringify(body) } } }) });
          remote = body;
          etag = '';
        }
        await pullFiles();
        say('Đã đồng bộ');
      } catch (e) {
        say(e.status === 401 ? 'Cần nối lại' : navigator.onLine === false ? 'Mất mạng, đã lưu ở máy' : 'Chưa đồng bộ được', e.status ? e.message : 'Không gọi được GitHub, sẽ tự thử lại');
      }
      busy = false;
      const wait = again ? 1500 : problem ? 60000 : 20000;
      again = false;
      timer = setTimeout(() => { if (document.visibilityState === 'visible') sync(); }, wait);
    }
    let remote = null;
    let soonT = 0;
    function soon() {
      if (!token) return;
      say('Đang đồng bộ...');
      clearTimeout(soonT);
      soonT = setTimeout(sync, 1500);
    }
    document.addEventListener('visibilitychange', () => sync());
    addEventListener('online', () => sync());

    async function connect(value) {
      const old = token;
      token = value.trim();
      gid = '';
      try {
        const res = await call(`${API}?per_page=1`);
        const scopes = res.headers.get('x-oauth-scopes');
        if (scopes !== null && !/\bgist\b/.test(scopes)) throw new Error('Mã này thiếu quyền gist, tạo lại bằng nút ở bước 1');
      } catch (e) { token = old; gid = get('onthi-kho'); throw e.status || !(e instanceof TypeError) ? e : new Error('Không gọi được GitHub, kiểm tra mạng'); }
      localStorage.setItem('onthi-ma', token);
      etag = '';
      remote = null;
      say('Đang đồng bộ...');
      await sync();
    }
    function disconnect() {
      token = gid = etag = '';
      remote = null;
      clearTimeout(timer);
      localStorage.removeItem('onthi-ma');
      localStorage.removeItem('onthi-kho');
      say('Chưa nối máy khác');
    }
    return { sync, soon, connect, disconnect, dropFile, on: () => Boolean(token), label: () => label, problem: () => problem,
      link: () => `${location.origin}${location.pathname}#noi=${token}` };
  })();
  window.onThiSync = cloud;

  const db = {
    doc,
    collection: c => ({
      add: d => doc(`${c}/${newId()}`).set(d),
      onSnapshot: f => { (listeners[c] ||= []).push(f); queueMicrotask(() => f(snap(c))); }
    })
  };
  const assets = {
    async upload(blob) {
      blob = await shrink(blob);
      const id = 'anh-' + newId();
      await run('readwrite', s => s.put(blob, id));
      urls.set(id, URL.createObjectURL(blob));
      navigator.storage?.persist?.().catch(() => {});
      return { id, sizeBytes: blob.size, contentType: blob.type };
    },
    async delete(id) {
      const f = Object.values(store.files).find(x => x.assetId === id);
      if (f?.gist) cloud.dropFile(f.gist);
      await run('readwrite', s => s.delete(id));
      URL.revokeObjectURL(urls.get(id));
      urls.delete(id);
    }
  };
  window.localAssetUrl = id => urls.get(id) || `files/${encodeURIComponent(id)}`;
  window.claude = { use: async k => { await ready; return k === 'db' ? db : k === 'assets' ? assets : null; } };

  // Nút chép kết quả trong ngày để dán cho Claude
  const NAMES = { mach: 'Mạch điện', dstt: 'ĐSTT', hoa: 'Hoá' };
  function summary(date) {
    const rows = Object.values(store.progress).filter(p => p.date === date && (p.done || p.status));
    const out = [`Kết quả ôn thi ngày ${date.split('-').reverse().join('/')}`];
    for (const s of Object.keys(NAMES)) {
      const mine = rows.filter(p => p.subject === s);
      if (!mine.length) continue;
      out.push(`${NAMES[s]}:`);
      for (const p of mine) out.push(`- ${p.item}: ${p.status === 'dung' ? 'đúng' : p.status === 'sai' ? 'SAI' : 'đã làm'}${p.note ? ` (${p.note})` : ''}`);
    }
    if (!rows.length) out.push('Chưa tick bài nào.');
    if (store.notes[date]?.text) out.push(`Ghi chú: ${store.notes[date].text}`);
    return out.join('\n');
  }
  addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('copy-day');
    const msg = document.getElementById('copy-msg');
    setupSyncUI();
    btn.addEventListener('click', async () => {
      const text = summary(document.getElementById('date-picker').value);
      try {
        await navigator.clipboard.writeText(text);
        msg.textContent = 'Đã chép. Mở Claude và dán vào nhé.';
      } catch {
        msg.textContent = text;
        msg.style.whiteSpace = 'pre-wrap';
      }
    });
  });

  function setupSyncUI() {
    const $ = id => document.getElementById(id);
    const dlg = $('sync-dialog');
    const input = $('sync-token');
    const msg = $('sync-msg');
    const draw = () => {
      const on = cloud.on();
      $('sync-card').classList.toggle('hidden', on);
      $('sync-off').classList.toggle('hidden', on);
      $('sync-on').classList.toggle('hidden', !on);
      $('sync-state').textContent = cloud.problem() || cloud.label();
    };
    const open = () => {
      msg.textContent = '';
      $('sync-qr').replaceChildren();
      $('sync-show-qr').classList.remove('hidden');
      draw();
      if (!dlg.open) dlg.showModal();
    };
    const connect = async value => {
      msg.textContent = 'Đang kiểm tra...';
      $('sync-connect').disabled = true;
      try {
        await cloud.connect(value);
        input.value = '';
        msg.textContent = cloud.problem() ? '' : 'Nối xong. Máy này đã dùng chung dữ liệu.';
      } catch (e) { msg.textContent = `Chưa nối được: ${e.message}.`; }
      $('sync-connect').disabled = false;
      draw();
    };
    $('sync-open').addEventListener('click', open);
    $('sync-status').addEventListener('click', open);
    $('sync-close').addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => $('sync-qr').replaceChildren());
    $('sync-form').addEventListener('submit', e => { e.preventDefault(); if (input.value.trim()) connect(input.value); });
    $('sync-now').addEventListener('click', () => { msg.textContent = ''; cloud.sync(); });
    $('sync-stop').addEventListener('click', () => { cloud.disconnect(); msg.textContent = 'Đã ngắt. Dữ liệu trên máy này vẫn còn.'; draw(); });
    $('sync-show-qr').addEventListener('click', () => {
      const q = qrcode(0, 'M');
      q.addData(cloud.link());
      q.make();
      const n = q.getModuleCount();
      const cv = document.createElement('canvas');
      cv.width = cv.height = (n + 8) * 6;
      const g = cv.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, cv.width, cv.height);
      g.fillStyle = '#000';
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect((x + 4) * 6, (y + 4) * 6, 6, 6);
      cv.style.cssText = 'display:block;width:min(260px,100%);margin:10px auto;border-radius:8px';
      cv.setAttribute('role', 'img');
      cv.setAttribute('aria-label', 'Mã QR để nối máy khác');
      $('sync-qr').replaceChildren(cv);
      $('sync-show-qr').classList.add('hidden');
    });
    document.addEventListener('onthi-sync', draw);
    draw();
    const m = location.hash.match(/^#noi=([\w-]+)$/);
    if (m) {
      history.replaceState(null, '', location.pathname);
      open();
      if (cloud.on()) msg.textContent = 'Máy này đã nối sẵn rồi.';
      else connect(m[1]);
    } else cloud.sync();
  }
})();
