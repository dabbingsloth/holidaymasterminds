// Mastermind content loader: schedule, households, puzzle content, JSON backup/import.
// Everything is written straight to Firestore — nothing here ends up in the repo.
//
// Firestore paths (read on load and kept live; written on save):
//   1 · Schedule    config/schedule                      { start, meetup, unlock{1..12} }
//   2 · Households  households/{code}                    { name, gentle, early[], createdAt, start?, unlock{1..12}? }
//                   finals/{code}                        { word }
//                   progress/{code}  (created once only) { solved, lastSolved, lastActive }
//   3 · 12 days     days/{n}                             { title, brief, hint, gentleHint, …type fields, type }
//                   reveals/{n}                          { letter, message }
//                   answers/{n}                          { hash }   what players are checked against
//                   answerText/{n}                       { text }   admin-only readable copy, shown in the form
//   4 · Backup      all of the above
import { db, auth, doc, collection, getDocFromServer, onSnapshot, setDoc, writeBatch, Timestamp, serverTimestamp } from './fb.js';
import { el, pad2, fmtPT, normalize, sha256Hex, unlockTimes, todayPT, TYPES, errCode } from './common.js';
import { requireAdmin } from './admin-auth.js';
import { vigenereEncode, vigenereDecode } from './puzzles/vigenere.js';

const root = document.getElementById('app');

const TYPE_LABEL = {
  physical: 'Physical box', login: 'Agent Login', nothing: 'Nothing Here', vigenere: 'Decryption Bay',
  safe: 'The Safe', audio: 'Intercepted Audio', map: 'Family Map',
};
const COMMON = [
  { k: 'title', label: 'Mission title', kind: 'text' },
  { k: 'brief', label: 'Briefing (shown at the top of the page)', kind: 'textarea' },
  { k: 'hint', label: 'Hint — normal households', kind: 'textarea' },
  { k: 'gentleHint', label: 'Hint — Grandma & Grandpa (gentler)', kind: 'textarea' },
];
const EXTRA = {
  physical: [],
  login: [
    { k: 'ciphertext', label: 'Intercepted message (ciphertext) — shown big on the terminal', kind: 'text' },
    { k: 'prompt', label: 'Text on the login terminal (optional)', kind: 'text' },
  ],
  nothing: [{ k: 'fragments', label: 'The 5 fragments, in order (one per box)', kind: 'five' }],
  vigenere: [{ k: 'ciphertext', label: 'Intercepted ciphertext', kind: 'textarea' }],
  safe: [],
  audio: [
    { k: 'audioUrl', label: 'Direct link to the .mp3', kind: 'text' },
    { k: 'prompt', label: 'Line shown above the player (optional)', kind: 'text' },
  ],
  map: [
    { k: 'riddle', label: 'Riddle', kind: 'textarea' },
    { k: 'pins', label: 'Pins in the CORRECT order — one per line:  label | latitude | longitude | letter', kind: 'pins', help: 'Example:  Grandma\'s house | 34.0522 | -118.2437 | R    (label is optional and shows on hover — leave it blank to keep places secret)' },
  ],
};
const ANSWER_HELP = {
  physical: 'The answer to the puzzle inside the box (NOT the code-piece letter — players get the letter after answering).',
  login: 'The decoded message (spaces and punctuation are ignored when checking).',
  nothing: 'The word the five fragments make.',
  vigenere: 'The full DECODED phrase (spaces/punctuation are ignored when checking).',
  safe: 'The 6-digit code.',
  audio: 'What they should type after listening.',
  map: 'The word the trail spells.',
};
const SAFE_DEFAULT = 'Three walls. One prize. Patience, Agent.';

// ---------------- sources (initial load + live updates) ----------------
const SOURCES = {
  schedule: { path: 'config/schedule', ref: () => doc(db, 'config', 'schedule'), single: true },
  households: { path: 'households/*', ref: () => collection(db, 'households') },
  finals: { path: 'finals/*', ref: () => collection(db, 'finals') },
  days: { path: 'days/*', ref: () => collection(db, 'days') },
  reveals: { path: 'reveals/*', ref: () => collection(db, 'reveals') },
  answers: { path: 'answers/*', ref: () => collection(db, 'answers') },
  // Optional: if the rules for it aren't published yet, everything else still works.
  answerText: { path: 'answerText/*', ref: () => collection(db, 'answerText'), optional: true },
};
const LOAD_TIMEOUT_MS = 15000;

const store = { schedule: null, households: {}, finals: {}, days: {}, reveals: {}, answers: {}, answerText: {} };
const loadErr = {}; // source key -> error (initial load failed or listener died)
let loadedAt = 0;
const blockingErrs = (keys = Object.keys(SOURCES)) => keys.filter((k) => loadErr[k] && !SOURCES[k].optional);

const unpack = (k, snap) => (SOURCES[k].single
  ? (snap.exists() ? snap.data() : null)
  : Object.fromEntries(snap.docs.map((d) => [d.id, d.data()])));

// Key-order-independent comparison (Firestore returns map keys sorted).
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
    : JSON.stringify(v));

