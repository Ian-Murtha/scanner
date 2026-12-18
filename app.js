'use strict';

const APP_VERSION = '2026-12-18.1';
const $ = (id) => document.getElementById(id);
$('version').textContent = 'Version ' + APP_VERSION;

// ===================================================================
// Helpers
// ===================================================================
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Normalized form used to compare a scanned barcode with the Control # column:
// upper-case, letters and digits only ("12281-t " -> "12281T").
const normKey = (s) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

let toastTimer;
function toast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 5000 : 2200);
}

function show(viewId) {
  ['setupView', 'authView', 'mainView'].forEach((v) => $(v).classList.toggle('hidden', v !== viewId));
}

const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('localStorage', e); } };

// ===================================================================
// Supabase
// ===================================================================
const cfg = window.APP_CONFIG || {};
const configured = cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && !/YOUR-/.test(cfg.SUPABASE_URL + cfg.SUPABASE_ANON_KEY);
const sb = configured ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;

// ===================================================================
// State
// ===================================================================
let months = lsGet('months', []);          // [{id, label, file_name, created_at}]
let monthId = lsGet('monthId', null);
let rows = new Map();                       // id -> work order row
let byKey = new Map();                      // normalized control # -> [rows]
let byKeyNoZeros = new Map();               // same, leading zeros removed
let pending = lsGet('pending', []);         // offline queue: [{id, monthId, fields}]
let channel = null;

const isFound = (r) => !!r.found_at;
const isClosed = (r) => !!r.closed_at;

function rebuildIndex() {
  byKey = new Map();
  byKeyNoZeros = new Map();
  for (const r of rows.values()) {
    const k = normKey(r.control_number);
    if (!k) continue;
    (byKey.get(k) || byKey.set(k, []).get(k)).push(r);
    const z = k.replace(/^0+/, '');
    (byKeyNoZeros.get(z) || byKeyNoZeros.set(z, []).get(z)).push(r);
  }
}

function setRows(list) {
  rows = new Map(list.map((r) => [r.id, r]));
  // Re-apply changes made offline that the server hasn't received yet.
  for (const p of pending) if (rows.has(p.id)) Object.assign(rows.get(p.id), p.fields);
  rebuildIndex();
  saveCache();
}

function saveCache() {
  if (monthId) lsSet('rows:' + monthId, [...rows.values()]);
}

// Match a scanned value to rows. Returns [] when not on the list.
function matchScan(raw) {
  const k = normKey(raw);
  if (!k) return [];
  if (byKey.has(k)) return byKey.get(k);
  const z = k.replace(/^0+/, '');
  if (byKeyNoZeros.has(z)) return byKeyNoZeros.get(z);
  // The barcode may carry extra characters around the control number
  // (e.g. a prefix). Accept it only if exactly one control # fits.
  const hits = [...byKey.keys()].filter((key) => key.length >= 4 && k.includes(key));
  return hits.length === 1 ? byKey.get(hits[0]) : [];
}

// ===================================================================
// Sync: local change first, then server (queued while offline)
// ===================================================================
function updateRows(list, fields) {
  for (const r of list) {
    Object.assign(r, fields);
    pending.push({ id: r.id, monthId: r.month_id, fields });
  }
  lsSet('pending', pending);
  saveCache();
  renderAll();
  flush();
}

let flushing = false;
async function flush() {
  if (flushing || !sb) return;
  flushing = true;
  try {
    while (pending.length) {
      if (!navigator.onLine) break;
      const p = pending[0];
      const { error } = await sb.from('work_orders').update(p.fields).eq('id', p.id);
      if (error) {
        if (/fetch|network|timeout|JWT/i.test(error.message || '')) break; // try again later
        console.error(error);
        toast('Could not save a change: ' + error.message, true);
      }
      pending.shift();
      lsSet('pending', pending);
    }
  } catch (e) {
    console.warn('flush failed, will retry', e);
  } finally {
    flushing = false;
    renderSync();
  }
}
window.addEventListener('online', () => { flush(); if (monthId) loadMonth(monthId, true); });
window.addEventListener('offline', renderSync);
setInterval(() => { if (pending.length) flush(); }, 15000);

