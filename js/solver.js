// Route optimizer: splits stops across drivers and orders each route.
//
// Problem shape (all times in minutes after midnight; index 0 is the warehouse, stops are 1..n):
//   time[i][j]   drive minutes from i to j
//   time2[i][j]  drive minutes later in the day (afternoon traffic), used for legs starting at or
//                after switchAt; optional
//   dist[i][j]   miles from i to j (optional, for fuel cost)
//   service[i]   unload minutes at stop i
//   open[i]      earliest arrival or null
//   due[i]       latest arrival (priority "deliver by" / client closing) or null
//   shiftStart   when drivers clock in (paid from here; defaults to start)
//   start        departure time from the warehouse
//   endBy        hard latest return time
//   otAt[r]      time after which driver r is on overtime (1.5x pay); optional
//   fuelPerMile  fuel cost per mile, expressed in minutes of regular pay
//   vehicles     number of drivers
//   home[i]      usual driver (route index) of stop i, or null; optional
//   away         cost (minutes of pay) of giving a stop to someone other than its usual driver
//   awayOf[i]    the same, per stop (overrides away): a stop at the edge of its driver's side of
//                town costs little to hand over, one deep inside it costs the full amount; optional
//   lock[i]      route index stop i must stay on (already loaded on that truck), or null; optional
//   px[i], py[i] map position of each place in km (for route compactness); optional
//   compact      minutes of pay per km of route spread: keeps each driver in one part of town; optional
//   alone        minutes of pay per km that a stop is more than ALONE_KM from every other stop of its
//                route (and the warehouse): keeps a far-off stop from being tacked onto a route; optional
//
// Objective, in minutes of regular pay (lower is better). Weights in DEFAULT_WEIGHTS: a missed
// deliver-by minute costs 100, a minute past endBy 3 (on top of its overtime pay):
//   sum over drivers used: (back - shiftStart) + 0.5 x overtime minutes + fuel
//   + penalty per minute a stop is late (heavy) or a driver is back after endBy (light)
//   + balance weight x (latest finish - earliest finish)
//   + penalty for a driver with no stops
//   + away x stops not with their usual driver (so regulars keep their driver unless moving saves more)
//   + compact x spread of each route (how far its stops are from the route's middle, see routeEval)
//   + alone x km each stop is beyond ALONE_KM from the nearest other stop of its route
//
// Search: ruin-and-recreate (remove a few stops, re-insert them at the cheapest
// spots) with simulated-annealing acceptance, then a polish: move or swap single stops between
// trucks, and give each route its best order (every order checked, see bestOrder).

export const DEFAULT_WEIGHTS = { late: 100, pastEnd: 3, pastEnd2: 0.1, balance: 0.15, empty: 500 };

// Cost of a driver being `m` minutes past the latest return, on top of the overtime pay: it grows
// faster the later one driver is (pastEnd2), so overtime is shared out instead of one driver with
// a long day while the others are back on time.
const pastEndCost = (w, m) => (m > 0 ? w.pastEnd * m + (w.pastEnd2 || 0) * m * m : 0);
const LOCKED = 1e6;
export const ALONE_KM = 3;
const members = new Int32Array(4096); // stops of the route being evaluated (routeEval, no allocation)

// Sum over the route's stops of how many km each is beyond ALONE_KM from its nearest neighbour
// on the same route (the warehouse counts as a neighbour).
function aloneKm(p, len) {
  let sum = 0;
  for (let a = 0; a < len; a++) {
    const i = members[a];
    let near = Math.hypot(p.px[i], p.py[i]);
    for (let b = 0; b < len && near > ALONE_KM; b++) {
      if (b === a) continue;
      const j = members[b];
      const d = Math.hypot(p.px[i] - p.px[j], p.py[i] - p.py[j]);
      if (d < near) near = d;
    }
    if (near > ALONE_KM) sum += near - ALONE_KM;
  }
  return sum;
}

export function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const shiftStartOf = (p) => p.shiftStart ?? p.start;
const otAtOf = (p, r) => (p.otAt && p.otAt[r] != null ? p.otAt[r] : Infinity);
const miles = (p, i, j) => (p.dist ? p.dist[i][j] : 0);
// Drive minutes from i to j when leaving at minute t: afternoon traffic once it's late enough.
const legTime = (p, t, i, j) => (p.time2 && t >= p.switchAt ? p.time2 : p.time)[i][j];

