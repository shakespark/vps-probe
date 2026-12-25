// The globe: where the nodes are and the latency between places.

import { api, enc } from '../js/api.js';
import { h, cls, seg, empty } from '../js/dom.js';
import { fmtMs, fmtPct } from '../js/format.js';
import { Globe } from '../js/globe.js';
import { placeOf } from '../js/places.js';
import { go } from '../js/router.js';
import { WINDOWS, latLevel, linkHref } from './ping.js';

const DEFAULTS = { window: '5m' };
const SAME_PLACE = 0.6; // degrees (~60 km): nodes this close are one dot

// How the globe was left, for coming back to the page: the page is built
// again on every visit, change of window and change of theme.
let view = null;
const SPIN_KEY = 'vps-probe.globe.spin';

export function globePage(_, query) {
  const q = query(DEFAULTS);
  const canvas = h('canvas', { class: 'globe-canvas' });
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', '地球上各节点的位置和两地之间的时延；同样的数据在旁边的列表里');
  const tip = h('div', { class: 'globe-tip' });
  tip.hidden = true;
  const side = h('div', { class: 'panel globe-side' }, empty('加载中…'));
  const button = (text, title, onclick) => h('button', { text, title, onclick });
  const spin = button('⏸', '停止旋转', () => globe && setSpin(!view.spin));
  const stage = h('div', { class: 'globe-stage' }, canvas, tip,
    h('div', { class: 'globe-legend' }, ['< 30 ms', '< 80 ms', '< 150 ms', '< 250 ms 或丢包 ≥ 5%', '更高 / 丢包 ≥ 20% / 不通']
      .map((text, i) => h('span', { class: 'g' + i, text }))),
    h('div', { class: 'globe-tools' }, spin, button('＋', '放大', () => globe && globe.zoomBy(1.3)), button('－', '缩小', () => globe && globe.zoomBy(1 / 1.3))));
  const el = h('div', null,
    h('div', { class: 'row' }, h('h1', { text: '地球' }), h('span', { class: 'spacer' }),
      h('span', { class: 'muted', text: '统计窗口' }), seg(WINDOWS, q.window, v => go({ window: v }, DEFAULTS))),
    h('div', { class: 'globe section' }, stage, side),
    h('div', { class: 'muted globe-note', text: '一条弧线是两地之间的所有链路，时延取中位数，丢包合并计算；光点跑得越快，时延越低。拖动旋转，滚轮缩放，点击节点或弧线看明细。' }));

  let globe = null, data = null, selected = null;

  function setSpin(on) {
    view.spin = on;
    spin.textContent = on ? '⏸' : '▶';
    spin.title = on ? '停止旋转' : '自动旋转';
    try { localStorage.setItem(SPIN_KEY, on ? '1' : '0'); } catch { /* not persisted */ }
  }

  function select(sel) {
    selected = sel;
    tip.hidden = true;
    globe.select(sel);
    renderSide();
    side.scrollTop = 0;
    // On a narrow screen the list is below the globe: bring it into sight.
    if (sel && side.offsetTop > stage.offsetTop) side.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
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
    const top = side.scrollTop;
    const back = h('button', { class: 'globe-back', text: '← 全部', onclick: () => select(null) });
    const site = selected && selected.kind === 'site' && data.sites.get(selected.key);
    const arc = selected && selected.kind === 'arc' && data.arcs.get(selected.key);
    if (site) {
      side.replaceChildren(back,
        h('div', { class: 'globe-nodes' }, site.nodes.map(n => h('a', { href: '#/node/' + enc(n.id) },
          h('span', { class: cls('dot', n.online ? 'on' : 'off') }), ' ' + n.name))),
        h('h2', { text: '到其他地方' }),
        ...(site.arcs.length ? [...site.arcs].sort(byLatency).map(a => arcRow(a, (a.from === site ? a.to : a.from).label)) : [empty('没有时延数据')]),
        ...(site.links.length ? [h('h2', { text: '同一地点的节点之间' }), ...[...site.links].sort(byLatency).map(linkRow)] : []));
    } else if (arc) {
      side.replaceChildren(back, h('h2', { text: `${arc.from.label} ↔ ${arc.to.label}` }), ...[...arc.links].sort(byLatency).map(linkRow));
    } else {
      const arcs = [...data.arcs.values()].sort(byLatency);
      side.replaceChildren(h('h2', { text: '两地之间' }),
        ...(arcs.length ? arcs.map(a => arcRow(a, `${a.from.label} ↔ ${a.to.label}`)) : [empty('这个窗口内没有两地之间的时延数据')]),
        data.lost.length ? h('div', { class: 'muted globe-lost', text: `没有位置、没画出来的节点：${data.lost.map(n => n.name).join('、')}。` +
          '在 server.yml 里给它们写 region 或 location。' }) : '');
    }
    side.scrollTop = top;
  }

  return {
    nav: 'globe',
    el,
    destroy() { if (globe) globe.destroy(); },
    async refresh() {
      const [matrix, nodes] = await Promise.all([api('/api/ping/matrix?window=' + enc(q.window)), api('/api/nodes')]);
      if (!el.isConnected) return; // left while loading
      data = group(nodes, matrix.links);
      if (!globe) {
        if (!view) {
          let on = !matchMedia('(prefers-reduced-motion: reduce)').matches;
          try { on = (localStorage.getItem(SPIN_KEY) ?? (on ? '1' : '0')) === '1'; } catch { /* the default */ }
          view = { ...middle([...data.sites.values()]), zoom: 1, spin: on };
        }
        globe = new Globe(canvas, view, { onHover: hover, onPick: select });
        setSpin(view.spin);
      }
      // What was selected may be gone, e.g. a link no longer measured.
      if (selected && !(selected.kind === 'site' ? data.sites : data.arcs).has(selected.key)) select(null);
      globe.setData([...data.sites.values()], [...data.arcs.values()].map(a => ({ ...a, a: a.from.key, b: a.to.key })));
      renderSide();
    },
  };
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
      : region && s.nodes.every(n => n.region === region) ? `${region} · ${list.length} 台` : `${list[0]} 等 ${list.length} 台`;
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