/** Which doc IDs changed between two versions of a source ('*' for the single schedule doc). */
function changedIds(k, before, after) {
  if (SOURCES[k].single) return stable(before) === stable(after) ? [] : ['*'];
  const ids = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...ids].filter((id) => stable((before || {})[id]) !== stable((after || {})[id]));
}

/**
 * Subscribe to every source. Resolves once each one has delivered a server
 * snapshot (or failed / timed out). After that, changes made anywhere — e.g.
 * Mila saving from her laptop — flow into the open page.
 */
function startSources() {
  return new Promise((resolve) => {
    const pending = new Set(Object.keys(SOURCES));
    const settle = (k) => { if (pending.delete(k) && !pending.size) { loadedAt = Date.now(); resolve(); } };
    setTimeout(() => {
      for (const k of [...pending]) {
        loadErr[k] = Object.assign(new Error('Timed out waiting for Firestore.'), { code: 'deadline-exceeded' });
        settle(k);
      }
    }, LOAD_TIMEOUT_MS);
    for (const k of Object.keys(SOURCES)) {
      onSnapshot(SOURCES[k].ref(), (snap) => {
        // Never show cached or not-yet-confirmed data: an empty cache would look like "nothing saved".
        if (snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
        const next = unpack(k, snap);
        const recovered = !!loadErr[k];
        delete loadErr[k];
        if (pending.has(k)) { store[k] = next; settle(k); return; }
        const ids = changedIds(k, store[k], next);
        store[k] = next;
        if (ids.length || recovered) onSourceChange(k, ids, recovered);
      }, (e) => {
        console.error(`Listening to ${SOURCES[k].path} failed`, e);
        loadErr[k] = e;
        if (pending.has(k)) settle(k);
        else onSourceChange(k, [], true);
      });
    }
  });
}

// Views register here so live changes can redraw them (or warn if you're mid-edit).
const views = [];
let drawBanner = () => {};
function onSourceChange(k, ids, statusChanged) {
  drawBanner();
  for (const v of views) {
    if (!v.deps.includes(k)) continue;
    if (!statusChanged && !v.affected(ids)) continue;
    if (v.saving) continue; // our own save — the view redraws itself when it finishes
    if (v.isDirty()) {
      v.stale.replaceChildren(el('div', { class: 'notice', style: 'text-align:left;border-color:var(--red)' },
        el('p', { class: 'bad', text: `⚠ This was just changed in Firestore (${SOURCES[k].path}) — probably from another browser — while you have unsaved edits here.` }),
        el('p', { class: 'small', text: 'Save to overwrite it with what you see here, or reload to see the new version (your unsaved edits here would be lost).' }),
        el('button', { class: 'btn btn-small', type: 'button', text: 'Discard my edits & show the latest', onclick: () => v.draw() })));
    } else {
      v.draw();
    }
  }
}

// ---------------- errors, verification, status ----------------
function describeError(e) {
  const c = errCode(e);
  if (c === 'permission-denied') {
    return `Permission denied by Firestore rules. Check that firestore.rules is published (Firebase console → Firestore → Rules) and that this account's UID ${auth.currentUser ? auth.currentUser.uid : '(not signed in)'} is listed in isAdmin().`;
  }
  if (c === 'unauthenticated') return 'You are signed out. Reload the page and log in again.';
  if (c === 'unavailable' || c === 'deadline-exceeded') return `Could not reach Firestore (${c}). Check your internet connection and try again.`;
  return (c ? `[${c}] ` : '') + ((e && e.message) || String(e));
}

/** Re-read each doc from the server and confirm the written fields landed. Returns the server data. */
async function verify(checks) {
  const out = [];
  for (const { ref, expected } of checks) {
    const snap = await getDocFromServer(ref);
    const data = snap.exists() ? snap.data() : null;
    const bad = !data ? ['(document missing)'] : Object.keys(expected).filter((k) => stable(data[k]) !== stable(expected[k]));
    if (bad.length) throw new Error(`The write went through, but reading ${ref.path} back did not match (${bad.join(', ')}). Reload the page to see what Firestore actually holds.`);
    out.push(data);
  }
  return out;
}

const clock = () => new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const flash = (node, text, ok = true) => { node.className = 'feedback ' + (ok ? 'ok' : 'denied'); node.setAttribute('role', 'status'); node.textContent = text; };
const savedText = (what, paths) => `✔ ${what} saved at ${clock()} — read back from Firestore and confirmed (${paths.join(', ')}).`;

/** Runs a save with a busy button and a clear Saved / error message; redraws the view from Firestore after. */
async function runSave(btn, msg, fn, view) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  msg.className = 'feedback';
  msg.textContent = 'Saving to Firestore…';
  if (view) view.saving = true;
  try {
    const text = await fn();
    if (view) view.draw(); // show exactly what Firestore now holds
    flash(msg, text);
    return true;
  } catch (e) {
    console.error(e);
    flash(msg, 'NOT SAVED. ' + describeError(e), false);
    return false;
  } finally {
    if (view) view.saving = false;
    btn.disabled = false;
    btn.textContent = label;
  }
}

