// Mastermind content loader: schedule, households, puzzle content, JSON backup/import.
// Everything is written straight to Firestore — nothing here ends up in the repo.
//
// Firestore paths (read on load, written on save):
//   1 · Schedule    config/schedule                      { start, meetup, unlock{1..12} }
//   2 · Households  households/{code}                    { name, gentle, early[], createdAt }
//                   finals/{code}                        { word }
//                   progress/{code}  (created once only) { solved, lastSolved, lastActive }
//   3 · 12 days     days/{n}                             { title, brief, hint, gentleHint, …type fields, type }
//                   reveals/{n}                          { letter, message }
//                   answers/{n}                          { hash }   (never plain text)
//   4 · Backup      all of the above
import { db, auth, doc, collection, getDoc, getDocs, getDocFromServer, setDoc, writeBatch, Timestamp, serverTimestamp } from './fb.js';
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
  login: [{ k: 'prompt', label: 'Text on the login terminal', kind: 'text' }],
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
  login: 'The passphrase.',
  nothing: 'The word the five fragments make.',
  vigenere: 'The full DECODED phrase (spaces/punctuation are ignored).',
  safe: 'The 6-digit code.',
  audio: 'What they should type after listening.',
  map: 'The word the trail spells.',
};

// ---------------- loading ----------------
const SOURCES = {
  schedule: { path: 'config/schedule', read: () => getDoc(doc(db, 'config', 'schedule')) },
  households: { path: 'households/*', read: () => getDocs(collection(db, 'households')) },
  finals: { path: 'finals/*', read: () => getDocs(collection(db, 'finals')) },
  days: { path: 'days/*', read: () => getDocs(collection(db, 'days')) },
  reveals: { path: 'reveals/*', read: () => getDocs(collection(db, 'reveals')) },
  answers: { path: 'answers/*', read: () => getDocs(collection(db, 'answers')) },
};

let store = { days: {}, reveals: {}, answers: {}, households: {}, finals: {}, schedule: null };
let loadErr = {};
let loadedAt = 0;

async function loadAll() {
  const keys = Object.keys(SOURCES);
  const results = await Promise.allSettled(keys.map((k) => SOURCES[k].read()));
  const next = { days: {}, reveals: {}, answers: {}, households: {}, finals: {}, schedule: null };
  loadErr = {};
  results.forEach((r, i) => {
    const k = keys[i];
    if (r.status === 'rejected') { loadErr[k] = r.reason; console.error(`Load ${SOURCES[k].path} failed`, r.reason); return; }
    if (k === 'schedule') next.schedule = r.value.exists() ? r.value.data() : null;
    else r.value.forEach((x) => { next[k][x.id] = x.data(); });
  });
  store = next;
  loadedAt = Date.now();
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

// Key-order-independent comparison (Firestore returns map keys sorted).
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
    : JSON.stringify(v));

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

/** Runs a save with a busy button and a clear Saved / error message. */
async function runSave(btn, msg, fn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Saving…';
  msg.className = 'feedback';
  msg.textContent = 'Saving to Firestore…';
  try { flash(msg, await fn()); return true; }
  catch (e) { console.error(e); flash(msg, 'NOT SAVED. ' + describeError(e), false); return false; }
  finally { btn.disabled = false; btn.textContent = label; }
}

/** Per-section line: which paths it uses, or why it could not load (and saving is then blocked). */
function sourceStatus(keys, paths) {
  const failed = keys.filter((k) => loadErr[k]);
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
  const set = (on) => { if (on) dirty.add(key); else dirty.delete(key); badge.textContent = on ? '● unsaved changes' : ''; };
  return {
    badge,
    watch: (node) => { node.addEventListener('input', () => set(true)); node.addEventListener('change', () => set(true)); },
    clear: () => set(false),
  };
}