function renderSync() {
  const el = $('syncStatus');
  if (!navigator.onLine) {
    el.textContent = pending.length ? `Offline · ${pending.length} saved on device` : 'Offline';
    el.className = 'sync offline';
  } else if (pending.length) {
    el.textContent = `⟳ ${pending.length} to sync`;
    el.className = 'sync pending';
  } else {
    el.textContent = '✓ Synced';
    el.className = 'sync ok';
  }
}

// ===================================================================
// Loading data
// ===================================================================
async function loadMonths() {
  const { data, error } = await sb.from('months').select('*').order('created_at', { ascending: false });
  if (error) { console.warn(error); return; }
  months = data;
  lsSet('months', months);
  if (!months.some((m) => m.id === monthId)) monthId = months[0]?.id || null;
  lsSet('monthId', monthId);
  renderMonthSelect();
}

async function loadMonth(id, quiet) {
  if (!id) { rows = new Map(); rebuildIndex(); renderAll(); return; }
  if (!quiet) {
    // Show the cached copy immediately (works offline), then refresh.
    setRows(lsGet('rows:' + id, []));
    renderAll();
  }
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('work_orders').select('*').eq('month_id', id)
      .order('id').range(from, from + 999);
    if (error) { console.warn(error); renderSync(); return; }
    all.push(...data);
    if (data.length < 1000) break;
  }
  if (id !== monthId) return; // user switched months meanwhile
  setRows(all);
  renderAll();
  subscribe(id);
}

function subscribe(id) {
  if (channel && channel.topic.endsWith(id)) return;
  if (channel) sb.removeChannel(channel);
  channel = sb.channel('wo-' + id)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'work_orders', filter: 'month_id=eq.' + id }, (payload) => {
      if (payload.eventType === 'DELETE') { loadMonth(id, true); return; }
      const n = payload.new;
      const r = rows.get(n.id);
      if (r) Object.assign(r, n); else rows.set(n.id, n);
      for (const p of pending) if (p.id === n.id) Object.assign(rows.get(n.id), p.fields);
      rebuildIndex();
      saveCache();
      renderAll();
    })
    .subscribe();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkForUpdate();
  if (document.visibilityState === 'visible' && sb && monthId) { flush(); loadMonth(monthId, true); }
  if (document.visibilityState === 'hidden') stopCamera();
});

// ===================================================================
// Import spreadsheet
// ===================================================================
const COLS = {
  wo_number: /work\s*order|^wo\b/i,
  requested_on: /requested/i,
  control_number: /control/i,
  manufacturer: /manufacturer|mfr/i,
  model_description: /model\s*desc/i,
  model: /^model\b(?!\s*desc)/i,
  serial: /serial/i,
  department: /department|dept/i,
  facility: /facility/i,
};

function cellText(v) {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).trim();
}

// Reads the first sheet whose FIRST ROW has a "Work Order #" column.
// The file name doesn't matter.
async function parseWorkbook(file) {
  const result = await readXlsxFile(file);
  // Newer versions return [{sheet, data}], older ones return rows directly.
  const sheets = Array.isArray(result[0]?.data) ? result.map((s) => s.data) : [result];
  for (const data of sheets) {
    const header = (data[0] || []).map(cellText);
    if (!header.some((h) => COLS.wo_number.test(h))) continue;
    const col = {};
    for (const [field, re] of Object.entries(COLS)) {
      const i = header.findIndex((h, idx) => re.test(h) && !Object.values(col).includes(idx));
      if (i >= 0) col[field] = i;
    }
    const out = [];
    const seen = new Set();
    for (const r of data.slice(1)) {
      const wo = cellText(r[col.wo_number]);
      if (!wo || seen.has(wo)) continue;
      seen.add(wo);
      const rec = {};
      for (const [field, i] of Object.entries(col)) rec[field] = cellText(r[i]) || null;
      rec.wo_number = wo;
      out.push(rec);
    }
    return { records: out, hasControl: col.control_number != null };
  }
  throw new Error('The first row of the file needs a "Work Order #" column heading.');
}

async function readFileOrToast(file) {
  try {
    const parsed = await parseWorkbook(file);
    if (!parsed.records.length) throw new Error('No work orders found in that file.');
    return parsed;
  } catch (e) {
    toast(e.message || 'Could not read that file.', true);
    return null;
  }
}

