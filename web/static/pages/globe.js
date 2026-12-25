// The globe: where the nodes are and the latency between places.

import { api, enc } from '../js/api.js';
import { h, cls, seg, empty } from '../js/dom.js';
import { fmtMs, fmtPct } from '../js/format.js';
import { Globe } from '../js/globe.js';
import { placeName, placeOf } from '../js/places.js';
import { go } from '../js/router.js';
import { WINDOWS, latLevel, linkHref } from './ping.js';

const DEFAULTS = { window: '5m' };
const SAME_PLACE = 0.6; // degrees (~60 km): nodes this close are one dot

// How the globe was left, for coming back to the page: the page is built
// again on every visit, change of window and change of theme.
let view = null;
const SPIN_KEY = 'vps-probe.globe.spin';

// The parts of the world the camera can fly to, first match wins:
// [name, south, north, west, east]. Only those with nodes are offered.
const REGIONS = [['东亚', 18, 54, 97, 150], ['东南亚', -12, 18, 92, 142], ['南亚中东', 5, 42, 34, 97], ['欧洲', 35, 72, -25, 45],
  ['北美', 14, 75, -170, -50], ['南美', -57, 14, -95, -33], ['非洲', -36, 35, -20, 52], ['大洋洲', -50, -10, 110, 180]];

