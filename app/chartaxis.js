/*
Time axis for the cost chart: real time with the idle gaps squeezed out.

Invariants / Rules:
  - Message times are grouped into clusters. A gap between two clusters is any
    pause longer than max(2 minutes, 4 x the typical pause). Each gap takes the
    same tiny width (a few percent of the chart) whether it was ten minutes or
    ten days, and is labeled with its real length.
  - Inside a cluster the axis is linear in real time, so spacing still means
    something there.
  - Positions are in "axis units" (u): milliseconds of cluster time plus the
    fixed gap widths. Zoom and pan work on u, never on real time.
  - Pure functions, no DOM: this file is also loaded by node for tests.

Dependencies / Integration:
  Loaded by index.html before renderer.js (globals). renderer.js draws with it.
*/

const GAP_LIMIT_MIN = 120000;
const TIME_STEPS = [1, 2, 5, 10, 15, 30].map((s) => s * 1000)
  .concat([1, 2, 5, 10, 15, 30].map((m) => m * 60000))
  .concat([1, 2, 3, 6, 12].map((h) => h * 3600000))
  .concat([1, 2, 7, 14, 30, 90].map((d) => d * 86400000));

// times: ascending array of ms timestamps (at least one).
function buildAxis(times) {
  const pauses = times.slice(1).map((time, index) => time - times[index]).sort((a, b) => a - b);
  const typical = pauses.length ? pauses[Math.floor(pauses.length / 2)] : 0;
  const limit = Math.max(GAP_LIMIT_MIN, 4 * typical);
  const groups = [{ from: times[0], to: times[0] }];
  for (let index = 1; index < times.length; index++) {
    if (times[index] - times[index - 1] > limit) groups.push({ from: times[index], to: times[index] });
    else groups[groups.length - 1].to = times[index];
  }
  const busy = groups.reduce((sum, group) => sum + (group.to - group.from), 0);
  const pad = Math.max(5000, busy * 0.03);
  const length = groups.reduce((sum, group) => sum + (group.to - group.from) + 2 * pad, 0);
  const gapWidth = Math.max(8000, length * 0.04);
  let at = 0;
  const clusters = groups.map((group, index) => {
    const cluster = { from: group.from - pad, to: group.to + pad, u0: at };
    cluster.u1 = at + (cluster.to - cluster.from);
    at = cluster.u1 + (index < groups.length - 1 ? gapWidth : 0);
    return cluster;
  });
  const gaps = clusters.slice(1).map((cluster, index) => ({ u0: clusters[index].u1, u1: cluster.u0, ms: cluster.from - clusters[index].to }));
  return { clusters, gaps, total: at };
}

function toAxis(axis, time) {
  const cluster = axis.clusters.find((entry) => time >= entry.from && time <= entry.to) || axis.clusters[axis.clusters.length - 1];
  return cluster.u0 + Math.min(Math.max(time, cluster.from), cluster.to) - cluster.from;
}

// Round tick times inside the visible part [v0, v1] of every cluster.
function axisTicks(axis, v0, v1, offsetMs = 0) {
  const raw = (v1 - v0) / 5;
  const step = TIME_STEPS.find((entry) => entry >= raw) || TIME_STEPS[TIME_STEPS.length - 1];
  const ticks = [];
  for (const cluster of axis.clusters) {
    const a = Math.max(v0, cluster.u0), b = Math.min(v1, cluster.u1);
    if (a > b) continue;
    const real0 = cluster.from + (a - cluster.u0), real1 = cluster.from + (b - cluster.u0);
    const shift = step >= 3600000 ? offsetMs : 0; // whole hours and days follow the local clock
    for (let time = Math.ceil((real0 + shift) / step) * step - shift; time <= real1; time += step) ticks.push({ time, u: cluster.u0 + time - cluster.from });
  }
  return { step, ticks };
}

function gapText(ms) {
  const minutes = Math.round(ms / 60000), hours = ms / 3600000, days = ms / 86400000;
  return days >= 2 ? Math.round(days) + ' d' : hours >= 2 ? Math.round(hours) + ' h' : Math.max(1, minutes) + ' min';
}

// Zoom by factor around axis position u (0..1 inside the view keeps that spot still).
function zoomView(view, total, factor, focus) {
  const minSpan = Math.max(5000, total / 400);
  const span = Math.min(total, Math.max(minSpan, (view.v1 - view.v0) / factor));
  const at = view.v0 + (view.v1 - view.v0) * focus;
  let v0 = at - span * focus;
  v0 = Math.min(Math.max(0, v0), total - span);
  return { v0, v1: v0 + span };
}

function panView(view, total, du) {
  const span = view.v1 - view.v0;
  const v0 = Math.min(Math.max(0, view.v0 + du), total - span);
  return { v0, v1: v0 + span };
}

if (typeof module !== 'undefined') module.exports = { buildAxis, toAxis, axisTicks, gapText, zoomView, panView };
