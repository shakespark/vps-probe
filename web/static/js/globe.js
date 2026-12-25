// A rotating globe on a 2D canvas: dotted land, sites, and an arc for every
// pair of sites with light running along it. Orthographic projection: a
// point's screen position is just its rotated x and y, so there is no need
// for WebGL or a 3D library.
//
// The caller gives sites { key, lat, lon, label, down } and arcs { key, a, b
// (site keys), ms, level (0 good .. 4 bad), text }. Labels may hold names
// from agents: they are drawn as canvas text.

import { STEP, UNIT, DOTS, COAST } from './land.js';

const RAD = Math.PI / 180;
const SPIN = 5 * RAD;      // per second
const IDLE = 2500;         // ms without the pointer before it spins again
const MAX_ZOOM = 6;
const SLOP = 6;            // px a click may wander before it is a drag
const FONT = '12px system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function vec(lat, lon) {
  const c = Math.cos(lat * RAD);
  return [c * Math.sin(lon * RAD), Math.sin(lat * RAD), c * Math.cos(lon * RAD)];
}

const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

// The land dots as x, y, z triples; the grid is the one in globe_land.mjs.
function landDots() {
  const bits = bytes(DOTS), out = [];
  let i = 0;
  for (let lat = -90 + STEP / 2; lat < 90; lat += STEP) {
    const n = Math.max(1, Math.round(360 * Math.cos(lat * RAD) / STEP));
    for (let k = 0; k < n; k++, i++) {
      if (bits[i >> 3] >> (i & 7) & 1) out.push(...vec(lat, -180 + (k + 0.5) * 360 / n));
    }
  }
  return Float32Array.from(out);
}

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
    for (let k = 0; k < n; k++) { x += next(); y += next(); pts.push(...vec(y * UNIT, x * UNIT)); }
    lines.push(Float32Array.from(pts));
  }
  return lines;
}

let land = null; // decoded once, on the first visit to the page

// arcPoints is the great circle from a to b, lifted off the ground in the
// middle: the farther apart, the higher.
function arcPoints(a, b) {
  const angle = Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1));
  const n = Math.max(16, Math.ceil(angle / RAD / 1.5)), lift = 0.02 + 0.16 * angle;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, s = Math.sin(angle) || 1;
    const p = angle > 3.1 ? 1 - t : Math.sin((1 - t) * angle) / s, q = angle > 3.1 ? t : Math.sin(t * angle) / s;
    const h = 1 + lift * Math.sin(Math.PI * t);
    out.push([0, 1, 2].map(k => (a[k] * p + b[k] * q) * h));
  }
  return out;
}

export class Globe {
  // view { lon, lat, zoom, spin } is the caller's and is kept up to date, so
  // a page built again shows the globe as it was left.
  constructor(canvas, view, { onHover, onPick }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.view = view;
    this.onHover = onHover;
    this.onPick = onPick;
    this.sites = [];
    this.arcs = [];
    this.labels = new Map(); // key -> { alpha, slot }: labels fade instead of blinking
    this.hover = null;       // { kind: 'site' | 'arc', key }
    this.selected = null;
    this.target = null;      // where the view is turning to
    this.touched = -Infinity;
    this.drag = null;
    this.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.last = 0;
    this.time = 0;
    land ||= { dots: landDots(), coast: coastLines() };
    const css = getComputedStyle(canvas);
    this.colors = [0, 1, 2, 3, 4].map(i => css.getPropertyValue('--g' + i).trim());
    this.stars = Array.from({ length: 140 }, (_, i) => {
      const r = k => { const v = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return v - Math.floor(v); };
      return [r(1), r(2), 0.15 + 0.5 * r(3), r(4) > 0.85 ? 2 : 1];
    });

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    const on = (type, fn, opt) => canvas.addEventListener(type, fn, opt);
    on('pointerdown', e => this.down(e));
    on('pointermove', e => this.move(e));
    on('pointerup', e => this.up(e));
    on('pointercancel', () => { this.drag = null; });
    on('pointerleave', () => { if (!this.drag) this.setHover(null); });
    on('wheel', e => { e.preventDefault(); this.zoomBy(Math.exp(-clamp(e.deltaY, -120, 120) * 0.0025)); }, { passive: false });
    this.frame = requestAnimationFrame(t => this.tick(t));
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.ro.disconnect();
  }

