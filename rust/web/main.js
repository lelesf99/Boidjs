// Pipeline: sim (Rust/Wasm or JS) -> Float32Array views -> queue.writeBuffer -> instanced draw (3 verts x N).
(async function () {
  const $ = id => document.getElementById(id);
  const canvas = $('c');
  let W = innerWidth, H = innerHeight;

  // ---------- Wasm ----------
  const wasmBytes = window.BOIDS_WASM_B64
    ? Uint8Array.from(atob(window.BOIDS_WASM_B64), c => c.charCodeAt(0))
    : await (await fetch('boids.wasm')).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(wasmBytes);
  const X = instance.exports;

  class WasmSim {
    constructor(n) { this.s = X.sim_new(n, W, H, (Math.random() * 2 ** 31) | 1); }
    get n() { return X.sim_count(this.s); }
    step() { X.sim_step(this.s); }
    resize(w, h) { X.sim_resize(this.s, w, h); }
    setCount(n) { X.sim_set_count(this.s, n); }
    setParams(a, b, c, d) { X.sim_set_params(this.s, a, b, c, d); }
    // Zero-copy views into Wasm linear memory (recreated each frame: memory can grow).
    views() {
      const m = X.memory.buffer, n = this.n;
      return [new Float32Array(m, X.sim_pos_ptr(this.s), 2 * n),
              new Float32Array(m, X.sim_vel_ptr(this.s), 2 * n),
              new Float32Array(m, X.sim_radius_ptr(this.s), n)];
    }
  }
  // JS engines export into scratch arrays with the same layout.
  class JSWrap {
    constructor(Ctor, n) { this.sim = new Ctor(n, W, H); this.cap = 0; }
    get n() { return this.sim.n !== undefined ? this.sim.n : this.sim.flock.length; }
    step() { this.sim.step(); }
    resize(w, h) { this.sim.resize(w, h); }
    setCount(n) { this.sim.setCount(n); }
    setParams(a, b, c, d) { this.sim.setParams(a, b, c, d); }
    views() {
      const n = this.n;
      if (n > this.cap) { this.cap = n * 2; this.p = new Float32Array(2 * this.cap); this.v = new Float32Array(2 * this.cap); this.r = new Float32Array(this.cap); }
      this.sim.export(this.p, this.v, this.r);
      return [this.p.subarray(0, 2 * n), this.v.subarray(0, 2 * n), this.r.subarray(0, n)];
    }
  }
  const makeEngine = (kind, n) =>
    kind === 'wasm' ? new WasmSim(n) : new JSWrap(kind === 'jsgrid' ? JSGrid : JSRef, n);

  // ---------- Renderer: WebGPU, Canvas2D fallback ----------
  let draw, resizeRenderer;
  const adapter = navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null);
  if (adapter) {
    const device = await adapter.requestDevice();
    device.addEventListener('uncapturederror', e => console.error('WebGPU:', e.error.message));
    const ctx = canvas.getContext('webgpu');
    const format = navigator.gpu.getPreferredCanvasFormat();
    ctx.configure({ device, format, alphaMode: 'opaque' });
    const module = device.createShaderModule({ code: `
      struct U { size: vec2f, scale: f32, pad: f32 };
      @group(0) @binding(0) var<uniform> u: U;
      struct O { @builtin(position) p: vec4f, @location(0) c: vec3f };
      @vertex fn vs(@builtin(vertex_index) vi: u32,
                    @location(0) pos: vec2f, @location(1) vel: vec2f, @location(2) r: f32) -> O {
        var tri = array<vec2f, 3>(vec2f(1.0, 0.0), vec2f(-1.0, -0.5), vec2f(-1.0, 0.5));
        let d = normalize(vel + vec2f(1e-6, 0.0));
        let l = tri[vi] * u.scale;
        let w = pos + vec2f(l.x * d.x - l.y * d.y, l.x * d.y + l.y * d.x);
        var o: O;
        o.p = vec4f(w.x / u.size.x * 2.0 - 1.0, 1.0 - w.y / u.size.y * 2.0, 0.0, 1.0);
        let t = clamp((r - 1.0) / 19.0, 0.0, 1.0); // same color ramp as the JS version
        o.c = vec3f(1.0 - t, t * 0.39, t);
        return o;
      }
      @fragment fn fs(i: O) -> @location(0) vec4f { return vec4f(i.c, 1.0); }` });
    const pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs', buffers: [
        { arrayStride: 8, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] },
        { arrayStride: 8, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] },
        { arrayStride: 4, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32' }] },
      ] },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    const ubuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }] });
    let cap = 0, bp, bv, br;
    const mk = bytes => device.createBuffer({ size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    resizeRenderer = () => { canvas.width = W * devicePixelRatio; canvas.height = H * devicePixelRatio; };
    draw = (p, v, r, n) => {
      if (n > cap) { cap = Math.max(n, cap * 2, 1024); [bp, bv, br].forEach(b => b && b.destroy()); bp = mk(cap * 8); bv = mk(cap * 8); br = mk(cap * 4); }
      device.queue.writeBuffer(ubuf, 0, new Float32Array([W, H, n > 20000 ? 3 : 5, 0]));
      if (n) { device.queue.writeBuffer(bp, 0, p); device.queue.writeBuffer(bv, 0, v); device.queue.writeBuffer(br, 0, r); }
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.04, g: 0.04, b: 0.06, a: 1 } }] });
      pass.setPipeline(pipeline); pass.setBindGroup(0, bind);
      pass.setVertexBuffer(0, bp); pass.setVertexBuffer(1, bv); pass.setVertexBuffer(2, br);
      pass.draw(3, n);
      pass.end();
      device.queue.submit([enc.finish()]);
    };
    $('note').textContent = 'Render: WebGPU (instanced, 1 draw call).';
  } else {
    const c2 = canvas.getContext('2d');
    resizeRenderer = () => { canvas.width = W; canvas.height = H; };
    draw = (p, v, r, n) => {
      c2.fillStyle = '#0a0a10'; c2.fillRect(0, 0, W, H); c2.fillStyle = '#8ad';
      for (let i = 0; i < n; i++) c2.fillRect(p[2 * i] - 1, p[2 * i + 1] - 1, 2, 2);
    };
    $('note').textContent = 'WebGPU indisponível aqui: fallback Canvas2D (benchmark fica limitado pelo render).';
  }
  resizeRenderer();

  // ---------- App state ----------
  let kind = 'wasm', sim = makeEngine(kind, 10000);
  const applyParams = () => sim.setParams($('sep').value / 50, $('ali').value / 50, $('coh').value / 50, +$('vis').value);
  applyParams();
  ['sep', 'ali', 'coh', 'vis'].forEach(id => $(id).addEventListener('input', applyParams));
  $('engine').onchange = e => { const n = sim.n; kind = e.target.value; sim = makeEngine(kind, n); applyParams(); };
  document.querySelectorAll('[data-n]').forEach(b => b.onclick = () => {
    const k = +b.dataset.n, n = sim.n;
    sim.setCount(Math.max(0, Math.round(Math.abs(k) < 10 ? n * k : n + k))); applyParams();
  });
  addEventListener('resize', () => { W = innerWidth; H = innerHeight; resizeRenderer(); sim.resize(W, H); });

  // ---------- Loop + stats ----------
  let last = performance.now(), acc = { sim: 0, up: 0, dt: 0, k: 0 }, shown = { sim: 0, up: 0, dt: 0 };
  let onFrame = null; // bench hook
  function frame(now) {
    const dt = now - last; last = now;
    const t0 = performance.now();
    sim.step();
    const t1 = performance.now();
    const [p, v, r] = sim.views();
    draw(p, v, r, sim.n);
    const t2 = performance.now();
    acc.sim += t1 - t0; acc.up += t2 - t1; acc.dt += dt; acc.k++;
    if (acc.k === 30) {
      shown = { sim: acc.sim / 30, up: acc.up / 30, dt: acc.dt / 30 };
      acc = { sim: 0, up: 0, dt: 0, k: 0 };
      $('stats').textContent =
        `boids   ${sim.n.toLocaleString('pt-BR')}\nsim     ${shown.sim.toFixed(2)} ms\nupload+draw ${shown.up.toFixed(2)} ms\nframe   ${shown.dt.toFixed(2)} ms (${(1000 / shown.dt).toFixed(0)} fps)`;
    }
    if (onFrame) onFrame(dt, t1 - t0);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- Auto-bench: grow N until the frame no longer fits 60 fps ----------
  // Criterion: median frame interval <= 17.5 ms AND sim+draw CPU time <= 16.6 ms
  // (the 2nd part keeps it honest on 120 Hz screens, where rAF runs faster).
  const results = {};
  function benchOnce() {
    return new Promise(resolve => {
      let n = 1000, good = 0;
      const trial = () => {
        sim.setCount(n); applyParams();
        const dts = [], cpu = []; let skip = 20;
        onFrame = (dt, simMs) => {
          if (skip-- > 0) return;
          dts.push(dt); cpu.push(simMs + shown.up);
          if (dts.length < 60) return;
          dts.sort((a, b) => a - b); cpu.sort((a, b) => a - b);
          const ok = dts[30] <= 17.5 && cpu[30] <= 16.6;
          $('bench').textContent = `bench ${kind}: N=${n} ${ok ? 'ok' : 'falhou'} (frame ${dts[30].toFixed(1)} ms)`;
          if (ok) { good = n; n = Math.round(n * 1.25); trial(); }
          else { onFrame = null; resolve(good); }
        };
      };
      trial();
    });
  }
  function showResults() {
    $('bench').textContent = 'Máx. boids a 60 fps:\n' +
      Object.entries(results).map(([k, v]) => `${k.padEnd(7)} ${v.toLocaleString('pt-BR')}`).join('\n');
  }
  $('benchBtn').onclick = async () => { results[kind] = await benchOnce(); showResults(); };
  $('benchAll').onclick = async () => {
    for (const k of ['jsorig', 'jsgrid', 'wasm']) {
      $('engine').value = k; kind = k; sim = makeEngine(k, 1000); applyParams();
      results[k] = await benchOnce();
    }
    showResults();
  };
  window.__bench = { results, benchOnce, get sim() { return sim; } };
})();
