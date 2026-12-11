// Boids fully on the GPU (WebGPU compute). Same rules as src/lib.rs, same uniform grid,
// built every frame with 4 dispatches in one compute pass:
//   count   : cell of each boid, atomicAdd(counts[cell])
//   scan    : exclusive prefix sum of counts -> start[] (single workgroup of 256)
//   scatter : copy boids A -> B sorted by cell (atomicAdd on a cursor)
//   simulate: one thread per boid reads neighbours from B, writes the new state into A
// State never leaves the GPU: the renderer draws straight from buffer A.
var GPUSim = (function () {
  const SLACK = 50, CELL = 20, WG = 64;
  const WGSL = /* wgsl */`
struct P { w: f32, h: f32, sep: f32, ali: f32, coh: f32, desired: f32,
           n: u32, cols: u32, rows: u32, frame: u32, p0: u32, p1: u32 };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var<storage, read_write> a0: array<vec4f>; // pos.xy, vel.xy
@group(0) @binding(2) var<storage, read_write> a1: array<vec4f>; // wander.xy, radius, -
@group(0) @binding(3) var<storage, read_write> b0: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> b1: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> cellOf: array<u32>;
@group(0) @binding(6) var<storage, read_write> counts: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> start: array<u32>;

const SLACK = ${SLACK}.0; const CELL = ${CELL}.0;
const MAX_FORCE = 0.3125; const MAX_SPEED = 8.0; const MIN_SPEED = 4.0;

fn cx(x: f32) -> u32 { return u32(clamp((x + SLACK) / CELL, 0.0, f32(p.cols - 1u))); }
fn cy(y: f32) -> u32 { return u32(clamp((y + SLACK) / CELL, 0.0, f32(p.rows - 1u))); }

@compute @workgroup_size(${WG}) fn count(@builtin(global_invocation_id) g: vec3u) {
  let i = g.x; if (i >= p.n) { return; }
  let q = a0[i].xy;
  let c = cy(q.y) * p.cols + cx(q.x);
  cellOf[i] = c;
  atomicAdd(&counts[c], 1u);
}

var<workgroup> part: array<u32, 256>;
@compute @workgroup_size(256) fn scan(@builtin(local_invocation_index) t: u32) {
  let C = p.cols * p.rows;
  let chunk = (C + 255u) / 256u;
  let c0 = min(t * chunk, C); let c1 = min(c0 + chunk, C);
  var sum = 0u;
  for (var c = c0; c < c1; c++) { sum += atomicLoad(&counts[c]); }
  part[t] = sum;
  workgroupBarrier();
  for (var off = 1u; off < 256u; off <<= 1u) {           // Hillis-Steele inclusive scan
    var v = 0u; if (t >= off) { v = part[t - off]; }
    workgroupBarrier(); part[t] += v; workgroupBarrier();
  }
  var run = part[t] - sum;                                // exclusive prefix of this chunk
  for (var c = c0; c < c1; c++) {
    let k = atomicLoad(&counts[c]);
    start[c] = run; atomicStore(&counts[c], run);         // counts becomes the scatter cursor
    run += k;
  }
  if (t == 255u) { start[C] = part[255]; }
}

@compute @workgroup_size(${WG}) fn scatter(@builtin(global_invocation_id) g: vec3u) {
  let i = g.x; if (i >= p.n) { return; }
  let d = atomicAdd(&counts[cellOf[i]], 1u);
  b0[d] = a0[i]; b1[d] = a1[i];
}

fn hash(x: u32) -> u32 { var v = x * 747796405u + 2891336453u; let w = ((v >> ((v >> 28u) + 4u)) ^ v) * 277803737u; return (w >> 22u) ^ w; }
fn rnd(s: ptr<function, u32>) -> f32 { *s = hash(*s); return f32(*s >> 8u) / 16777216.0; }
fn setMag(v: vec2f, k: f32) -> vec2f { let l = length(v); if (l == 0.0) { return v; } return v * (k / l); }
fn limit(v: vec2f, m: f32) -> vec2f { let l = length(v); if (l > m) { return v * (m / l); } return v; }
fn seek(t: vec2f, vel: vec2f, fac: f32) -> vec2f { return limit(setMag(t, MAX_SPEED) - vel, MAX_FORCE * fac); }

@compute @workgroup_size(${WG}) fn simulate(@builtin(global_invocation_id) g: vec3u) {
  let i = g.x; if (i >= p.n) { return; }
  let s0 = b0[i]; let s1 = b1[i];
  var pos = s0.xy; let vel = s0.zw; let r = s1.z; let r2 = r * r;
  var cnt = 0u; var sv = vec2f(0.0); var sp = vec2f(0.0); var ss = vec2f(0.0);
  let x0 = cx(pos.x - r); let x1 = cx(pos.x + r); let y0 = cy(pos.y - r); let y1 = cy(pos.y + r);
  for (var row = y0; row <= y1; row++) {
    let e = start[row * p.cols + x1 + 1u];
    for (var j = start[row * p.cols + x0]; j < e; j++) {
      let o = b0[j]; let d = pos - o.xy; let dd = dot(d, d);
      if (dd <= r2) {
        cnt++; sv += o.zw; sp += o.xy;
        var dl = 0.01; if (dd > 0.0) { dl = sqrt(dd); }
        ss += d / dl;
      }
    }
  }
  var nr = r + 1.0; if (f32(cnt) >= p.desired && r > 3.0) { nr = r - 2.0; }
  var acc = vec2f(0.0);
  if (cnt > 0u) {
    let inv = 1.0 / f32(cnt);
    acc += seek(sv * inv, vel, max(p.ali, 0.4));
    let avg = sp * inv; let d = length(pos - avg);
    var arrival = 1.0; if (d < nr) { arrival = 0.5 + (d / nr) * 1.1; }
    acc += seek(avg - pos, vel, p.coh * arrival);
    acc += seek(ss * inv, vel, p.sep);
  }
  if (pos.x > p.w + SLACK) { pos.x = -SLACK; } if (pos.x < -SLACK) { pos.x = p.w + SLACK; }
  if (pos.y > p.h + SLACK) { pos.y = -SLACK; } if (pos.y < -SLACK) { pos.y = p.h + SLACK; }
  acc += seek(vec2f(p.w, p.h) * 0.5 - pos, vel, 0.1);
  var seed = i * 9781u + p.frame * 6271u;
  let wv = limit(s1.xy + vec2f(rnd(&seed) - 0.5, rnd(&seed) - 0.5), MAX_SPEED);
  acc += seek(vel - wv, vel, 0.2);
  var nv = vel + acc;
  if (length(nv) <= MIN_SPEED) { nv = setMag(nv, MIN_SPEED); }
  a0[i] = vec4f(pos + nv, nv);
  a1[i] = vec4f(wv, nr, 0.0);
}`;

  function S(device, n, w, h) {
    this.device = device; this.n = 0; this.frame = 0;
    this.params = new ArrayBuffer(48); this.pf = new Float32Array(this.params); this.pu = new Uint32Array(this.params);
    this.sep = 1; this.ali = 1; this.coh = 1; this.desired = 10;
    this.ubuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const module = device.createShaderModule({ code: WGSL });
    const st = { type: 'storage' };
    this.bgl = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
      ...[1, 2, 3, 4, 5, 6, 7].map(b => ({ binding: b, visibility: GPUShaderStage.COMPUTE, buffer: st })),
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.bgl] });
    const mk = e => device.createComputePipeline({ layout, compute: { module, entryPoint: e } });
    this.pipes = { count: mk('count'), scan: mk('scan'), scatter: mk('scatter'), simulate: mk('simulate') };
    this.resize(w, h);
    this.setCount(n);
  }
  S.prototype.buf = function (bytes, usage) {
    return this.device.createBuffer({ size: Math.max(16, bytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | (usage || 0) });
  };
  S.prototype.resize = function (w, h) {
    this.w = w; this.h = h;
    this.cols = Math.ceil((w + 2 * SLACK) / CELL) + 1; this.rows = Math.ceil((h + 2 * SLACK) / CELL) + 1;
    const C = this.cols * this.rows;
    if (this.counts) { this.counts.destroy(); this.start.destroy(); }
    this.counts = this.buf(4 * C); this.start = this.buf(4 * (C + 1));
    this.bind = null;
  };
  // (Re)creates the boid buffers. Existing boids are kept by a GPU-side copy.
  S.prototype.setCount = function (n) {
    const old = this.n, d = this.device, V = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_SRC;
    const a0 = this.buf(16 * n, V), a1 = this.buf(16 * n, V), b0 = this.buf(16 * n), b1 = this.buf(16 * n), cellOf = this.buf(4 * n);
    const keep = Math.min(old, n);
    if (keep) {
      const e = d.createCommandEncoder();
      e.copyBufferToBuffer(this.a0, 0, a0, 0, 16 * keep); e.copyBufferToBuffer(this.a1, 0, a1, 0, 16 * keep);
      d.queue.submit([e.finish()]);
    }
    if (n > keep) {
      const k = n - keep, s0 = new Float32Array(4 * k), s1 = new Float32Array(4 * k);
      for (let i = 0; i < k; i++) {
        s0.set([Math.random() * this.w, Math.random() * this.h, Math.random() * 20 - 10, Math.random() * 20 - 10], 4 * i);
        s1.set([Math.random() * 20 - 10, Math.random() * 20 - 10, 20, 0], 4 * i);
      }
      d.queue.writeBuffer(a0, 16 * keep, s0); d.queue.writeBuffer(a1, 16 * keep, s1);
    }
    for (const b of ['a0', 'a1', 'b0', 'b1', 'cellOf']) if (this[b]) this[b].destroy();
    Object.assign(this, { a0, a1, b0, b1, cellOf, n });
    this.bind = null;
  };
  S.prototype.setParams = function (sep, ali, coh, desired) { Object.assign(this, { sep, ali, coh, desired }); };
  S.prototype.step = function () {
    const d = this.device, n = this.n;
    if (!n) return;
    if (!this.bind) this.bind = d.createBindGroup({ layout: this.bgl, entries:
      [this.ubuf, this.a0, this.a1, this.b0, this.b1, this.cellOf, this.counts, this.start].map((buffer, binding) => ({ binding, resource: { buffer } })) });
    this.pf.set([this.w, this.h, this.sep, this.ali, this.coh, this.desired]);
    this.pu.set([n, this.cols, this.rows, this.frame++], 6);
    d.queue.writeBuffer(this.ubuf, 0, this.params);
    const e = d.createCommandEncoder();
    e.clearBuffer(this.counts);
    const pass = e.beginComputePass();
    pass.setBindGroup(0, this.bind);
    const groups = Math.ceil(n / WG);
    pass.setPipeline(this.pipes.count); pass.dispatchWorkgroups(groups);
    pass.setPipeline(this.pipes.scan); pass.dispatchWorkgroups(1);
    pass.setPipeline(this.pipes.scatter); pass.dispatchWorkgroups(groups);
    pass.setPipeline(this.pipes.simulate); pass.dispatchWorkgroups(groups);
    pass.end();
    d.queue.submit([e.finish()]);
  };
  return S;
})();