  setData(sites, arcs) {
    const at = new Map();
    this.sites = sites.map(s => { const x = { ...s, v: vec(s.lat, s.lon) }; at.set(s.key, x); return x; });
    this.arcs = arcs.map(a => ({ ...a, pts: arcPoints(at.get(a.a).v, at.get(a.b).v), phase: hash(a.key) }));
  }

  // select highlights a site or an arc ({ kind, key } or null) and turns the
  // globe to it.
  select(sel) {
    this.selected = sel;
    const s = sel && (sel.kind === 'site' ? this.sites : this.arcs).find(x => x.key === sel.key);
    if (!s) { this.target = null; return; }
    const v = sel.kind === 'site' ? s.v : s.pts[s.pts.length >> 1];
    this.turnTo(Math.atan2(v[0], v[2]) / RAD, Math.asin(clamp(v[1] / Math.hypot(...v), -1, 1)) / RAD);
  }
  turnTo(lon, lat) { this.target = { lon, lat: clamp(lat, -70, 70) }; }
  highlight(sel) { this.hover = sel; this.touched = performance.now(); }

  zoomBy(f) {
    this.view.zoom = clamp(this.view.zoom * f, 0.7, MAX_ZOOM);
    this.touched = performance.now();
  }

  resize() {
    const dpr = Math.min(2, devicePixelRatio || 1), { clientWidth: w, clientHeight: h } = this.canvas;
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    if (w) this.draw();
  }

  // ---- pointer ----

