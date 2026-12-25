// A rotating globe with the nodes on it, and an arc for every pair of places
// with light running along it. Two canvases: the scene is drawn with WebGL
// (globe-gl.js); on top of it, in 2D, what must stay sharp: nodes and labels.
// This file owns the camera, the pointer and the labels. Without WebGL a
// plain globe is drawn in 2D instead, and everything else works the same.
//
// The caller gives sites { key, lat, lon, label, count, down } and arcs { key,
// a, b (site keys), ms, level (0 good .. 4 bad), text }. Labels may hold names
// from agents: they are drawn as canvas text.

import { UNIT, COAST } from './land.js';
import { EYE, GlobeGL } from './globe-gl.js';

const RAD = Math.PI / 180;
const SPIN = 4;            // degrees per second
const IDLE = 2500;         // ms without the pointer before it spins again
const MIN_ZOOM = 0.6, MAX_ZOOM = 7;
const SLOP = 6;            // px a click may wander before it is a drag
const FONT = '12px system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrap = d => (d % 360 + 540) % 360 - 180;

function vec(lat, lon) {
  const c = Math.cos(lat * RAD);
  return [c * Math.sin(lon * RAD), Math.sin(lat * RAD), c * Math.cos(lon * RAD)];
}

const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

// Coastlines as arrays of lat, lon, lat, lon...
function coastLines() {
  const b = bytes(COAST), lines = [];
  let i = 0;
  const next = () => {
    let v = 0, shift = 0, c;
    do { c = b[i++]; v |= (c & 127) << shift; shift += 7; } while (c & 128);
    return v & 1 ? -(v + 1) / 2 : v / 2;
  };
  while (i < b.length) {
    const n = next(), pts = [];
    let x = 0, y = 0;
    for (let k = 0; k < n; k++) { x += next(); y += next(); pts.push(y * UNIT, x * UNIT); }
    lines.push(pts);
  }
  return lines;
}

let coast = null; // decoded once, on the first visit to the page

// sunAt is the direction of the sun, good to about a degree: the day side of
// the globe is where it is day now.
function sunAt(ms) {
  const d = ms / 86400000 - 10957.5, g = (357.529 + 0.98560028 * d) * RAD; // days since 2000-01-01 12:00
  const l = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD, e = 23.439 * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l)) / RAD, dec = Math.asin(Math.sin(e) * Math.sin(l)) / RAD;
  return vec(dec, wrap(ra - (280.46062 + 360.98564737 * d)));
}

// arcPoints is the great circle from a to b, lifted off the ground in the
// middle: the farther apart, the higher.
function arcPoints(a, b) {
  const angle = Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1));
  const n = Math.max(24, Math.ceil(angle / RAD / 1.5)), lift = 0.015 + 0.2 * angle;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, s = Math.sin(angle) || 1;
    const p = angle > 3.1 ? 1 - t : Math.sin((1 - t) * angle) / s, q = angle > 3.1 ? t : Math.sin(t * angle) / s;
    const h = 1 + lift * Math.sin(Math.PI * t) ** 0.8;
    out.push([0, 1, 2].map(k => (a[k] * p + b[k] * q) * h));
  }
  return out;
}

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);