async function upsertRecords(monthIdForRows, records) {
  const payload = records.map((r) => ({ ...r, month_id: monthIdForRows }));
  for (let i = 0; i < payload.length; i += 500) {
    const { error } = await sb.from('work_orders')
      .upsert(payload.slice(i, i + 500), { onConflict: 'month_id,wo_number' });
    if (error) throw error;
  }
}

// New month: the full monthly PM list.
async function importNewMonth(file) {
  const parsed = await readFileOrToast(file);
  if (!parsed) return;
  if (!parsed.hasControl) {
    toast('A new month\'s list also needs a "Control #" column in the first row.', true);
    return;
  }
  const { records } = parsed;
  const suggested = new Date().toLocaleString('en-US', { month: 'short', year: 'numeric' }).toUpperCase();
  const label = (prompt(`Found ${records.length} work orders.\nName for this month's list:`, suggested) || '').trim();
  if (!label) return;
  if (months.some((m) => m.label.toLowerCase() === label.toLowerCase())) {
    toast(`"${label}" already exists. To refresh it, use "Update from open-WO list".`, true);
    return;
  }
  const { data: month, error } = await sb.from('months').insert({ label, file_name: file.name }).select().single();
  if (error) { toast('Import failed: ' + error.message, true); return; }
  try {
    await upsertRecords(month.id, records);
  } catch (e) {
    toast('Import failed: ' + e.message, true);
    return;
  }
  monthId = month.id;
  lsSet('monthId', monthId);
  await loadMonths();
  await loadMonth(monthId);
  const units = new Set(records.map((r) => normKey(r.control_number))).size;
  toast(`Imported ${records.length} work orders (${units} units)`);
}

// Update: a current list of still-open WOs. Anything on this month's list
// that isn't in it any more was closed by someone else.
function listWos(list, max = 12) {
  const nums = list.map((r) => r.wo_number);
  return nums.slice(0, max).join(', ') + (nums.length > max ? `, … (+${nums.length - max} more)` : '');
}

async function updateFromOpenList(file) {
  const month = months.find((m) => m.id === monthId);
  if (!month) { toast('Select or import a month first.', true); return; }
  const parsed = await readFileOrToast(file);
  if (!parsed) return;
  const { records } = parsed;
  const inFile = new Set(records.map((r) => r.wo_number));
  const current = [...rows.values()];
  const known = new Set(current.map((r) => r.wo_number));

  const overlap = records.filter((r) => known.has(r.wo_number)).length;
  if (!overlap) {
    toast(`None of the WOs in that file are on ${month.label}. Wrong file or wrong month selected?`, true);
    return;
  }
  const closedElsewhere = current.filter((r) => !isClosed(r) && !inFile.has(r.wo_number));
  const reopened = current.filter((r) => r.closed_via === 'others' && inFile.has(r.wo_number));
  const added = records.filter((r) => !known.has(r.wo_number));
  const openNow = current.filter((r) => !isClosed(r)).length;
  const stillOpen = openNow - closedElsewhere.length;

  if (!closedElsewhere.length && !reopened.length && !added.length) {
    toast(`${month.label} is already up to date with that file.`);
    return;
  }
  const lines = [`Update ${month.label} from this file?`, ''];
  if (closedElsewhere.length) lines.push(`• ${closedElsewhere.length} WOs are no longer open and will be marked closed by someone else: ${listWos(closedElsewhere)}`);
  if (reopened.length) lines.push(`• ${reopened.length} WOs marked closed by someone else are open again and will be reopened: ${listWos(reopened)}`);
  if (added.length) lines.push(`• ${added.length} new WOs will be added: ${listWos(added)}`);
  lines.push(`• ${stillOpen + reopened.length} still open`);
  if (openNow && closedElsewhere.length > openNow / 2) {
    lines.push('', `⚠️ WARNING: this would close ${closedElsewhere.length} of your ${openNow} open WOs. Make sure the file covers all of your PMs for this month, not just part of them.`);
  }
  if (!confirm(lines.join('\n'))) return;

  try {
    if (added.length) await upsertRecords(month.id, added);
  } catch (e) {
    toast('Update failed: ' + e.message, true);
    return;
  }
  const now = nowIso();
  if (closedElsewhere.length) updateRows(closedElsewhere, { closed_at: now, closed_via: 'others' });
  if (reopened.length) updateRows(reopened, { closed_at: null, closed_via: null });
  if (added.length) await loadMonth(monthId, true);
  toast(`Updated ${month.label}: ${closedElsewhere.length} closed by others, ${added.length} added`);
}

