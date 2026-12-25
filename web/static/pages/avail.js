// Availability: how each link has been over a day, a week or a month.

import { api, enc } from '../js/api.js';
import { h, picker, seg, empty } from '../js/dom.js';
import { fmtMs, fmtPct, fmtAvail } from '../js/format.js';
import { go } from '../js/router.js';
import { label, legend, linkHref, linkKey, worstLinks, top } from './ping.js';

const RANGES = [['24h', '24 小时'], ['7d', '7 天'], ['30d', '30 天']];
const DEFAULTS = { range: '24h', src: '' };

export function availPage(_, query) {
  const q = query(DEFAULTS);
  const set = changes => go(changes, DEFAULTS);
  const worst = h('div', { class: 'quality' });
  const strips = h('div', { class: 'avail' });
  const srcSel = picker(v => set({ src: v }));
  const el = h('div', null,
    h('div', { class: 'row' }, h('h1', { text: '可用性' }), h('span', { class: 'spacer' }), srcSel,
      seg(RANGES, q.range, v => set({ range: v }))),
    h('div', { class: 'panel section' }, h('h2', { text: '可用率最低' }), worst),
    h('div', { class: 'panel section' }, h('h2', { text: `链路可用性（最近 ${label(RANGES, q.range)}）` }), strips,
      legend(['a-up', '正常'], ['a-lossy', '丢包 ≥ 1%'], ['a-part', '部分时段不可用'], ['a-down', '一半以上时段不可用'],
        ['a-none', '无数据'], [null, '某个 5 分钟丢包 ≥ 20% 记为不可用；可用率 = 可用的 5 分钟 / 有数据的 5 分钟'])));
  return {
    nav: 'avail',
    el,
    interval: () => 60000, // made of 5-minute rollups: no need to poll it every 10s
    async refresh() {
      const [avail, now, nodes] = await Promise.all([api('/api/ping/availability?range=' + enc(q.range)),
        api('/api/ping/matrix?window=15m'), api('/api/nodes')]);
      const names = new Map(nodes.map(n => [n.id, n.name]));
      const nameOf = id => names.get(id) || id;
      const ids = nodes.map(n => n.id);
      // Targets that are not nodes (tunnel probes) come after the nodes.
      const extra = [...new Set(avail.links.map(l => l.dst).filter(d => !names.has(d)))].sort();
      srcSel.fill([['', '全部发起方'], ...ids.map(id => [id, nameOf(id)])], q.src);
      // Only links still measured: one no longer pinged keeps old data in the range.
      const measured = new Set(now.links.map(linkKey));
      const low = top(avail.links.filter(a => a.avail_pct != null && measured.has(linkKey(a)) && (!q.src || a.src === q.src)),
        a => 100 - a.avail_pct, 6).map(a => [a, '可用 ' + fmtAvail(a.avail_pct), a.avail_pct < 99 ? 'bad' : 'warn']);
      worst.replaceChildren(...(low.length ? [low.slice(0, 3), low.slice(3)].filter(c => c.length) : [[]])
        .map(c => worstLinks('', c, '全部 100%', nameOf)));
      strips.replaceChildren(...stripRows(avail, q.src, ids, [...ids, ...extra], nameOf));
    },
  };
}

function availClass(c, i) {
  const p = c.periods[i], d = c.down[i];
  if (!p) return 'a-none';
  if (d * 2 >= p) return 'a-down';
  if (d > 0) return 'a-part';
  return c.lost[i] * 100 >= c.sent[i] ? 'a-lossy' : 'a-up';
}

const fmtCellTime = new Intl.DateTimeFormat('zh-CN',
  { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

// One row per link: a strip of cells like a status page's heartbeat bar.
function stripRows(avail, onlySrc, nodes, cols, nameOf) {
  const order = (arr, v) => { const i = arr.indexOf(v); return i < 0 ? arr.length : i; };
  const links = avail.links.filter(a => !onlySrc || a.src === onlySrc)
    .sort((a, b) => order(nodes, a.src) - order(nodes, b.src) || order(cols, a.dst) - order(cols, b.dst));
  if (!links.length) return [empty('这段时间内没有时延数据')];
  // Every link shares the same cells: label them once. Formatting a date
  // builds a formatter per call unless one is reused, far too slow for
  // thousands of cells.
  const t = i => fmtCellTime.format(new Date((avail.from + i * avail.cell) * 1000));
  const when = Array.from({ length: avail.n }, (_, i) => `${t(i)} – ${t(i + 1)}`);
  const out = [];
  let src = null;
  for (const a of links) {
    if (a.src !== src) {
      src = a.src;
      out.push(h('div', { class: 'avail-src', text: nameOf(src) + ' →' }));
    }
    const c = a.cells;
    const cells = c.periods.map((p, i) => h('span', { class: availClass(c, i), title: p
      ? `${when[i]}\n可用 ${p - c.down[i]} / ${p} 个 5 分钟\n丢包 ${fmtPct(100 * c.lost[i] / c.sent[i], 2)}  平均 ${fmtMs(c.avg[i])}`
      : `${when[i]}\n无数据` }));
    out.push(h('a', { class: 'avail-row', href: linkHref(a.src, a.dst) },
      h('span', { class: 'avail-name', text: nameOf(a.dst), title: `${a.src} → ${a.dst}` }),
      h('span', { class: 'strip' }, cells),
      h('span', { class: 'avail-stats num' },
        h('span', { class: a.avail_pct < 99 ? 'bad' : a.avail_pct < 100 ? 'warn' : null, text: fmtAvail(a.avail_pct) }),
        h('span', { class: 'muted', text: '丢包 ' + (a.sent ? fmtPct(100 * a.lost / a.sent, 2) : '—') }),
        h('span', { class: 'muted', text: fmtMs(a.avg) }))));
  }
  return out;
}