/** Per-section line: which paths it uses, or why it could not load (and saving is then blocked). */
function sourceStatus(keys, paths) {
  const failed = blockingErrs(keys);
  if (!failed.length) return { ok: true, node: el('p', { class: 'help', text: `Reads & writes: ${paths}` }) };
  return {
    ok: false,
    node: el('div', { class: 'notice', style: 'text-align:left;border-color:var(--red)' },
      ...failed.map((k) => el('p', { class: 'bad', text: `Could not load ${SOURCES[k].path}: ${describeError(loadErr[k])}` })),
      el('p', { class: 'small', text: 'Saving is turned off for this section so empty fields cannot overwrite what is already in Firestore. Fix the problem above, then reload.' })),
  };
}

// Unsaved-changes tracking.
const dirty = new Set();
window.addEventListener('beforeunload', (e) => { if (dirty.size) { e.preventDefault(); e.returnValue = ''; } });
function dirtyTracker(key) {
  const badge = el('span', { class: 'small bad' });
  const set = (on) => { if (on) dirty.add(key); else dirty.delete(key); badge.textContent = on ? ' ● unsaved changes' : ''; };
  return {
    badge,
    watch: (node) => { node.addEventListener('input', () => set(true)); node.addEventListener('change', () => set(true)); },
    clear: () => set(false),
    isDirty: () => dirty.has(key),
  };
}

function bannerContent() {
  const s = store;
  const ok = (k, text) => (loadErr[k] ? `✗ ${SOURCES[k].path} failed` : text);
  const parts = [
    ok('schedule', s.schedule ? `schedule set (Day 1 = ${s.schedule.start || '—'})` : 'no schedule saved yet'),
    ok('households', `${Object.keys(s.households).length} household(s)`),
    ok('finals', `${Object.keys(s.finals).length} final word doc(s)`),
    ok('days', `${Object.keys(s.days).length}/12 day(s)`),
    ok('reveals', `${Object.keys(s.reveals).length} reveal(s)`),
    ok('answers', `${Object.keys(s.answers).length} answer hash(es)`),
    ok('answerText', `${Object.keys(s.answerText).length} visible answer(s)`),
  ];
  const anyErr = blockingErrs().length > 0;
  return [
    el('p', { class: anyErr ? 'bad' : 'ok', text: `${anyErr ? '⚠ Some content could not be loaded.' : '✔ Showing current values from Firestore — live: changes saved anywhere appear here automatically'} (loaded ${fmtPT(loadedAt, { hour: 'numeric', minute: '2-digit', second: '2-digit' })} PT)` }),
    el('p', { class: 'small', text: parts.join(' · ') }),
    loadErr.answerText ? el('p', { class: 'small bad', text: `Answers can't be shown yet: ${describeError(loadErr.answerText)} Publish the current firestore.rules (it adds answerText/{n}). Until then, answers still save as hashes and play works normally.` }) : null,
    el('p', { class: 'small muted', text: `Signed in as ${auth.currentUser ? `${auth.currentUser.email} (UID ${auth.currentUser.uid})` : '—'}` }),
    el('div', { class: 'toolbar' }, el('button', { class: 'btn btn-small', type: 'button', text: 'Reload from Firestore', onclick: () => location.reload() })),
  ];
}
function loadBanner() {
  const box = el('div', { class: 'notice', style: 'text-align:left' });
  drawBanner = () => {
    box.style.borderColor = blockingErrs().length ? 'var(--red)' : '';
    box.replaceChildren(...bannerContent().filter(Boolean));
  };
  drawBanner();
  return box;
}

function randomCode() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
const playLink = (code) => new URL(`../play/?h=${code}`, location.href).href;

// ---------------- schedule ----------------
async function saveSchedule(start, meetup) {
  const times = unlockTimes(start);
  const unlock = {};
  for (let n = 1; n <= 12; n++) unlock[String(n)] = Timestamp.fromMillis(times[n]);
  const ref = doc(db, 'config', 'schedule');
  await setDoc(ref, { start, meetup, unlock });
  [store.schedule] = await verify([{ ref, expected: { start, meetup } }]);
}

