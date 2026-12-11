// Same algorithm as src/lib.rs (SoA typed arrays + counting-sort grid + double buffer), in plain JS.
// Exists to separate "algorithm/data layout" gains from "Rust/Wasm" gains in the benchmark.
var JSGrid = (function () {
  const MAX_FORCE = 0.3125, MAX_SPEED = 8, MIN_SPEED = 4, WANDER = 0.2, SLACK = 50, CELL = 20;
  function S(n, w, h) { this.n = 0; this.cap = 0; this.sep = 1; this.ali = 1; this.coh = 1; this.desired = 10; this.resize(w, h); this.setCount(n); }
  S.prototype.resize = function (w, h) {
    this.w = w; this.h = h;
    this.cols = Math.ceil((w + 2 * SLACK) / CELL) + 1; this.rows = Math.ceil((h + 2 * SLACK) / CELL) + 1;
    this.cellStart = new Uint32Array(this.cols * this.rows + 1); this.cursor = new Uint32Array(this.cols * this.rows + 1);
  };
  S.prototype.alloc = function (cap) {
    const f = (k, old) => { const a = new Float32Array(cap * k); if (old) a.set(old.subarray(0, Math.min(old.length, a.length))); return a; };
    this.pos = f(2, this.pos); this.vel = f(2, this.vel); this.wan = f(2, this.wan); this.rad = f(1, this.rad);
    this.npos = f(2); this.nvel = f(2); this.nwan = f(2); this.nrad = f(1); this.cellOf = new Uint32Array(cap); this.cap = cap;
  };
  S.prototype.setCount = function (n) {
    if (n > this.cap) this.alloc(Math.max(n, this.cap * 2));
    for (let i = this.n; i < n; i++) {
      this.pos[2*i] = Math.random() * this.w; this.pos[2*i+1] = Math.random() * this.h;
      this.vel[2*i] = Math.random() * 20 - 10; this.vel[2*i+1] = Math.random() * 20 - 10;
      this.wan[2*i] = Math.random() * 20 - 10; this.wan[2*i+1] = Math.random() * 20 - 10; this.rad[i] = 20;
    }
    this.n = n;
  };
  S.prototype.setParams = function (sep, ali, coh, desired) { this.sep = sep; this.ali = ali; this.coh = coh; this.desired = desired; };
  S.prototype.swap = function () {
    let t = this.pos; this.pos = this.npos; this.npos = t; t = this.vel; this.vel = this.nvel; this.nvel = t;
    t = this.wan; this.wan = this.nwan; this.nwan = t; t = this.rad; this.rad = this.nrad; this.nrad = t;
  };
  // Spatial structure: uniform grid via counting sort. Reorders the SoA arrays by cell.
  S.prototype.build = function () {
    const n = this.n, cols = this.cols, rows = this.rows, cs = this.cellStart, cur = this.cursor, pos = this.pos, vel = this.vel;
    cs.fill(0);
    for (let i = 0; i < n; i++) { const c = this.cy(pos[2*i+1]) * cols + this.cx(pos[2*i]); this.cellOf[i] = c; cs[c + 1]++; }
    for (let c = 0; c < cols * rows; c++) cs[c + 1] += cs[c];
    cur.set(cs);
    for (let i = 0; i < n; i++) this.move(i, cur[this.cellOf[i]]++);
    this.swap();
  };
  S.prototype.cx = function (x) { return Math.min(this.cols - 1, Math.max(0, ((x + SLACK) / CELL) | 0)); };
  S.prototype.cy = function (y) { return Math.min(this.rows - 1, Math.max(0, ((y + SLACK) / CELL) | 0)); };
  // copy boid i of current arrays into slot d of the next arrays
  S.prototype.move = function (i, d) {
    this.npos[2*d] = this.pos[2*i]; this.npos[2*d+1] = this.pos[2*i+1]; this.nvel[2*d] = this.vel[2*i]; this.nvel[2*d+1] = this.vel[2*i+1];
    this.nwan[2*d] = this.wan[2*i]; this.nwan[2*d+1] = this.wan[2*i+1]; this.nrad[d] = this.rad[i];
  };
  // Accumulate neighbours within r of (px,py) into this.q = [cnt, svx, svy, spx, spy, ssx, ssy].
  S.prototype.accum = function (j, px, py, r2) {
    const pos = this.pos, qx = pos[2*j], qy = pos[2*j+1], dx = px - qx, dy = py - qy, dd = dx * dx + dy * dy;
    if (dd <= r2) {
      const q = this.q, dl = dd === 0 ? 0.01 : Math.sqrt(dd);
      q[0]++; q[1] += this.vel[2*j]; q[2] += this.vel[2*j+1]; q[3] += qx; q[4] += qy; q[5] += dx / dl; q[6] += dy / dl;
    }
  };
  S.prototype.query = function (px, py, r) {
    const cs = this.cellStart, cols = this.cols, r2 = r * r;
    const x0 = this.cx(px - r), x1 = this.cx(px + r), y0 = this.cy(py - r), y1 = this.cy(py + r);
    for (let c = y0; c <= y1; c++) {
      const b = cs[c * cols + x1 + 1];
      for (let j = cs[c * cols + x0]; j < b; j++) this.accum(j, px, py, r2);
    }
  };
  S.prototype.step = function () {
    this.build();
    const n = this.n, pos = this.pos, vel = this.vel, q = this.q || (this.q = new Float64Array(7));
    const wan = this.wan, rad = this.rad, npos = this.npos, nvel = this.nvel, nwan = this.nwan, nrad = this.nrad;
    const W = this.w, H = this.h, desired = this.desired, ali = Math.max(this.ali, 0.4), coh = this.coh, sep = this.sep;
    let ax = 0, ay = 0;
    function seek(tx, ty, vx, vy, fac) {
      let l = Math.hypot(tx, ty); if (l !== 0) { tx *= MAX_SPEED / l; ty *= MAX_SPEED / l; }
      tx -= vx; ty -= vy; const m = MAX_FORCE * fac, l2 = tx * tx + ty * ty;
      if (l2 > m * m) { const k = m / Math.sqrt(l2); tx *= k; ty *= k; }
      ax += tx; ay += ty;
    }
    for (let i = 0; i < n; i++) {
      let px = pos[2*i], py = pos[2*i+1]; const vx = vel[2*i], vy = vel[2*i+1], r = rad[i];
      q.fill(0);
      this.query(px, py, r);
      const cnt = q[0], svx = q[1], svy = q[2], spx = q[3], spy = q[4], ssx = q[5], ssy = q[6];
      const nr = cnt >= desired && r > 3 ? r - 2 : r + 1;
      ax = 0; ay = 0;
      if (cnt > 0) {
        const inv = 1 / cnt;
        seek(svx * inv, svy * inv, vx, vy, ali);
        const avx = spx * inv, avy = spy * inv, d = Math.hypot(px - avx, py - avy);
        seek(avx - px, avy - py, vx, vy, coh * (d < nr ? 0.5 + (d / nr) * 1.1 : 1));
        seek(ssx * inv, ssy * inv, vx, vy, sep);
      }
      if (px > W + SLACK) px = -SLACK; if (px < -SLACK) px = W + SLACK;
      if (py > H + SLACK) py = -SLACK; if (py < -SLACK) py = H + SLACK;
      seek(W / 2 - px, H / 2 - py, vx, vy, 0.1);
      let wx = wan[2*i] + Math.random() - 0.5, wy = wan[2*i+1] + Math.random() - 0.5;
      const wl = Math.hypot(wx, wy); if (wl > MAX_SPEED) { wx *= MAX_SPEED / wl; wy *= MAX_SPEED / wl; }
      seek(vx - wx, vy - wy, vx, vy, WANDER);
      let nvx = vx + ax, nvy = vy + ay; const vl = Math.hypot(nvx, nvy);
      if (vl <= MIN_SPEED && vl !== 0) { nvx *= MIN_SPEED / vl; nvy *= MIN_SPEED / vl; }
      npos[2*i] = px + nvx; npos[2*i+1] = py + nvy; nvel[2*i] = nvx; nvel[2*i+1] = nvy;
      nwan[2*i] = wx; nwan[2*i+1] = wy; nrad[i] = nr;
    }
    this.swap();
  };
  S.prototype.export = function (p, v, r) { p.set(this.pos.subarray(0, 2 * this.n)); v.set(this.vel.subarray(0, 2 * this.n)); r.set(this.rad.subarray(0, this.n)); };
  S.SLACK = SLACK;
  return S;
})();
if (typeof module !== 'undefined') module.exports = JSGrid;
