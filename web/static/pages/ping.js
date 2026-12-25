// Latency: the matrix of every link now, and one link's history.

import { api, enc, nodeURL } from '../js/api.js';
import { h, cls, kv, seg, empty } from '../js/dom.js';
import { fmtMs, fmtPct, nowSec } from '../js/format.js';
import { Chart, col, points, line, timeOption, rightAxis, latencyCap, capNote, DASHED,
  RANGES, rangeSeconds, rangeInterval } from '../js/charts.js';
import { go } from '../js/router.js';

export const WINDOWS = [['5m', '5 分钟'], ['15m', '15 分钟'], ['1h', '1 小时']];
const DEFAULTS = { window: '5m' };
export const label = (options, value) => (options.find(o => o[0] === value) || options[0])[1];

export const linkHref = (src, dst) => `#/ping/${enc(src)}/${enc(dst)}`;
export const linkKey = l => l.src + '\n' + l.dst;
export const legend = (...items) => h('div', { class: 'legend muted' },
  items.map(([className, text]) => h('span', { class: className, text })));

// latLevel grades a link from 0 (good) to 4 (bad, or nothing gets through).
export function latLevel(link) {
  if (link.avg == null) return 4;
  const lvl = link.avg < 30 ? 0 : link.avg < 80 ? 1 : link.avg < 150 ? 2 : link.avg < 250 ? 3 : 4;
  return link.loss_pct >= 20 ? 4 : link.loss_pct >= 5 ? Math.max(lvl, 3) : lvl;
}

// worstLinks is a column of a "network quality" panel: a title and the
// links to look at first, as [link, text, class].
export const worstLinks = (title, items, none, nameOf) => h('div', { class: 'q-col' }, h('div', { class: 'k', text: title }),
  items.length ? items.map(([l, text, className]) => h('a', { class: 'q-item', href: linkHref(l.src, l.dst) },
    h('span', { class: 'q-name', text: `${nameOf(l.src)} → ${nameOf(l.dst)}` }), h('span', { class: cls('num', className), text })))
    : h('div', { class: 'muted', text: none }));
// top is the n links with the highest key above 0.
export const top = (links, key, n) => links.filter(l => key(l) > 0).sort((a, b) => key(b) - key(a)).slice(0, n);

export function matrixPage(_, query) {
  const q = query(DEFAULTS), windowText = label(WINDOWS, q.window);
  const wrap = h('div', { class: 'table-wrap' });
  const quality = h('div', { class: 'quality' });
  const el = h('div', null,
    h('div', { class: 'row' }, h('h1', { text: '时延' }), h('span', { class: 'spacer' }),
      h('span', { class: 'muted', text: '统计窗口' }), seg(WINDOWS, q.window, v => go({ window: v }, DEFAULTS))),
    h('div', { class: 'panel section' }, h('h2', { text: '网络质量' }), quality),
    h('div', { class: 'panel section' }, h('h2', { text: `时延矩阵（最近 ${windowText}）` }), wrap,
      legend(['l0', '< 30 ms'], ['l1', '< 80 ms'], ['l2', '< 150 ms'], ['l3', '< 250 ms 或丢包 ≥ 5%'],
        ['l4', '更高 / 丢包 ≥ 20% / 不通'], [null, '行 = 发起方，列 = 目标；点击格子查看历史'])));
  return {
    nav: 'ping',
    el,
    async refresh() {
      const [data, nodes] = await Promise.all([api('/api/ping/matrix?window=' + enc(q.window)), api('/api/nodes')]);
      const names = new Map(nodes.map(n => [n.id, n.name]));
      const nameOf = id => names.get(id) || id;
      // Columns: the nodes, then targets that are not nodes (tunnel probes).
      const extra = [...new Set(data.links.map(l => l.dst).filter(d => !names.has(d)))].sort();
      quality.replaceChildren(
        worstLinks('丢包最多', top(data.links, l => l.loss_pct, 3).map(l =>
          [l, l.avg == null ? '不通' : '丢包 ' + fmtPct(l.loss_pct, 1), l.loss_pct >= 20 ? 'bad' : 'warn']), '没有丢包', nameOf),
        worstLinks('抖动最大', top(data.links.filter(l => l.jitter != null), l => l.jitter, 3).map(l =>
          [l, '抖动 ' + fmtMs(l.jitter), null]), '没有数据', nameOf));
      wrap.replaceChildren(data.links.length ? matrix(data, [...data.nodes, ...extra], nameOf) : empty('这个窗口内没有时延数据'));
    },
  };
}

function matrix(data, cols, nameOf) {
  const links = new Map(data.links.map(l => [linkKey(l), l]));
  const head = h('tr', null, h('th', { text: '发起 \\ 目标' }), cols.map(c => h('th', { text: nameOf(c), title: c })));
  const rows = data.nodes.map(src => h('tr', null,
    h('td', { text: nameOf(src), title: src }),
    cols.map(dst => {
      if (src === dst) return h('td', { class: 'self', text: '—' });
      const l = links.get(linkKey({ src, dst }));
      if (!l) return h('td', { class: 'muted', text: '' });
      const tip = `${src} → ${dst}\n平均 ${fmtMs(l.avg)}  最小 ${fmtMs(l.min)}  最大 ${fmtMs(l.max)}\n` +
        `抖动 ${fmtMs(l.jitter)}  丢包 ${fmtPct(l.loss_pct)}（${l.lost}/${l.sent}）`;
      return h('td', { class: 'cell lat' + latLevel(l), title: tip, onclick: () => { location.hash = linkHref(src, dst); } },
        h('span', { class: 'ms', text: l.avg == null ? '不通' : fmtMs(l.avg) }),
        l.loss_pct > 0 && l.avg != null ? h('span', { class: 'loss', text: '丢包 ' + fmtPct(l.loss_pct, 0) }) : null);
    })));
  return h('table', { class: 'matrix' }, h('thead', null, head), h('tbody', null, rows));
}