function scheduleSection() {
  const wrap = el('section', {});
  const track = dirtyTracker('schedule');
  const msg = el('p', { class: 'feedback', role: 'status' });
  const stale = el('div');
  const view = { deps: ['schedule'], affected: () => true, isDirty: track.isDirty, stale, saving: false, draw: null };
  view.draw = () => {
    const s = store.schedule || {};
    const src = sourceStatus(['schedule'], 'config/schedule');
    const start = el('input', { type: 'date', id: 'start', value: s.start || '' });
    const meetup = el('input', { type: 'text', id: 'meetup', value: s.meetup || '' });
    const list = el('ol', { class: 'small' });
    const drawList = () => {
      list.replaceChildren();
      if (!start.value) return;
      const t = unlockTimes(start.value);
      for (let n = 1; n <= 12; n++) list.append(el('li', { text: `Day ${n}: ${fmtPT(t[n])} PT` }));
    };
    start.addEventListener('input', drawList);
    track.watch(start); track.watch(meetup);
    track.clear();
    stale.replaceChildren();
    drawList();
    const save = (btn, startVal) => {
      if (!startVal) { flash(msg, 'Pick a start date.', false); return; }
      runSave(btn, msg, async () => {
        await saveSchedule(startVal, meetup.value.trim());
        return savedText('Schedule', ['config/schedule']);
      }, view);
    };
    const btn = (text, cls, getStart) => el('button', { class: cls, type: 'button', text, disabled: !src.ok, onclick: (e) => save(e.currentTarget, getStart()) });
    wrap.replaceChildren(...[
      el('h2', {}, '1 · Schedule ', track.badge),
      src.node,
      stale,
      s.start || !src.ok ? null : el('p', { class: 'small bad', text: 'No schedule saved in Firestore yet.' }),
      el('div', { class: 'grid2' },
        el('div', {}, el('label', { for: 'start', text: 'Day 1 date (unlocks at midnight Pacific):' }), start),
        el('div', {}, el('label', { for: 'meetup', text: 'Meetup date (shown in the Day 12 final message, e.g. "Christmas Day, Dec 25"):' }), meetup)),
      el('div', { class: 'toolbar' },
        btn('Save schedule', 'btn btn-primary', () => start.value),
        btn('TEST: start today', 'btn btn-small', () => todayPT(0)),
        btn('TEST: open all 12 days', 'btn btn-small', () => todayPT(-11))),
      msg, list].filter(Boolean));
  };
  views.push(view);
  view.draw();
  return wrap;
}

// ---------------- households ----------------
const DEFAULT_HOUSEHOLDS = [
  { name: 'Mom & Dad', gentle: false },
  { name: 'Grandma & Grandpa', gentle: true },
  { name: 'Uncle James & Phuong', gentle: false },
];

async function createHousehold(name, gentle, word = '', code = randomCode()) {
  const b = writeBatch(db);
  b.set(doc(db, 'households', code), { name, gentle: !!gentle, early: [], createdAt: serverTimestamp() });
  b.set(doc(db, 'progress', code), { solved: {}, lastSolved: '', lastActive: null });
  b.set(doc(db, 'finals', code), { word: normalize(word) });
  await b.commit();
  [store.households[code], store.finals[code]] = await verify([
    { ref: doc(db, 'households', code), expected: { name, gentle: !!gentle } },
    { ref: doc(db, 'finals', code), expected: { word: normalize(word) } },
  ]);
  return code;
}

async function saveHousehold(code, name, gentle, word) {
  const b = writeBatch(db);
  b.set(doc(db, 'households', code), { name, gentle: !!gentle }, { merge: true });
  b.set(doc(db, 'finals', code), { word: normalize(word) });
  await b.commit();
  [store.households[code], store.finals[code]] = await verify([
    { ref: doc(db, 'households', code), expected: { name, gentle: !!gentle } },
    { ref: doc(db, 'finals', code), expected: { word: normalize(word) } },
  ]);
}