export function globePage(_, query) {
  const q = query(DEFAULTS);
  const canvas = h('canvas', { class: 'globe-canvas' }), scene = h('canvas', { class: 'globe-scene' });
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '地球上各节点的位置和两地之间的时延；同样的数据在「线路」列表里');
  const tip = h('div', { class: 'globe-tip' });
  tip.hidden = true;
  const list = h('div', { class: 'globe-list' }, empty('加载中…'));
  const side = h('div', { class: 'globe-side glass' }, h('button', { class: 'globe-close', text: '✕', title: '关闭（Esc）', onclick: () => close() }), list);
  side.hidden = true;
  const button = (text, title, onclick) => h('button', { text, title, onclick });
  const spin = button('自转', '', () => globe && setSpin(!view.spin));
  const links = button('线路', '列出两地之间的时延', () => { if (side.hidden) { listed = true; layout(); } else close(); });
  const regions = h('div', { class: 'seg' }), windows = h('div', { class: 'globe-slot' }), hud = h('div', { class: 'globe-hud glass' });
  regions.hidden = hud.hidden = true;
  const tools = h('div', { class: 'globe-tools' }, regions, windows,
    h('div', { class: 'seg globe-view' }, links, spin, button('－', '缩小', () => globe && globe.zoomBy(1 / 1.35)), button('＋', '放大', () => globe && globe.zoomBy(1.35))));
  const stage = h('div', { class: 'globe-stage' }, scene, canvas, h('div', { class: 'globe-shade' }), tip,
    h('div', { class: 'globe-legend glass' }, ['< 30 ms', '< 80 ms', '< 150 ms', '< 250 ms 或丢包 ≥ 5%', '更高 / 丢包 ≥ 20% / 不通']
      .map((text, i) => h('span', { class: 'g' + i, text }))),
    hud, side, tools);
  const el = h('div', null, stage);

  let globe = null, data = null, selected = null;
  let listed = false; // the list is open for itself, not only for what is selected

  // The page is a night sky from edge to edge, in both themes; the header
  // floats over it.
  document.body.classList.add('globe-mode');
  const header = document.querySelector('.top');
  const sized = new ResizeObserver(() => { 
    stage.style.top = header.getBoundingClientRect().top + 'px'; // something may be above it, like the demo's notice
    stage.style.setProperty('--top', header.offsetHeight + 'px');
    layout();
  });
  sized.observe(header);
  sized.observe(header.lastElementChild); // the status text grows and shrinks
  sized.observe(stage);
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);

  function setSpin(on) {
    view.spin = on;
    spin.classList.toggle('active', on);
    spin.title = on ? '停止旋转' : '自动旋转';
    try { localStorage.setItem(SPIN_KEY, on ? '1' : '0'); } catch { /* not persisted */ }
  }

  // Another window is another set of numbers on the same globe: the address
  // changes without building the page again.
  function setWindow(w) {
    q.window = w;
    windows.replaceChildren(seg(WINDOWS, w, setWindow));
    if (!globe) return;
    history.replaceState(null, '', '#/globe' + (w === DEFAULTS.window ? '' : '?window=' + enc(w)));
    page.refresh().catch(() => { /* the next round reports it */ });
  }

  // layout shows or hides the panel and moves the globe out of its way.
  function layout() {
    side.hidden = !data || !(listed || selected);
    links.classList.toggle('active', !side.hidden);
    stage.classList.toggle('open', !side.hidden);
    // The controls sit beside the tabs when both fit, else on a line below.
    const used = header.lastElementChild.getBoundingClientRect().right, need = [...tools.children].reduce((n, c) => n + c.offsetWidth + 8, 0);
    stage.classList.toggle('two', used + need + 24 > stage.clientWidth);
    if (!globe) return;
    const sheet = side.offsetWidth > stage.clientWidth * 0.7; // a narrow screen: it comes from below
    globe.setInset(tools.offsetTop + tools.offsetHeight, side.hidden || sheet ? 0 : side.offsetWidth + 16, !side.hidden && sheet ? side.offsetHeight : stage.clientHeight - hud.offsetTop);
  }

  function select(sel) {
    selected = sel;
    tip.hidden = true;
    globe.select(sel);
    renderSide();
    layout();
    list.scrollTop = 0;
  }
  function close() {
    listed = false;
    if (selected) select(null); else layout();
  }

  function renderRegions() {
    const found = new Map();
    for (const s of data.sites.values()) {
      const r = REGIONS.find(([, s0, n, w, e]) => s.lat >= s0 && s.lat < n && s.lon >= w && s.lon < e);
      if (r) found.set(r[0], [...(found.get(r[0]) || []), s]);
    }
    const names = REGIONS.map(r => r[0]).filter(n => found.has(n));
    regions.hidden = names.length < 2;
    if (regions.dataset.names === names.join()) return;
    regions.dataset.names = names.join();
    const fly = sites => { if (selected) select(null); globe.flyTo(...Object.values(frame(sites))); };
    regions.replaceChildren(h('button', { text: '全球', onclick: () => { if (selected) select(null); const m = middle([...data.sites.values()]); globe.flyTo(m.lon, m.lat, 1); } }),
      ...names.map(n => h('button', { text: n, onclick: () => fly(found.get(n)) })));
  }

  function renderHud(nodes) {
    const ms = [...data.arcs.values()].map(a => a.ms).filter(v => v != null).sort((a, b) => a - b), on = nodes.filter(n => n.online).length;
    const stat = (v, k, bad) => h('span', { class: bad ? 'bad' : null }, h('b', { class: 'num', text: v }), ' ' + k);
    hud.hidden = false;
    hud.replaceChildren(stat(`${on}/${nodes.length}`, '在线', on < nodes.length), stat(data.sites.size, '个地点'), stat(data.arcs.size, '条线路'),
      ...(ms.length ? [stat(fmtMs(ms[ms.length >> 1]), '时延中位数')] : []));
  }

  function hover(hit, x, y) {
    // What is selected is already spelled out in the list.
    tip.hidden = !hit || !!selected && selected.kind === hit.kind && selected.key === hit.key;
    if (tip.hidden) return;
    tip.replaceChildren(...(hit.kind === 'site' ? siteTip(data.sites.get(hit.key)) : arcTip(data.arcs.get(hit.key))));
    // Beside the pointer, on the side with room.
    const right = x + tip.offsetWidth + 24 < stage.clientWidth;
    tip.style.left = Math.max(4, right ? x + 14 : x - tip.offsetWidth - 14) + 'px';
    tip.style.top = Math.max(4, Math.min(y + 12, stage.clientHeight - tip.offsetHeight - 8)) + 'px';
  }

  const siteTip = s => [h('div', { class: 'globe-tip-title', text: s.nodes.map(n => n.name).join(' · ') }),
    h('div', { text: s.arcs.length ? `和 ${s.arcs.length} 个地方有时延数据` : '没有到其他地方的时延数据' }),
    h('div', { class: 'globe-tip-hint', text: '点这个点，在列表里看明细' })];
  const arcTip = a => [h('div', { class: 'globe-tip-title', text: `${a.from.label} ↔ ${a.to.label}` }),
    ...a.links.slice(0, 8).map(l => h('div', { class: 'globe-tip-row' },
      h('span', { text: `${data.name(l.src)} → ${data.name(l.dst)}` }), h('span', { class: 'num g-text' + latLevel(l), text: linkText(l) }))),
    h('div', { class: 'globe-tip-hint', text: (a.links.length > 8 ? `还有 ${a.links.length - 8} 条。` : '') + '点这条线，在列表里看全部' })];

  // One place pair in the list; pointing at it lights its arc.
  const arcRow = (a, text) => h('button', { class: 'globe-row', onclick: () => select({ kind: 'arc', key: a.key }),
    onmouseenter: () => globe.highlight({ kind: 'arc', key: a.key }), onmouseleave: () => globe.highlight(null) },
  h('span', { class: 'swatch-dot g' + a.level }), h('span', { class: 'globe-row-name', text }), h('span', { class: 'num', text: a.text }));
  const linkRow = l => h('a', { class: 'globe-row', href: linkHref(l.src, l.dst) },
    h('span', { class: 'swatch-dot g' + latLevel(l) }), h('span', { class: 'globe-row-name', text: `${data.name(l.src)} → ${data.name(l.dst)}` }),
    h('span', { class: 'num', text: linkText(l) }));
  const byLatency = (a, b) => (a.ms ?? a.avg ?? Infinity) - (b.ms ?? b.avg ?? Infinity);

  function renderSide() {
    const top = list.scrollTop;
    const back = h('button', { class: 'globe-back', text: '← 全部线路', onclick: () => { listed = true; select(null); } });
    const site = selected && selected.kind === 'site' && data.sites.get(selected.key);
    const arc = selected && selected.kind === 'arc' && data.arcs.get(selected.key);
    if (site) {
      list.replaceChildren(back,
        h('div', { class: 'globe-nodes' }, site.nodes.map(n => h('a', { href: '#/node/' + enc(n.id) },
          h('span', { class: cls('dot', n.online ? 'on' : 'off') }), ' ' + n.name))),
        h('h2', { text: '到其他地方' }),
        ...(site.arcs.length ? [...site.arcs].sort(byLatency).map(a => arcRow(a, (a.from === site ? a.to : a.from).label)) : [empty('没有时延数据')]),
        ...(site.links.length ? [h('h2', { text: '同一地点的节点之间' }), ...[...site.links].sort(byLatency).map(linkRow)] : []));
    } else if (arc) {
      list.replaceChildren(back, h('h2', { text: `${arc.from.label} ↔ ${arc.to.label}` }), ...[...arc.links].sort(byLatency).map(linkRow));
    } else {
      const arcs = [...data.arcs.values()].sort(byLatency);
      list.replaceChildren(h('h2', { text: '两地之间' }),
        ...(arcs.length ? arcs.map(a => arcRow(a, `${a.from.label} ↔ ${a.to.label}`)) : [empty('这个窗口内没有两地之间的时延数据')]),
        data.lost.length ? h('div', { class: 'muted globe-lost', text: `没有位置、没画出来的节点：${data.lost.map(n => n.name).join('、')}。` +
          '在 server.yml 里给它们写 region 或 location。' }) : '');
    }
    list.scrollTop = top;
  }

  const page = {
    nav: 'globe',
    el,
    destroy() {
      document.body.classList.remove('globe-mode');
      document.removeEventListener('keydown', onKey);
      sized.disconnect();
      if (globe) globe.destroy();
    },
    async refresh() {
      const asked = q.window;
      const [matrix, nodes] = await Promise.all([api('/api/ping/matrix?window=' + enc(q.window)), api('/api/nodes')]);
      if (!el.isConnected || asked !== q.window) return; // left, or another window chosen, while loading
      data = group(nodes, matrix.links);
      if (!globe) {
        if (!view) {
          let on = !matchMedia('(prefers-reduced-motion: reduce)').matches;
          try { on = (localStorage.getItem(SPIN_KEY) ?? (on ? '1' : '0')) === '1'; } catch { /* the default */ }
          view = { ...middle([...data.sites.values()]), zoom: 1, spin: on };
        }
        globe = new Globe(canvas, scene, view, { onHover: hover, onPick: select });
        setSpin(view.spin);
      }
      // What was selected may be gone, e.g. a link no longer measured.
      if (selected && !(selected.kind === 'site' ? data.sites : data.arcs).has(selected.key)) select(null);
      globe.setData([...data.sites.values()].map(s => ({ ...s, label: s.chip, count: s.nodes.length })),
        [...data.arcs.values()].map(a => ({ ...a, a: a.from.key, b: a.to.key })));
      renderRegions();
      renderHud(nodes);
      renderSide();
      layout();
    },
  };
  setWindow(q.window);
  return page;
}