// ===================================================================
// Rendering
// ===================================================================
function renderMonthSelect() {
  const sel = $('monthSelect');
  sel.innerHTML = months.length
    ? months.map((m) => `<option value="${esc(m.id)}"${m.id === monthId ? ' selected' : ''}>${esc(m.label)}</option>`).join('')
    : '<option>No lists yet</option>';
  sel.disabled = !months.length;
}

function allRows() {
  return [...rows.values()].sort((a, b) =>
    (a.department || '').localeCompare(b.department || '') ||
    (a.control_number || '').localeCompare(b.control_number || '', undefined, { numeric: true }) ||
    a.wo_number.localeCompare(b.wo_number, undefined, { numeric: true }));
}

function renderProgress() {
  const list = [...rows.values()];
  const n = list.length;
  const found = list.filter(isFound).length;
  const closed = list.filter(isClosed).length;
  const foundOpen = list.filter((r) => isFound(r) && !isClosed(r)).length;
  $('barClosed').style.width = n ? (closed / n) * 100 + '%' : '0';
  $('barFound').style.width = n ? (foundOpen / n) * 100 + '%' : '0';
  $('progressText').innerHTML = n
    ? `<b class="f">Found ${found}</b> · <b class="c">Closed ${closed}</b> · of ${n} work orders`
    : '';
  $('emptyState').classList.toggle('hidden', n > 0);
}

function itemHtml(r, mode) {
  const status = isClosed(r) ? 'closed' : isFound(r) ? 'found' : '';
  const pill = isClosed(r) ? `<span class="pill closed">${r.closed_via === 'others' ? 'CLOSED BY OTHERS' : 'CLOSED'}</span>` : isFound(r) ? '<span class="pill found">FOUND</span>' : '';
  const desc = [r.model_description, [r.manufacturer, r.model].filter(Boolean).join(' '), 'SN ' + (r.serial || '—')].filter(Boolean).join(' · ');
  const info = `<div class="main"><div class="ctl">${esc(r.control_number || '(no control #)')}${pill}</div>
      <div class="desc">${esc(desc)}</div>
      <div class="desc">WO ${esc(r.wo_number)}${mode === 'close' ? ' · ' + esc(r.department || '') : ''}</div></div>`;
  if (mode === 'close') {
    const btn = isClosed(r)
      ? `<button data-act="reopen" data-id="${r.id}">Reopen</button>`
      : `<button class="closeBtn" data-act="close" data-id="${r.id}">✓ Closed</button>`;
    return `<div class="item ${status}"><button class="wo" data-act="copy" data-id="${r.id}" title="Copy WO #">${esc(r.wo_number)}</button>${info}${btn}</div>`;
  }
  const btn = isFound(r)
    ? `<button data-act="unfind" data-id="${r.id}">Undo</button>`
    : `<button class="primary" data-act="find" data-id="${r.id}">Found</button>`;
  return `<div class="item ${status}">${info}${btn}</div>`;
}

function matchesSearch(r, q) {
  if (!q) return true;
  const hay = [r.control_number, r.wo_number, r.serial, r.model, r.model_description, r.manufacturer, r.department].join(' ').toUpperCase();
  return q.split(/\s+/).every((t) => hay.includes(t));
}