export class Globe {
  // view { lon, lat, zoom, spin, seen } is the caller's and is kept up to
  // date, so a page built again shows the globe as it was left. The first
  // time (not seen) the camera flies in and the arcs grow.
  constructor(canvas, scene, view, { onHover, onPick }) {
    this.canvas = canvas;
    this.scene = scene;
    this.ctx = canvas.getContext('2d');
    this.view = view;
    this.onHover = onHover;
    this.onPick = onPick;
    this.sites = [];
    this.arcs = [];
    this.labels = new Map(); // key -> { alpha, slot }: labels fade instead of blinking
    this.born = new Map();   // arc key -> when it starts growing
    this.hover = null;       // { kind: 'site' | 'arc', key }
    this.selected = null;
    this.target = null;      // where the camera is flying to
    this.inset = { top: 0, right: 0, bottom: 0 };
    this.off = { x: 0, y: 0 };
    this.speed = { lon: 0, lat: 0 }; // degrees per second, after a throw
    this.touched = -Infinity;
    this.pointers = new Map();
    this.drag = null;
    this.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.last = 0;
    this.time = 0;
    this.sharp = 1;          // share of the full resolution the scene is drawn at
    this.slow = 0;
    coast ||= coastLines();
    const css = getComputedStyle(canvas);
    this.colors = [0, 1, 2, 3, 4].map(i => css.getPropertyValue('--g' + i).trim());
    this.light = this.colors.map(rgb);
    if (!view.seen && !this.still) {
      this.target = { lon: view.lon, lat: view.lat, zoom: view.zoom, rate: 1.7 };
      view.lon -= 75; view.lat += 14; view.zoom = MIN_ZOOM;
    }
    this.fresh = !view.seen;
    view.seen = true;

    this.openScene();
    scene.addEventListener('webglcontextlost', e => { e.preventDefault(); this.gl = null; });
    scene.addEventListener('webglcontextrestored', () => this.openScene());

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    const on = (type, fn, opt) => canvas.addEventListener(type, fn, opt);
    on('pointerdown', e => this.down(e));
    on('pointermove', e => this.move(e));
    on('pointerup', e => this.up(e));
    on('pointercancel', e => { this.pointers.delete(e.pointerId); this.drag = null; });
    on('pointerleave', () => { if (!this.drag) this.setHover(null); });
    on('wheel', e => { e.preventDefault(); this.zoomBy(Math.exp(-clamp(e.deltaY, -120, 120) * 0.0025)); }, { passive: false });
    this.frame = requestAnimationFrame(t => this.tick(t));
  }

  openScene() {
    this.gl = null;
    try { this.gl = new GlobeGL(this.scene, coast, vec); } catch (e) { console.warn(e.message); }
    if (this.gl) this.gl.setArcs(this.arcs);
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.ro.disconnect();
    if (this.target && this.target.zoom) this.view.zoom = this.target.zoom; // left in mid-flight
    if (this.gl) this.gl.destroy();
  }

  setData(sites, arcs) {
    const at = new Map(), had = new Map(this.arcs.map(a => [a.key, a]));
    this.sites = sites.map(s => { const x = { ...s, v: vec(s.lat, s.lon) }; at.set(s.key, x); return x; });
    this.arcs = arcs.map(a => {
      const old = had.get(a.key); // a.flow counts crossings: a new latency changes the speed, not the place
      return { ...a, pts: old ? old.pts : arcPoints(at.get(a.a).v, at.get(a.b).v), flow: old ? old.flow : hash(a.key) };
    });
    this.arcs.forEach((a, i) => {
      if (!this.born.has(a.key)) this.born.set(a.key, this.fresh && !this.still ? this.time + 0.9 + i * Math.min(0.09, 1.5 / arcs.length) : -9);
    });
    if (this.arcs.length) this.fresh = false;
    if (this.gl) this.gl.setArcs(this.arcs);
  }

