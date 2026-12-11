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
  let gpuDevice = null;
  class GPUWrap {
    constructor(n) { this.sim = new GPUSim(gpuDevice, n, W, H); this.gpu = true; }
    get n() { return this.sim.n; }
    step() { this.sim.step(); }
    resize(w, h) { this.sim.resize(w, h); }
    setCount(n) { this.sim.setCount(n); }
    setParams(a, b, c, d) { this.sim.setParams(a, b, c, d); }
    dispose() { for (const k of ['a0', 'a1', 'b0', 'b1', 'cellOf', 'counts', 'start', 'ubuf']) this.sim[k].destroy(); }
  }
  const makeEngine = (kind, n) =>
    kind === 'wasm' ? new WasmSim(n) : kind === 'gpu' ? new GPUWrap(n)
      : new JSWrap({ jsgrid: JSGrid, jsquad: JSQuad, jsorig: JSRef }[kind], n);
  const swapEngine = (k, n) => { if (sim && sim.dispose) sim.dispose(); kind = k; sim = makeEngine(k, n); applyParams(); };

  // ---------- Renderer: WebGPU, Canvas2D fallback ----------
  let draw, drawGPU, resizeRenderer, kind, sim;
  const adapter = navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null);
  if (adapter) {
    const device = gpuDevice = await adapter.requestDevice();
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
    const ubgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }] });
    const rlayout = device.createPipelineLayout({ bindGroupLayouts: [ubgl] });
    const pipeline = device.createRenderPipeline({
      layout: rlayout,
      vertex: { module, entryPoint: 'vs', buffers: [
        { arrayStride: 8, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] },
        { arrayStride: 8, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] },
        { arrayStride: 4, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 0, format: 'float32' }] },
      ] },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    // Variant for the GPU engine: reads the compute buffers directly (vec4 pos.xy vel.xy | vec4 wander.xy radius -).
    const pipelineGPU = device.createRenderPipeline({
      layout: rlayout,
      vertex: { module, entryPoint: 'vs', buffers: [
        { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }] },
        { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 2, offset: 8, format: 'float32' }] },
      ] },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    const ubuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const bind = device.createBindGroup({ layout: ubgl, entries: [{ binding: 0, resource: { buffer: ubuf } }] });
    let cap = 0, bp, bv, br;
    const mk = bytes => device.createBuffer({ size: bytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    resizeRenderer = () => { canvas.width = W * devicePixelRatio; canvas.height = H * devicePixelRatio; };
    const render = (n, setup) => {
      device.queue.writeBuffer(ubuf, 0, new Float32Array([W, H, n > 20000 ? 3 : 5, 0]));
      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.04, g: 0.04, b: 0.06, a: 1 } }] });
      if (n) { setup(pass); pass.setBindGroup(0, bind); pass.draw(3, n); }
      pass.end();
      device.queue.submit([enc.finish()]);
    };
    drawGPU = s => render(s.n, pass => { pass.setPipeline(pipelineGPU); pass.setVertexBuffer(0, s.sim.a0); pass.setVertexBuffer(1, s.sim.a1); });
    draw = (p, v, r, n) => {
      if (n > cap) { cap = Math.max(n, cap * 2, 1024); [bp, bv, br].forEach(b => b && b.destroy()); bp = mk(cap * 8); bv = mk(cap * 8); br = mk(cap * 4); }
      if (n) { device.queue.writeBuffer(bp, 0, p); device.queue.writeBuffer(bv, 0, v); device.queue.writeBuffer(br, 0, r); }
      render(n, pass => { pass.setPipeline(pipeline); pass.setVertexBuffer(0, bp); pass.setVertexBuffer(1, bv); pass.setVertexBuffer(2, br); });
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
  if (!gpuDevice) document.querySelector('option[value=gpu]').remove();
  const applyParams = () => sim.setParams($('sep').value / 50, $('ali').value / 50, $('coh').value / 50, +$('vis').value);
  swapEngine(gpuDevice ? 'gpu' : 'wasm', gpuDevice ? 50000 : 10000);
  $('engine').value = kind;
  ['sep', 'ali', 'coh', 'vis'].forEach(id => $(id).addEventListener('input', applyParams));
  $('engine').onchange = e => swapEngine(e.target.value, sim.n);
  document.querySelectorAll('[data-n]').forEach(b => b.onclick = () => {
    const k = +b.dataset.n, n = sim.n;
    sim.setCount(Math.max(0, Math.round(Math.abs(k) < 10 ? n * k : n + k))); applyParams();
  });
  addEventListener('resize', () => { W = innerWidth; H = innerHeight; resizeRenderer(); sim.resize(W, H); });

  // ---------- Loop + stats ----------
  let last = performance.now(), acc = { sim: 0, up: 0, dt: 0, k: 0 }, shown = { sim: 0, up: 0, dt: 0 };
  let onFrame = null; // bench hook
  let paused = false;
  function frame(now) {
    if (paused) { requestAnimationFrame(frame); return; }
    const dt = now - last; last = now;
    const t0 = performance.now();
    sim.step();
    const t1 = performance.now();
    if (sim.gpu) drawGPU(sim);
    else { const [p, v, r] = sim.views(); draw(p, v, r, sim.n); }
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
    for (const k of engines()) {
      $('engine').value = k; swapEngine(k, 1000);
      results[k] = await benchOnce();
    }
    showResults();
  };
  const engines = () => [...$('engine').options].map(o => o.value).reverse();

  // ---------- Sim-only bench: largest N whose step fits 16.6 ms (no rendering, works in a background tab) ----------
  // CPU engines: wall time of step(). GPU engine: 10 steps, then wait for the GPU to finish (onSubmittedWorkDone).
  async function stepMs(s) {
    const gpu = s.gpu, t = [];
    for (let i = 0; i < 15; i++) s.step();
    if (gpu) await gpuDevice.queue.onSubmittedWorkDone(); else await new Promise(r => setTimeout(r));
    for (let k = 0; k < 5; k++) {
      const a = performance.now();
      if (gpu) { for (let i = 0; i < 10; i++) s.step(); await gpuDevice.queue.onSubmittedWorkDone(); t.push((performance.now() - a) / 10); }
      else { for (let i = 0; i < 4; i++) s.step(); t.push((performance.now() - a) / 4); }
    }
    t.sort((a, b) => a - b);
    return t[2];
  }
  async function maxN(k, budget) {
    let lo = 500, hi = 500;
    const fits = async n => { swapEngine(k, n); const ms = await stepMs(sim); $('bench').textContent = `${k}: N=${n} -> ${ms.toFixed(2)} ms`; return ms <= budget; };
    while (await fits(hi)) { lo = hi; hi *= 2; if (hi > 4e6) break; }
    while (hi - lo > lo * 0.05) { const m = Math.round((lo + hi) / 2); if (await fits(m)) lo = m; else hi = m; }
    return lo;
  }
  const simResults = {};
  $('benchSim').onclick = async () => {
    paused = true;
    for (const k of engines()) simResults[k] = await maxN(k, 16.6);
    paused = false;
    $('engine').value = kind;
    $('bench').textContent = `Máx. boids com sim <= 16,6 ms (${W}x${H}):\n` +
      Object.entries(simResults).map(([k, v]) => `${k.padEnd(7)} ${v.toLocaleString('pt-BR')}`).join('\n');
  };
  window.__bench = { results, simResults, benchOnce, get sim() { return sim; } };
})();
