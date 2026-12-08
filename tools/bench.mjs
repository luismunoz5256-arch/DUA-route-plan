// Replays past days from a planner backup (Settings → Download backup) and scores, for each day:
//   first  the routes the planner first gave
//   sent   the routes actually sent (after hand edits)
//   new    the routes this version of the planner gives
// All three are timed the same way, with drive times corrected the way the trucks really drive
// (see js/calibrate.js), so "back by 4 PM" means what the trucks would do.
//
//   node tools/bench.mjs path/to/route-planner-backup.json [--ms 2500] [--days 10] [--old path/to/old-solver.js]
//
// The backup holds client names and addresses: keep it out of the repository.
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { summarize, bestOrder, DEFAULT_WEIGHTS } from '../js/solver.js';
import { sideDriver, sideShare, defaultSides } from '../js/sides.js';
import { fitDriveTimes, correctTimes, DEFAULT_DRIVE_FIX } from '../js/calibrate.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : def;
};
const file = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--'));
if (!file) {
  console.error('usage: node tools/bench.mjs backup.json [--ms 2500] [--days N] [--old old-solver.js]');
  process.exit(1);
}
const ms = Number(opt('ms', 2500));
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const settings = data.settings;
const oldPath = opt('old');
const old = oldPath ? await import(pathToFileURL(path.resolve(oldPath)).href) : null;
const { solve } = await import('../js/solver.js');

const fix = fitDriveTimes(data.history, data.plans, data.routes) || DEFAULT_DRIVE_FIX;
console.log(`Drive times: ${fix.perLeg.toFixed(2)} min per hop + ${((fix.factor - 1) * 100).toFixed(0)}% (from ${fix.days ?? 0} truck days)`);

const BALANCE = { low: 0.15, medium: 0.6, high: 2 };
const AREA = { off: 0, some: 0.5, strong: 1.5 };

function problemFor(p, k, { corrected, edges, balanceOld }) {
  const perMinute = p.payRate / 60;
  const crew = p.crew || settings.drivers;
  const index = (name) => {
    const i = crew.indexOf(name);
    return i >= 0 && i < k ? i : null;
  };
  const sides = settings.sides || defaultSides(settings.drivers);
  const away = perMinute ? Number(settings.keepWithDriver ?? 10) / perMinute : 0;
  const tables = corrected ? { time: correctTimes(p.problem.time, fix), ...(p.problem.time2 ? { time2: correctTimes(p.problem.time2, fix) } : {}) } : {};
  return {
    ...p.problem,
    ...tables,
    shiftStart: p.shiftStart,
    start: p.start,
    endBy: p.endBy,
    switchAt: p.switchAt,
    otAt: p.otAt.slice(0, k),
    fuelPerMile: p.payRate ? p.fuelPerMile / perMinute : 0,
    vehicles: k,
    home: [null, ...p.stops.map((s) => (s.home ? index(s.home) : null))],
    away,
    ...(edges ? { awayOf: [0, ...p.stops.map((s) => (s.home && sideDriver(s, p.depot, sides, settings.drivers) === s.home ? away * sideShare(s, p.depot) : away))] } : {}),
    lock: [null, ...p.stops.map((s) => (s.driver ? index(s.driver) : null))],
    px: [0, ...p.stops.map((s) => (s.lng - p.depot.lng) * 111.32 * Math.cos((p.depot.lat * Math.PI) / 180))],
    py: [0, ...p.stops.map((s) => (s.lat - p.depot.lat) * 110.57)],
    compact: opt('compact') != null ? Number(opt('compact')) : AREA[settings.routeArea] ?? AREA.some,
    alone: Number(opt('alone', 0)),
  };
}