function householdsSection() {
  const wrap = el('section', {});
  const msg = el('p', { class: 'feedback', role: 'status' }); // survives redraws
  const stale = el('div');
  const view = {
    deps: ['households', 'finals'], affected: () => true, stale, saving: false, draw: null,
    isDirty: () => [...dirty].some((k) => k.startsWith('hh-')),
  };
  view.draw = () => {
    [...dirty].filter((k) => k.startsWith('hh-')).forEach((k) => dirty.delete(k));
    stale.replaceChildren();
    const src = sourceStatus(['households', 'finals'], 'households/{code}, finals/{code} (new households also create progress/{code})');
    const codes = Object.keys(store.households).sort((a, b) => (store.households[a].createdAt?.toMillis?.() || 0) - (store.households[b].createdAt?.toMillis?.() || 0));
    const rows = codes.map((code) => {
      const hh = store.households[code];
      const track = dirtyTracker('hh-' + code);
      const name = el('input', { type: 'text', value: hh.name || '' });
      const gentle = el('input', { type: 'checkbox', checked: hh.gentle ? true : null, style: 'width:24px;height:24px' });
      const word = el('input', { type: 'text', value: (store.finals[code] || {}).word || '' });
      [name, gentle, word].forEach(track.watch);
      const rowMsg = el('p', { class: 'feedback', role: 'status' });
      const save = (e) => runSave(e.currentTarget, msg, async () => {
        const n = name.value.trim();
        await saveHousehold(code, n, gentle.checked, word.value);
        return savedText(`"${n}"`, [`households/${code.slice(0, 6)}…`, `finals/${code.slice(0, 6)}…`]);
      }, view);
      return el('div', { class: 'hh-card', style: 'margin:12px 0' },
        track.badge,
        el('div', { class: 'grid2' },
          el('div', {}, el('label', { text: 'Household name:' }), name),
          el('div', {}, el('label', { text: 'Final word (HQ only — not shown to players; their photo strips spell it):' }), word)),
        el('label', { style: 'display:flex;gap:10px;align-items:center' }, gentle, 'Gentle mode (larger text, gentler hints)'),
        store.finals[code] ? null : el('p', { class: 'small bad', text: `No finals/${code.slice(0, 6)}… doc yet — Save to create it.` }),
        el('p', { class: 'small', text: 'Their link:' }),
        el('div', { class: 'linkbox', text: playLink(code) }),
        el('div', { class: 'toolbar' },
          el('button', { class: 'btn btn-small btn-primary', type: 'button', text: 'Save', disabled: !src.ok, onclick: save }),
          el('button', {
            class: 'btn btn-small', type: 'button', text: 'Copy link',
            onclick: () => navigator.clipboard.writeText(playLink(code)).then(() => flash(rowMsg, 'Link copied.'), () => flash(rowMsg, 'Could not copy — select the link above and copy it by hand.', false)),
          })),
        rowMsg);
    });

    const newName = el('input', { type: 'text', id: 'newname' });
    const newGentle = el('input', { type: 'checkbox', style: 'width:24px;height:24px' });
    wrap.replaceChildren(...[
      el('h2', { text: '2 · Households' }),
      src.node,
      stale,
      el('p', { class: 'help', text: 'Each household gets a secret random link. Anyone with the link joins that household — share each link only with that household.' }),
      src.ok && codes.length === 0 ? el('div', { class: 'toolbar' },
        el('button', {
          class: 'btn btn-primary', type: 'button', text: 'Create the 3 households',
          onclick: (e) => runSave(e.currentTarget, msg, async () => {
            for (const d of DEFAULT_HOUSEHOLDS) await createHousehold(d.name, d.gentle);
            return savedText('3 households', ['households/*', 'finals/*', 'progress/*']);
          }, view),
        })) : null,
      ...rows,
      src.ok ? el('details', {}, el('summary', { class: 'head', text: '+ Add another household' }),
        el('label', { for: 'newname', text: 'Name:' }), newName,
        el('label', { style: 'display:flex;gap:10px;align-items:center' }, newGentle, 'Gentle mode'),
        el('button', {
          class: 'btn btn-small', type: 'button', text: 'Create', onclick: (e) => {
            if (!newName.value.trim()) { flash(msg, 'Type a household name first.', false); return; }
            const n = newName.value.trim();
            runSave(e.currentTarget, msg, async () => {
              await createHousehold(n, newGentle.checked);
              return savedText(`Household "${n}"`, ['households/*', 'finals/*', 'progress/*']);
            }, view);
          },
        })) : null,
      msg].filter(Boolean)); // replaceChildren would print null as text
  };
  views.push(view);
  view.draw();
  return wrap;
}

// ---------------- day forms ----------------
function field(spec, value) {
  const id = 'f-' + Math.random().toString(36).slice(2);
  let input;
  let get;
  if (spec.kind === 'textarea') {
    input = el('textarea', { id });
    input.value = value || '';
    get = () => input.value.trim();
  } else if (spec.kind === 'five') {
    const arr = Array.isArray(value) ? value : [];
    const boxes = Array.from({ length: 5 }, (_, i) => el('input', { type: 'text', 'aria-label': `Fragment ${i + 1}`, value: arr[i] || '', style: 'width:5em;min-width:0;flex:1' }));
    input = el('div', { class: 'toolbar' }, boxes.map((b, i) => el('span', { style: 'display:flex;align-items:center;gap:4px;flex:1' }, `${i + 1}:`, b)));
    get = () => boxes.map((b) => b.value.trim());
  } else if (spec.kind === 'pins') {
    input = el('textarea', { id, style: 'min-height:140px' });
    input.value = (Array.isArray(value) ? value : []).map((p) => [p.label || '', p.lat, p.lng, p.letter || ''].join(' | ')).join('\n');
    get = () => input.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [label, lat, lng, letter] = l.split('|').map((x) => x.trim());
      if (!isFinite(Number(lat)) || !isFinite(Number(lng)) || lat === '' || lng === '') throw new Error(`Bad pin line: "${l}"`);
      return { label: label || '', lat: Number(lat), lng: Number(lng), letter: (letter || '').toUpperCase() };
    });
  } else {
    input = el('input', { type: 'text', id, value: value || '' });
    get = () => input.value.trim();
  }
  return { node: el('div', {}, el('label', { for: id, text: spec.label }), input, spec.help ? el('p', { class: 'help', text: spec.help }) : null), get, input };
}

/**
 * Writes days/{n}, reveals/{n}, answers/{n} (+ answerText/{n} when a typed answer is given),
 * reads them back, and returns the paths written plus any note for the Saved message.
 */