// ---- one link ----

// Loss levels of one sample, in the availability strips' colors: below 1%
// is fine there too, and a 5-minute period losing 20% or more counts as
// unavailable.
const LOSS_LEVELS = [[1, 'a-up', '< 1%'], [20, 'a-lossy', '1–20%'], [50, 'a-part', '20–50%'], [Infinity, 'a-down', '≥ 50%']];
const lossLevel = pct => LOSS_LEVELS.findIndex(l => pct < l[0]);
const cssVar = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// lossPieces colors a line by each point's loss (column 2), as a visualMap
// over time: ECharts colors line segments only by an axis dimension. Each
// point owns the time up to halfway to its neighbors.
function lossPieces(pts, colors) {
  const ps = pts.filter(p => p[1] != null && p[2] != null);
  const pieces = [];
  ps.forEach((p, i) => {
    const lo = i ? (ps[i - 1][0] + p[0]) / 2 : p[0] - 1e9;
    const hi = i < ps.length - 1 ? (p[0] + ps[i + 1][0]) / 2 : p[0] + 1e9;
    const color = colors[lossLevel(p[2])];
    const last = pieces[pieces.length - 1];
    if (last && last.color === color && last.lt === lo) last.lt = hi;
    else pieces.push({ gte: lo, lt: hi, color });
  });
  return pieces;
}

const LINK_DEFAULTS = { range: '1h' };

export function linkPage([src, dst], query) {
  const { range } = query(LINK_DEFAULTS);
  const chart = new Chart('时延与丢包');
  chart.el.insertBefore(h('div', { class: 'legend chart-legend' }, '平均线和丢包柱按丢包率着色：',
    LOSS_LEVELS.map(([, className, text]) => h('span', { class: className, text }))), chart.box);
  const stats = h('div', { class: 'summary' });
  const el = h('div', null,
    h('div', { class: 'row' }, h('a', { href: '#/ping', text: '← 时延矩阵' }), h('a', { href: '#/avail', text: '← 可用性' })),
    h('div', { class: 'panel section' }, h('h1', { text: `${src} → ${dst}` }), stats),
    h('div', { class: 'row section' }, h('span', { class: 'muted', text: '时间范围' }),
      seg(RANGES, range, v => go({ range: v }, LINK_DEFAULTS))),
    h('div', { class: 'section' }, chart.el));
  return {
    nav: 'ping',
    el,
    interval: () => rangeInterval(range),
    destroy() { chart.dispose(); },
    async refresh() {
      const to = nowSec(), from = to - rangeSeconds(range);
      const s = await api(nodeURL(src, 'ping/' + enc(dst), `from=${from}&to=${to}`));
      const c = s.cols;
      const sum = k => c[k].reduce((a, v) => a + (v || 0), 0);
      const vals = k => c[k].filter(v => v != null);
      const sent = sum('sent'), avgs = vals('avg');
      const stat = (k, list, f) => kv(k, list.length ? fmtMs(f(list)) : '—');
      stats.replaceChildren(
        kv('发送', String(sent)), kv('丢包率', sent ? fmtPct(100 * sum('lost') / sent, 2) : '—'),
        stat('最小', vals('min'), l => Math.min(...l)),
        stat('平均', avgs, l => l.reduce((a, v) => a + v, 0) / l.length),
        stat('最大', vals('max'), l => Math.max(...l)),
        kv('数据粒度', `${s.tier} / ${s.step}s`));

      // Min and max stay neutral so no series color reads as a loss level.
      const colors = LOSS_LEVELS.map(l => cssVar('--' + l[1])), gray = { itemStyle: { color: cssVar('--muted') } };
      const avg = points(s.ts, c.avg, s.step, undefined, [c.loss_pct]);
      const [cap, highest] = latencyCap(avgs, vals('max'));
      chart.note(capNote(cap, highest));
      const option = timeOption(from, to, fmtMs, [
        line('最小', col(s, 'min'), { ...DASHED, ...gray }),
        line('平均', avg, { lineStyle: { width: 2 }, itemStyle: { color: colors[0] } }),
        line('最大', col(s, 'max'), { lineStyle: { width: 1, type: 'dotted' }, ...gray }),
        { type: 'bar', name: '丢包', yAxisIndex: 1, data: col(s, 'loss_pct'), barMaxWidth: 6,
          itemStyle: { opacity: 0.6, color: p => colors[p.value[1] == null ? 0 : lossLevel(p.value[1])] },
          tooltip: { valueFormatter: v => v == null ? '—' : fmtPct(v, 1) } },
      ], { yMax: cap || undefined, y2: rightAxis(true) });
      // The bars' own color varies by level; visible ones always have loss.
      option.legend.data = ['最小', '平均', '最大', { name: '丢包', itemStyle: { color: colors[3] } }];
      option.visualMap = { type: 'piecewise', show: false, dimension: 0, seriesIndex: 1,
        pieces: lossPieces(avg, colors), outOfRange: { color: colors[0] } };
      chart.set(option);
    },
  };
}