let listFilter = 'remaining';
const openDepts = new Set();
function renderList() {
  const q = $('listSearch').value.trim().toUpperCase();
  const list = allRows().filter((r) =>
    (listFilter === 'all' || (listFilter === 'found' ? isFound(r) : !isFound(r))) && matchesSearch(r, q));
  const groups = new Map();
  for (const r of list) {
    const d = r.department || '(No department)';
    (groups.get(d) || groups.set(d, []).get(d)).push(r);
  }
  const deptTotals = new Map();
  for (const r of rows.values()) {
    const d = r.department || '(No department)';
    const t = deptTotals.get(d) || deptTotals.set(d, { n: 0, f: 0 }).get(d);
    t.n++; if (isFound(r)) t.f++;
  }
  if (!groups.size) {
    $('deptList').innerHTML = `<div class="empty">${rows.size ? 'Nothing here.' : ''}</div>`;
    return;
  }
  $('deptList').innerHTML = [...groups].map(([d, items]) => {
    const t = deptTotals.get(d);
    const open = q || openDepts.has(d) ? ' open' : '';
    return `<details data-dept="${esc(d)}"${open}><summary><span class="t">${esc(d)}</span><span class="n">${t.f}/${t.n} found</span></summary>
      <div>${items.map((r) => itemHtml(r, 'list')).join('')}</div></details>`;
  }).join('');
}
$('deptList').addEventListener('toggle', (e) => {
  const d = e.target.dataset?.dept;
  if (d == null) return;
  e.target.open ? openDepts.add(d) : openDepts.delete(d);
}, true);

function renderClose() {
  const list = allRows();
  const toClose = list.filter((r) => isFound(r) && !isClosed(r));
  const notFound = list.filter((r) => !isFound(r) && !isClosed(r));
  const closed = list.filter(isClosed).sort((a, b) => (b.closed_at || '').localeCompare(a.closed_at || ''));
  $('toCloseHead').textContent = `Found, ready to close (${toClose.length})`;
  $('toCloseList').innerHTML = toClose.map((r) => itemHtml(r, 'close')).join('') ||
    `<div class="empty">${rows.size ? 'Nothing waiting. Found units show up here.' : ''}</div>`;
  $('notFoundHead').innerHTML = `<span class="t">Not found (${notFound.length})</span>`;
  $('notFoundList').innerHTML = notFound.map((r) => itemHtml(r, 'close')).join('') || '<div class="empty">None 🎉</div>';
  $('closedHead').innerHTML = `<span class="t">Closed (${closed.length})</span>`;
  $('closedList').innerHTML = closed.map((r) => itemHtml(r, 'close')).join('') || '<div class="empty">None yet</div>';
}

function renderManual() {
  const q = $('manualSearch').value.trim().toUpperCase();
  if (!q) { $('manualResults').innerHTML = ''; return; }
  const hits = allRows().filter((r) => matchesSearch(r, q)).slice(0, 10);
  $('manualResults').innerHTML = hits.map((r) => itemHtml(r, 'list')).join('') || '<div class="empty">No match on this list</div>';
}

function renderAll() {
  renderProgress();
  renderSync();
  if (!$('tab-list').classList.contains('hidden')) renderList();
  if (!$('tab-close').classList.contains('hidden')) renderClose();
  renderManual();
}

// ===================================================================
// Actions on rows (all lists share these buttons)
// ===================================================================
const nowIso = () => new Date().toISOString();

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove();
    return ok;
  }
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const r = rows.get(Number(btn.dataset.id));
  if (!r) return;
  switch (btn.dataset.act) {
    case 'find':
      updateRows([r], { found_at: nowIso(), found_via: 'manual' });
      toast(`${r.control_number} marked found`);
      break;
    case 'unfind':
      updateRows([r], { found_at: null, found_via: null });
      break;
    case 'copy':
      if (await copyText(r.wo_number)) {
        document.querySelectorAll('.wo.copied').forEach((b) => b.classList.remove('copied'));
        btn.classList.add('copied');
        toast(`Copied ${r.wo_number}`);
      } else toast('Copy failed. Select the number manually.', true);
      break;
    case 'close': {
      const container = btn.closest('.item').parentElement;
      updateRows([r], { closed_at: nowIso(), closed_via: 'me' });
      // Put the keyboard focus on the next WO so you can keep going.
      container.querySelector('button.wo')?.focus();
      break;
    }
    case 'reopen':
      updateRows([r], { closed_at: null, closed_via: null });
      break;
  }
});