  at(e) { const r = this.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  down(e) {
    const [x, y] = this.at(e);
    // What a click means is decided here: the hand may slip before it lets go.
    this.drag = { x, y, x0: x, y0: y, moving: false, hit: this.hit(x, y) };
    this.canvas.setPointerCapture(e.pointerId);
    this.touched = performance.now();
  }
  move(e) {
    const [x, y] = this.at(e);
    this.touched = performance.now();
    const d = this.drag;
    if (!d) { this.setHover(this.hit(x, y), x, y); return; }
    if (!d.moving) {
      if (Math.hypot(x - d.x0, y - d.y0) <= SLOP) return;
      d.moving = true;
      this.target = null;
      this.setHover(null);
    }
    this.view.lon -= (x - d.x) / this.r / RAD;
    this.view.lat = clamp(this.view.lat + (y - d.y) / this.r / RAD, -80, 80);
    d.x = x; d.y = y;
  }
  up(e) {
    const d = this.drag;
    this.drag = null;
    this.touched = performance.now();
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
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (!this.w) return;
    this.dt = dt;
    const v = this.view;
    if (this.target) {
      const k = this.still ? 1 : 1 - Math.exp(-dt * 5);
      const dlon = ((this.target.lon - v.lon) % 360 + 540) % 360 - 180, dlat = this.target.lat - v.lat;
      v.lon += dlon * k; v.lat += dlat * k;
      if (Math.abs(dlon) + Math.abs(dlat) < 0.05) this.target = null;
    } else if (v.spin && !this.drag && !this.hover && !this.selected && now - this.touched > IDLE) {
      v.lon += SPIN / RAD * dt;
    }
    if (!this.still) this.time += dt;
    this.draw();
  }

  // project rotates a point into view: [x, y, visible, depth]. What is
  // behind the globe is hidden unless it sticks out past the rim.
  project(p) {
    const x = p[0] * this.cosA - p[2] * this.sinA, z1 = p[0] * this.sinA + p[2] * this.cosA;
    const y = p[1] * this.cosB - z1 * this.sinB, z = p[1] * this.sinB + z1 * this.cosB;
    return [this.cx + this.r * x, this.cy - this.r * y, z > 0 || x * x + y * y > 1, z];
  }

  draw() {
    const { ctx, w, h, view } = this;
    this.r = Math.min(w, h) * 0.4 * view.zoom;
    this.cx = w / 2; this.cy = h / 2;
    this.sinA = Math.sin(view.lon * RAD); this.cosA = Math.cos(view.lon * RAD);
    this.sinB = Math.sin(view.lat * RAD); this.cosB = Math.cos(view.lat * RAD);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.drawSphere();
    this.drawLand();
    const focus = this.selected || this.hover;
    const lit = a => !focus || (focus.kind === 'arc' ? a.key === focus.key : a.a === focus.key || a.b === focus.key)
      || !!this.hover && this.hover.kind === 'arc' && a.key === this.hover.key;
    for (const s of this.sites) {
      const p = this.project(s.v);
      s.x = p[0]; s.y = p[1]; s.front = p[3] > 0.02;
    }
    for (const a of this.arcs) { a.screen = a.pts.map(p => this.project(p)); a.lit = lit(a); }
    ctx.lineCap = 'round';
    for (const a of this.arcs) if (!a.lit) this.drawArc(a);
    for (const a of this.arcs) if (a.lit) this.drawArc(a);
    for (const s of this.sites) if (s.front) this.drawSite(s);
    this.drawLabels(focus);
  }

  drawSphere() {
    const { ctx, cx, cy, r, w, h } = this;
    ctx.fillStyle = '#cbd5e1';
    for (const [x, y, alpha, size] of this.stars) {
      ctx.globalAlpha = alpha;
      ctx.fillRect(x * w, y * h, size, size);
    }
    ctx.globalAlpha = 1;
    const halo = ctx.createRadialGradient(cx, cy, r * 0.96, cx, cy, r * 1.22);
    halo.addColorStop(0, 'rgba(96,165,250,.42)');
    halo.addColorStop(0.25, 'rgba(59,130,246,.16)');
    halo.addColorStop(1, 'rgba(59,130,246,0)');
    ctx.fillStyle = halo;
    ctx.beginPath(); ctx.arc(cx, cy, r * 1.22, 0, 2 * Math.PI); ctx.fill();
    const sea = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r);
    sea.addColorStop(0, '#17305c');
    sea.addColorStop(0.6, '#0d1d3b');
    sea.addColorStop(1, '#091329');
    ctx.fillStyle = sea;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.fill();
    ctx.strokeStyle = 'rgba(147,197,253,.35)';
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  drawLand() {
    const { ctx, cx, cy, r, w, h, sinA, cosA, sinB, cosB } = this;
    // Dots in a few steps of brightness, dimmer toward the rim: a fill style
    // per dot would be slow.
    const d = land.dots, size = clamp(r * STEP * RAD * 0.42, 0.9, 5), shades = [[], [], []];
    for (let i = 0; i < d.length; i += 3) {
      const z1 = d[i] * sinA + d[i + 2] * cosA, z = d[i + 1] * sinB + z1 * cosB;
      if (z <= 0.03) continue;
      const x = cx + r * (d[i] * cosA - d[i + 2] * sinA), y = cy - r * (d[i + 1] * cosB - z1 * sinB);
      if (x < -5 || y < -5 || x > w + 5 || y > h + 5) continue;
      shades[z < 0.3 ? 0 : z < 0.6 ? 1 : 2].push(x, y);
    }
    shades.forEach((s, i) => {
      ctx.fillStyle = ['rgba(125,165,225,.22)', 'rgba(125,165,225,.4)', 'rgba(140,180,240,.56)'][i];
      ctx.beginPath();
      for (let k = 0; k < s.length; k += 2) {
        ctx.moveTo(s[k] + size / 2, s[k + 1]);
        ctx.arc(s[k], s[k + 1], size / 2, 0, 2 * Math.PI);
      }
      ctx.fill();
    });
    ctx.strokeStyle = 'rgba(147,197,253,.38)';
    ctx.lineWidth = 0.8;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const l of land.coast) {
      let pen = false;
      for (let i = 0; i < l.length; i += 3) {
        const z1 = l[i] * sinA + l[i + 2] * cosA;
        if (l[i + 1] * sinB + z1 * cosB <= 0) { pen = false; continue; }
        const x = cx + r * (l[i] * cosA - l[i + 2] * sinA), y = cy - r * (l[i + 1] * cosB - z1 * sinB);
        if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        pen = true;
      }
    }
    ctx.stroke();
  }

