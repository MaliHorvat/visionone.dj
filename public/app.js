'use strict';
/* VisionOne DJ – dva decka, samodejni mix, YouTube iskanje. */
const $ = s => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmt = s => { s = Math.max(0, Math.round(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const nf = (v, d = 1) => v.toFixed(d).replace('.', ',');
const NAMES = ['A', 'B'], COL = ['#ff9447', '#58cbd6'];
const status = t => { $('#status').textContent = t; };

/* ---------- shramba (IndexedDB, z rezervo v pomnilniku) ---------- */
const mem = { tracks: new Map(), files: new Map() };
const dbp = new Promise(ok => {
  try {
    const r = indexedDB.open('visionone-dj', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('tracks', { keyPath: 'id' }); r.result.createObjectStore('files'); };
    r.onsuccess = () => ok(r.result); r.onerror = () => ok(null);
  } catch { ok(null); }
});
async function dbDo(store, mode, fn) {
  const db = await dbp; if (!db) return undefined;
  return new Promise(ok => {
    try {
      const tx = db.transaction(store, mode), rq = fn(tx.objectStore(store));
      tx.oncomplete = () => ok(rq.result); tx.onerror = tx.onabort = () => ok(undefined);
    } catch { ok(undefined); }
  });
}
const saveTrack = t => dbDo('tracks', 'readwrite', s => { const { err, busy, _s, ...c } = t; return s.put(c); });
const saveFile = (id, blob) => { mem.files.set(id, blob); return dbDo('files', 'readwrite', s => s.put(blob, id)); };
const getFile = async id => mem.files.get(id) || dbDo('files', 'readonly', s => s.get(id));
const ls = { get(k, d) { try { return JSON.parse(localStorage.getItem('dj.' + k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem('dj.' + k, JSON.stringify(v)); } catch {} } };

/* ---------- zvok ---------- */
const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
const master = ctx.createGain(), limiter = ctx.createDynamicsCompressor();
limiter.threshold.value = -3; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.002; limiter.release.value = 0.15;
master.connect(limiter).connect(ctx.destination);
const resume = () => ctx.state === 'running' ? Promise.resolve() : ctx.resume();

/* ---------- analiza v ozadju, ena pesem naenkrat ---------- */
let worker;
function analyze(mono, sr) {
  if (!worker) worker = new Worker(URL.createObjectURL(new Blob([analyzeTrack.toString() + ';onmessage=e=>{try{postMessage({r:analyzeTrack(e.data.m,e.data.sr)})}catch(x){postMessage({e:String(x)})}}'], { type: 'text/javascript' })));
  return new Promise((ok, no) => { worker.onmessage = e => e.data.r ? ok(e.data.r) : no(Error(e.data.e)); worker.onerror = no; worker.postMessage({ m: mono, sr }, [mono.buffer]); });
}
let chain = Promise.resolve();
function enqueueAnalysis(t) {
  t.busy = true;
  chain = chain.then(async () => {
    try {
      const buf = await ctx.decodeAudioData(await (await getFile(t.id)).arrayBuffer());
      const m = new Float32Array(buf.length), c = buf.numberOfChannels;
      for (let k = 0; k < c; k++) { const d = buf.getChannelData(k); for (let i = 0; i < m.length; i++) m[i] += d[i] / c; }
      t.duration = buf.duration;
      Object.assign(t, await analyze(m, buf.sampleRate)); t.ready = true;
      saveTrack(t);
    } catch (e) { t.err = 'Datoteke ni mogoče prebrati'; console.warn(e); }
    t.busy = false; renderQueue(); prepareNext();
  });
}

/* ---------- YouTube IFrame API ---------- */
let ytp;
const ytApi = () => ytp ||= new Promise((ok, no) => {
  window.onYouTubeIframeAPIReady = () => ok(window.YT);
  const s = el('script'); s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => { ytp = null; no(Error('YouTube ni dosegljiv')); }; document.head.append(s);
});

/* ---------- deck ---------- */
class Deck {
  constructor(i) {
    this.i = i; this.track = null; this.buf = null; this.src = null; this.playing = false; this.rate = 1;
    this.t0 = 0; this.p0 = 0; this.vol = 1; this.env = 1; this.token = 0; this.loading = false; this.cue = 0; this.taps = []; this.playedFrom = 0;
    const f = (type, hz, q) => { const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = hz; if (q) n.Q.value = q; return n; };
    this.pre = ctx.createGain(); this.lowEq = f('lowshelf', 220); this.midEq = f('peaking', 1000, 0.7); this.highEq = f('highshelf', 3500);
    this.swap = f('lowshelf', 180); this.hp = f('highpass', 10, 0.8); this.lpf = f('lowpass', 22000, 0.8); this.fx = f('highpass', 10, 0.9);
    this.send = ctx.createGain(); this.send.gain.value = 0; this.delay = ctx.createDelay(2); this.fb = ctx.createGain(); this.fb.gain.value = 0.58; const eh = f('highpass', 350);
    this.out = ctx.createGain(); this.an = ctx.createAnalyser(); this.an.fftSize = 1024;
    [this.pre, this.lowEq, this.midEq, this.highEq, this.swap, this.hp, this.lpf, this.fx, this.out, this.an, master].reduce((a, b) => (a.connect(b), b));
    this.fx.connect(this.send).connect(this.delay).connect(eh).connect(this.fb).connect(this.delay); eh.connect(master); // odmev za izhod iz pesmi
    this.out.gain.value = 0;
  }
  get yt() { return this.track?.kind === 'yt'; }
  get dur() { return this.yt ? (this.ytDur || this.track.duration || 0) : (this.buf?.duration || 0); }
  get bpm() { return (this.track?.bpm || 0) * this.rate; }
  get ready() { return !!this.track && !this.loading && (this.yt ? !!this.ytReady : !!this.buf); }
  pos(t = ctx.currentTime) {
    if (!this.track) return 0;
    if (this.yt) return this.ytReady && this.player.getCurrentTime ? this.player.getCurrentTime() || 0 : 0;
    return this.playing ? this.p0 + Math.max(0, t - this.t0) * this.rate : this.p0;
  }
  load(t) { return this.loadP = this._load(t); }
  async _load(t) {
    this.stop(); const k = ++this.token;
    this.track = t; this.buf = null; this.rate = 1; this.loading = true; this.ytReady = false; this.ytDur = 0; this.taps = []; this.env = 1; this.plan = null; this.exitKey = ''; this.clearFx();
    this.p0 = this.cue = t.in ?? (t.kind === 'yt' ? 0 : t.start || 0);
    if (t.kind !== 'yt' && this.player?.stopVideo) this.player.stopVideo();
    deckUi(this);
    try {
      if (t.kind === 'yt') await this.loadYt(t, k);
      else {
        const b = await ctx.decodeAudioData(await (await getFile(t.id)).arrayBuffer());
        if (k !== this.token) return false;
        this.buf = b; this.pre.gain.value = t.gain || 1;
      }
    } catch (e) { if (k === this.token) { t.err = t.kind === 'yt' ? e.message : 'Datoteke ni mogoče prebrati'; this.track = null; this.loading = false; deckUi(this); renderQueue(); } return false; }
    if (k !== this.token) return false;
    this.loading = false; deckUi(this); return true;
  }
  async loadYt(t, k) {
    const YT = await ytApi(); if (k !== this.token) return;
    if (!this.player) {
      const host = el('div'); document.querySelector(`.deck[data-d="${this.i}"] .yt`).replaceChildren(host);
      this.playerReady = new Promise(ok => {
        const vars = { controls: 1, playsinline: 1, rel: 0, autoplay: 0 };
        if (location.origin.startsWith('http')) vars.origin = location.origin;
        this.player = new YT.Player(host, { width: '100%', height: '100%', playerVars: vars, events: { onReady: () => ok(), onStateChange: e => this.ytState(e.data), onError: e => this.ytError(e.data) } });
      });
    }
    await Promise.race([this.playerReady, new Promise((_, no) => setTimeout(() => no(Error('YouTube predvajalnik se ni naložil')), 12000))]);
    if (k !== this.token) return;
    this.player.cueVideoById({ videoId: t.ytId, startSeconds: this.cue }); this.ytReady = true;
  }
  ytState(s) {
    if (!this.yt) return;
    const d = this.player.getDuration?.() || 0;
    if (d) { this.ytDur = d; if (Math.abs((this.track.duration || 0) - d) > 1) { this.track.duration = d; saveTrack(this.track); renderQueue(); } }
    const was = this.playing;
    if (s === 1) { this.playing = true; this.ytStarted = true; if (!was) onPlay(this); }
    else if (s === 2 || s === 5) this.playing = false;
    else if (s === 0) { this.playing = false; if (was) onEnded(this); }
    deckUi(this);
  }
  ytError(c) {
    if (!this.yt) return;
    const t = this.track;
    t.err = c === 101 || c === 150 ? 'Lastnik ne dovoli predvajanja zunaj YouTuba' : c === 100 ? 'Videa ni več' : c === 153 ? 'YouTube deluje samo prek http(s), ne iz datoteke' : 'YouTube napaka ' + c;
    status(t.title + ': ' + t.err); this.playing = false; this.ytReady = false; this.token++; this.track = null; deckUi(this); renderQueue(); onFail(this, t);
  }
  play(at, from) {
    if (!this.ready) return; resume();
    if (this.yt) { if (from != null && Math.abs(this.pos() - from) > 0.4) this.player.seekTo(from, true); this.ytStarted = false; this.apply(); this.player.playVideo(); return; }
    if (from != null) this.p0 = from; else if (this.playing) return;
    if (this.p0 >= this.dur - 0.05) this.p0 = this.cue;
    this.kill();
    const s = this.src = ctx.createBufferSource(); s.buffer = this.buf; s.playbackRate.value = this.rate; s.connect(this.pre);
    this.t0 = Math.max(at || 0, ctx.currentTime + 0.01); s.start(this.t0, this.p0);
    s.onended = () => { if (this.src === s) { this.p0 = this.dur; this.src = null; this.playing = false; deckUi(this); onEnded(this); } };
    this.playing = true; onPlay(this); deckUi(this);
  }
  clearFx() {
    for (const [p, v] of [[this.swap.gain, 0], [this.fx.frequency, 10], [this.send.gain, 0]]) { p.cancelScheduledValues(0); p.value = v; }
  }
  echo(on) { const t = ctx.currentTime; if (on) this.delay.delayTime.value = Math.min(1.9, 45 / (this.bpm || 120)); this.send.gain.setTargetAtTime(on ? 0.85 : 0, t, 0.01); }
  kill() { if (this.src) { const s = this.src; this.src = null; s.onended = null; try { s.stop(); } catch {} s.disconnect(); } }
  stop() {
    if (!this.track) return;
    if (this.yt) { if (this.ytReady) this.player.pauseVideo(); this.playing = false; }
    else { this.p0 = this.pos(); this.kill(); this.playing = false; }
    deckUi(this);
  }
  seek(p) {
    if (!this.ready) return; p = clamp(p, 0, Math.max(0, this.dur - 0.1));
    if (this.yt) { if (this.playing || this.player.getPlayerState?.() === 2) this.player.seekTo(p, true); else this.player.cueVideoById({ videoId: this.track.ytId, startSeconds: p }); return; }
    if (this.playing) this.play(0, p); else this.p0 = p;
  }
  setRate(r) {
    if (this.yt) return; r = clamp(r, 0.7, 1.4);
    if (this.playing && this.src) {
      const t = Math.max(ctx.currentTime + 0.005, this.t0); this.p0 = this.pos(t); this.t0 = t; this.src.playbackRate.setValueAtTime(r, t);
    }
    this.rate = r;
  }
  apply() {
    const x = mixer.x, g = this.vol * this.env * (this.i ? Math.sin(x * Math.PI / 2) : Math.cos(x * Math.PI / 2));
    this.level = g < 0.001 ? 0 : g;
    if (this.yt) { const v = Math.round(this.level * 100); if (this.ytReady && v !== this.lastV) { this.player.setVolume(v); if (v) this.player.unMute?.(); this.lastV = v; } }
    else this.out.gain.setTargetAtTime(this.level, ctx.currentTime, 0.012);
  }
  beat(p = this.pos()) { const t = this.track; return t?.bpm ? (p - t.beat0) * t.bpm / 60 : NaN; }
}
const mixer = { x: 0 };
const decks = [new Deck(0), new Deck(1)];

/* ---------- seznam ---------- */
let queue = [], currentId = null, auto = false, tr = null, live = 0, done = new Set();
const opts = Object.assign({ v: 1, beats: 32, max: -1, pitch: 8, loop: false, smart: false }, ls.get('opts', {}));
if (opts.v < 2) { opts.v = 2; if (!opts.max) opts.max = -1; } // DJ način je nova privzeta izbira
const saveQueue = () => ls.set('queue', queue.map(t => t.id));
const usable = t => !t.err && !t.busy && (t.kind === 'yt' || t.ready);
function nextTrack() {
  const i = queue.findIndex(t => t.id === currentId);
  const after = queue.slice(i + 1).find(usable); if (after) return after;
  return opts.loop ? queue.find(t => usable(t) && t.id !== currentId) || null : null;
}
let uid = 0;
const newId = p => p + Date.now().toString(36) + (uid++).toString(36);
async function addFiles(files) {
  const list = [...files].filter(f => f.type.startsWith('audio/') || /\.(mp3|wav|flac|m4a|aac|ogg|opus)$/i.test(f.name));
  if (!list.length) return status('Med izbranim ni zvočnih datotek.');
  for (const f of list) {
    const t = { id: newId('f'), kind: 'file', title: f.name.replace(/\.[^.]+$/, ''), artist: '', duration: 0 };
    await saveFile(t.id, f); queue.push(t); enqueueAnalysis(t);
  }
  saveQueue(); renderQueue(); status(list.length === 1 ? 'Pesem dodana, računam BPM.' : `Dodanih pesmi: ${list.length}. Računam BPM.`);
}
function addYt(v) {
  const old = queue.find(t => t.ytId === v.id);
  const t = { id: newId('y'), kind: 'yt', ytId: v.id, title: v.title, artist: v.channel || '', duration: v.duration || 0, thumb: v.thumb, bpm: old?.bpm || 0, beat0: old?.beat0 || 0, in: old?.in, out: old?.out };
  queue.push(t); saveTrack(t); saveQueue(); renderQueue(); prepareNext();
}
function removeTrack(t) {
  if (decks.some(d => d.track === t && d.playing)) return status('Ta pesem se predvaja. Najprej jo ustavi.');
  const d = decks.find(d => d.track === t); if (d) { d.stop(); d.token++; d.loading = false; d.track = null; d.buf = null; deckUi(d); }
  queue = queue.filter(q => q !== t); mem.files.delete(t.id);
  dbDo('tracks', 'readwrite', s => s.delete(t.id)); if (t.kind === 'file') dbDo('files', 'readwrite', s => s.delete(t.id));
  saveQueue(); renderQueue(); prepareNext();
}
function moveTrack(t, to) { queue = queue.filter(q => q !== t); queue.splice(clamp(to, 0, queue.length), 0, t); saveQueue(); renderQueue(); prepareNext(); }
function reorderUpcoming(fn) {
  const i = queue.findIndex(t => t.id === currentId); // odigrane in trenutna ostanejo na mestu
  queue = [...queue.slice(0, i + 1), ...fn(queue.slice(i + 1))]; saveQueue(); renderQueue(); prepareNext();
}
let dragT = null;
function renderQueue() {
  const ol = $('#queue'), top = ol.scrollTop; ol.replaceChildren();
  $('#empty').hidden = queue.length > 0;
  const tot = queue.reduce((s, t) => s + (t.duration || 0), 0);
  $('#qInfo').textContent = queue.length ? `${queue.length} · ${fmt(tot)}` : '';
  queue.forEach((t, i) => {
    const li = el('li'), n = el('span', 'n'), d = decks.find(d => d.track === t);
    if (d) { const b = el('b', '', NAMES[d.i]); b.style.background = COL[d.i]; n.append(b); } else n.textContent = i + 1;
    if (t.id === currentId) li.classList.add('now'); else if (done.has(t.id)) li.classList.add('done');
    const x = el('div', 't'), sm = el('small', t.err ? 'err' : '', t.err || (t.busy ? 'Računam BPM …' : t.kind === 'yt' ? 'YouTube' + (t.artist ? ' · ' + t.artist : '') : t.ready && !t.steady ? 'Tempo ni enakomeren, brez beatmatcha' : 'Datoteka'));
    x.append(el('div', '', t.title), sm);
    const btn = (txt, lab, fn, cls = 'ic') => { const b = el('button', cls, txt); b.title = lab; b.setAttribute('aria-label', lab + ': ' + t.title); b.onclick = fn; return b; };
    li.append(n, x, el('span', 'num', t.bpm ? nf(t.bpm) : '–'), el('span', 'num dim', t.duration ? fmt(t.duration) : ''),
      btn('A', 'Naloži na deck A', () => manualLoad(0, t)), btn('B', 'Naloži na deck B', () => manualLoad(1, t)),
      btn('↑', 'Premakni gor', () => moveTrack(t, i - 1)), btn('↓', 'Premakni dol', () => moveTrack(t, i + 1)), btn('×', 'Odstrani', () => removeTrack(t)));
    li.draggable = true;
    li.ondragstart = e => { dragT = t; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', t.title); };
    li.ondragend = () => { dragT = null; };
    li.ondragover = e => { if (dragT) { e.preventDefault(); li.classList.add('over'); } };
    li.ondragleave = () => li.classList.remove('over');
    li.ondrop = e => { if (dragT && dragT !== t) { e.preventDefault(); const f = queue.indexOf(dragT); moveTrack(dragT, f < i ? i - 1 : i); } };
    ol.append(li);
  });
  ol.scrollTop = top;
}
function manualLoad(i, t) {
  if (!usable(t)) return status(t.err || 'Pesem se še analizira.');
  if (decks[i].playing) return status(`Deck ${NAMES[i]} predvaja. Ustavi ga ali izberi drugega.`);
  if (decks[1 - i].track === t) return status('Pesem je že na drugem decku.');
  restart = false; if (!decks[1 - i].playing) live = i;
  decks[i].load(t).then(renderQueue);
}

/* ---------- samodejni mix ---------- */
const YT_FADE = 5;
const barStart = (t, p) => { const bar = 240 / t.bpm; return t.beat0 + Math.ceil((p - t.beat0) / bar - 0.02) * bar; };
const endOf = d => { const t = d.track; return t.out ?? (d.yt ? Math.max(1, d.dur - 0.5) : Math.min(t.end || d.dur, d.dur)); };

/* Zgradba pesmi iz valovne oblike: glasnost po taktih, fraze po 8 taktov, prvi drop. */
function structure(t) {
  if (!t.peaks || !t.bpm || !t.steady) return null;
  const key = t.bpm + '|' + t.beat0; if (t._s?.key === key) return t._s;
  const bar = 240 / t.bpm, n = Math.floor((t.end - t.beat0) / bar + 0.1), L = [];
  for (let k = 0; k < n; k++) {
    const i0 = Math.max(0, Math.round((t.beat0 + k * bar) * 100)), i1 = Math.min(t.low.length, Math.round((t.beat0 + (k + 1) * bar) * 100)); let l = 0, f = 0;
    for (let i = i0; i < i1; i++) { l += t.low[i]; f += t.peaks[i]; } L.push([l / (i1 - i0 || 1), f / (i1 - i0 || 1)]);
  }
  const top = j => [...L.map(v => v[j])].sort((x, y) => x - y)[Math.floor(n * 0.85)] || 1, tl = top(0), tf = top(1);
  const lv = L.map(v => Math.min(1.2, 0.6 * v[0] / tl + 0.4 * v[1] / tf));
  const avg = (i, j) => { i = Math.max(0, i); j = Math.min(n, j); let q = 0; for (let k = i; k < j; k++) q += lv[k]; return j > i ? q / (j - i) : 0; };
  let off = 0, bs = -1;
  for (let o = 0; o < 8; o++) { let q = 0; for (let k = o || 8; k + 2 <= n; k += 8) q += (avg(k, k + 4) - avg(k - 4, k)) ** 2; if (!o) q = q * 1.15 + 1e-4; if (q > bs) { bs = q; off = o; } }
  let drop = 0; const parts = []; for (let k = off; k + 4 <= n; k += 8) parts.push(k);
  const mx = Math.max(...parts.map(k => avg(k, k + 8)), 0.01);
  for (const k of parts) if (avg(k, k + 8) > 0.82 * mx) { drop = k; break; }
  if (drop > n * 0.5) drop = 0;
  if (drop === off && avg(0, off) > 0.82 * mx) drop = 0;
  return t._s = { key, bar, n, lv, avg, off, drop };
}
const hash = v => { let h = 7; for (const c of v) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
/* DJ način: kje zapustiti pesem. Išče mejo fraze, kjer energija pade (začetek breaka ali outra). */
function djExit(d, from) {
  const t = d.track, s = structure(t), p0 = d.playedFrom || 0, end = endOf(d), left = end - p0;
  const min = Math.min(75, left * 0.4), want = Math.min(100 + hash(t.id) % 50, left * 0.7);
  if (!s) {
    if (d.yt && d.dur > 720) return end; // dolgih setov ne reže
    return p0 + (d.yt ? clamp(left * 0.62, Math.min(75, left * 0.7), 165) : want);
  }
  const lo = Math.max(p0 + min, from + 0.1), key = [t.id, s.key, p0.toFixed(1), end.toFixed(1)].join();
  if (d.exitKey === key && d.exit >= from) return d.exit;
  let best = -1e9, at = end;
  for (let k = s.off; k <= s.n; k += 4) {
    const x = t.beat0 + k * s.bar; if (x < lo || x > end - 2 * s.bar) continue;
    const fall = s.avg(k - 4, k) - s.avg(k, k + 4);
    const q = 2.2 * fall + ((k - s.off) % 8 ? -0.35 : 0) - Math.abs(x - p0 - want) / 60 + (s.avg(k - 8, k) > 0.7 ? 0.2 : 0);
    if (q > best) { best = q; at = x; }
  }
  d.exitKey = key; d.exit = at; return at;
}
/* DJ način: pri katerem taktu začeti novo pesem, da drop pride točno ob koncu prehoda. */
const entryBar = (t, bars) => { const s = structure(t); return s ? Math.max(0, s.drop - bars) : 0; };

/* Vrne načrt prehoda: način, začetek na A, dolžina v sekundah pesmi A, tempo za B. */
function planMix(a, b, now, from = a.pos()) {
  const ta = a.track, tb = b.track, end = endOf(a), dj = opts.max < 0;
  const limit = dj ? (ta.out != null ? Infinity : djExit(a, from)) : opts.max ? (a.playedFrom || 0) + opts.max : Infinity;
  const gridA = ta.bpm && ta.steady, gridB = tb.bpm && tb.steady;
  if (a.yt || b.yt) {
    const len = a.yt && b.yt ? 3 : YT_FADE * a.rate; // dva YouTube videa se nikoli ne predvajata hkrati
    let at = now ? from + 0.15 : Math.max(from, Math.min(limit, end - len - (b.yt && !a.yt ? 1.5 : 0)));
    if (ta.bpm && (a.yt || gridA)) { const w = 240 / ta.bpm, s = now ? barStart(ta, at) : ta.beat0 + Math.floor((at - ta.beat0) / w + 0.03) * w; if (s >= from) at = s; }
    const pin = tb.in ?? (b.yt ? 0 : gridB ? tb.beat0 + (dj ? entryBar(tb, 4) * 240 / tb.bpm : 0) : tb.start);
    return { mode: a.yt && b.yt ? 'cut' : 'fade', at, len: Math.max(1, Math.min(len, end - at)), rate: 1, pin };
  }
  let rate = 0;
  if (gridA && gridB) {
    const r = a.bpm / tb.bpm; rate = [r, r * 2, r / 2].sort((x, y) => Math.abs(x - 1) - Math.abs(y - 1))[0];
    if (Math.abs(rate - 1) > opts.pitch / 100) rate = 0;
  }
  const beat = ta.bpm ? 60 / ta.bpm : 0.5, bar = beat * 4, rel = rate ? tb.bpm * rate / a.bpm : 1; // rel: 1, 2 ali 0,5
  let n = rate ? +opts.beats : 4;
  const lenB = (tb.out ?? tb.end) - (tb.in ?? tb.start); // B mora imeti dovolj svoje dolžine
  while (n > 4 && (n * 60 / (a.bpm || 120)) * (rate || 1) > lenB * 0.4) n /= 2;
  const drop = dj && gridB && tb.in == null ? structure(tb)?.drop || 0 : 0;
  while (rate && n > 8 && drop >= 2 && drop < n / 4 * rel) n /= 2; // prehod se konča na dropu
  let at;
  if (now) at = gridA ? barStart(ta, from + 0.12) : from + 0.15;
  else {
    at = Math.min(limit, end - n * beat);
    if (gridA) at = ta.beat0 + Math.floor((at - ta.beat0) / bar + 0.03) * bar;
    if (at < from + 0.05) at = gridA ? barStart(ta, from + 0.12) : from + 0.15;
  }
  while (n > 4 && at + n * beat > end + beat) n /= 2;
  const len = Math.max(0.3, Math.min(n * beat, a.dur - at));
  let pin = gridB ? tb.beat0 : tb.start;
  if (tb.in != null) pin = gridB ? barStart(tb, tb.in) : tb.in;
  else if (dj && gridB) pin = tb.beat0 + entryBar(tb, rate ? n / 4 * rel : 8) * 240 / tb.bpm;
  // slog: menja se od pesmi do pesmi; "drop" samo, kadar B res pride na drop
  let style = 'blend';
  if (dj && rate) { const st = drop >= n / 4 * rel && n >= 8 ? ['blend', 'drop', 'filter'] : ['blend', 'filter']; style = st[mixCount % st.length]; }
  const mode = rate ? 'sync' : gridA && at + bar <= a.dur ? 'echo' : 'fade';
  return { mode, style, at, len: mode === 'echo' ? bar : len, n, rate: rate || 1, pin };
}
let mixCount = 0;
let preparing = false, restart = false;
let pickedFor = null;
function pickNext() { // program sam izbere naslednjo: najbližji tempo
  if (!opts.smart || pickedFor === currentId) return;
  const i = queue.findIndex(t => t.id === currentId), cur = queue[i]; if (!cur) return;
  const cost = t => { if (!cur.bpm || !t.bpm) return 0.12; const r = Math.log2(t.bpm / cur.bpm); return Math.min(Math.abs(r), Math.abs(r - 1) + 0.02, Math.abs(r + 1) + 0.02) - (r > 0 && r < 0.06 ? 0.005 : 0); };
  const c = queue.slice(i + 1).filter(usable); if (!c.length) return;
  pickedFor = currentId; const best = c.reduce((x, y) => cost(y) < cost(x) - 1e-9 ? y : x);
  queue = queue.filter(t => t !== best); queue.splice(i + 1, 0, best); saveQueue(); renderQueue();
}
async function prepareNext() {
  if (!auto || tr || preparing) return; pickNext();
  const n = nextTrack(), b = decks[1 - live], a = decks[live];
  if (!n || b.playing || b.track === n || a.track === n) return;
  preparing = true; await b.load(n); preparing = false; renderQueue(); prepareNext();
}
async function startAuto() {
  await resume(); auto = true; autoUi();
  if (decks[live].playing) { currentId = decks[live].track.id; mixer.x = live; }
  else if (decks[1 - live].playing) { live = 1 - live; currentId = decks[live].track.id; mixer.x = live; }
  else {
    const d = decks[live], cur = queue.find(t => t.id === currentId && usable(t));
    const t = !restart && d.track && usable(d.track) && queue.includes(d.track) ? d.track : cur || nextTrack() || queue.find(usable);
    if (!t) { auto = false; autoUi(); return status(queue.length ? 'Pesmi se še analizirajo. Poskusi čez nekaj sekund.' : 'Seznam je prazen. Najprej dodaj pesmi.'); }
    if (decks[1 - live].track === t) { live = 1 - live; await decks[live].loadP; }
    const dk = decks[live];
    if (dk.track !== t && !await dk.load(t)) { if (auto) { currentId = t.id; startAuto(); } return; }
    if (restart) dk.p0 = dk.cue;
    currentId = t.id; mixer.x = live; dk.env = 1; dk.play(0, restart ? dk.cue : undefined); restart = false;
  }
  renderQueue(); prepareNext();
}
function autoUi() { const b = $('#auto'); b.setAttribute('aria-pressed', auto); b.textContent = auto ? 'Samodejni mix teče' : 'Začni mix'; if (!auto) status(tr ? 'Prehod se bo še dokončal, naprej ne miksam.' : 'Samodejni mix je izklopljen.'); }

function onPlay(d) { if (!decks[1 - d.i].playing && !tr) { live = d.i; if (d.track && queue.includes(d.track)) currentId = d.track.id; } if (!tr || d.i !== live) d.playedFrom = d.pos(); renderQueue(); }
function onEnded(d) {
  if (tr) { if (d.i === tr.a) tr.aDone = true; return; }
  if (d.i !== live || !auto) return;
  const b = decks[1 - live];
  const n = nextTrack(); done.add(currentId);
  if (!n) finish(); else if (b.ready && b.track === n) beginMix(planMix(d, b, true), true); else advanceAfterFail();
}
function finish() { auto = false; restart = true; pickedFor = null; autoUi(); done.clear(); currentId = null; renderQueue(); status('Seznam je odigran.'); }
function onFail(d) {
  if (tr && tr.b === d.i) { const a = decks[tr.a]; a.env = 1; a.clearFx(); mixer.x = tr.a; const gone = tr.cutDone; tr = null; if (gone || !a.playing) advanceAfterFail(); }
  else if (auto && d.i === live) advanceAfterFail();
  prepareNext();
}
async function advanceAfterFail() { // trenutna pesem je odpovedala ali se je že iztekla
  if (!auto) return; const n = nextTrack(); if (!n) return finish();
  currentId = n.id; const d = decks[live]; if (decks[1 - live].track === n) { live = 1 - live; if (!await decks[live].loadP) return advanceAfterFail(); } else if (!await d.load(n)) return advanceAfterFail();
  mixer.x = live; decks[live].env = 1; decks[live].play(); renderQueue(); prepareNext();
}
function beginMix(p, dead) {
  const a = decks[live], b = decks[1 - live], now = ctx.currentTime;
  mixCount++;
  tr = { a: live, b: 1 - live, mode: p.mode, style: p.style, n: p.n, t0: 0, dur: p.len / a.rate, x0: live, x1: 1 - live, aDone: dead, wait: 0 };
  if (b.yt) {
    if (p.mode === 'cut') { tr.t0 = now; if (dead) tr.dur = 0.01; }
    else { b.env = 1; b.play(0, p.pin); tr.wait = now; }
  } else {
    b.setRate(p.rate); b.env = 1;
    let when = a.yt || dead ? now + 0.03 : Math.max(now + 0.02, a.t0 + (p.at - a.p0) / a.rate); const t0 = when;
    if (p.mode === 'echo') { if (dead) tr.mode = 'fade'; else when += tr.dur; } // B pride na naslednji takt
    if (p.mode === 'sync') { b.swap.gain.value = -28; tr.ratio = b.track.bpm * p.rate / a.bpm; }
    b.play(when, p.pin); b.playedFrom = p.pin; tr.t0 = t0; b.apply();
  }
  status(p.mode === 'sync' ? `${{ blend: 'Zlivanje', filter: 'Filter', drop: 'Na drop' }[p.style]} v ${b.track.title}: ${p.n} beatov, ${nf(a.bpm)} BPM` : p.mode === 'echo' ? `Odmev, nato ${b.track.title}` : `Prehod v ${b.track.title}`);
}
function endMix() {
  const a = decks[tr.a], b = decks[tr.b], old = a.track;
  mixer.x = tr.x1; b.env = 1; b.swap.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
  live = tr.b; if (old) done.add(old.id); if (queue.includes(b.track)) currentId = b.track.id; tr = null;
  a.stop(); a.env = 1; a.echo(false); setTimeout(() => { if (!tr || tr.a !== a.i) a.clearFx(); }, 100);
  b.glide = b.rate !== 1; // počasi nazaj v izvirni tempo
  if (auto) status('Predvajam ' + b.track.title); renderQueue(); prepareNext();
}
function tick() {
  const now = ctx.currentTime, a = decks[live], b = decks[1 - live];
  if (tr) {
    const A = decks[tr.a], B = decks[tr.b];
    if (tr.wait) { // čakamo, da YouTube res začne predvajati
      if (B.ytStarted) { tr.t0 = now; tr.wait = 0; if (tr.aDone) tr.dur = 0.5; }
      else if (now - tr.wait > 12) B.ytError('(ni začel predvajati)');
    } else if (tr.mode === 'cut') {
      if (!tr.cutDone) {
        A.env = 1 - clamp((now - tr.t0) / tr.dur, 0, 1);
        if (now >= tr.t0 + tr.dur || tr.aDone) { tr.cutDone = true; A.stop(); mixer.x = tr.x1; B.env = 1; B.play(0, B.cue); tr.c0 = now; }
      } else if (B.ytStarted) endMix();
      else if (now - tr.c0 > 12) B.ytError('(ni začel predvajati)');
    } else {
      const k = clamp((now - tr.t0) / tr.dur, 0, 1);
      let c = k;
      if (tr.mode === 'echo') { // zadnji takt: en beat z odmevom, nato A utihne in B udari na "1"
        c = 0; if (now >= tr.t0 && !tr.e1) { tr.e1 = true; A.echo(true); }
        if (k >= 0.25) { A.env = 0; if (!tr.e2) { tr.e2 = true; A.echo(false); } }
      } else if (tr.style === 'drop') { // A ostane skoraj do konca, zadnje 4 beate brez basov, B prevzame na dropu
        const last = 1 - 1 / tr.n; c = k < last ? 0.5 * Math.min(1, k * 2) : 0.5 + 0.5 * (k - last) / (1 - last);
        if (k >= last && !tr.e1) { tr.e1 = true; A.echo(true); }
      } else if (tr.style === 'filter' && k > 0) A.fx.frequency.setTargetAtTime(20 * Math.pow(150, k), now, 0.03);
      mixer.x = tr.x0 + (tr.x1 - tr.x0) * c;
      if (tr.mode === 'sync') {
        const want = tr.ratio * A.bpm / B.track.bpm; if (A.playing && Math.abs(want - B.rate) > 1e-5) B.setRate(want);
        const dropS = tr.style === 'drop', kA = dropS ? 1 - 4 / tr.n : 0.5, kB = dropS ? 1 - 0.03 / tr.dur : 0.5, tc = dropS ? 0.012 : 0.06;
        if (k >= kA && !tr.sa) { tr.sa = true; A.swap.gain.setTargetAtTime(-28, now, tc); }
        if (k >= kB && !tr.sb) { tr.sb = true; B.swap.gain.setTargetAtTime(0, now, tc); }
      }
      if (k >= 1) endMix();
    }
  } else if (auto && a.playing) {
    if (b.ready && b.track.id === nextTrack()?.id) {
      const pos = a.pos(), pl = planMix(a, b, false, pos); a.plan = pl;
      if ((pl.at - pos) / a.rate < 0.12) beginMix(pl);
    }
  }
  const L = decks[live];
  if (L.glide && !tr && L.playing) { const d = 1 - L.rate; if (Math.abs(d) < 2e-4) { L.setRate(1); L.glide = false; } else L.setRate(L.rate + Math.sign(d) * Math.min(Math.abs(d), 0.0001)); }
  decks.forEach(d => d.apply());
}
/* Ura teče v delavcu, da mix dela tudi, ko je zavihek v ozadju. */
const clock = new Worker(URL.createObjectURL(new Blob(['setInterval(()=>postMessage(0),25)'], { type: 'text/javascript' })));
clock.onmessage = tick;

function mixNow() {
  if (tr) return status('Prehod že poteka.');
  const a = decks[live], b = decks[1 - live];
  if (!a.playing) return status('Nič se ne predvaja.');
  if (auto && !nextTrack()) return status('Na seznamu ni naslednje pesmi.');
  if (!b.ready || b.playing) return status(b.loading ? 'Naslednja pesem se še nalaga.' : `Na deck ${NAMES[1 - live]} najprej naloži pesem.`);
  beginMix(planMix(a, b, true));
}
function syncDeck(d) {
  const o = decks[1 - d.i];
  if (d.yt || o.yt) return status('Sync dela samo med dvema datotekama.');
  if (!d.track?.steady || !o.track?.steady) return status('Za sync potrebujeta obe pesmi enakomeren tempo.');
  const r = o.bpm / d.track.bpm, rate = [r, r * 2, r / 2].sort((x, y) => Math.abs(x - 1) - Math.abs(y - 1))[0];
  d.glide = false; d.setRate(rate);
  if (d.playing && o.playing) {
    const t = ctx.currentTime + 0.03; let df = (o.beat(o.pos(t)) - d.beat(d.pos(t))) % 1; if (df > 0.5) df--; if (df < -0.5) df++;
    d.play(t, d.pos(t) + df * 60 / d.track.bpm);
  }
  deckUi(d);
}

/* ---------- vmesnik deckov ---------- */
document.querySelectorAll('.deck').forEach((r, i) => {
  const d = decks[i], n = NAMES[i];
  const sl = (k, lab, min, max, step, v) => `<label class="lo">${lab}<input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${v}" aria-label="${lab} ${n}"><output data-o="${k}"></output></label>`;
  r.innerHTML = `<div class="head"><span class="badge">${n}</span><span class="title"></span><span class="time"></span></div>
  <div class="screen"><div class="yt"></div><div class="info"><span class="bpm">–</span><span class="bl">BPM</span><span class="dots"><i></i><i></i><i></i><i></i></span></div></div>
  <div class="side">${sl('rate', 'Tempo', -12, 12, 0.05, 0)}${sl('high', 'Visoki', -26, 6, 0.5, 0)}${sl('mid', 'Srednji', -26, 6, 0.5, 0)}${sl('low', 'Nizki', -26, 6, 0.5, 0)}${sl('filter', 'Filter', -1, 1, 0.01, 0)}
  <div class="grid"><button data-b="sync" class="lo">Sync</button><button data-b="half" title="Prepolovi BPM">½ BPM</button><button data-b="dbl" title="Podvoji BPM">2× BPM</button><button data-b="one" class="lo" title="Premakni prvo dobo takta za en beat">Prva doba +1</button><button data-b="tap" class="yo" title="Tapkaj v ritmu">Tap BPM</button><button data-b="in" title="Pesem naj se v mixu začne tukaj">Začni tu</button><button data-b="out" title="Pesem naj se v mixu konča tukaj">Končaj tu</button><button data-b="clr" title="Pobriši lastni začetek in konec">Pobriši točki</button></div>
  <p class="hint yo">YouTube ne da dostopa do zvoka, zato tu ni EQ in tempa.</p></div>
  <canvas class="ov"></canvas>
  <div class="trans"><button class="play">Predvajaj</button><button data-b="cue">Na začetek</button><button data-b="back" title="Beat nazaj">−1 beat</button><button data-b="fwd" title="Beat naprej">+1 beat</button><button data-b="nl" class="lo" title="Malo zadrži">Zadrži</button><button data-b="nr" class="lo" title="Malo potisni">Potisni</button></div>`;
  d.root = r;
  r.querySelector('.play').onclick = () => { if (!d.track) return status(`Deck ${n} je prazen.`); if (d.playing) d.stop(); else { if (!decks[1 - i].playing) { mixer.x = i; d.env = 1; } d.play(); } };
  r.querySelector('.side').oninput = e => {
    const k = e.target.dataset.k, v = +e.target.value;
    if (k === 'rate') { d.glide = false; d.setRate(1 + v / 100); }
    else if (k === 'filter') { d.hp.frequency.setTargetAtTime(v > 0.02 ? 20 * Math.pow(250, v) : 10, ctx.currentTime, 0.02); d.lpf.frequency.setTargetAtTime(v < -0.02 ? 20000 * Math.pow(0.008, -v) : 22000, ctx.currentTime, 0.02); }
    else if (k) d[k + 'Eq'].gain.setTargetAtTime(v, ctx.currentTime, 0.02);
    outs(d);
  };
  r.querySelector('.side').ondblclick = e => { if (e.target.dataset.k) { e.target.value = 0; e.target.dispatchEvent(new Event('input', { bubbles: true })); } };
  r.onclick = e => {
    const b = e.target.dataset?.b, t = d.track; if (!b) return; if (!t) return status(`Deck ${n} je prazen.`);
    const bt = t.bpm ? 60 / t.bpm : 0.5, store = () => { saveTrack(t); renderQueue(); deckUi(d); };
    ({
      sync: () => syncDeck(d), cue: () => d.seek(d.cue), back: () => d.seek(d.pos() - bt), fwd: () => d.seek(d.pos() + bt),
      nl: () => d.seek(d.pos() - 0.01), nr: () => d.seek(d.pos() + 0.01),
      half: () => { if (t.bpm > 50) { t.bpm /= 2; store(); } }, dbl: () => { if (t.bpm && t.bpm < 120) { t.bpm *= 2; store(); } },
      one: () => { t.beat0 += bt; if (t.beat0 >= (t.start || 0) + 4 * bt - 0.01) t.beat0 -= 4 * bt; store(); },
      in: () => { t.in = d.cue = d.pos(); if (t.out <= t.in) delete t.out; store(); status('Začetek nastavljen na ' + fmt(t.in)); },
      out: () => { if (d.pos() < (t.in || 0) + 5) return status('Konec mora biti vsaj 5 s za začetkom.'); t.out = d.pos(); store(); status('Konec nastavljen na ' + fmt(t.out)); },
      clr: () => { delete t.in; delete t.out; d.cue = d.yt ? 0 : t.start || 0; store(); status('Točki pobrisani.'); },
      tap: () => {
        const now = performance.now(); if (now - (d.taps.at(-1) || 0) > 2000) d.taps = []; d.taps.push(now);
        const c = d.taps.length; if (c < 4) return status(`Tapkaj naprej (${c}/4)`);
        t.bpm = Math.round(600000 * (c - 1) / (now - d.taps[0])) / 10; t.beat0 = d.pos(); store(); status(`Tap: ${nf(t.bpm)} BPM`);
      }
    })[b]?.();
  };
  const ov = r.querySelector('.ov');
  ov.onclick = e => { if (d.track) d.seek(e.offsetX / ov.clientWidth * d.dur); };
});
function outs(d) {
  const o = (k, t) => { d.root.querySelector(`[data-o=${k}]`).textContent = t; }, v = k => +d.root.querySelector(`[data-k=${k}]`).value;
  for (const k of ['high', 'mid', 'low']) o(k, v(k) ? nf(v(k)) + ' dB' : '0');
  const f = v('filter'); o('filter', Math.abs(f) < 0.03 ? 'izkl.' : f > 0 ? 'HP' : 'LP');
}
function deckUi(d) {
  if (!d.root) return; const t = d.track, q = s => d.root.querySelector(s);
  d.root.classList.toggle('isyt', d.yt); q('.yt').style.display = d.yt ? '' : 'none'; q('.info').style.display = d.yt ? 'none' : '';
  q('.title').textContent = t ? (d.loading ? 'Nalagam: ' : '') + t.title : 'Prazen deck'; q('.title').title = t?.title || '';
  q('.play').textContent = d.playing ? 'Pavza' : 'Predvajaj'; q('.play').disabled = !d.ready; d.ovKey = '';
}

/* ---------- risanje ---------- */
function fit(c) { const r = Math.min(2, devicePixelRatio || 1), w = Math.round(c.clientWidth * r), h = Math.round(c.clientHeight * r); if (c.width !== w || c.height !== h) { c.width = w; c.height = h; } return [c.getContext('2d'), w, h, r]; }
function drawLane(c, d) {
  const [g, w, h, r] = fit(c), t = d.track, mid = w / 2; g.clearRect(0, 0, w, h);
  if (t) {
    const p = d.pos(), pps = 110 * r / d.rate; // enaka širina beata, ko sta tempa enaka
    if (t.peaks && d.buf) {
      const bw = 2 * r;
      for (const [arr, col, s] of [[t.peaks, COL[d.i] + '88', 0.46], [t.low, COL[d.i], 0.42]]) {
        g.fillStyle = col;
        const i0 = Math.floor((p - mid / pps) * pps / bw);
        for (let i = i0; i * bw / pps < p + mid / pps; i++) {
          const a = Math.floor(i * bw / pps * 100), b = Math.max(a + 1, Math.floor((i + 1) * bw / pps * 100)); if (a < 0 || a >= arr.length) continue;
          let v = 0; for (let j = a; j < b; j++) if (arr[j] > v) v = arr[j];
          const y = v / 255 * h * s; g.fillRect(mid + (i * bw / pps - p) * pps, h / 2 - y, bw * 0.8, y * 2);
        }
      }
    }
    if (t.bpm && (t.steady || d.yt)) {
      const sec = 60 / t.bpm;
      for (let k = Math.ceil((p - mid / pps - t.beat0) / sec); ; k++) {
        const x = mid + (t.beat0 + k * sec - p) * pps; if (x > w) break; if (t.beat0 + k * sec < 0) continue;
        const one = ((k % 4) + 4) % 4 === 0; g.fillStyle = one ? '#ffffffcc' : '#ffffff40'; g.fillRect(Math.round(x), 0, one ? r * 1.5 : r, h);
      }
    }
    if (d.yt) { g.fillStyle = '#9aa6b3'; g.font = 12 * r + 'px system-ui'; g.fillText('YouTube: valovna oblika ni na voljo', 14 * r, h / 2 + 4 * r); }
  }
  g.fillStyle = '#fff'; g.fillRect(mid - r, 0, 2 * r, h);
}
function drawOv(c, d) {
  const [g, w, h, r] = fit(c), t = d.track, D = d.dur || t?.duration, x = D ? d.pos() / D * w : 0; g.clearRect(0, 0, w, h);
  if (!t || !D) return;
  if (t.peaks) { const st = 2 * r; for (let i = 0; i < w; i += st) { const a = Math.floor(i / w * t.peaks.length), b = Math.floor((i + st) / w * t.peaks.length); let v = 0; for (let j = a; j < b; j += 4) if (t.peaks[j] > v) v = t.peaks[j]; g.fillStyle = i < x ? COL[d.i] : COL[d.i] + '66'; g.fillRect(i, h - v / 255 * h, st * 0.7, v / 255 * h); } }
  else { g.fillStyle = '#28313c'; g.fillRect(0, h * 0.4, w, h * 0.2); g.fillStyle = COL[d.i]; g.fillRect(0, h * 0.4, x, h * 0.2); }
  const mark = p => { g.fillStyle = '#fff'; g.fillRect(p / D * w - r, 0, 2 * r, h); };
  if (t.in != null) mark(t.in); if (t.out != null) mark(t.out);
  if (auto && !tr && d.i === live && d.plan) { g.fillStyle = '#7bd88f'; g.fillRect(d.plan.at / D * w, 0, Math.max(2 * r, d.plan.len / D * w), 4 * r); }
  g.fillStyle = '#fff'; g.fillRect(x - r / 2, 0, r, h);
}
const mb = new Float32Array(1024), lanes = [$('#laneA'), $('#laneB')], xf = $('#xf'); let xfHeld = false, fr = 0;
function draw() {
  requestAnimationFrame(draw); fr++;
  decks.forEach((d, i) => {
    drawLane(lanes[i], d); if (fr % 6 === 0) drawOv(d.root.querySelector('.ov'), d);
    const t = d.track, p = d.pos(), q = s => d.root.querySelector(s), b = Math.floor(d.beat(p));
    const tm = t ? `${fmt(p)} / −${fmt(d.dur - p)}` + (d.yt && t.bpm ? ` · ${nf(t.bpm)} BPM` : '') : ''; if (q('.time').textContent !== tm) q('.time').textContent = tm;
    const bs = t?.bpm ? nf(d.bpm) : '–'; if (q('.bpm').textContent !== bs) q('.bpm').textContent = bs;
    q('.dots').childNodes.forEach((e, k) => e.classList.toggle('on', d.playing && t?.steady && ((b % 4) + 4) % 4 === k));
    const ri = q('[data-k=rate]'); if (document.activeElement !== ri || d.glide || tr) ri.value = (d.rate - 1) * 100;
    const rt = (d.rate >= 1 ? '+' : '−') + nf(Math.abs(d.rate - 1) * 100) + '%', ro = q('[data-o=rate]'); if (ro.textContent !== rt) ro.textContent = rt;
  });
  if (!xfHeld) xf.value = mixer.x;
  if (fr % 12 === 0) {
    const L = decks[live], N = decks[1 - live], s = tr ? 'Prehod poteka' : auto && L.playing ? (N.ready && L.plan && N.track === nextTrack() ? `Naslednji prehod čez ${fmt((L.plan.at - L.pos()) / L.rate)}` : nextTrack() ? 'Pripravljam naslednjo' : 'Zadnja pesem') : '';
    if ($('#nextIn').textContent !== s) $('#nextIn').textContent = s;
  }
  const m = $('#meter'), g = m.getContext('2d'); g.clearRect(0, 0, 40, 110);
  decks.forEach((d, i) => { d.an.getFloatTimeDomainData(mb); let pk = 0; for (const v of mb) pk = Math.max(pk, Math.abs(v)); d.pk = Math.max(pk, (d.pk || 0) * 0.93); const h = clamp(1 + Math.log10(d.pk + 1e-4) / 2, 0, 1) * 110; g.fillStyle = '#28313c'; g.fillRect(6 + i * 16, 0, 12, 110); g.fillStyle = COL[i]; g.fillRect(6 + i * 16, 110 - h, 12, h); });
}

/* ---------- YouTube iskanje ---------- */
function parseYt(s) {
  try {
    const u = new URL(/^https?:/.test(s) ? s : 'https://' + s); if (!/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(u.hostname)) return null;
    const v = u.searchParams.get('v') || (u.hostname.endsWith('youtu.be') ? u.pathname.slice(1, 12) : (/^\/(?:shorts|embed|live)\/([\w-]{11})/.exec(u.pathname) || [])[1]);
    const l = u.searchParams.get('list'); if (v && /^[\w-]{11}$/.test(v)) return { id: v, l }; return l ? { list: l } : null;
  } catch { return null; }
}
async function api(params) {
  const go = () => fetch('/api/youtube?' + new URLSearchParams(params), { headers: ls.get('pin', '') ? { 'x-pin': encodeURIComponent(ls.get('pin', '')) } : {} });
  let r = await go();
  if (r.status === 401) { const p = prompt('Vpiši PIN za iskanje:'); if (p) { ls.set('pin', p); r = await go(); } }
  const j = await r.json().catch(() => ({ error: 'offline' })); if (!r.ok) throw Error(j.error); if (j.partial) j.items.partial = true; return j.items;
}
async function importList(list) {
  const msg = $('#ytMsg'); msg.textContent = 'Uvažam playlisto …'; $('#results').replaceChildren();
  if (/^(RD|UL|LL|WL)/.test(list)) { msg.textContent = 'To je osebni seznam ali samodejni YouTube miks, ki ga YouTube ne deli z aplikacijami. Pesmi shrani v navadno playlisto in prilepi njeno povezavo.'; return; }
  try {
    const items = await api({ list }), have = new Set(queue.map(t => t.ytId)), add = items.filter(v => !have.has(v.id) && have.add(v.id));
    add.forEach(addYt); $('#ytQ').value = '';
    msg.textContent = !items.length ? 'V playlisti ni videov, ki bi jih bilo mogoče predvajati.' : `Uvoženih pesmi: ${add.length}` + (items.length - add.length ? `, že na seznamu: ${items.length - add.length}` : '') + (items.partial ? '. Brez API ključa YouTube vrne največ 15 pesmi.' : '.');
  } catch (x) { msg.textContent = ERR[x.message] || ERR.offline; }
}
const ERR = { list: 'Playliste ni mogoče odpreti. Nastavljena mora biti na Javno ali Nenavedeno.', offline: 'Uvoz ni uspel. Aplikacija mora teči na strežniku (Vercel ali npm run local).', no_key: 'Iskanje še ni vklopljeno: v Vercel dodaj YOUTUBE_API_KEY. Lepljenje povezav dela tudi brez ključa.', quota: 'Dnevna omejitev iskanj je porabljena. Povezave lahko še vedno prilepiš.', pin: 'Napačen PIN.', youtube: 'YouTube ni sprejel zahteve. Preveri API ključ.' };
$('#ytForm').onsubmit = async e => {
  e.preventDefault(); const q = $('#ytQ').value.trim(), msg = $('#ytMsg'), ul = $('#results'); if (!q) return;
  if (/(spotify\.com|music\.apple\.com|deezer\.com|tidal\.com)/i.test(q)) { msg.textContent = 'Ta storitev ne dovoli miksanja v drugih aplikacijah. Uporabi YouTube playlisto ali svoje datoteke.'; return; }
  const link = parseYt(q); if (link?.list) return importList(link.list);
  msg.textContent = 'Iščem …'; ul.replaceChildren();
  try {
    let items;
    try { items = await api(link ? { id: link.id } : { q }); } catch (x) { if (link?.id && x.message !== 'pin') items = [{ id: link.id, title: 'YouTube ' + link.id, thumb: `https://i.ytimg.com/vi/${link.id}/mqdefault.jpg` }]; else throw x; }
    msg.textContent = items.length ? '' : 'Ni zadetkov, ki bi jih bilo mogoče predvajati.';
    if (link?.id && items.length) { addYt(items[0]); $('#ytQ').value = ''; msg.textContent = 'Dodano: ' + items[0].title + ' '; if (link.l) { const b = el('button', '', 'Uvozi celo playlisto'); b.type = 'button'; b.onclick = () => importList(link.l); msg.append(b); } return; }
    for (const v of items) {
      const li = el('li'), im = el('img'), x = el('div', 't'), b = el('button', '', 'Dodaj'); im.src = v.thumb; im.alt = ''; im.loading = 'lazy';
      x.append(el('div', '', v.title), el('small', '', v.channel + (v.duration ? ' · ' + fmt(v.duration) : ''))); b.setAttribute('aria-label', 'Dodaj: ' + v.title);
      b.onclick = () => { addYt(v); b.textContent = 'Dodano'; setTimeout(() => { b.textContent = 'Dodaj'; }, 1200); }; li.append(im, x, b); ul.append(li);
    }
  } catch (x) { msg.textContent = ERR[x.message] || 'Iskanje ni uspelo. Aplikacija mora teči na strežniku (Vercel ali npm run local).'; }
};

$('#ytQ').addEventListener('paste', () => setTimeout(() => { if (parseYt($('#ytQ').value.trim())?.list) $('#ytForm').requestSubmit(); }));

/* ---------- demo ritmi (ustvarjeni v brskalniku) ---------- */
function demoWav(bpm, notes, seed) {
  const sr = 44100, sec = 60 / bpm, beats = 128, L = Math.round((beats * sec + 0.4) * sr), x = new Float32Array(L); let s = seed;
  const rnd = () => (s = s * 16807 % 2147483647) / 1073741823.5 - 1, add = (t, d, f) => { const o = Math.round(t * sr), n = Math.round(d * sr); for (let i = 0; i < n && o + i < L; i++) x[o + i] += f(i / sr); };
  for (let b = 0; b < beats; b++) {
    const t = 0.2 + b * sec, bar = b >> 2, brk = bar >= 16 && bar < 20, root = notes[bar % notes.length];
    if (!brk) add(t, 0.3, u => 0.75 * Math.sin(2 * Math.PI * (48 * u + 7 * (1 - Math.exp(-u * 32)) / 3)) * Math.exp(-u * 11));
    if (bar >= 4 && b % 2) add(t, 0.14, u => 0.22 * rnd() * Math.exp(-u * 26));
    add(t + sec / 2, 0.05, u => 0.12 * rnd() * Math.exp(-u * 70));
    if (bar >= 4 && bar < 28) for (const h of [0.5, 0.75]) add(t + sec * h, sec * 0.24, u => 0.24 * Math.tanh(2 * Math.sin(2 * Math.PI * root * u)) * Math.exp(-u * 5));
    if (bar >= 8 && bar < 26 && [0, 3].includes(b % 4)) for (const m of [4, 4.76, 6]) add(t + (b % 4 ? sec / 2 : 0), 0.35, u => 0.07 * (Math.sin(2 * Math.PI * root * m * u) + 0.4 * Math.sin(4 * Math.PI * root * m * u)) * Math.exp(-u * 7));
  }
  const v = new DataView(new ArrayBuffer(44 + L * 2)), w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + L * 2, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, L * 2, true);
  for (let i = 0; i < L; i++) v.setInt16(44 + i * 2, clamp(x[i], -1, 1) * 32000, true);
  return v.buffer;
}
$('#demo').onclick = () => addFiles([['Demo 1', 122, [55, 55, 65.4, 49]], ['Demo 2', 126, [49, 58.3, 43.7, 49]], ['Demo 3', 128, [61.7, 46.2, 55, 51.9]]].map(([n, b, r], i) => new File([demoWav(b, r, 77 + i)], n + '.wav', { type: 'audio/wav' })));

/* ---------- ostalo ---------- */
$('#auto').onclick = () => { if (auto) { auto = false; autoUi(); } else startAuto(); };
$('#mixNow').onclick = mixNow;
xf.oninput = () => { if (tr) { xf.value = mixer.x; return; } mixer.x = +xf.value; }; xf.onpointerdown = () => { xfHeld = !tr; }; window.addEventListener('pointerup', () => { xfHeld = false; });
[0, 1].forEach(i => { $('#vol' + i).oninput = e => { decks[i].vol = +e.target.value; }; });
$('#addFiles').onclick = () => $('#file').click(); $('#addDir').onclick = () => $('#dir').click();
$('#dir').onchange = e => { addFiles([...e.target.files].sort((a, b) => a.name.localeCompare(b.name, 'sl', { numeric: true }))); e.target.value = ''; };
$('#file').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
$('#sortBpm').onclick = () => reorderUpcoming(l => [...l].sort((a, b) => (a.bpm || 999) - (b.bpm || 999)));
$('#shuffle').onclick = () => reorderUpcoming(l => { for (let i = l.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [l[i], l[j]] = [l[j], l[i]]; } return l; });
for (const [id, k] of [['#optBeats', 'beats'], ['#optMax', 'max'], ['#optPitch', 'pitch']]) { $(id).value = opts[k]; $(id).onchange = e => { opts[k] = +e.target.value; ls.set('opts', opts); }; }
$('#optSmart').checked = opts.smart; $('#optSmart').onchange = e => { opts.smart = e.target.checked; pickedFor = null; ls.set('opts', opts); prepareNext(); };
$('#optLoop').checked = opts.loop; $('#optLoop').onchange = e => { opts.loop = e.target.checked; ls.set('opts', opts); prepareNext(); };
const isFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragover', e => { if (isFiles(e)) { e.preventDefault(); document.body.classList.add('drag'); } });
window.addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drag'); });
window.addEventListener('drop', e => { document.body.classList.remove('drag'); if (isFiles(e)) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
window.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || /INPUT|SELECT|BUTTON|TEXTAREA/.test(e.target.tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); decks[live].root.querySelector('.play').click(); } else if (e.key.toLowerCase() === 'n') mixNow();
});
window.addEventListener('beforeunload', e => { if (decks.some(d => d.playing)) e.preventDefault(); });
(async () => {
  decks.forEach(d => { deckUi(d); outs(d); }); renderQueue(); draw();
  const all = await dbDo('tracks', 'readonly', s => s.getAll()) || [], m = new Map(all.map(t => [t.id, t]));
  queue = [...ls.get('queue', []).map(id => m.get(id)).filter(Boolean), ...queue]; renderQueue();
  try { navigator.storage?.persist?.(); } catch {}
})();
window.__dj = { decks, mixer, get tr() { return tr; }, get queue() { return queue; }, get auto() { return auto; }, planMix, structure, opts };
