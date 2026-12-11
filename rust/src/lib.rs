//! Boids port of ../js (Craig Reynolds' rules, same constants as the JS version).
//!
//! Design choices (vs. the JS original):
//! - SoA layout: one Vec per field (pos, vel, wander, radius) instead of one object per boid.
//! - Uniform grid built with a counting sort every frame instead of a quadtree.
//!   After the sort the arrays themselves are reordered by cell, so neighbours are
//!   contiguous in memory (cache friendly) and the grid is just `cell_start[]`.
//! - Double buffering: every boid reads the previous frame and writes the next one
//!   (JS updates in place). Same result in spirit, and it is what a GPU compute
//!   shader will need later.
//! - No wasm-bindgen: plain `extern "C"` exports. JS reads positions straight out of
//!   the Wasm linear memory (zero-copy view) and uploads them to the GPU.

const MAX_FORCE: f32 = 0.3125;
const MAX_SPEED: f32 = 8.0;
const MIN_SPEED: f32 = MAX_SPEED / 2.0;
const WANDER_FAC: f32 = 0.2;
const SLACK: f32 = 50.0;
const CELL: f32 = 20.0;

#[derive(Clone, Copy, Default)]
struct V2 {
    x: f32,
    y: f32,
}
impl V2 {
    #[inline] fn new(x: f32, y: f32) -> Self { V2 { x, y } }
    #[inline] fn add(self, o: V2) -> V2 { V2::new(self.x + o.x, self.y + o.y) }
    #[inline] fn sub(self, o: V2) -> V2 { V2::new(self.x - o.x, self.y - o.y) }
    #[inline] fn mul(self, k: f32) -> V2 { V2::new(self.x * k, self.y * k) }
    #[inline] fn len2(self) -> f32 { self.x * self.x + self.y * self.y }
    #[inline] fn len(self) -> f32 { self.len2().sqrt() }
    #[inline] fn set_mag(self, k: f32) -> V2 {
        let l = self.len();
        if l != 0.0 { self.mul(k / l) } else { self }
    }
    #[inline] fn limit(self, max: f32) -> V2 {
        let l2 = self.len2();
        if l2 > max * max { self.mul(max / l2.sqrt()) } else { self }
    }
}

/// `seek` from the JS version: steer towards `target` direction at max speed, force-limited.
#[inline]
fn seek(target: V2, vel: V2, fac: f32) -> V2 {
    target.set_mag(MAX_SPEED).sub(vel).limit(MAX_FORCE * fac)
}

pub struct Sim {
    // SoA state (current frame)
    pos: Vec<V2>,
    vel: Vec<V2>,
    wander: Vec<V2>,
    radius: Vec<f32>,
    // next frame
    npos: Vec<V2>,
    nvel: Vec<V2>,
    nwander: Vec<V2>,
    nradius: Vec<f32>,
    // grid
    cols: usize,
    rows: usize,
    cell_of: Vec<u32>,
    cell_start: Vec<u32>,
    // params
    w: f32,
    h: f32,
    sep: f32,
    ali: f32,
    coh: f32,
    desired: u32,
    rng: u32,
}

impl Sim {
    pub fn new(n: usize, w: f32, h: f32, seed: u32) -> Sim {
        let mut s = Sim {
            pos: vec![], vel: vec![], wander: vec![], radius: vec![],
            npos: vec![], nvel: vec![], nwander: vec![], nradius: vec![],
            cols: 0, rows: 0, cell_of: vec![], cell_start: vec![],
            w, h, sep: 1.0, ali: 1.0, coh: 1.0, desired: 10,
            rng: seed | 1,
        };
        s.resize(w, h);
        s.set_count(n);
        s
    }

    #[inline]
    fn rand(&mut self) -> f32 {
        // xorshift32 -> [0,1)
        let mut x = self.rng;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.rng = x;
        (x >> 8) as f32 * (1.0 / 16_777_216.0)
    }
    fn rand_v(&mut self, amp: f32, off: f32) -> V2 {
        V2::new(self.rand() * amp - off, self.rand() * amp - off)
    }