// Full timeline of one route (driven by driver r), used for display and pay.
export function simulateRoute(route, p, r = 0) {
  let t = p.start;
  let prev = 0;
  let drive = 0;
  let dist = 0;
  let wait = 0;
  let late = 0;
  const stops = [];
  for (const i of route) {
    const leg = legTime(p, t, prev, i);
    t += leg;
    drive += leg;
    dist += miles(p, prev, i);
    if (p.open[i] != null && t < p.open[i]) {
      wait += p.open[i] - t;
      t = p.open[i];
    }
    const lateBy = p.due[i] != null && t > p.due[i] ? t - p.due[i] : 0;
    late += lateBy;
    stops.push({ stop: i, arrive: t, depart: t + p.service[i], drive: leg, late: lateBy });
    t += p.service[i];
    prev = i;
  }
  let returnDrive = 0;
  if (route.length) {
    returnDrive = legTime(p, t, prev, 0);
    t += returnDrive;
    drive += returnDrive;
    dist += miles(p, prev, 0);
  }
  const finish = route.length ? t : p.start;
  const paid = route.length ? finish - shiftStartOf(p) : 0;
  const ot = route.length ? Math.min(paid, Math.max(0, finish - otAtOf(p, r))) : 0;
  return {
    stops,
    finish,
    duration: route.length ? finish - p.start : 0,
    paid,
    ot,
    miles: dist,
    drive,
    returnDrive,
    wait,
    late,
    pastEnd: Math.max(0, finish - p.endBy),
  };
}

// Cost and finish time of driver r's `route` with stop `ins` inserted before position `pos`
// (pass ins = -1 to evaluate the route as-is). Allocation-free for the hot loop.
function routeEval(route, p, w, ins, pos, out, r) {
  const len = route.length + (ins >= 0 ? 1 : 0);
  if (len === 0) {
    out.cost = 0;
    out.finish = p.start;
    return out;
  }
  let t = p.start;
  let prev = 0;
  let late = 0;
  let dist = 0;
  let off = 0;
  let sx = 0;
  let sy = 0;
  let ss = 0;
  const shape = p.compact && p.px;
  const lonely = p.alone && p.px;
  for (let k = 0, x = 0; k < len; k++) {
    let i;
    if (ins >= 0 && k === pos) i = ins;
    else i = route[x++];
    members[k] = i;
    if (shape) {
      sx += p.px[i];
      sy += p.py[i];
      ss += p.px[i] * p.px[i] + p.py[i] * p.py[i];
    }
    if (p.lock && p.lock[i] != null && p.lock[i] !== r) off += LOCKED;
    else if (p.home && p.home[i] != null && p.home[i] !== r) off += p.awayOf ? p.awayOf[i] || 0 : p.away || 0;
    t += legTime(p, t, prev, i);
    if (p.dist) dist += p.dist[prev][i];
    const o = p.open[i];
    if (o != null && t < o) t = o;
    const d = p.due[i];
    if (d != null && t > d) late += t - d;
    t += p.service[i];
    prev = i;
  }
  t += legTime(p, t, prev, 0);
  if (p.dist) dist += p.dist[prev][0];
  const pastEnd = t > p.endBy ? t - p.endBy : 0;
  const otAt = otAtOf(p, r);
  const paid = t - shiftStartOf(p);
  const ot = t > otAt ? Math.min(paid, t - otAt) : 0;
  // Spread: sqrt(stops x sum of squared km from the route's middle), about stops x typical distance.
  const spread = shape ? Math.sqrt(Math.max(0, ss - (sx * sx + sy * sy) / len) * len) : 0;
  out.cost = paid + 0.5 * ot + (p.fuelPerMile || 0) * dist + w.late * late + pastEndCost(w, pastEnd) + off + (shape ? p.compact * spread : 0) + (lonely ? p.alone * aloneKm(p, len) : 0);
  out.finish = t;
  return out;
}

