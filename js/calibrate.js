// Drive-time correction learned from the trucks. Google's drive times leave out parking, pulling
// out, getting in and out of the truck and the like, which adds up on routes with many short hops.
// Compared with what the trucks really drove (MyGeotab), each hop takes `perLeg` minutes more and
// driving takes `factor` times Google's time:  real ≈ perLeg + factor × Google.

import { summarize } from './solver.js';

// Fitted from 45 truck days (Oct–Dec 2026): 2.5 min per hop + 1.5%, which cut the error in a
// route's driving from 37 to 16 minutes. Used until there are MIN_DAYS truck days to fit.
export const DEFAULT_DRIVE_FIX = { perLeg: 2.47, factor: 1.015 };
export const MIN_DAYS = 20;

// A copy of a drive-time table with the correction applied (same place to same place stays 0).
export function correctTimes(time, fix) {
  if (!fix || !time) return time;
  return time.map((row, i) => row.map((t, j) => (i === j || t === 0 ? t : fix.perLeg + fix.factor * t)));
}

// One sample per driver-day the trucks were read: { legs, google, real } minutes of driving.
// Google's driving comes from History (saved with each plan from now on) or, for older days, from
// the day's saved plan. Days where the truck didn't follow the route (fewer than 80% of stops
// reached, or left more than an hour off the planned time) are left out.
export function driveSamples(history = {}, plans = {}) {
  const out = [];
  for (const [date, h] of Object.entries(history)) {
    if (!h?.stats) continue;
    const plan = plans[date];
    let fromPlan = null;
    if (plan?.options && plan.problem?.time) {
      const opt = plan.options.find((o) => o.k === plan.view);
      if (opt) {
        const s = summarize(opt.orders, { ...plan.problem, start: plan.start, endBy: plan.endBy, shiftStart: plan.shiftStart, switchAt: plan.switchAt, otAt: plan.otAt });
        fromPlan = Object.fromEntries(s.routes.map((r, i) => [(plan.crew || [])[i], r]).filter(([name, r]) => name && r.order.length));
      }
    }
    for (const [name, st] of Object.entries(h.stats)) {
      if (!st || st.driveMin == null || !st.planned || st.visited / st.planned < 0.8) continue;
      const d = (h.drivers || []).find((x) => x.name === name);
      const start = plan?.start ?? null;
      if (start != null && st.left != null && Math.abs(st.left - start) > 60) continue;
      if (d?.gDrive != null && d.legs) out.push({ date, name, legs: d.legs, google: d.gDrive, real: st.driveMin });
      else if (fromPlan?.[name]) out.push({ date, name, legs: fromPlan[name].order.length + 1, google: fromPlan[name].drive, real: st.driveMin });
    }
  }
  return out;
}

// Least-squares fit of real = perLeg × legs + factor × google over the samples, or null with too
// few days. Kept within sensible bounds so a few odd days can't make plans unrealistic.
export function fitSamples(samples) {
  if (samples.length < MIN_DAYS) return null;
  let s11 = 0;
  let s12 = 0;
  let s22 = 0;
  let y1 = 0;
  let y2 = 0;
  for (const { legs, google, real } of samples) {
    s11 += legs * legs;
    s12 += legs * google;
    s22 += google * google;
    y1 += legs * real;
    y2 += google * real;
  }
  const det = s11 * s22 - s12 * s12;
  if (!det) return null;
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const perLeg = clamp((y1 * s22 - y2 * s12) / det, 0, 5);
  const factor = clamp((s11 * y2 - s12 * y1) / det, 0.9, 1.6);
  return { perLeg: Math.round(perLeg * 100) / 100, factor: Math.round(factor * 1000) / 1000, days: samples.length };
}

export const fitDriveTimes = (history, plans) => fitSamples(driveSamples(history, plans));