    pub fn resize(&mut self, w: f32, h: f32) {
        self.w = w;
        self.h = h;
        // grid covers [-SLACK, w+SLACK] x [-SLACK, h+SLACK]
        self.cols = ((w + 2.0 * SLACK) / CELL).ceil() as usize + 1;
        self.rows = ((h + 2.0 * SLACK) / CELL).ceil() as usize + 1;
        self.cell_start = vec![0; self.cols * self.rows + 1];
    }

    pub fn set_count(&mut self, n: usize) {
        while self.pos.len() < n {
            let p = V2::new(self.rand() * self.w, self.rand() * self.h);
            let v = self.rand_v(20.0, 10.0);
            let wv = self.rand_v(20.0, 10.0);
            self.pos.push(p);
            self.vel.push(v);
            self.wander.push(wv);
            self.radius.push(20.0);
        }
        self.pos.truncate(n);
        self.vel.truncate(n);
        self.wander.truncate(n);
        self.radius.truncate(n);
        for v in [&mut self.npos, &mut self.nvel, &mut self.nwander] {
            v.resize(n, V2::default());
        }
        self.nradius.resize(n, 0.0);
        self.cell_of.resize(n, 0);
    }

    #[inline]
    fn cell_xy(&self, p: V2) -> (usize, usize) {
        let cx = ((p.x + SLACK) / CELL).max(0.0) as usize;
        let cy = ((p.y + SLACK) / CELL).max(0.0) as usize;
        (cx.min(self.cols - 1), cy.min(self.rows - 1))
    }

    /// Counting sort by cell. Reorders the SoA arrays so each cell's boids are contiguous.
    fn build_grid(&mut self) {
        let n = self.pos.len();
        let cells = self.cols * self.rows;
        self.cell_start.iter_mut().for_each(|c| *c = 0);
        for i in 0..n {
            let (cx, cy) = self.cell_xy(self.pos[i]);
            let c = (cy * self.cols + cx) as u32;
            self.cell_of[i] = c;
            self.cell_start[c as usize + 1] += 1;
        }
        for c in 0..cells {
            self.cell_start[c + 1] += self.cell_start[c];
        }
        // scatter into the "next" buffers, then swap -> sorted current buffers
        let mut cursor = self.cell_start.clone();
        for i in 0..n {
            let c = self.cell_of[i] as usize;
            let d = cursor[c] as usize;
            cursor[c] += 1;
            self.npos[d] = self.pos[i];
            self.nvel[d] = self.vel[i];
            self.nwander[d] = self.wander[i];
            self.nradius[d] = self.radius[i];
        }
        std::mem::swap(&mut self.pos, &mut self.npos);
        std::mem::swap(&mut self.vel, &mut self.nvel);
        std::mem::swap(&mut self.wander, &mut self.nwander);
        std::mem::swap(&mut self.radius, &mut self.nradius);
    }