  drawArc(a) {
    const { ctx } = this, p = a.screen, n = p.length - 1;
    ctx.strokeStyle = this.colors[a.level];
    ctx.globalAlpha = a.lit ? 0.55 : 0.12;
    ctx.lineWidth = a.lit ? 1.6 : 1;
    ctx.beginPath();
    for (let i = 1; i <= n; i++) {
      if (!p[i - 1][2] || !p[i][2]) continue;
      ctx.moveTo(p[i - 1][0], p[i - 1][1]);
      ctx.lineTo(p[i][0], p[i][1]);
    }
    ctx.stroke();
    // Light runs both ways, and its speed is the latency: a crossing takes
    // 25 times the round trip. Nothing gets through a dead link.
    if (a.lit && !this.still && a.ms != null) {
      const cross = clamp(a.ms * 0.025, 0.7, 6), t = (this.time / cross + a.phase) % 1;
      this.drawPulse(p, t, 1);
      this.drawPulse(p, (t + 0.5) % 1, -1);
    }
    ctx.globalAlpha = 1;
  }

  // drawPulse is a dot at t of the way along the points, with a fading tail.
  drawPulse(p, t, dir) {
    const { ctx } = this, n = p.length - 1, at = u => {
      const f = (dir > 0 ? u : 1 - u) * n, i = Math.min(n - 1, Math.floor(f)), k = f - i;
      return p[i][2] && p[i + 1][2] ? [p[i][0] + (p[i + 1][0] - p[i][0]) * k, p[i][1] + (p[i + 1][1] - p[i][1]) * k] : null;
    };
    const TAIL = 0.22, PARTS = 9;
    for (let i = 0; i < PARTS; i++) {
      const u0 = t - TAIL * (1 - i / PARTS), u1 = t - TAIL * (1 - (i + 1) / PARTS);
      if (u0 < 0) continue;
      const q = at(u0), s = at(u1);
      if (!q || !s) continue;
      ctx.globalAlpha = 0.9 * ((i + 1) / PARTS) ** 1.5;
      ctx.lineWidth = 1 + 1.6 * (i + 1) / PARTS;
      ctx.beginPath(); ctx.moveTo(q[0], q[1]); ctx.lineTo(s[0], s[1]); ctx.stroke();
    }
    const head = at(t);
    if (!head) return;
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(head[0], head[1], 1.7, 0, 2 * Math.PI); ctx.fill();
  }

  drawSite(s) {
    const { ctx } = this, color = s.down ? this.colors[4] : '#e0f2fe';
    const on = [this.hover, this.selected].some(x => x && x.kind === 'site' && x.key === s.key);
    ctx.strokeStyle = ctx.fillStyle = color;
    if (!this.still) {
      const t = (this.time * 0.5 + hash(s.key)) % 1;
      ctx.globalAlpha = 0.5 * (1 - t);
      ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(s.x, s.y, 4 + 10 * t, 0, 2 * Math.PI); ctx.stroke();
    }
    ctx.globalAlpha = 0.25;
    ctx.beginPath(); ctx.arc(s.x, s.y, on ? 10 : 7, 0, 2 * Math.PI); ctx.fill();
    ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.arc(s.x, s.y, on ? 4.5 : 3.5, 0, 2 * Math.PI); ctx.fill();
  }