async function saveDay(n, data, { letter, message, answer, answerHash }) {
  const type = TYPES[n];
  const key = String(n);
  const dayDoc = { ...data, type };
  const revealDoc = { letter: normalize(letter), message: message || '' };
  const b = writeBatch(db);
  b.set(doc(db, 'days', key), dayDoc, { merge: true }); // keep any fields this form doesn't know about
  b.set(doc(db, 'reveals', key), revealDoc, { merge: true });

  const plain = answer && normalize(answer) ? String(answer).trim() : '';
  let hash = '';
  if (plain) hash = await sha256Hex(normalize(plain));
  else if (answerHash) hash = answerHash;
  if (hash) b.set(doc(db, 'answers', key), { hash });

  const textReadable = !loadErr.answerText;
  let note = '';
  const textDoc = plain ? { text: plain } : null;
  if (textDoc && textReadable) b.set(doc(db, 'answerText', key), textDoc);
  else if (textDoc) note = ' The answer hash was saved, but its visible copy (answerText) was not — publish the current firestore.rules first.';
  // An imported hash-only answer replaces the old one: drop a visible copy that no longer matches.
  const oldText = (store.answerText[key] || {}).text;
  const dropText = !plain && !!answerHash && !!oldText && textReadable && await sha256Hex(normalize(oldText)) !== answerHash;
  if (dropText) b.delete(doc(db, 'answerText', key));
  await b.commit();

  const checks = [
    { ref: doc(db, 'days', key), expected: dayDoc, slot: 'days' },
    { ref: doc(db, 'reveals', key), expected: revealDoc, slot: 'reveals' },
  ];
  if (hash) checks.push({ ref: doc(db, 'answers', key), expected: { hash }, slot: 'answers' });
  if (textDoc && textReadable) checks.push({ ref: doc(db, 'answerText', key), expected: textDoc, slot: 'answerText' });
  const results = await verify(checks);
  checks.forEach((c, i) => { store[c.slot][key] = results[i]; });
  if (dropText) delete store.answerText[key];
  return { paths: checks.map((c) => c.ref.path).concat(dropText ? [`answerText/${key} (removed — it no longer matched)`] : []), note };
}

function dayView(n) {
  const key = String(n);
  const type = TYPES[n];
  const slot = el('div');
  const msg = el('p', { class: 'feedback', role: 'status' }); // survives redraws
  const stale = el('div');
  const track = dirtyTracker('day-' + n);
  const view = {
    deps: ['days', 'reveals', 'answers', 'answerText'], affected: (ids) => ids.includes(key),
    isDirty: track.isDirty, stale, saving: false, draw: null,
  };

  view.draw = () => {
    const wasOpen = slot.firstChild ? slot.firstChild.open : false;
    track.clear();
    stale.replaceChildren();
    const srcOk = blockingErrs(['days', 'reveals', 'answers']).length === 0;
    const d = store.days[key] || {};
    const r = store.reveals[key];
    const specs = [...COMMON, ...EXTRA[type]];
    const fields = specs.map((spec) => ({ spec, ...field(spec, d[spec.k]) }));
    const known = new Set([...specs.map((s) => s.k), 'type']);
    const extras = Object.keys(d).filter((k) => !known.has(k));
    const letter = el('input', { type: 'text', value: (r || {}).letter || '', maxlength: 12, style: 'text-transform:uppercase' });
    const message = type === 'safe' ? el('input', { type: 'text', value: r ? (r.message || '') : SAFE_DEFAULT }) : null;
    const storedText = (store.answerText[key] || {}).text || '';
    const answer = el('input', { type: 'text', autocomplete: 'off', value: storedText });
    const answerHelp = el('p', { class: 'help' });
    const status = el('span', { class: 'small' });
    const titleTag = el('span', { class: 'muted small' });
    const encryptHelper = type === 'vigenere' ? vigenereHelper(fields.find((f) => f.spec.k === 'ciphertext').input, answer) : null;

    const hash = (store.answers[key] || {}).hash;
    const ready = !!(store.days[key] && hash && (r || {}).letter);
    status.className = 'small ' + (ready ? 'ok' : 'bad');
    status.textContent = !store.days[key] ? ' ✗ nothing saved yet' : ready ? ' ✔ ready' : ' ✗ incomplete';
    titleTag.textContent = d.title ? ` — ${d.title}` : '';
    if (answer) {
      const say = (ok, text) => { answerHelp.className = 'help ' + (ok ? 'ok' : 'bad'); answerHelp.textContent = `${ANSWER_HELP[type]} ${text}`; };
      if (!hash) say(false, `✗ No answer on file yet (answers/${n}).`);
      else if (type === 'physical' && !storedText) {
        // Before Dec 2026 a physical box's answer WAS its code-piece letter.
        say(true, `✔ An answer is on file in answers/${n}. Type it once more and save to make it show here. Leave blank to keep it.`);
        sha256Hex(normalize((r || {}).letter)).then((h) => { if (h === hash) say(false, `⚠ Players currently have to type the code-piece letter. Type the answer to the puzzle inside box #${n} and save Day ${n}.`); });
      } else if (loadErr.answerText) say(true, `✔ An answer is on file in answers/${n}, but it can't be shown until the current firestore.rules are published (answerText/${n}). Leave blank to keep it.`);
      else if (!storedText) say(true, `✔ An answer is on file in answers/${n}, but only as a hash (it was saved before answers were kept visibly). Type it once more and save to make it show here. Leave blank to keep it.`);
      else {
        say(true, `Checking answerText/${n} against answers/${n}…`);
        sha256Hex(normalize(storedText)).then((h) => (h === hash
          ? say(true, `✔ Saved in answerText/${n} and matches the hash in answers/${n} (what players are checked against).`)
          : say(false, `⚠ answerText/${n} does NOT match answers/${n} — players are checked against answers/${n}. Save this day to make them agree.`)));
      }
    }

    const save = (e) => runSave(e.currentTarget, msg, async () => {
      const data = {};
      for (const f of fields) data[f.spec.k] = f.get();
      if (!normalize(letter.value)) throw new Error('Code-piece letter is required.');
      if (type === 'nothing' && data.fragments.some((x) => !x)) throw new Error('All 5 fragments are required.');
      if (type === 'safe' && answer.value.trim() && !/^\d{6}$/.test(answer.value.trim())) throw new Error('Safe code must be exactly 6 digits.');
      const { paths, note } = await saveDay(n, data, { letter: letter.value, message: message ? message.value : '', answer: answer ? answer.value : '' });
      return savedText(`Day ${n}`, paths) + note + (!(store.answers[key] || {}).hash ? ' (No answer set yet!)' : '');
    }, view);

    const form = el('details', { class: 'dayform' },
      el('summary', {}, `Day ${pad2(n)} · ${TYPE_LABEL[type]}`, titleTag, status, track.badge),
      el('p', { class: 'help', text: `Reads & writes: days/${n}, reveals/${n}, answers/${n}, answerText/${n}` }),
      stale,
      d.type && d.type !== type ? el('p', { class: 'small bad', text: `days/${n} says type "${d.type}"; saving will set it to "${type}".` }) : null,
      ...fields.map((f) => f.node),
      extras.length ? el('p', { class: 'help', text: `Also in days/${n} but not editable here (kept when you save): ${extras.join(', ')}` }) : null,
      el('div', { class: 'grid2' },
        el('div', {}, el('label', { text: 'Code-piece letter (revealed after the right answer):' }), letter),
        answer ? el('div', {},
          el('label', { text: 'Answer (stored as a hash for players, plus a copy only you two can read):' }), answer, answerHelp) : null),
      encryptHelper,
      message ? el('div', {},
        el('label', { text: 'Message shown when the safe opens:' }), message,
        r ? null : el('p', { class: 'help bad', text: `✗ Not saved yet — this is the suggested text. Save Day ${n} to use it.` })) : null,
      el('div', { class: 'toolbar' },
        el('button', { class: 'btn btn-primary', type: 'button', text: `Save Day ${n}`, disabled: !srcOk, onclick: save }),
        el('a', { class: 'btn btn-small', href: `../play/day.html?d=${n}`, target: '_blank', text: 'Preview' })),
      msg);
    if (wasOpen) form.open = true;
    track.watch(form);
    slot.replaceChildren(form);
  };
  views.push(view);
  view.draw();
  return slot;
}