    pub fn step(&mut self) {
        self.build_grid();
        let n = self.pos.len();
        let center = V2::new(self.w / 2.0, self.h / 2.0);
        for i in 0..n {
            let p = self.pos[i];
            let v = self.vel[i];
            let r = self.radius[i];
            let r2 = r * r;

            // --- neighbour query (includes self, like the JS version) ---
            let mut cnt = 0u32;
            let mut sum_v = V2::default();
            let mut sum_p = V2::default();
            let mut sum_s = V2::default();
            let (x0, y0) = self.cell_xy(V2::new(p.x - r, p.y - r));
            let (x1, y1) = self.cell_xy(V2::new(p.x + r, p.y + r));
            for cy in y0..=y1 {
                let row = cy * self.cols;
                let a = self.cell_start[row + x0] as usize;
                let b = self.cell_start[row + x1 + 1] as usize;
                // cells of one row are contiguous after the sort -> one linear scan
                for j in a..b {
                    let q = self.pos[j];
                    let d = p.sub(q);
                    let dd = d.len2();
                    if dd <= r2 {
                        cnt += 1;
                        sum_v = sum_v.add(self.vel[j]);
                        sum_p = sum_p.add(q);
                        let dl = if dd == 0.0 { 0.01 } else { dd.sqrt() };
                        sum_s = sum_s.add(d.mul(1.0 / dl));
                    }
                }
            }

            // adaptive vision radius
            let nr = if cnt >= self.desired && r > 3.0 { r - 2.0 } else { r + 1.0 };

            let mut acc = V2::default();
            if cnt > 0 {
                let inv = 1.0 / cnt as f32;
                // align
                acc = acc.add(seek(sum_v.mul(inv), v, self.ali.max(0.4)));
                // cohesion
                let avg = sum_p.mul(inv);
                let d = p.sub(avg).len();
                let arrival = if d < nr { 0.5 + (d / nr) * 1.1 } else { 1.0 };
                acc = acc.add(seek(avg.sub(p), v, self.coh * arrival));
                // separation
                acc = acc.add(seek(sum_s.mul(inv), v, self.sep));
            }

            // wrap around
            let mut p = p;
            if p.x > self.w + SLACK { p.x = -SLACK; }
            if p.x < -SLACK { p.x = self.w + SLACK; }
            if p.y > self.h + SLACK { p.y = -SLACK; }
            if p.y < -SLACK { p.y = self.h + SLACK; }

            // slightly seek center
            acc = acc.add(seek(center.sub(p), v, 0.1));
            // wander
            let rv = self.rand_v(1.0, 0.5);
            let wv = self.wander[i].add(rv).limit(MAX_SPEED);
            acc = acc.add(seek(v.sub(wv), v, WANDER_FAC));

            let mut nv = v.add(acc);
            if nv.len() <= MIN_SPEED {
                nv = nv.set_mag(MIN_SPEED);
            }
            self.npos[i] = p.add(nv);
            self.nvel[i] = nv;
            self.nwander[i] = wv;
            self.nradius[i] = nr;
        }
        std::mem::swap(&mut self.pos, &mut self.npos);
        std::mem::swap(&mut self.vel, &mut self.nvel);
        std::mem::swap(&mut self.wander, &mut self.nwander);
        std::mem::swap(&mut self.radius, &mut self.nradius);
    }
}

// ---------------- C ABI exports (used from JS) ----------------

#[no_mangle]
pub extern "C" fn sim_new(n: u32, w: f32, h: f32, seed: u32) -> *mut Sim {
    Box::into_raw(Box::new(Sim::new(n as usize, w, h, seed)))
}
#[no_mangle]
pub unsafe extern "C" fn sim_step(s: *mut Sim) { (*s).step() }
#[no_mangle]
pub unsafe extern "C" fn sim_resize(s: *mut Sim, w: f32, h: f32) { (*s).resize(w, h) }
#[no_mangle]
pub unsafe extern "C" fn sim_set_count(s: *mut Sim, n: u32) { (*s).set_count(n as usize) }
#[no_mangle]
pub unsafe extern "C" fn sim_set_params(s: *mut Sim, sep: f32, ali: f32, coh: f32, desired: u32) {
    let s = &mut *s;
    s.sep = sep;
    s.ali = ali;
    s.coh = coh;
    s.desired = desired;
}
#[no_mangle]
pub unsafe extern "C" fn sim_count(s: *const Sim) -> u32 { (*s).pos.len() as u32 }
/// Pointers are only valid until the next call that may reallocate (step/set_count).
#[no_mangle]
pub unsafe extern "C" fn sim_pos_ptr(s: *const Sim) -> *const f32 { (*s).pos.as_ptr() as *const f32 }
#[no_mangle]
pub unsafe extern "C" fn sim_vel_ptr(s: *const Sim) -> *const f32 { (*s).vel.as_ptr() as *const f32 }
#[no_mangle]
pub unsafe extern "C" fn sim_radius_ptr(s: *const Sim) -> *const f32 { (*s).radius.as_ptr() }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn runs_and_stays_finite() {
        let mut s = Sim::new(2000, 800.0, 600.0, 7);
        for _ in 0..200 { s.step(); }
        assert!(s.pos.iter().all(|p| p.x.is_finite() && p.y.is_finite()));
        assert!(s.radius.iter().all(|r| *r > 0.0));
    }
}
