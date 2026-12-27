// Bản web tự do: không cần đăng nhập. Tick, ghi chú, ảnh lưu ngay trên máy đang dùng.
// Lịch và danh sách file đọc từ data.json, nên cập nhật data.json là web tự đổi.
(() => {
  'use strict';
  const KEY = 'onthi-v1';
  const FIXED = ['days', 'materials'];
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY)) || {}; } catch {}
  const store = { days: {}, materials: {}, progress: {}, extra: {}, notes: {}, files: {}, ...saved };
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
      store[c] = { ...before };
      fn(store[c]);
      try { persist(); } catch { store[c] = before; throw new Error('bộ nhớ trình duyệt đầy hoặc bị chặn'); }
      emit(c);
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

  const db = {
    doc,
    collection: c => ({
      add: d => doc(`${c}/${newId()}`).set(d),
      onSnapshot: f => { (listeners[c] ||= []).push(f); queueMicrotask(() => f(snap(c))); }
    })
  };
  const assets = {
    async upload(blob) {
      const id = 'anh-' + newId();
      await run('readwrite', s => s.put(blob, id));
      urls.set(id, URL.createObjectURL(blob));
      navigator.storage?.persist?.().catch(() => {});
      return { id, sizeBytes: blob.size, contentType: blob.type };
    },
    async delete(id) {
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
})();