// ===================================================================
// Camera scanning
// ===================================================================
let stream = null, track = null, detector = null, scanTimer = null, scanning = false;
let lastRaw = null, lastRawAt = 0, lastHandled = null, lastHandledAt = 0;
let audioCtx = null;
let frame = 0;
const work = document.createElement('canvas');

function beep(freq, ms) {
  try {
    if (!audioCtx) return;
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = freq; o.type = 'square';
    g.gain.value = 0.08;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + ms / 1000);
  } catch { /* ignore */ }
}

async function startCamera() {
  if (!('BarcodeDetector' in window)) {
    showResult('miss', 'Scanning isn\'t supported in this browser', 'Use Chrome on Android, or search by control # below.');
    return;
  }
  if (!window.isSecureContext) {
    showResult('miss', 'Camera blocked', 'The page must be opened over https://');
    return;
  }
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (!detector) {
      const supported = await BarcodeDetector.getSupportedFormats();
      const wanted = ['code_39', 'code_128', 'code_93', 'codabar', 'itf', 'ean_13', 'ean_8', 'upc_a', 'upc_e', 'qr_code', 'data_matrix'];
      const formats = wanted.filter((f) => supported.includes(f));
      detector = new BarcodeDetector(formats.length ? { formats } : undefined);
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    });
    track = stream.getVideoTracks()[0];
    $('video').srcObject = stream;
    await $('video').play().catch(() => {});
    await setupCameraControls();
    scanning = true;
    $('camBtn').textContent = '⏹ Stop scanning';
    $('camBtn').classList.remove('primary');
    $('camControls').classList.remove('hidden');
    scanLoop();
  } catch (err) {
    showResult('miss', 'Camera error', err.message || String(err));
    stopCamera();
  }
}

async function setupCameraControls() {
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  try {
    if (caps.focusMode?.includes('continuous')) await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
  } catch { /* not supported */ }
  $('torchBtn').classList.toggle('hidden', !caps.torch);
  $('torchBtn').classList.remove('on');
  const z = $('zoomSlider');
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    z.min = caps.zoom.min; z.max = Math.min(caps.zoom.max, caps.zoom.min * 5); z.step = caps.zoom.step || 0.1;
    const saved = lsGet('zoom', null);
    z.value = saved != null ? Math.min(Math.max(saved, z.min), z.max) : caps.zoom.min;
    if (Number(z.value) !== caps.zoom.min) track.applyConstraints({ advanced: [{ zoom: Number(z.value) }] }).catch(() => {});
    z.classList.remove('hidden');
  } else z.classList.add('hidden');
}

$('torchBtn').addEventListener('click', async () => {
  const on = !$('torchBtn').classList.contains('on');
  try {
    await track.applyConstraints({ advanced: [{ torch: on }] });
    $('torchBtn').classList.toggle('on', on);
  } catch { toast('Flashlight not available', true); }
});
$('zoomSlider').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  lsSet('zoom', v);
  track?.applyConstraints({ advanced: [{ zoom: v }] }).catch(() => {});
});

function stopCamera() {
  scanning = false;
  clearTimeout(scanTimer);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null; track = null;
  $('video').srcObject = null;
  $('camBtn').textContent = '📷 Start scanning';
  $('camBtn').classList.add('primary');
  $('camControls').classList.add('hidden');
}

$('camBtn').addEventListener('click', () => (scanning ? stopCamera() : startCamera()));

// Crop the part of the video under the on-screen guide box so the detector
// works on a sharp, full-resolution region instead of the whole frame.
function guideCrop(video) {
  const W = video.clientWidth, H = video.clientHeight;
  const vw = video.videoWidth, vh = video.videoHeight;
  const scale = Math.max(W / vw, H / vh);
  const ox = (vw * scale - W) / 2, oy = (vh * scale - H) / 2;
  const g = $('guide');
  const pad = 0.1;
  const bx = g.offsetLeft - g.offsetWidth * pad, by = g.offsetTop - g.offsetHeight * pad;
  const bw = g.offsetWidth * (1 + 2 * pad), bh = g.offsetHeight * (1 + 2 * pad);
  const sx = Math.max(0, (bx + ox) / scale), sy = Math.max(0, (by + oy) / scale);
  return { sx, sy, sw: Math.min(vw - sx, bw / scale), sh: Math.min(vh - sy, bh / scale) };
}