function daysSection() {
  const head = el('div');
  const drawHead = () => head.replaceChildren(sourceStatus(['days', 'reveals', 'answers'], 'days/{n}, reveals/{n}, answers/{n}, answerText/{n} for n = 1…12').node);
  views.push({ deps: ['days', 'reveals', 'answers'], affected: () => false, isDirty: () => false, stale: el('div'), saving: false, draw: drawHead });
  drawHead();
  return el('section', {},
    el('h2', { text: '3 · The 12 days' }),
    head,
    el('p', { class: 'help', text: 'Each day has its own Save button — saving one day does not save the others.' }),
    Array.from({ length: 12 }, (_, i) => dayView(i + 1)));
}

// Day 6: encrypt a plaintext with a key, check it decodes back, and fill in the
// ciphertext + answer. The key itself is never saved anywhere.
function vigenereHelper(cipherInput, answerInput) {
  const plain = el('textarea', { 'aria-label': 'Plaintext', style: 'min-height:60px' });
  const key = el('input', { type: 'text', autocomplete: 'off', 'aria-label': 'Key', style: 'text-transform:uppercase' });
  const msg = el('p', { class: 'feedback' });
  const run = () => {
    const p = plain.value.trim().toUpperCase();
    const k = key.value.trim().toUpperCase();
    if (!p || !/[A-Z]/.test(k)) { flash(msg, 'Enter both a plaintext and a key.', false); return; }
    const c = vigenereEncode(p, k);
    if (vigenereDecode(c, k) !== p) { flash(msg, 'Round-trip check failed — nothing filled in.', false); return; }
    cipherInput.value = c;
    answerInput.value = p;
    key.value = '';
    // Programmatic changes don't fire input events; mark the day as having unsaved changes.
    cipherInput.dispatchEvent(new Event('input', { bubbles: true }));
    flash(msg, 'Encrypted and verified (decrypting with the key gives the plaintext back). Not saved yet — press "Save Day 6" to store the ciphertext and answer.');
  };
  return el('details', {},
    el('summary', { class: 'head', text: 'Encrypt helper (fills ciphertext + answer; plaintext box and key are not saved)' }),
    el('label', { text: 'Plaintext:' }), plain,
    el('label', { text: 'Key:' }), key,
    el('div', { class: 'toolbar' }, el('button', { class: 'btn btn-small', type: 'button', text: 'Encrypt & verify', onclick: run })),
    msg);
}