  // Labels take the first free spot of a few. The ones shown go first and
  // try the spot they are in, so labels don't jump while the globe turns.
  drawLabels(focus) {
    const { ctx, w, h } = this, want = [];
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    for (const s of this.sites) {
      if (!s.front) continue;
      const tw = ctx.measureText(s.label).width + 12;
      const own = focus && focus.kind === 'site' && focus.key === s.key;
      const linked = !focus || own || this.arcs.some(a => a.lit && (a.a === s.key || a.b === s.key));
      want.push({ key: 's' + s.key, text: s.label, tw, rank: own ? 0 : linked ? 1 : 3, color: s.down ? this.colors[4] : '#f1f5f9',
        slots: [[s.x + 9 + tw / 2, s.y], [s.x - 9 - tw / 2, s.y], [s.x, s.y - 19], [s.x, s.y + 19],
          [s.x + 6 + tw / 2, s.y - 17], [s.x + 6 + tw / 2, s.y + 17], [s.x - 6 - tw / 2, s.y - 17], [s.x - 6 - tw / 2, s.y + 17]] });
    }
    for (const a of this.arcs) {
      if (!a.lit) continue;
      const p = a.screen, slots = [0.5, 0.4, 0.6, 0.3, 0.7].map(t => p[Math.round(t * (p.length - 1))]).map(q => q[2] ? q : null);
      // An arc shorter than its own label has no room for one, unless asked for.
      const len = Math.hypot(p[0][0] - p[p.length - 1][0], p[0][1] - p[p.length - 1][1]);
      const tw = ctx.measureText(a.text).width + 12;
      if (!focus && len < tw) continue;
      want.push({ key: 'a' + a.key, text: a.text, tw, rank: focus ? 0.5 : 2, color: this.colors[a.level], slots, pill: true });
    }
    const shown = k => (this.labels.get(k) || { alpha: 0 }).alpha > 0;
    want.sort((a, b) => a.rank - b.rank || shown(b.key) - shown(a.key));
    const taken = this.sites.filter(s => s.front).map(s => [s.x - 5, s.y - 5, s.x + 5, s.y + 5]);
    const free = b => b[0] > 2 && b[1] > 2 && b[2] < w - 2 && b[3] < h - 2 &&
      !taken.some(t => b[0] < t[2] && b[2] > t[0] && b[1] < t[3] && b[3] > t[1]);
    const step = this.still ? 1 : (this.dt || 0) * 5, seen = new Set();
    for (const l of want) {
      const st = this.labels.get(l.key) || { alpha: 0, slot: 0 };
      const order = [st.slot, ...l.slots.keys()].filter((s, i, arr) => arr.indexOf(s) === i);
      const box = s => { const q = l.slots[s]; return q && [q[0] - l.tw / 2, q[1] - 9, q[0] + l.tw / 2, q[1] + 9]; };
      const slot = order.find(s => { const b = box(s); return b && free(b); });
      if (slot === undefined) continue; // no room: fades out by not being seen
      const b = box(slot);
      taken.push(b);
      seen.add(l.key);
      st.alpha = slot === st.slot ? Math.min(1, st.alpha + step) : step;
      st.slot = slot;
      this.labels.set(l.key, st);
      ctx.globalAlpha = st.alpha * (l.rank === 3 ? 0.35 : 1);
      ctx.fillStyle = l.pill ? 'rgba(8,15,32,.82)' : 'rgba(8,15,32,.55)';
      ctx.beginPath(); ctx.roundRect(b[0], b[1], l.tw, 18, 9); ctx.fill();
      ctx.fillStyle = l.color;
      ctx.fillText(l.text, b[0] + 6, b[1] + 9.5);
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