async function scanLoop() {
  if (!scanning) return;
  const video = $('video');
  try {
    if (video.readyState >= 2 && video.videoWidth) {
      let source = video;
      // Most frames: only the guide box. Every 4th frame: the whole picture.
      if (frame++ % 4 !== 3) {
        const c = guideCrop(video);
        work.width = Math.round(c.sw); work.height = Math.round(c.sh);
        work.getContext('2d').drawImage(video, c.sx, c.sy, c.sw, c.sh, 0, 0, work.width, work.height);
        source = work;
      }
      const codes = await detector.detect(source);
      if (codes.length) onCodes(codes.map((c) => c.rawValue).filter(Boolean));
    }
  } catch (e) {
    console.warn('detect', e);
  }
  scanTimer = setTimeout(scanLoop, 100);
}

function onCodes(values) {
  // Prefer a code that is on the list if several are in view.
  const raw = values.find((v) => matchScan(v).length) || values[0];
  const now = Date.now();
  // Require the same value twice in a row to avoid misreads.
  if (raw !== lastRaw || now - lastRawAt > 1500) {
    lastRaw = raw; lastRawAt = now;
    return;
  }
  lastRawAt = now;
  // Don't re-announce the same label while it's still in view.
  if (raw === lastHandled && now - lastHandledAt < 4000) { lastHandledAt = now; return; }
  lastHandled = raw; lastHandledAt = now;
  handleScan(raw);
}

function flashGuide(cls) {
  const g = $('guide');
  g.classList.add(cls);
  setTimeout(() => g.classList.remove(cls), 700);
}

function showResult(cls, big, sub, extraHtml = '') {
  const el = $('scanResult');
  el.className = 'result ' + cls;
  el.innerHTML = `<div class="big">${esc(big)}</div><div class="sub">${esc(sub)}</div>${extraHtml}`;
}

const unmatched = [];
function handleScan(raw) {
  const hits = matchScan(raw);
  if (!hits.length) {
    beep(220, 250);
    navigator.vibrate?.([60, 60, 60]);
    flashGuide('miss');
    showResult('miss', raw, 'Not on this month\'s list');
    if (!unmatched.includes(raw)) {
      unmatched.unshift(raw);
      $('unmatchedList').innerHTML = unmatched.map((u) => `<li>${esc(u)}</li>`).join('');
      $('unmatchedWrap').classList.remove('hidden');
    }
    return;
  }
  const r0 = hits[0];
  const details = [r0.model_description, r0.department].filter(Boolean).join(' · ');
  const wos = 'WO ' + hits.map((r) => r.wo_number).join(', ');
  const newly = hits.filter((r) => !isFound(r));
  if (!newly.length) {
    beep(660, 120);
    navigator.vibrate?.(40);
    flashGuide('hit');
    showResult('dupe', `${r0.control_number}: already found`, `${details} · ${wos}`);
    return;
  }
  updateRows(newly, { found_at: nowIso(), found_via: 'scan' });
  beep(1200, 120);
  navigator.vibrate?.(120);
  flashGuide('hit');
  showResult('ok', `✓ ${r0.control_number} found`, `${details} · ${wos}`,
    `<button data-act="unfind-scan" data-ids="${newly.map((r) => r.id).join(',')}">Undo</button>`);
}

$('scanResult').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act="unfind-scan"]');
  if (!b) return;
  updateRows(b.dataset.ids.split(',').map(Number).map((id) => rows.get(id)).filter(Boolean), { found_at: null, found_via: null });
  showResult('miss', 'Undone', 'That scan was removed.');
  lastHandled = null;
});

// ===================================================================
// UI wiring
// ===================================================================
document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
  const tab = b.dataset.tab;
  ['scan', 'list', 'close'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== tab));
  if (tab !== 'scan') stopCamera();
  lsSet('tab', tab);
  renderAll();
}));

document.querySelectorAll('#listFilter button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#listFilter button').forEach((x) => x.classList.toggle('active', x === b));
  listFilter = b.dataset.f;
  renderList();
}));
$('listSearch').addEventListener('input', renderList);
$('manualSearch').addEventListener('input', renderManual);

