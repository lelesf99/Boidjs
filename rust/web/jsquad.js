// Optimized version of the original quadtree (../js/quadTree.js), same boid rules as jsgrid.js.
// What changed vs. the original:
//  - Flat typed arrays for nodes (no `new quadTree`/`new Rect` per node, no GC pressure).
//  - Built top-down by partitioning an index array in place (like quicksort into 4 buckets):
//    O(n log n), each point moved once per level. The original re-inserted points one by one
//    and its `for (i < points.length) insert(points.pop())` only moved half of them.
//  - Points live only in leaves, and every node knows its contiguous index range [lo, hi).
//    A node fully inside the query circle is scanned linearly without descending.
//  - Boid arrays are reordered in tree order (same trick as the grid) -> cache friendly.
//  - Exact circle/box test (clamp), iterative query with an explicit stack.
//  - Root covers the wrap margin too (the original missed boids outside [0,w]x[0,h]).
var JSQuad = (function () {
  const G = typeof JSGrid !== 'undefined' ? JSGrid : require('./jsgrid.js');
  const MAX_DEPTH = 16;
  function Q(n, w, h) { this.leafCap = 16; G.call(this, n, w, h); }
  Q.prototype = Object.create(G.prototype);
  Q.prototype.constructor = Q;

  Q.prototype.ensure = function (n) {
    if (this.idx && this.idx.length >= n) return;
    const m = Math.max(n, 1024);
    this.idx = new Uint32Array(m); this.tmp = new Uint32Array(m);
    const maxNodes = 4 * Math.ceil(m / 1) + 1; // safe upper bound
    this.box = new Float32Array(4 * maxNodes);  // x0, y0, x1, y1
    this.child = new Int32Array(maxNodes);      // first of 4 children, -1 = leaf
    this.lo = new Uint32Array(maxNodes); this.hi = new Uint32Array(maxNodes);
    this.stack = new Int32Array(4 * MAX_DEPTH + 8);
  };

  Q.prototype.build = function () {
    const n = this.n, S = G.SLACK;
    this.ensure(n);
    const idx = this.idx;
    for (let i = 0; i < n; i++) idx[i] = i;
    this.nodes = 1;
    this.split(0, -S, -S, this.w + S, this.h + S, 0, n, 0);
    for (let k = 0; k < n; k++) this.move(idx[k], k);  // reorder boids in tree order
    this.swap();
  };

  Q.prototype.split = function (node, x0, y0, x1, y1, lo, hi, depth) {
    const box = this.box;
    box[4*node] = x0; box[4*node+1] = y0; box[4*node+2] = x1; box[4*node+3] = y1;
    this.lo[node] = lo; this.hi[node] = hi;
    if (hi - lo <= this.leafCap || depth >= MAX_DEPTH) { this.child[node] = -1; return; }
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, idx = this.idx, tmp = this.tmp, pos = this.pos;
    // counting pass + scatter into 4 buckets: q = (x>=mx) + 2*(y>=my)
    let c0 = 0, c1 = 0, c2 = 0;
    for (let k = lo; k < hi; k++) {
      const i = idx[k], q = (pos[2*i] >= mx ? 1 : 0) + (pos[2*i+1] >= my ? 2 : 0);
      if (q === 0) c0++; else if (q === 1) c1++; else if (q === 2) c2++;
    }
    let o0 = lo, o1 = lo + c0, o2 = o1 + c1, o3 = o2 + c2;
    const b1 = o1, b2 = o2, b3 = o3;
    for (let k = lo; k < hi; k++) {
      const i = idx[k], q = (pos[2*i] >= mx ? 1 : 0) + (pos[2*i+1] >= my ? 2 : 0);
      if (q === 0) tmp[o0++] = i; else if (q === 1) tmp[o1++] = i; else if (q === 2) tmp[o2++] = i; else tmp[o3++] = i;
    }
    idx.set(tmp.subarray(lo, hi), lo);
    const c = this.nodes; this.nodes += 4; this.child[node] = c;
    this.split(c,     x0, y0, mx, my, lo, b1, depth + 1);
    this.split(c + 1, mx, y0, x1, my, b1, b2, depth + 1);
    this.split(c + 2, x0, my, mx, y1, b2, b3, depth + 1);
    this.split(c + 3, mx, my, x1, y1, b3, hi, depth + 1);
  };

  Q.prototype.query = function (px, py, r) {
    const box = this.box, child = this.child, lo = this.lo, hi = this.hi, st = this.stack, r2 = r * r;
    let sp = 0; st[sp++] = 0;
    while (sp > 0) {
      const nd = st[--sp], b = 4 * nd;
      const x0 = box[b], y0 = box[b+1], x1 = box[b+2], y1 = box[b+3];
      // closest point of the box to the circle center
      const dx = px < x0 ? x0 - px : px > x1 ? px - x1 : 0, dy = py < y0 ? y0 - py : py > y1 ? py - y1 : 0;
      if (dx * dx + dy * dy > r2 || lo[nd] === hi[nd]) continue;
      const c = child[nd];
      if (c < 0) { for (let j = lo[nd]; j < hi[nd]; j++) this.accum(j, px, py, r2); continue; }
      st[sp++] = c; st[sp++] = c + 1; st[sp++] = c + 2; st[sp++] = c + 3;
    }
  };
  return Q;
})();
if (typeof module !== 'undefined') module.exports = JSQuad;
