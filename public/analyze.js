/* Analiza pesmi: BPM, mreža beatov, prva doba, glasnost, valovna oblika.
   Funkcija je samostojna, ker se zažene v delavcu (Web Worker). */
function analyzeTrack(mono, sr) {
  // --- valovna oblika (100 točk/s): celota in basi
  const PPS = 100, step = sr / PPS, n = Math.floor(mono.length / step);
  const full = new Uint8Array(n), low = new Uint8Array(n), rms = new Float32Array(n);
  let lp = 0, lp2 = 0; const a = 1 - Math.exp(-2 * Math.PI * 160 / sr);
  for (let i = 0; i < n; i++) {
    let pk = 0, pl = 0, s = 0; const b = Math.floor(i * step), e = Math.floor((i + 1) * step);
    for (let j = b; j < e; j++) {
      const v = mono[j]; lp += a * (v - lp); lp2 += a * (lp - lp2);
      const av = Math.abs(v), al = Math.abs(lp2);
      if (av > pk) pk = av; if (al > pl) pl = al; s += v * v;
    }
    full[i] = Math.min(255, pk * 255); low[i] = Math.min(255, pl * 255); rms[i] = Math.sqrt(s / (e - b));
  }
  const sorted = Float32Array.from(rms).sort();
  const loud = sorted[Math.floor(n * 0.8)] || 0.0001;
  let i0 = 0, i1 = n - 1;
  while (i0 < n - 1 && rms[i0] < loud * 0.05) i0++;
  while (i1 > i0 && rms[i1] < loud * 0.05) i1--;
  const start = i0 / PPS, end = (i1 + 1) / PPS;
  const gain = Math.max(0.35, Math.min(2.5, 0.2 / loud));
  const out = { peaks: full, low, start, end, gain, bpm: 0, beat0: start, steady: false };

  // --- znižanje vzorčenja na ~11 kHz
  const f = Math.max(1, Math.round(sr / 11025)), r = sr / f, m = Math.floor(mono.length / f);
  if (m < r * 8) return out;
  const x = new Float32Array(m);
  for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < f; j++) s += mono[i * f + j]; x[i] = s / f; }

  // --- spektralni tok (udarci)
  const N = 512, H = 64, F = Math.floor((m - N) / H), er = r / H;
  const win = new Float32Array(N), cos = new Float32Array(N / 2), sin = new Float32Array(N / 2), rev = new Uint16Array(N);
  for (let i = 0; i < N; i++) { win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); let q = 0; for (let b = 0; b < 9; b++) if (i >> b & 1) q |= 1 << (8 - b); rev[i] = q; }
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N); }
  const re = new Float32Array(N), im = new Float32Array(N), prev = new Float32Array(N / 2);
  const flux = new Float32Array(F), lflux = new Float32Array(F), lowBins = Math.max(3, Math.round(150 / (r / N)));
  const k = 60 / loud / N;
  for (let t = 0; t < F; t++) {
    for (let i = 0; i < N; i++) { re[rev[i]] = x[t * H + i] * win[i]; im[i] = 0; }
    for (let L = 2; L <= N; L <<= 1) {
      const h = L >> 1, st = N / L;
      for (let i = 0; i < N; i += L) for (let j = 0, w = 0; j < h; j++, w += st) {
        const p = i + j, q = p + h, tr = re[q] * cos[w] - im[q] * sin[w], ti = re[q] * sin[w] + im[q] * cos[w];
        re[q] = re[p] - tr; im[q] = im[p] - ti; re[p] += tr; im[p] += ti;
      }
    }
    let s = 0, l = 0;
    for (let b = 1; b < N / 2; b++) {
      const v = Math.log1p(k * Math.hypot(re[b], im[b])), d = v - prev[b]; prev[b] = v;
      if (d > 0) { s += d; if (b <= lowBins) l += d; }
    }
    flux[t] = t ? s : 0; lflux[t] = t ? l : 0;
  }
  const mean = arr => { let s = 0; for (const v of arr) s += v; return s / arr.length || 1e-9; };
  const mf = mean(flux), ml = mean(lflux), env = new Float32Array(F), W = Math.round(er * 0.4);
  for (let i = 0; i < F; i++) env[i] = flux[i] / mf + 1.5 * lflux[i] / ml;
  { // odštej drseče povprečje
    const c = new Float64Array(F + 1); for (let i = 0; i < F; i++) c[i + 1] = c[i] + env[i];
    for (let i = 0; i < F; i++) { const p = Math.max(0, i - W), q = Math.min(F, i + W); env[i] = Math.max(0, env[i] - (c[q] - c[p]) / (q - p)); }
    for (let i = 0; i < F; i++) env[i] = Math.min(env[i], 12);
  }
  // --- grobi tempo z avtokorelacijo
  const maxLag = Math.ceil(er * 60 / 68 * 4) + 2, ac = new Float64Array(maxLag + 1);
  for (let l = 1; l <= maxLag; l++) { let s = 0; for (let i = 0; i + l < F; i++) s += env[i] * env[i + l]; ac[l] = s / (F - l); }
  const at = l => { const i = Math.floor(l); return i + 1 > maxLag ? 0 : ac[i] + (ac[i + 1] - ac[i]) * (l - i); };
  let best = 0, bpm = 120;
  for (let b = 70; b <= 180; b += 0.25) {
    const l = er * 60 / b, d = Math.log2(b / 122) / 0.75;
    const s = (at(l) + 0.6 * at(2 * l) + 0.8 * at(4 * l)) * Math.exp(-0.5 * d * d);
    if (s > best) { best = s; bpm = b; }
  }
  // --- natančen tempo: največja usklajenost skozi celo pesem
  const coh = b => {
    let tot = 0;
    for (let h = 1; h <= 2; h++) {
      const w = 2 * Math.PI * h * b / 60 / er, cw = Math.cos(w), sw = Math.sin(w);
      let c = 1, s = 0, R = 0, I = 0;
      for (let i = 0; i < F; i++) { R += env[i] * c; I += env[i] * s; const nc = c * cw - s * sw; s = s * cw + c * sw; c = nc; }
      tot += Math.hypot(R, I);
    }
    return tot;
  };
  const refine = (c, span, st) => { let bv = -1, bb = c; for (let b = c - span; b <= c + span; b += st) { const v = coh(b); if (v > bv) { bv = v; bb = b; } } return bb; };
  { // zamenjave 3:2 in 4:3 (npr. 174 -> 117)
    let bv = 0, bb = bpm;
    for (const m of [1, 1.5, 2 / 3, 4 / 3, 0.75]) {
      const c = bpm * m; if (c < 70 || c > 182) continue;
      const b = refine(c, c * 0.015, 0.06), v = coh(b) * (m === 1 ? 1.25 : 1);
      if (v > bv) { bv = v; bb = b; }
    }
    bpm = bb;
  }
  bpm = refine(bpm, 0.12, 0.02); bpm = refine(bpm, 0.03, 0.003);
  if (Math.abs(bpm - Math.round(bpm)) < 0.02) bpm = Math.round(bpm);

  // --- faza: zloži udarce na eno dobo
  const per = er * 60 / bpm, B = 96;
  const fold = (from, to, src = env, near = -1) => {
    const h = new Float64Array(B);
    for (let i = from; i < to; i++) h[Math.floor((i % per) / per * B) % B] += src[i];
    let bi = 0, bv = -1, tot = 0;
    for (let i = 0; i < B; i++) { const v = h[(i + B - 1) % B] + 2 * h[i] + h[(i + 1) % B]; tot += v; if (v > bv) { bv = v; bi = i; } }
    let nv = 0, off = 0; // moč v bližini podane faze
    if (near >= 0) for (let d = -19; d <= 19; d++) { const i = (Math.floor(near * B) + d + B) % B; const v = h[(i + B - 1) % B] + 2 * h[i] + h[(i + 1) % B]; if (v > nv) { nv = v; off = d / B; } }
    return { ph: (bi + 0.5) / B, q: bv / (tot / B || 1), near: nv / (bv || 1), nearQ: nv / (tot / B || 1), off };
  };
  const all = fold(0, F);
  { // če so basi izrazito močnejši pol dobe stran, je prava doba tam
    const h = (all.ph + 0.5) % 1;
    if (fold(0, F, lflux, h).nearQ > 1.3 * fold(0, F, lflux, all.ph).nearQ && fold(0, F, env, h).near > 0.4) all.ph = h;
  }
  let ok = 0; // v vsakem odseku mora biti udarec blizu iste faze
  for (let i = 0; i < 16; i++) {
    const g = fold(F * i / 16 | 0, F * (i + 1) / 16 | 0, env, all.ph); if (Math.abs(g.off) <= 0.06 && g.nearQ > 1.2) ok++;
  }
  out.steady = all.q > 2 && ok >= 12; // ali mreža drži skozi celo pesem

  // --- prva doba takta: basi + spremembe energije na meji takta
  const sec = 60 / bpm, LAT = (N * 0.62) / r; // zamik okna, umerjen na testnih udarcih
  let first = all.ph * sec + LAT; while (first - sec >= 0) first -= sec;
  const beats = Math.floor((end - first) / sec), sc = [0, 0, 0, 0], nv = [0, 0, 0, 0];
  const e = new Float32Array(beats + 1);
  for (let b = 0; b < beats; b++) {
    const c = Math.round((first + b * sec - LAT) * er); let v = 0;
    for (let i = c - 3; i <= c + 3; i++) if (i >= 0 && i < F) v = Math.max(v, lflux[i]);
    sc[b % 4] += v;
    const s = Math.floor((first + b * sec) * PPS), q = Math.min(n, Math.floor(s + sec * PPS)); let g = 0;
    for (let i = Math.max(0, s); i < q; i++) g += low[i] + full[i] * 0.5; e[b] = g / Math.max(1, q - s);
  }
  for (let b = 4; b + 4 <= beats; b++) { let p = 0, q = 0; for (let j = 0; j < 4; j++) { p += e[b - 1 - j]; q += e[b + j]; } nv[b % 4] += (q - p) * (q - p); }
  const sum = v => v[0] + v[1] + v[2] + v[3] || 1;
  let db = 0, ds = -1; for (let i = 0; i < 4; i++) { const v = sc[i] / sum(sc) + nv[i] / sum(nv); if (v > ds) { ds = v; db = i; } }
  let b0 = first + db * sec;
  while (b0 < start - 0.06) b0 += 4 * sec;
  while (b0 - 4 * sec >= start - 0.06 && b0 - 4 * sec >= 0) b0 -= 4 * sec;
  out.bpm = bpm; out.beat0 = b0;
  return out;
}
if (typeof module !== 'undefined') module.exports = { analyzeTrack };