const linkText = l => l.avg == null ? '不通' : fmtMs(l.avg) + (l.loss_pct >= 1 ? ` · 丢包 ${fmtPct(l.loss_pct, 0)}` : '');

// group puts nodes at the same place into one site, and all links between
// two sites, in both directions, into one arc.
function group(nodes, links) {
  const sites = new Map(), siteOf = new Map(), lost = [], names = new Map(nodes.map(n => [n.id, n.name]));
  for (const n of nodes) {
    const at = placeOf(n);
    if (!at) { lost.push(n); continue; }
    let s = [...sites.values()].find(x => Math.abs(x.lat - at[0]) < SAME_PLACE &&
      Math.abs((x.lon - at[1] + 540) % 360 - 180) * Math.cos(at[0] * Math.PI / 180) < SAME_PLACE);
    if (!s) sites.set(n.id, s = { key: n.id, lat: at[0], lon: at[1], nodes: [], arcs: [], links: [] });
    s.nodes.push(n);
    siteOf.set(n.id, s);
  }
  for (const s of sites.values()) {
    const region = s.nodes[0].region, list = s.nodes.map(n => n.name);
    s.label = list.length < 3 ? list.join(' · ')
      : region && s.nodes.every(n => n.region === region) ? `${placeName(region)} · ${list.length} 台` : `${list[0]} 等 ${list.length} 台`;
    // On the globe the number of nodes has a badge of its own.
    s.chip = list.length === 1 ? list[0] : region && s.nodes.every(n => n.region === region) ? placeName(region) : list[0];
    s.down = s.nodes.every(n => !n.online);
  }
  const arcs = new Map(), order = [...sites.keys()];
  for (const l of links) {
    const a = siteOf.get(l.src), b = siteOf.get(l.dst);
    if (!a || !b) continue; // no position, or a target that is not a node
    if (a === b) { a.links.push(l); continue; }
    const [from, to] = order.indexOf(a.key) < order.indexOf(b.key) ? [a, b] : [b, a], key = from.key + '\n' + to.key;
    let arc = arcs.get(key);
    if (!arc) {
      arcs.set(key, arc = { key, from, to, links: [] });
      from.arcs.push(arc); to.arcs.push(arc);
    }
    arc.links.push(l);
  }
  for (const a of arcs.values()) {
    const ms = a.links.map(l => l.avg).filter(v => v != null).sort((x, y) => x - y), n = ms.length;
    const sent = a.links.reduce((s, l) => s + l.sent, 0), gone = a.links.reduce((s, l) => s + l.lost, 0);
    a.ms = n ? (ms[n - 1 >> 1] + ms[n >> 1]) / 2 : null;
    const sum = { avg: a.ms, loss_pct: sent ? 100 * gone / sent : 0 };
    a.level = latLevel(sum);
    a.text = linkText(sum);
  }
  return { sites, arcs, lost, name: id => names.get(id) || id };
}

// middle is the direction most nodes are in, for the first view.
function middle(sites) {
  let x = 0, y = 0, z = 0;
  for (const s of sites) {
    const c = Math.cos(s.lat * Math.PI / 180), w = s.nodes.length;
    x += w * c * Math.sin(s.lon * Math.PI / 180); y += w * Math.sin(s.lat * Math.PI / 180); z += w * c * Math.cos(s.lon * Math.PI / 180);
  }
  return { lon: Math.atan2(x, z) * 180 / Math.PI, lat: Math.max(-35, Math.min(35, Math.atan2(y, Math.hypot(x, z)) * 180 / Math.PI)) };
}

// frame is the view that shows all of some sites, close up.
function frame(sites) {
  const m = middle(sites), rad = Math.PI / 180;
  const far = Math.max(...sites.map(s => Math.acos(Math.min(1, Math.sin(m.lat * rad) * Math.sin(s.lat * rad) +
    Math.cos(m.lat * rad) * Math.cos(s.lat * rad) * Math.cos((s.lon - m.lon) * rad)))));
  return { lon: m.lon, lat: m.lat, zoom: Math.max(1.1, Math.min(2.4, 0.75 / Math.sin(Math.min(1.5, far + 0.12)))) };
}