  // select highlights a site or an arc ({ kind, key } or null) and flies the
  // camera to it.
  select(sel) {
    this.selected = sel;
    const s = sel && (sel.kind === 'site' ? this.sites : this.arcs).find(x => x.key === sel.key);
    if (!s) return;
    const v = sel.kind === 'site' ? s.v : s.pts[s.pts.length >> 1], z = this.view.zoom;
    let zoom = Math.max(z, 1.5);
    if (sel.kind === 'arc') {
      const a = s.pts[0], b = s.pts[s.pts.length - 1];
      zoom = clamp(0.8 / Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]), 0.95, Math.max(z, 3));
    }
    this.flyTo(Math.atan2(v[0], v[2]) / RAD, Math.asin(clamp(v[1] / Math.hypot(...v), -1, 1)) / RAD, zoom);
  }
  flyTo(lon, lat, zoom) {
    this.speed.lon = this.speed.lat = 0;
    this.target = { lon, lat: clamp(lat, -70, 70), zoom, rate: 3.6 };
    this.touched = performance.now();
  }
  highlight(sel) { this.hover = sel; this.touched = performance.now(); }
  // setInset says how much of the stage's edges is covered: the globe moves to
  // the middle of what is left.
  setInset(top, right, bottom) { this.inset = { top, right, bottom }; }

  zoomBy(f) {
    const z = clamp((this.target && this.target.zoom || this.view.zoom) * f, MIN_ZOOM, MAX_ZOOM);
    this.target = { ...(this.target || { rate: 9 }), zoom: z };
    this.touched = performance.now();
  }

  resize() {
    const dpr = Math.min(2, devicePixelRatio || 1), { clientWidth: w, clientHeight: h } = this.canvas;
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.scene.width = Math.round(w * dpr * this.sharp);
    this.scene.height = Math.round(h * dpr * this.sharp);
    if (w) this.draw();
  }

  // ---- pointer ----

  at(e) { const r = this.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  span() { const [a, b] = [...this.pointers.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]); }
  down(e) {
    const [x, y] = this.at(e);
    this.pointers.set(e.pointerId, [x, y]);
    this.canvas.setPointerCapture(e.pointerId);
    this.touched = performance.now();
    this.speed.lon = this.speed.lat = 0;
    if (this.pointers.size === 2) { this.drag = null; this.pinch = this.span(); return; }
    // What a click means is decided here: the hand may slip before it lets go.
    this.drag = { x, y, x0: x, y0: y, moving: false, hit: this.hit(x, y), t: this.touched };
  }
  move(e) {
    const [x, y] = this.at(e), now = performance.now();
    this.touched = now;
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, [x, y]);
    if (this.pointers.size === 2) {
      const d = this.span();
      this.view.zoom = clamp(this.view.zoom * d / (this.pinch || d), MIN_ZOOM, MAX_ZOOM);
      this.target = null;
      this.pinch = d;
      return;
    }
    const d = this.drag;
    if (!d) { if (!this.pointers.size) this.setHover(this.hit(x, y), x, y); return; }
    if (!d.moving) {
      if (Math.hypot(x - d.x0, y - d.y0) <= SLOP) return;
      d.moving = true;
      this.target = null;
      this.setHover(null);
    }
    // The ground under the pointer moves with it.
    const k = (EYE - 1) / EYE / this.r / RAD, dlon = -(x - d.x) * k, dlat = (y - d.y) * k;
    this.view.lon += dlon;
    this.view.lat = clamp(this.view.lat + dlat, -80, 80);
    const dt = Math.max(1, now - d.t) / 1000, mix = Math.min(1, dt * 20);
    this.speed.lon += (dlon / dt - this.speed.lon) * mix;
    this.speed.lat += (dlat / dt - this.speed.lat) * mix;
    d.x = x; d.y = y; d.t = now;
  }
  up(e) {
    const d = this.drag;
    this.pointers.delete(e.pointerId);
    this.drag = null;
    this.touched = performance.now();
    if (!d || !d.moving || this.still || this.touched - d.t > 60) this.speed.lon = this.speed.lat = 0; // held, not thrown
    if (d && !d.moving) this.onPick(d.hit);
  }
  setHover(hit, x, y) {
    this.hover = hit;
    this.canvas.classList.toggle('over', !!hit);
    this.onHover(hit, x, y);
  }

  // hit is what is under the pointer. Right on a site it is the site; near
  // one, whichever is closer: a short arc lies wholly within reach of its ends.
  hit(x, y) {
    let best = null, near = 14;
    for (const s of this.sites) {
      const d = s.front ? Math.hypot(s.x - x, s.y - y) : Infinity;
      if (d < near) { near = d; best = { kind: 'site', key: s.key }; }
    }
    if (best && near <= 7) return best;
    near = Math.min(near, 9);
    for (const a of this.arcs) {
      const p = a.screen || [];
      for (let i = 1; i < p.length; i++) {
        if (!p[i - 1][2] || !p[i][2]) continue;
        const [x0, y0] = p[i - 1], [x1, y1] = p[i], dx = x1 - x0, dy = y1 - y0;
        const t = clamp(((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy || 1), 0, 1);
        const d = Math.hypot(x0 + t * dx - x, y0 + t * dy - y);
        if (d < near) { near = d; best = { kind: 'arc', key: a.key }; }
      }
    }
    return best;
  }

  // ---- drawing ----

  tick(now) {
    this.frame = requestAnimationFrame(t => this.tick(t));
    const gap = now - this.last, dt = Math.min(0.1, gap / 1000), v = this.view, g = this.target, s = this.speed;
    this.last = now;
    if (!this.w) return;
    this.dt = dt;
    if (g) {
      const k = this.still ? 1 : 1 - Math.exp(-dt * g.rate);
      let left = 0;
      if (g.lon != null) {
        const dlon = wrap(g.lon - v.lon), dlat = g.lat - v.lat;
        v.lon += dlon * k; v.lat += dlat * k;
        left = Math.abs(dlon) + Math.abs(dlat);
      }
      if (g.zoom) { const r = Math.log(g.zoom / v.zoom); v.zoom *= Math.exp(r * k); left += Math.abs(r) * 30; }
      if (left < 0.05) this.target = null;
    } else if (Math.abs(s.lon) + Math.abs(s.lat) > 0.5 && !this.drag) {
      v.lon += s.lon * dt; v.lat = clamp(v.lat + s.lat * dt, -80, 80);
      s.lon *= Math.exp(-dt * 2.6); s.lat *= Math.exp(-dt * 2.6);
    }
    if ((!g || g.lon == null) && v.spin && !this.drag && !this.hover && !this.selected && now - this.touched > IDLE) v.lon += SPIN * dt;
    const k = this.still ? 1 : 1 - Math.exp(-dt * 5);
    this.off.x += (this.inset.right / 2 - this.off.x) * k;
    this.off.y += ((this.inset.bottom - this.inset.top) / 2 - this.off.y) * k;
    if (!this.still) {
      this.time += dt;
      // The speed of the light is the latency: a crossing takes 25 times the
      // round trip.
      for (const a of this.arcs) if (a.ms != null) a.flow += dt / clamp(a.ms * 0.025, 0.7, 6);
    }
    this.adapt(gap);
    this.draw();
  }

  // adapt draws the scene with fewer pixels when the machine can't keep up:
  // a lower resolution is less of a loss than a jerky globe.
  adapt(gap) {
    if (gap > 400) return; // the tab was away
    this.slow = clamp(this.slow + (gap > 40 ? 1 : -1), 0, 40);
    if (this.slow < 40 || this.sharp <= 0.4 || !this.gl) return;
    this.sharp *= 0.75;
    this.slow = 0;
    this.resize();
  }

  // project puts a point on the screen: [x, y, visible, depth]. The planet
  // hides what the way from the point to the eye would pass through it for.
  project(p) {
    const x = p[0] * this.cosA - p[2] * this.sinA, z1 = p[0] * this.sinA + p[2] * this.cosA;
    const y = p[1] * this.cosB - z1 * this.sinB, z = p[1] * this.sinB + z1 * this.cosB;
    const n = Math.hypot(x, y, EYE - z), b = (-x * x - y * y + z * (EYE - z)) / n, k = this.r * EYE / (EYE - z);
    return [this.cx + k * x, this.cy - k * y, b > -0.02 || b * b - (x * x + y * y + z * z) + 1 < 0, z];
  }

  draw() {
    const { ctx, w, h, view, dpr } = this;
    this.r = Math.min(h * 0.36, w * 0.42) * view.zoom;
    this.cx = w / 2 - this.off.x; this.cy = h / 2 - this.off.y;
    const sa = this.sinA = Math.sin(view.lon * RAD), ca = this.cosA = Math.cos(view.lon * RAD);
    const sb = this.sinB = Math.sin(view.lat * RAD), cb = this.cosB = Math.cos(view.lat * RAD);
    const focus = this.selected || this.hover, over = this.hover && this.hover.kind === 'arc' && this.hover.key;
    for (const s of this.sites) {
      const p = this.project(s.v);
      s.x = p[0]; s.y = p[1]; s.front = p[3] > 1 / EYE + 0.02;
    }
    for (const a of this.arcs) {
      a.screen = a.pts.map(p => this.project(p));
      a.lit = !focus || a.key === over || (focus.kind === 'arc' ? a.key === focus.key : a.a === focus.key || a.b === focus.key);
      const t = clamp((this.time - this.born.get(a.key)) / 1.3, 0, 1);
      a.grow = 1 - (1 - t) ** 3;
      // Arcs brighten and dim over a moment, not at once.
      const to = !a.lit ? 0.1 : focus ? 1.35 : 0.85, k = this.still ? 1 : Math.min(1, (this.dt || 0) * 8);
      a.glow = a.glow == null ? to : a.glow + (to - a.glow) * k;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (this.gl) {
      const q = this.scene.width / w;
      this.gl.draw({ rot: [ca, -sa * sb, sa * cb, 0, cb, sb, -sa, -ca * sb, ca * cb], x: this.cx * q, y: this.cy * q, r: this.r * q },
        sunAt(Date.now()), this.time, q, this.arcs.map(a => ({ key: a.key, color: this.light[a.level], lit: a.glow, flow: a.flow,
          move: a.ms != null && !this.still, grow: a.grow, dash: Math.max(3, Math.round(a.pts.length / 5)) })));
    } else {
      this.drawPlain();
    }
    for (const s of this.sites) if (s.front) this.drawSite(s, focus);
    this.drawLabels(focus);
  }

  // drawPlain is the globe without WebGL.
  drawPlain() {
    const { ctx, cx, cy, r } = this, R = r * EYE / Math.sqrt(EYE * EYE - 1);
    const sea = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R);
    sea.addColorStop(0, '#071326'); sea.addColorStop(0.85, '#0a1f3d'); sea.addColorStop(1, '#1b5f96');
    ctx.fillStyle = sea;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.fill();
    ctx.lineJoin = 'round';
    const line = (pts, seen) => {
      ctx.beginPath();
      pts.forEach((p, i) => { if (i && seen(p) && seen(pts[i - 1])) { ctx.moveTo(pts[i - 1][0], pts[i - 1][1]); ctx.lineTo(p[0], p[1]); } });
      ctx.stroke();
    };
    ctx.strokeStyle = 'rgba(125,211,252,.55)'; ctx.lineWidth = 0.8;
    this.coast3 ||= coast.map(l => { const o = []; for (let i = 0; i < l.length; i += 2) o.push(vec(l[i], l[i + 1])); return o; });
    for (const l of this.coast3) line(l.map(p => this.project(p)), p => p[3] > 1 / EYE);
    for (const a of this.arcs) {
      ctx.strokeStyle = this.colors[a.level]; ctx.globalAlpha = Math.min(0.9, a.glow); ctx.lineWidth = 1.6;
      line(a.screen, p => p[2]);
      if (a.ms == null || this.still || !a.lit) continue;
      const p = a.screen[Math.floor(a.flow % 1 * a.screen.length)];
      if (!p[2]) continue;
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(p[0], p[1], 2, 0, 2 * Math.PI); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  // ring traces a circle lying on the ground around a site, rad pixels wide.
  ring(s, rad) {
    const { ctx } = this, v = s.v, flat = Math.hypot(v[0], v[2]) || 1;
    const e = [v[2] / flat, 0, -v[0] / flat], n = [v[1] * e[2], v[2] * e[0] - v[0] * e[2], -v[1] * e[0]], q = rad / this.r;
    ctx.beginPath();
    for (let i = 0; i <= 28; i++) {
      const c = Math.cos(i / 14 * Math.PI) * q, d = Math.sin(i / 14 * Math.PI) * q;
      const p = this.project([0, 1, 2].map(j => v[j] + e[j] * c + n[j] * d));
      ctx.lineTo(p[0], p[1]);
    }
  }

  drawSite(s, focus) {
    const { ctx } = this, color = s.down ? this.colors[4] : '#7dd3fc';
    const on = [this.hover, this.selected].some(x => x && x.kind === 'site' && x.key === s.key);
    const dim = focus && !on && !this.arcs.some(a => a.lit && (a.a === s.key || a.b === s.key)) ? 0.4 : 1;
    ctx.strokeStyle = color;
    const size = on ? 1.5 : 1;
    if (!this.still) {
      for (const o of [0, 0.5]) {
        const t = (this.time * 0.42 + hash(s.key) + o) % 1;
        ctx.globalAlpha = 0.7 * (1 - t) ** 1.5 * dim;
        ctx.lineWidth = 1.4;
        this.ring(s, (5 + 19 * t) * size); ctx.stroke();
      }
    }
    ctx.globalAlpha = 0.85 * dim;
    ctx.lineWidth = 1.2;
    this.ring(s, 7 * size); ctx.stroke();
    const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, 13 * size);
    g.addColorStop(0, color); g.addColorStop(0.3, color + '66'); g.addColorStop(1, color + '00');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(s.x, s.y, 13 * size, 0, 2 * Math.PI); ctx.fill();
    ctx.globalAlpha = dim;
    ctx.fillStyle = s.down ? '#fecaca' : '#fff';
    ctx.beginPath(); ctx.arc(s.x, s.y, 2.6 * size, 0, 2 * Math.PI); ctx.fill();
    ctx.globalAlpha = 1;
  }

  // Labels take the first free spot of a few. The ones shown go first and
  // try the spot they are in, so labels don't jump while the globe turns.
  drawLabels(focus) {
    const { ctx, w, h } = this, want = [];
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    for (const s of this.sites) {
      if (!s.front) continue;
      const badge = s.count > 1 ? String(s.count) : '', bw = badge ? ctx.measureText(badge).width + 10 : 0;
      const tw = ctx.measureText(s.label).width + 28 + (badge ? bw + 5 : 0), g = 16;
      const own = focus && focus.kind === 'site' && focus.key === s.key;
      const linked = !focus || own || this.arcs.some(a => a.lit && (a.a === s.key || a.b === s.key));
      want.push({ key: 's' + s.key, text: s.label, tw, th: 24, badge, bw, own, site: true, down: s.down, rank: own ? 0 : linked ? 1 : 3,
        slots: [[s.x + g + tw / 2, s.y], [s.x - g - tw / 2, s.y], [s.x + 8 + tw / 2, s.y - 23], [s.x + 8 + tw / 2, s.y + 23],
          [s.x - 8 - tw / 2, s.y - 23], [s.x - 8 - tw / 2, s.y + 23], [s.x, s.y - 28], [s.x, s.y + 28],
          [s.x + 14 + tw / 2, s.y - 46], [s.x + 14 + tw / 2, s.y + 46], [s.x - 14 - tw / 2, s.y - 46], [s.x - 14 - tw / 2, s.y + 46]] });
    }
    for (const a of this.arcs) {
      if (!a.lit || a.grow < 1) continue;
      const p = a.screen, slots = [0.5, 0.4, 0.6, 0.3, 0.7].map(t => p[Math.round(t * (p.length - 1))]).map(q => q[2] ? q : null);
      // An arc shorter than its own label has no room for one, unless asked for.
      const len = Math.hypot(p[0][0] - p[p.length - 1][0], p[0][1] - p[p.length - 1][1]);
      const tw = ctx.measureText(a.text).width + 12;
      if (!focus && len < tw * 1.3) continue;
      want.push({ key: 'a' + a.key, text: a.text, tw, th: 18, rank: focus ? 0.5 : 2, color: this.colors[a.level], slots });
    }
    const shown = k => (this.labels.get(k) || { alpha: 0 }).alpha > 0;
    want.sort((a, b) => a.rank - b.rank || shown(b.key) - shown(a.key));
    const taken = this.sites.filter(s => s.front).map(s => [s.x - 6, s.y - 6, s.x + 6, s.y + 6]);
    const right = w - this.inset.right, bottom = h - this.inset.bottom;
    const free = b => b[0] > 2 && b[1] > this.inset.top && b[2] < right - 2 && b[3] < bottom - 2 &&
      !taken.some(t => b[0] < t[2] + 2 && b[2] > t[0] - 2 && b[1] < t[3] + 2 && b[3] > t[1] - 2);
    const step = this.still ? 1 : (this.dt || 0) * 5, seen = new Set();
    for (const l of want) {
      const st = this.labels.get(l.key) || { alpha: 0, slot: 0 };
      const order = [st.slot, ...l.slots.keys()].filter((s, i, arr) => arr.indexOf(s) === i);
      const box = s => { const q = l.slots[s]; return q && [q[0] - l.tw / 2, q[1] - l.th / 2, q[0] + l.tw / 2, q[1] + l.th / 2]; };
      const slot = order.find(s => { const b = box(s); return b && free(b); });
      if (slot === undefined) continue; // no room: fades out by not being seen
      const b = box(slot), y = b[1] + l.th / 2;
      taken.push(b);
      seen.add(l.key);
      st.alpha = slot === st.slot ? Math.min(1, st.alpha + step) : step;
      st.slot = slot;
      this.labels.set(l.key, st);
      ctx.globalAlpha = st.alpha * (l.rank === 3 ? 0.4 : 1);
      ctx.fillStyle = l.site ? 'rgba(6,14,28,.74)' : 'rgba(3,8,18,.72)';
      ctx.beginPath(); ctx.roundRect(b[0], b[1], l.tw, l.th, l.site ? 7 : 9); ctx.fill();
      if (!l.site) {
        ctx.fillStyle = l.color;
        ctx.fillText(l.text, b[0] + 6, y + 0.5);
        continue;
      }
      ctx.strokeStyle = l.own ? '#7dd3fc' : 'rgba(125,190,240,.26)';
      ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = l.down ? this.colors[4] : this.colors[0];
      ctx.beginPath(); ctx.arc(b[0] + 11, y, 3, 0, 2 * Math.PI); ctx.fill();
      ctx.fillStyle = '#e8f3ff';
      ctx.fillText(l.text, b[0] + 20, y + 0.5);
      if (!l.badge) continue;
      ctx.fillStyle = 'rgba(56,189,248,.2)';
      ctx.beginPath(); ctx.roundRect(b[2] - l.bw - 6, y - 8, l.bw, 16, 5); ctx.fill();
      ctx.fillStyle = '#7dd3fc';
      ctx.fillText(l.badge, b[2] - l.bw - 1, y + 0.5);
    }
    for (const k of this.labels.keys()) if (!seen.has(k)) this.labels.delete(k);
    ctx.globalAlpha = 1;
  }
}

// hash is a stable number in [0, 1) for a key, to keep animations out of step.
function hash(s) {
  let x = 2166136261;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  return (x >>> 0) / 4294967296;
}