class State {
  constructor(routes, p, w) {
    this.p = p;
    this.w = w;
    this.routes = routes;
    this.cost = routes.map(() => 0);
    this.finish = routes.map(() => p.start);
    const tmp = {};
    for (let r = 0; r < routes.length; r++) this.refresh(r, tmp);
  }
  refresh(r, tmp = {}) {
    routeEval(this.routes[r], this.p, this.w, -1, 0, tmp, r);
    this.cost[r] = tmp.cost;
    this.finish[r] = tmp.finish;
  }
  total() {
    let sum = 0;
    let max = -Infinity;
    let min = Infinity;
    let empty = 0;
    for (let r = 0; r < this.routes.length; r++) {
      sum += this.cost[r];
      if (this.finish[r] > max) max = this.finish[r];
      if (this.finish[r] < min) min = this.finish[r];
      if (!this.routes[r].length) empty++;
    }
    return sum + this.w.balance * (max - min) + this.w.empty * empty;
  }
  clone() {
    const s = Object.create(State.prototype);
    s.p = this.p;
    s.w = this.w;
    s.routes = this.routes.map((r) => r.slice());
    s.cost = this.cost.slice();
    s.finish = this.finish.slice();
    return s;
  }
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Spread (max finish - min finish) if route r's finish became f.
function spreadWith(state, r, f) {
  let max = f;
  let min = f;
  for (let k = 0; k < state.finish.length; k++) {
    if (k === r) continue;
    if (state.finish[k] > max) max = state.finish[k];
    if (state.finish[k] < min) min = state.finish[k];
  }
  return max - min;
}

function insertAll(state, stops, rng, noise) {
  const { p, w } = state;
  const tmp = {};
  for (const s of stops) {
    const curSpread = spreadWith(state, -1, state.finish[0]);
    let best = Infinity;
    let bestR = 0;
    let bestPos = 0;
    let bestFinish = 0;
    let bestCost = 0;
    for (let r = 0; r < state.routes.length; r++) {
      const route = state.routes[r];
      const emptyBonus = route.length ? 0 : w.empty;
      for (let pos = 0; pos <= route.length; pos++) {
        routeEval(route, p, w, s, pos, tmp, r);
        let delta =
          tmp.cost - state.cost[r] + w.balance * (spreadWith(state, r, tmp.finish) - curSpread) - emptyBonus;
        if (noise) delta *= 1 + noise * (rng() - 0.5);
        if (delta < best) {
          best = delta;
          bestR = r;
          bestPos = pos;
          bestFinish = tmp.finish;
          bestCost = tmp.cost;
        }
      }
    }
    state.routes[bestR].splice(bestPos, 0, s);
    state.cost[bestR] = bestCost;
    state.finish[bestR] = bestFinish;
  }
}

function ruin(state, rng, n) {
  const { p } = state;
  const maxRemove = Math.min(12, Math.max(3, Math.ceil(n * 0.3)));
  const k = 1 + Math.floor(rng() * maxRemove);
  const mode = rng();
  let removed;
  if (mode < 0.4) {
    // random stops
    const all = state.routes.flat();
    removed = shuffle(all, rng).slice(0, k);
  } else if (mode < 0.8) {
    // a stop and its nearest neighbours
    const all = state.routes.flat();
    const seed = all[Math.floor(rng() * all.length)];
    removed = all
      .map((x) => [x, p.time[seed][x] + p.time[x][seed]])
      .sort((a, b) => a[1] - b[1])
      .slice(0, k)
      .map((x) => x[0]);
  } else {
    // a consecutive piece of one route
    const nonEmpty = state.routes.map((r, i) => i).filter((i) => state.routes[i].length);
    const r = nonEmpty[Math.floor(rng() * nonEmpty.length)];
    const route = state.routes[r];
    const len = Math.min(k, route.length);
    const start = Math.floor(rng() * (route.length - len + 1));
    removed = route.slice(start, start + len);
  }
  const set = new Set(removed);
  const tmp = {};
  for (let r = 0; r < state.routes.length; r++) {
    const before = state.routes[r].length;
    state.routes[r] = state.routes[r].filter((x) => !set.has(x));
    if (state.routes[r].length !== before) state.refresh(r, tmp);
  }
  return removed;
}

function orderForInsert(removed, p, rng) {
  const r = rng();
  if (r < 0.5) return shuffle(removed, rng);
  if (r < 0.75) {
    // hardest first: stops with a deadline, then far from the warehouse
    return removed.sort((a, b) => (p.due[a] ?? 1e9) - (p.due[b] ?? 1e9) || p.time[0][b] - p.time[0][a]);
  }
  return removed.sort((a, b) => p.time[0][b] - p.time[0][a]);
}

// Routes up to this many stops get their exact best order (every order checked).
export const EXACT = 14;

// The best order of one route for driver r, by dynamic programming over which stops are done and
// which was last: about n² x 2ⁿ steps, a few milliseconds for 12 stops. Waiting, deliver-by times,
// afternoon traffic and fuel are counted as in routeEval. Returns null if the route is too long.
export function bestOrder(route, p, w, r = 0) {
  const n = route.length;
  if (n < 3 || n > EXACT) return null;
  const full = 1 << n;
  const key = new Float64Array(full * n).fill(Infinity); // finish of the last stop + penalties so far
  const time = new Float64Array(full * n);
  const from = new Int8Array(full * n).fill(-1);
  const fuel = p.fuelPerMile || 0;
  const step = (t, a, b) => {
    let u = t + legTime(p, t, a, b);
    const o = p.open[b];
    if (o != null && u < o) u = o;
    const d = p.due[b];
    const late = d != null && u > d ? u - d : 0;
    return [u + p.service[b], w.late * late + fuel * miles(p, a, b)];
  };
  for (let k = 0; k < n; k++) {
    const [t, extra] = step(p.start, 0, route[k]);
    const s = (1 << k) * n + k;
    time[s] = t;
    key[s] = t + extra;
  }
  for (let mask = 1; mask < full; mask++) {
    for (let k = 0; k < n; k++) {
      const s = mask * n + k;
      if (key[s] === Infinity) continue;
      const extraSoFar = key[s] - time[s];
      for (let j = 0; j < n; j++) {
        if (mask & (1 << j)) continue;
        const [t, extra] = step(time[s], route[k], route[j]);
        const s2 = (mask | (1 << j)) * n + j;
        const v = t + extraSoFar + extra;
        if (v < key[s2]) {
          key[s2] = v;
          time[s2] = t;
          from[s2] = k;
        }
      }
    }
  }
  const last = full - 1;
  let bestK = 0;
  let best = Infinity;
  for (let k = 0; k < n; k++) {
    const s = last * n + k;
    const t = time[s] + legTime(p, time[s], route[k], 0);
    const v = key[s] - time[s] + t + fuel * miles(p, route[k], 0) + pastEndCost(w, t - p.endBy);
    if (v < best) [best, bestK] = [v, k];
  }
  const order = [];
  for (let mask = last, k = bestK; k >= 0; ) {
    order.push(route[k]);
    const prevK = from[mask * n + k];
    mask &= ~(1 << k);
    k = prevK;
  }
  return order.reverse();
}

// Tries `routes` (changed routes only, by index) in the state; keeps them if the total improves.
function tryRoutes(state, changes, tmp) {
  const before = state.total();
  const old = changes.map(([r]) => [r, state.routes[r], state.cost[r], state.finish[r]]);
  for (const [r, route] of changes) {
    state.routes[r] = route;
    state.refresh(r, tmp);
  }
  if (state.total() < before - 1e-6) return true;
  for (const [r, route, cost, finish] of old) [state.routes[r], state.cost[r], state.finish[r]] = [route, cost, finish];
  return false;
}

// Best order for each route: exact for short routes, else 2-opt and moving single stops.
function orderRoutes(state, tmp) {
  const { p, w } = state;
  let improved = false;
  for (let r = 0; r < state.routes.length; r++) {
    const route = state.routes[r];
    if (route.length < 2) continue;
    const exact = bestOrder(route, p, w, r);
    if (exact) {
      if (exact.join() !== route.join() && tryRoutes(state, [[r, exact]], tmp)) improved = true;
      continue;
    }
    let again = true;
    while (again) {
      again = false;
      const cur = state.routes[r];
      for (let i = 0; i < cur.length - 1 && !again; i++) {
        for (let j = i + 1; j < cur.length && !again; j++) {
          const rev = cur.slice(0, i).concat(cur.slice(i, j + 1).reverse(), cur.slice(j + 1));
          if (tryRoutes(state, [[r, rev]], tmp)) again = improved = true;
        }
      }
      for (let i = 0; i < cur.length && !again; i++) {
        const rest = cur.slice(0, i).concat(cur.slice(i + 1));
        for (let pos = 0; pos <= rest.length && !again; pos++) {
          if (pos === i) continue;
          const moved = rest.slice(0, pos).concat([cur[i]], rest.slice(pos));
          if (tryRoutes(state, [[r, moved]], tmp)) again = improved = true;
        }
      }
    }
  }
  return improved;
}

// Moving one stop to another truck, or swapping two stops between trucks, when that lowers the total.
function exchange(state, tmp) {
  const { p, w } = state;
  let improved = false;
  const R = state.routes.length;
  for (let a = 0; a < R; a++) {
    for (let i = 0; i < state.routes[a].length; i++) {
      const s = state.routes[a][i];
      const without = state.routes[a].filter((x) => x !== s);
      let done = false;
      for (let b = 0; b < R && !done; b++) {
        if (b === a) continue;
        // cheapest spot for s in route b
        let bestPos = 0;
        let bestCost = Infinity;
        for (let pos = 0; pos <= state.routes[b].length; pos++) {
          routeEval(state.routes[b], p, w, s, pos, tmp, b);
          if (tmp.cost < bestCost) [bestCost, bestPos] = [tmp.cost, pos];
        }
        const into = state.routes[b].slice();
        into.splice(bestPos, 0, s);
        if (tryRoutes(state, [[a, without], [b, into]], tmp)) {
          improved = done = true;
          i--;
          break;
        }
        // swap s with each stop of route b, each put at its cheapest spot in the other route
        for (let j = 0; j < state.routes[b].length && !done; j++) {
          const t = state.routes[b][j];
          const bWithout = state.routes[b].filter((x) => x !== t);
          const place = (route, x, r) => {
            let bp = 0;
            let bc = Infinity;
            for (let pos = 0; pos <= route.length; pos++) {
              routeEval(route, p, w, x, pos, tmp, r);
              if (tmp.cost < bc) [bc, bp] = [tmp.cost, pos];
            }
            const out = route.slice();
            out.splice(bp, 0, x);
            return out;
          };
          if (tryRoutes(state, [[a, place(without, t, a)], [b, place(bWithout, s, b)]], tmp)) {
            improved = done = true;
            i--;
          }
        }
      }
    }
  }
  return improved;
}

// Giving one driver's whole route to another driver and theirs to the first. Drivers differ only
// in their usual stops and overtime start, so a good route can sit with the wrong driver, and
// moving it there stop by stop would cost the keep-with-driver amount at every step.
function swapRoutes(state, tmp) {
  let improved = false;
  for (let a = 0; a < state.routes.length; a++) {
    for (let b = a + 1; b < state.routes.length; b++) {
      if (tryRoutes(state, [[a, state.routes[b]], [b, state.routes[a]]], tmp)) improved = true;
    }
  }
  return improved;
}

// Polish: stop moves and swaps between trucks, and each route's best order, until nothing improves.
function polish(state) {
  const tmp = {};
  for (let round = 0; round < 30; round++) {
    const moved = swapRoutes(state, tmp) | exchange(state, tmp);
    const ordered = orderRoutes(state, tmp);
    if (!moved && !ordered) break;
  }
}

// Several independent searches (options.restarts, default 3) share the time; the best one wins.
// One search can settle on a plan it can't get out of (e.g. two drivers each doing part of the
// other's side of town), and a fresh start usually avoids it.
export function solve(problem, options = {}) {
  const p = problem;
  const w = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
  const n = p.service.length - 1;
  const restarts = n > 1 ? Math.max(1, options.restarts ?? 3) : 1;
  const timeLimit = options.timeLimitMs ?? 1500;
  const maxIter = options.iterations ?? 200000;
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = now();
  let best = null;
  let iterations = 0;
  for (let k = 0; k < restarts; k++) {
    const r = search(p, w, (options.seed ?? 12345) + k * 7919, timeLimit / restarts, Math.ceil(maxIter / restarts), now);
    iterations += r.iterations;
    if (!best || r.state.total() < best.total() - 1e-9) best = r.state;
  }
  return { ...summarize(best.routes, p), objective: best.total(), iterations, ms: Math.round(now() - t0) };
}

// One ruin-and-recreate search with simulated annealing, then the polish.
function search(p, w, seed, timeLimit, maxIter, now) {
  const n = p.service.length - 1;
  const vehicles = Math.max(1, p.vehicles);
  const rng = makeRng(seed);
  const t0 = now();

  let cur = new State(Array.from({ length: vehicles }, () => []), p, w);
  const stops = Array.from({ length: n }, (_, i) => i + 1);
  if (n > 0) insertAll(cur, orderForInsert(stops, p, rng), rng, 0);
  let curCost = cur.total();
  let best = cur.clone();
  let bestCost = curCost;

  let iter = 0;
  if (n > 1) {
    const temp0 = Math.max(2, curCost * 0.01);
    while (iter < maxIter) {
      if ((iter & 63) === 0 && now() - t0 > timeLimit) break;
      iter++;
      const progress = Math.min(1, (now() - t0) / timeLimit);
      const temp = temp0 * (1 - progress) + 0.01;
      const cand = cur.clone();
      if (vehicles > 1 && rng() < 0.05) {
        // swap two drivers' whole routes
        const a = Math.floor(rng() * vehicles);
        const b = (a + 1 + Math.floor(rng() * (vehicles - 1))) % vehicles;
        [cand.routes[a], cand.routes[b]] = [cand.routes[b], cand.routes[a]];
        cand.refresh(a);
        cand.refresh(b);
      } else {
        const removed = ruin(cand, rng, n);
        insertAll(cand, orderForInsert(removed, p, rng), rng, rng() < 0.3 ? 0.2 : 0);
      }
      const c = cand.total();
      if (c < curCost - 1e-9 || rng() < Math.exp(-(c - curCost) / temp)) {
        cur = cand;
        curCost = c;
        if (c < bestCost - 1e-9) {
          best = cand.clone();
          bestCost = c;
        }
      }
    }
  }
  polish(best);
  return { state: best, iterations: iter };
}

// Timelines and totals for a set of routes (also used after manual edits).
export function summarize(orders, p) {
  const routes = orders.map((route, r) => ({ order: route.slice(), ...simulateRoute(route, p, r) }));
  const finishes = routes.filter((r) => r.order.length).map((r) => r.finish);
  return {
    routes,
    totalMinutes: routes.reduce((s, r) => s + r.duration, 0),
    paidMinutes: routes.reduce((s, r) => s + r.paid, 0),
    otMinutes: routes.reduce((s, r) => s + r.ot, 0),
    miles: routes.reduce((s, r) => s + r.miles, 0),
    totalDrive: routes.reduce((s, r) => s + r.drive, 0),
    lastFinish: finishes.length ? Math.max(...finishes) : p.start,
    firstFinish: finishes.length ? Math.min(...finishes) : p.start,
    lateStops: routes.flatMap((r) => r.stops.filter((s) => s.late > 0.5).map((s) => s.stop)),
    pastEndMinutes: routes.reduce((s, r) => s + r.pastEnd, 0),
  };
}

// Add one stop at its cheapest spot without reshuffling anything else.
// minPos[r] = first allowed position in route r (stops before it are already done);
// Infinity keeps the stop out of route r entirely.
export function insertStop(orders, p, stop, minPos = [], weights = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...weights };
  const tmp = {};
  let best = Infinity;
  let bestR = 0;
  let bestPos = 0;
  orders.forEach((route, r) => {
    if (minPos[r] === Infinity) return;
    const base = routeEval(route, p, w, -1, 0, tmp, r).cost;
    for (let pos = Math.min(minPos[r] || 0, route.length); pos <= route.length; pos++) {
      const delta = routeEval(route, p, w, stop, pos, tmp, r).cost - base;
      if (delta < best) {
        best = delta;
        bestR = r;
        bestPos = pos;
      }
    }
  });
  const out = orders.map((r) => r.slice());
  out[bestR].splice(bestPos, 0, stop);
  return out;
}

// The search's own score for a set of routes (lower is better), to compare two plans fairly.
export function costOf(orders, p, weights = {}) {
  return new State(orders.map((r) => r.slice()), p, { ...DEFAULT_WEIGHTS, ...weights }).total();
}