$('monthSelect').addEventListener('change', (e) => {
  monthId = e.target.value;
  lsSet('monthId', monthId);
  unmatched.length = 0;
  $('unmatchedWrap').classList.add('hidden');
  $('scanResult').classList.add('hidden');
  loadMonth(monthId);
});

$('menuBtn').addEventListener('click', () => $('menu').classList.toggle('hidden'));
let importMode = 'new';
function pickFile(mode) {
  importMode = mode;
  $('menu').classList.add('hidden');
  $('importInput').click();
}
$('importBtn').addEventListener('click', () => pickFile('new'));
$('updateBtn').addEventListener('click', () => pickFile('update'));
$('importInput').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (importMode === 'update') await updateFromOpenList(f);
  else await importNewMonth(f);
});
$('deleteMonthBtn').addEventListener('click', async () => {
  $('menu').classList.add('hidden');
  const m = months.find((x) => x.id === monthId);
  if (!m) return;
  if (!confirm(`Delete the "${m.label}" list and all its found/closed marks?\nThis can't be undone.`)) return;
  const { error } = await sb.from('months').delete().eq('id', m.id);
  if (error) { toast('Delete failed: ' + error.message, true); return; }
  localStorage.removeItem('rows:' + m.id);
  pending = pending.filter((p) => p.monthId !== m.id);
  lsSet('pending', pending);
  monthId = null;
  await loadMonths();
  await loadMonth(monthId);
  toast(`Deleted ${m.label}`);
});
$('signOutBtn').addEventListener('click', async () => {
  if (pending.length && !confirm(`${pending.length} change(s) haven't synced yet and will be lost. Sign out anyway?`)) return;
  await sb.auth.signOut();
  localStorage.clear();
  location.reload();
});

// ----- Sign in -----
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  $('authMsg').className = 'msg';
  $('authMsg').textContent = 'Signing in…';
  const { error } = await sb.auth.signInWithPassword({
    email: $('emailInput').value.trim(),
    password: $('passwordInput').value,
  });
  btn.disabled = false;
  if (error) {
    $('authMsg').className = 'msg error';
    $('authMsg').textContent = /invalid login/i.test(error.message)
      ? 'Wrong email or password.'
      : !navigator.onLine ? 'You\'re offline. Connect to sign in.' : error.message;
    return;
  }
  $('passwordInput').value = '';
  $('authMsg').textContent = '';
});

// ===================================================================
// Updates: compare this page's version with the one on the server
// ===================================================================
async function checkForUpdate() {
  if (!navigator.onLine) return;
  try {
    const res = await fetch('app.js?v=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return;
    const m = /APP_VERSION = '([^']+)'/.exec(await res.text());
    if (m && m[1] !== APP_VERSION) {
      $('updateText').textContent = `New version ${m[1]} available.`;
      $('updateBanner').classList.remove('hidden');
    }
  } catch { /* offline or blocked: try again later */ }
}
$('updateBtn2').addEventListener('click', async () => {
  $('updateBtn2').disabled = true;
  $('updateBtn2').textContent = 'Updating…';
  try {
    // Drop every cached file so the reload fetches the new version.
    if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
  } catch { /* reload anyway */ }
  location.reload();
});

// ===================================================================
// Start
// ===================================================================
let started = false;
async function startApp() {
  if (started) return;
  started = true;
  show('mainView');
  const tab = lsGet('tab', 'scan');
  document.querySelector(`.tabs button[data-tab="${tab}"]`)?.click();
  renderMonthSelect();
  if (monthId) { setRows(lsGet('rows:' + monthId, [])); renderAll(); }
  await loadMonths();
  await loadMonth(monthId);
  flush();
}

(async function init() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  checkForUpdate();
  setInterval(checkForUpdate, 30 * 60 * 1000);
  if (!sb) { show('setupView'); return; }
  const { data } = await sb.auth.getSession();
  // Offline with a saved list: open it anyway; changes sync once back online.
  if (data.session || (!navigator.onLine && months.length)) startApp();
  else show('authView');
  sb.auth.onAuthStateChange((event, session) => {
    if (session) startApp();
    else if (event === 'SIGNED_OUT') show('authView');
  });
})();