// Scores a set of routes with the corrected (real) drive times.
function score(orders, truth) {
  const s = summarize(orders, truth);
  const used = s.routes.filter((r) => r.order.length);
  const counts = used.map((r) => r.order.length);
  // Stops far from the rest of their own route but close to another driver's route.
  let far = 0;
  let veryFar = 0;
  const km = (i, j) => Math.hypot(truth.px[i] - truth.px[j], truth.py[i] - truth.py[j]);
  orders.forEach((route, r) => {
    for (const i of route) {
      const own = Math.min(...route.filter((j) => j !== i).map((j) => km(i, j)), km(i, 0));
      const other = Math.min(Infinity, ...orders.flatMap((o, r2) => (r2 === r ? [] : o.map((j) => km(i, j)))));
      if (own > 6 && own > 3 * other) veryFar++;
      if (own > 3 && own > 2 * other) {
        far++;
        if (process.env.SHOW_FAR) console.log(`    far: stop ${i} on route ${r}, ${own.toFixed(1)} km from its own route, ${other.toFixed(1)} km from another (${truth.px[i].toFixed(1)}, ${truth.py[i].toFixed(1)})`);
      }
    }
  });
  // Minutes each route loses to its order (vs. the best order of the same stops).
  let waste = 0;
  orders.forEach((route, r) => {
    const best = bestOrder(route, truth, DEFAULT_WEIGHTS, r);
    if (best) waste += Math.max(0, s.routes[r].finish - summarize([best], truth).routes[0].finish);
  });
  return {
    late: used.filter((r) => r.finish > truth.endBy + 0.5).length,
    pastMin: used.reduce((a, r) => a + Math.max(0, r.finish - truth.endBy), 0),
    paidH: s.paidMinutes / 60,
    drive: s.totalDrive,
    miles: s.miles,
    lastBack: s.lastFinish,
    spread: counts.length ? Math.max(...counts) - Math.min(...counts) : 0,
    far,
    veryFar,
    waste,
  };
}

const days = Object.keys(data.plans).sort().slice(-Number(opt('days', 999)));
const totals = {};
const add = (name, sc) => {
  const t = (totals[name] ||= { days: 0 });
  t.days++;
  for (const [k, v] of Object.entries(sc)) t[k] = (t[k] || 0) + v;
};
const fmt = (m) => `${Math.floor(m / 60)}:${String(Math.round(m % 60)).padStart(2, '0')}`;
const line = (name, sc) => `${name.padEnd(6)} past 4PM ${String(sc.late).padStart(1)} (${Math.round(sc.pastMin)} min)  last back ${fmt(sc.lastBack)}  paid ${sc.paidH.toFixed(1)} h  drive ${Math.round(sc.drive)} min  ${Math.round(sc.miles)} mi  far ${sc.far}/${sc.veryFar}  order waste ${Math.round(sc.waste)} min  count spread ${sc.spread}`;

for (const date of days) {
  const p = data.plans[date];
  const view = p.options.find((o) => o.k === p.view);
  if (!view || !view.orders.flat().length) continue;
  const k = view.k;
  const truth = problemFor(p, k, { corrected: true });
  // Stops added after the routes were built aren't in the first plan: put them at their cheapest spot.
  const inFirst = new Set(view.original.flat());
  const first = view.original.map((o) => o.slice());
  for (const r of view.orders) for (const i of r) if (!inFirst.has(i)) first[view.orders.indexOf(r)].push(i);
  const rows = { first: score(first, truth), sent: score(view.orders, truth) };
  if (old) {
    const r = old.solve(problemFor(p, k, {}), { timeLimitMs: ms, weights: { balance: BALANCE[settings.balance] ?? 0.15 } });
    rows.old = score(r.routes.map((x) => x.order), truth);
  }
  const r = solve(problemFor(p, k, { corrected: true, edges: true }), { timeLimitMs: ms, seed: Number(opt('seed', 12345)), weights: { balance: Number(opt('balance', 0)), pastEnd: Number(opt('pastEnd', DEFAULT_WEIGHTS.pastEnd)) } });
  rows.new = score(r.routes.map((x) => x.order), truth);
  console.log(`\n${date}  ${k} drivers, ${p.stops.length} stops`);
  for (const [name, sc] of Object.entries(rows)) {
    console.log('  ' + line(name, sc));
    add(name, sc);
  }
}
console.log('\nTotals over', days.length, 'days');
for (const [name, t] of Object.entries(totals)) {
  console.log(`  ${name.padEnd(6)} driver-days past 4 PM ${t.late}, minutes past ${Math.round(t.pastMin)}, paid ${t.paidH.toFixed(0)} h, drive ${Math.round(t.drive / 60)} h, ${Math.round(t.miles)} mi, far-away stops ${t.far} (very far ${t.veryFar}), order waste ${Math.round(t.waste)} min`);
}