function loadBanner() {
  const s = store;
  const ok = (k, text) => (loadErr[k] ? `✗ ${SOURCES[k].path} failed` : text);
  const dayCount = Object.keys(s.days).length;
  const parts = [
    ok('schedule', s.schedule ? `schedule set (Day 1 = ${s.schedule.start || '—'})` : 'no schedule saved yet'),
    ok('households', `${Object.keys(s.households).length} household(s)`),
    ok('finals', `${Object.keys(s.finals).length} final word doc(s)`),
    ok('days', `${dayCount}/12 day(s)`),
    ok('reveals', `${Object.keys(s.reveals).length} reveal(s)`),
    ok('answers', `${Object.keys(s.answers).length} answer hash(es)`),
  ];
  const anyErr = Object.keys(loadErr).length > 0;
  return el('div', { class: 'notice', style: `text-align:left;${anyErr ? 'border-color:var(--red)' : ''}` },
    el('p', { class: anyErr ? 'bad' : 'ok', text: `${anyErr ? '⚠ Some content could not be loaded.' : '✔ Loaded current values from Firestore'} (${fmtPT(loadedAt, { hour: 'numeric', minute: '2-digit', second: '2-digit' })} PT)` }),
    el('p', { class: 'small', text: parts.join(' · ') }),
    el('p', { class: 'small muted', text: `Signed in as ${auth.currentUser ? `${auth.currentUser.email} (UID ${auth.currentUser.uid})` : '—'}` }),
    el('div', { class: 'toolbar' }, el('button', { class: 'btn btn-small', type: 'button', text: 'Reload from Firestore', onclick: () => location.reload() })));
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
  const s = store.schedule || {};
  const src = sourceStatus(['schedule'], 'config/schedule');
  const track = dirtyTracker('schedule');
  const start = el('input', { type: 'date', id: 'start', value: s.start || '' });
  const meetup = el('input', { type: 'text', id: 'meetup', value: s.meetup || '' });
  const list = el('ol', { class: 'small' });
  const msg = el('p', { class: 'feedback', role: 'status' });
  const drawList = () => {
    list.replaceChildren();
    if (!start.value) return;
    const t = unlockTimes(start.value);
    for (let n = 1; n <= 12; n++) list.append(el('li', { text: `Day ${n}: ${fmtPT(t[n])} PT` }));
  };
  start.addEventListener('input', drawList);
  track.watch(start); track.watch(meetup);
  drawList();
  const save = (btn, startVal) => {
    if (!startVal) { flash(msg, 'Pick a start date.', false); return; }
    runSave(btn, msg, async () => {
      await saveSchedule(startVal, meetup.value.trim());
      start.value = store.schedule.start; meetup.value = store.schedule.meetup || '';
      drawList(); track.clear();
      return savedText('Schedule', ['config/schedule']);
    });
  };
  const btn = (text, cls, getStart) => el('button', { class: cls, type: 'button', text, disabled: !src.ok, onclick: (e) => save(e.currentTarget, getStart()) });
  return el('section', {},
    el('h2', {}, '1 · Schedule ', track.badge),
    src.node,
    s.start || !src.ok ? null : el('p', { class: 'small bad', text: 'No schedule saved in Firestore yet.' }),
    el('div', { class: 'grid2' },
      el('div', {}, el('label', { for: 'start', text: 'Day 1 date (unlocks at midnight Pacific):' }), start),
      el('div', {}, el('label', { for: 'meetup', text: 'Meetup date (shown in the Day 12 final message, e.g. "Christmas Day, Dec 25"):' }), meetup)),
    el('div', { class: 'toolbar' },
      btn('Save schedule', 'btn btn-primary', () => start.value),
      btn('TEST: start today', 'btn btn-small', () => todayPT(0)),
      btn('TEST: open all 12 days', 'btn btn-small', () => todayPT(-11))),
    msg, list);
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
  const src = sourceStatus(['households', 'finals'], 'households/{code}, finals/{code} (new households also create progress/{code})');
  const msg = el('p', { class: 'feedback', role: 'status' }); // survives redraws
  const draw = () => {
    const codes = Object.keys(store.households).sort((a, b) => (store.households[a].createdAt?.toMillis?.() || 0) - (store.households[b].createdAt?.toMillis?.() || 0));
    const rows = codes.map((code) => {
      const hh = store.households[code];
      const track = dirtyTracker('hh-' + code);
      const name = el('input', { type: 'text', value: hh.name || '' });
      const gentle = el('input', { type: 'checkbox', checked: hh.gentle ? true : null, style: 'width:24px;height:24px' });
      const word = el('input', { type: 'text', value: (store.finals[code] || {}).word || '' });
      [name, gentle, word].forEach(track.watch);
      const msg = el('p', { class: 'feedback', role: 'status' });
      const save = (e) => runSave(e.currentTarget, msg, async () => {
        await saveHousehold(code, name.value.trim(), gentle.checked, word.value);
        name.value = store.households[code].name || '';
        word.value = store.finals[code].word || '';
        track.clear();
        return savedText(`"${name.value}"`, [`households/${code.slice(0, 6)}…`, `finals/${code.slice(0, 6)}…`]);
      });
      return el('div', { class: 'hh-card', style: 'margin:12px 0' },
        track.badge,
        el('div', { class: 'grid2' },
          el('div', {}, el('label', { text: 'Household name:' }), name),
          el('div', {}, el('label', { text: 'Final word (HQ only — not shown to players; their photo strips spell it):' }), word)),
        el('label', { style: 'display:flex;gap:10px;align-items:center' }, gentle, 'Gentle mode (larger text, gentler hints)'),
        el('p', { class: 'small', text: 'Their link:' }),
        el('div', { class: 'linkbox', text: playLink(code) }),
        el('div', { class: 'toolbar' },
          el('button', { class: 'btn btn-small btn-primary', type: 'button', text: 'Save', disabled: !src.ok, onclick: save }),
          el('button', {
            class: 'btn btn-small', type: 'button', text: 'Copy link',
            onclick: () => navigator.clipboard.writeText(playLink(code)).then(() => flash(msg, 'Link copied.'), () => flash(msg, 'Could not copy — select the link above and copy it by hand.', false)),
          })),
        msg);
    });

    const newName = el('input', { type: 'text', id: 'newname' });
    const newGentle = el('input', { type: 'checkbox', style: 'width:24px;height:24px' });
    wrap.replaceChildren(...[
      el('h2', { text: '2 · Households' }),
      src.node,
      el('p', { class: 'help', text: 'Each household gets a secret random link. Anyone with the link joins that household — share each link only with that household.' }),
      src.ok && codes.length === 0 ? el('div', { class: 'toolbar' },
        el('button', {
          class: 'btn btn-primary', type: 'button', text: 'Create the 3 households',
          onclick: (e) => runSave(e.currentTarget, msg, async () => {
            for (const d of DEFAULT_HOUSEHOLDS) await createHousehold(d.name, d.gentle);
            draw();
            return savedText('3 households', ['households/*', 'finals/*', 'progress/*']);
          }).then((ok) => { if (!ok) draw(); }),
        })) : null,
      ...rows,
      src.ok ? el('details', {}, el('summary', { class: 'head', text: '+ Add another household' }),
        el('label', { for: 'newname', text: 'Name:' }), newName,
        el('label', { style: 'display:flex;gap:10px;align-items:center' }, newGentle, 'Gentle mode'),
        el('button', {
          class: 'btn btn-small', type: 'button', text: 'Create', onclick: (e) => {
            if (!newName.value.trim()) { flash(msg, 'Type a household name first.', false); return; }
            runSave(e.currentTarget, msg, async () => {
              const n = newName.value.trim();
              await createHousehold(n, newGentle.checked);
              draw();
              return savedText(`Household "${n}"`, ['households/*', 'finals/*', 'progress/*']);
            });
          },
        })) : null,
      msg].filter(Boolean)); // replaceChildren would print null as text
  };
  draw();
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

async function saveDay(n, data, { letter, message, answer, answerHash }) {
  const type = TYPES[n];
  const key = String(n);
  const dayDoc = { ...data, type };
  const revealDoc = { letter: normalize(letter), message: message || '' };
  const b = writeBatch(db);
  b.set(doc(db, 'days', key), dayDoc);
  b.set(doc(db, 'reveals', key), revealDoc);
  let hash = answerHash || '';
  if (type === 'physical') hash = normalize(letter) ? await sha256Hex(normalize(letter)) : '';
  else if (answer && normalize(answer)) hash = await sha256Hex(normalize(answer));
  if (hash) b.set(doc(db, 'answers', key), { hash });
  await b.commit();
  const checks = [
    { ref: doc(db, 'days', key), expected: dayDoc },
    { ref: doc(db, 'reveals', key), expected: revealDoc },
  ];
  if (hash) checks.push({ ref: doc(db, 'answers', key), expected: { hash } });
  const [d, r, a] = await verify(checks);
  store.days[key] = d;
  store.reveals[key] = r;
  if (a) store.answers[key] = a;
  return checks.map((c) => c.ref.path);
}

function dayForm(n, srcOk) {
  const type = TYPES[n];
  const d = store.days[n] || {};
  const r = store.reveals[n] || {};
  const track = dirtyTracker('day-' + n);
  const fields = [...COMMON, ...EXTRA[type]].map((spec) => ({ spec, ...field(spec, d[spec.k]) }));
  const letter = el('input', { type: 'text', value: r.letter || '', maxlength: 12, style: 'text-transform:uppercase' });
  const message = type === 'safe' ? el('input', { type: 'text', value: r.message ?? 'Three walls. One prize. Patience, Agent.' }) : null;
  const answer = type !== 'physical' ? el('input', { type: 'text', autocomplete: 'off' }) : null;
  const answerHelp = el('p', { class: 'help' });
  const msg = el('p', { class: 'feedback', role: 'status' });
  const status = el('span', { class: 'small' });
  const titleTag = el('span', { class: 'muted small' });
  const encryptHelper = type === 'vigenere' ? vigenereHelper(fields.find((f) => f.spec.k === 'ciphertext').input, answer) : null;
  const drawStatus = () => {
    const hasHash = !!(store.answers[n] || {}).hash;
    const ok = !!(store.days[n] && hasHash && (store.reveals[n] || {}).letter);
    status.className = 'small ' + (ok ? 'ok' : 'bad');
    status.textContent = !store.days[n] ? '✗ nothing saved yet' : ok ? '✔ ready' : '✗ incomplete';
    titleTag.textContent = (store.days[n] || {}).title ? `— ${store.days[n].title}` : '';
    if (answer) {
      answerHelp.className = 'help ' + (hasHash ? 'ok' : 'bad');
      answerHelp.textContent = `${ANSWER_HELP[type]} ` + (hasHash
        ? `✔ An answer is on file in answers/${n}. It is stored only as a hash, so it can never be shown here — leave this blank to keep it, or type a new one to replace it.`
        : `✗ No answer on file yet (answers/${n}).`);
    }
  };
  drawStatus();

  const save = (e) => runSave(e.currentTarget, msg, async () => {
    const data = {};
    for (const f of fields) data[f.spec.k] = f.get();
    if (!normalize(letter.value)) throw new Error('Code-piece letter is required.');
    if (type === 'nothing' && data.fragments.some((x) => !x)) throw new Error('All 5 fragments are required.');
    if (type === 'safe' && answer.value && !/^\d{6}$/.test(answer.value.trim())) throw new Error('Safe code must be exactly 6 digits.');
    const paths = await saveDay(n, data, { letter: letter.value, message: message ? message.value : '', answer: answer ? answer.value : '' });
    if (answer) answer.value = '';
    letter.value = store.reveals[n].letter;
    drawStatus();
    track.clear();
    return savedText(`Day ${n}`, paths) + (type !== 'physical' && !(store.answers[n] || {}).hash ? ' (No answer set yet!)' : '');
  });

  const form = el('details', { class: 'dayform' },
    el('summary', {}, `Day ${pad2(n)} · ${TYPE_LABEL[type]}`, titleTag, status, track.badge),
    el('p', { class: 'help', text: `Reads & writes: days/${n}, reveals/${n}, answers/${n}` }),
    ...fields.map((f) => f.node),
    el('div', { class: 'grid2' },
      el('div', {}, el('label', { text: type === 'physical' ? `Code-piece letter (also the answer they type for box #${n}):` : 'Code-piece letter revealed on solve:' }), letter),
      answer ? el('div', {},
        el('label', { text: 'Answer (plain text — hashed before saving):' }), answer, answerHelp) : null),
    encryptHelper,
    message ? el('div', {}, el('label', { text: 'Message shown when the safe opens:' }), message) : null,
    el('div', { class: 'toolbar' },
      el('button', { class: 'btn btn-primary', type: 'button', text: `Save Day ${n}`, disabled: !srcOk, onclick: save }),
      el('a', { class: 'btn btn-small', href: `../play/day.html?d=${n}`, target: '_blank', text: 'Preview' })),
    msg);
  track.watch(form);
  return form;
}

function daysSection() {
  const src = sourceStatus(['days', 'reveals', 'answers'], 'days/{n}, reveals/{n}, answers/{n} for n = 1…12');
  return el('section', {},
    el('h2', { text: '3 · The 12 days' }),
    src.node,
    el('p', { class: 'help', text: 'Each day has its own Save button — saving one day does not save the others.' }),
    Array.from({ length: 12 }, (_, i) => dayForm(i + 1, src.ok)));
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
    flash(msg, 'Encrypted and verified (decrypting with the key gives the plaintext back). Not saved yet — press "Save Day 6" to store the ciphertext and answer hash.');
  };
  return el('details', {},
    el('summary', { class: 'head', text: 'Encrypt helper (fills ciphertext + answer; key is not saved)' }),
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
    out.days[n] = { ...rest, letter: (store.reveals[n] || {}).letter || '', message: (store.reveals[n] || {}).message || '', answerHash: (store.answers[n] || {}).hash || '' };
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
  const loadOk = Object.keys(loadErr).length === 0;
  return el('section', {},
    el('h2', { text: '4 · Backup & import' }),
    el('p', { class: 'help', text: 'Export saves everything (answers as hashes) to a file on your computer. Keep it OUT of the repo. For import, any day may include "answer": "plain text" instead of "answerHash" — it is hashed on import. Households with no "code" get a new random link.' }),
    loadOk ? null : el('p', { class: 'small bad', text: 'Export and import are turned off because some content failed to load (see the messages above) — an export would be incomplete.' }),
    el('div', { class: 'toolbar' }, el('button', { class: 'btn', type: 'button', text: 'Export JSON', disabled: !loadOk, onclick: exportJSON })),
    el('label', { text: 'Import JSON (paste or choose a file):' }), file, ta,
    el('div', { class: 'toolbar' }, el('button', {
      class: 'btn btn-primary', type: 'button', text: 'Import', disabled: !loadOk, onclick: async (e) => {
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
  await loadAll();
  root.replaceChildren(
    el('h1', { text: 'LOAD CONTENT' }),
    el('p', { class: 'help', text: 'Everything you enter here is stored in Firestore only. Answers are normalized (UPPERCASE, no spaces or punctuation) and hashed before saving.' }),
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