// ---------------- JSON backup / import ----------------
function exportJSON() {
  const out = {
    schedule: store.schedule ? { start: store.schedule.start, meetup: store.schedule.meetup } : null,
    days: {},
    households: Object.entries(store.households).map(([code, h]) => ({ code, name: h.name, gentle: !!h.gentle, finalWord: (store.finals[code] || {}).word || '' })),
  };
  for (let n = 1; n <= 12; n++) {
    if (!store.days[n] && !store.reveals[n]) continue;
    const { type, ...rest } = store.days[n] || {};
    const text = (store.answerText[n] || {}).text;
    out.days[n] = {
      ...rest,
      letter: (store.reveals[n] || {}).letter || '',
      message: (store.reveals[n] || {}).message || '',
      ...(text ? { answer: text } : {}),
      answerHash: (store.answers[n] || {}).hash || '',
    };
  }
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `masterminds-content-${todayPT()}.json` });
  document.body.append(a); a.click(); a.remove();
}

async function importJSON(text, msg) {
  const data = JSON.parse(text);
  const done = [];
  const step = async (label, fn) => {
    msg.className = 'feedback';
    msg.textContent = `Importing ${label}…`;
    try { await fn(); done.push(label); }
    catch (e) { throw new Error(`${label} failed after ${done.length} step(s) succeeded${done.length ? ` (${done.join(', ')})` : ''}: ${describeError(e)}`); }
  };
  if (data.schedule && data.schedule.start) await step('schedule', () => saveSchedule(data.schedule.start, data.schedule.meetup || ''));
  for (const [k, v] of Object.entries(data.days || {})) {
    const n = Number(k);
    if (!(n >= 1 && n <= 12)) continue;
    const { letter, message, answer, answerHash, type, ...fields } = v;
    await step(`Day ${n}`, () => saveDay(n, fields, { letter: letter || '', message, answer, answerHash }));
  }
  for (const h of data.households || []) {
    await step(`household "${h.name}"`, () => (h.code && store.households[h.code]
      ? saveHousehold(h.code, h.name, h.gentle, h.finalWord || '')
      : createHousehold(h.name, h.gentle, h.finalWord || '', h.code || randomCode())));
  }
  dirty.clear();
  flash(msg, `✔ Import complete at ${clock()} — ${done.length} item(s) saved and confirmed in Firestore. Reloading…`);
  setTimeout(() => location.reload(), 1500);
}

function backupSection() {
  const ta = el('textarea', { style: 'min-height:160px', 'aria-label': 'JSON to import' });
  const file = el('input', { type: 'file', accept: '.json,application/json' });
  file.addEventListener('change', async () => { if (file.files[0]) ta.value = await file.files[0].text(); });
  const msg = el('p', { class: 'feedback', role: 'status' });
  const blocked = () => {
    const bad = blockingErrs();
    if (bad.length) flash(msg, `Turned off because ${bad.map((k) => SOURCES[k].path).join(', ')} failed to load (see above) — an export would be incomplete and an import could overwrite data you can't see.`, false);
    return bad.length > 0;
  };
  return el('section', {},
    el('h2', { text: '4 · Backup & import' }),
    el('p', { class: 'help', text: 'Export saves everything to a file on your computer, including the answers in plain text where saved — keep it private and OUT of the repo. For import, any day may include "answer": "plain text" (hashed on import, and shown here) or just "answerHash". Households with no "code" get a new random link.' }),
    el('div', { class: 'toolbar' }, el('button', { class: 'btn', type: 'button', text: 'Export JSON', onclick: () => { if (!blocked()) exportJSON(); } })),
    el('label', { text: 'Import JSON (paste or choose a file):' }), file, ta,
    el('div', { class: 'toolbar' }, el('button', {
      class: 'btn btn-primary', type: 'button', text: 'Import', onclick: async (e) => {
        if (blocked()) return;
        if (!confirm('Import will overwrite matching days, schedule and households. Continue?')) return;
        const btn = e.currentTarget;
        btn.disabled = true;
        try { await importJSON(ta.value, msg); }
        catch (err) { console.error(err); flash(msg, 'IMPORT STOPPED. ' + (err instanceof SyntaxError ? `That is not valid JSON: ${err.message}` : err.message), false); btn.disabled = false; }
      },
    })),
    msg);
}

async function main() {
  const user = await requireAdmin(root);
  if (!user) return;
  root.replaceChildren(el('p', { class: 'muted', text: 'Loading current content from Firestore…' }));
  await startSources();
  root.replaceChildren(
    el('h1', { text: 'LOAD CONTENT' }),
    el('p', { class: 'help', text: 'Everything you enter here is stored in Firestore only. Players are checked against a hash of each answer (normalized: UPPERCASE, no spaces or punctuation); a plain copy is kept where only Mastermind accounts can read it.' }),
    loadBanner(),
    scheduleSection(),
    householdsSection(),
    daysSection(),
    backupSection());
}
main().catch((e) => {
  console.error(e);
  root.replaceChildren(el('div', { class: 'notice' },
    el('p', { class: 'bad', text: 'The content loader failed to start: ' + describeError(e) }),
    el('button', { class: 'btn btn-small', type: 'button', text: 'Reload', onclick: () => location.reload() })));
});
