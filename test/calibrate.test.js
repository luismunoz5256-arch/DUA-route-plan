import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctTimes, fitSamples, driveSamples, MIN_DAYS } from '../js/calibrate.js';

test('correction adds a fixed time per hop and scales Google time; same place stays 0', () => {
  const out = correctTimes([[0, 10], [20, 0]], { perLeg: 2, factor: 1.1 });
  assert.deepEqual(out, [[0, 13], [24, 0]]);
});

test('fit recovers per-hop time and factor from truck days', () => {
  const samples = Array.from({ length: 20 }, (_, i) => {
    const legs = 8 + (i % 7);
    const google = 90 + i * 3;
    return { legs, google, real: 2.5 * legs + 1.1 * google };
  });
  const f = fitSamples(samples);
  assert.ok(Math.abs(f.perLeg - 2.5) < 0.01, f.perLeg);
  assert.ok(Math.abs(f.factor - 1.1) < 0.001, f.factor);
  assert.equal(f.days, 20);
});

test('no fit with too few days, and bounds keep odd data sensible', () => {
  assert.equal(fitSamples([{ legs: 10, google: 100, real: 130 }]), null);
  const wild = Array.from({ length: MIN_DAYS }, (_, i) => ({ legs: 10 + i, google: 100 + i, real: 1000 + i * 50 }));
  const f = fitSamples(wild);
  assert.ok(f.perLeg <= 5 && f.factor <= 1.6);
});

test('truck days come from History, skipping days the truck did not follow the route', () => {
  const history = {
    '2026-12-01': {
      drivers: [{ name: 'A', gDrive: 100, legs: 11 }, { name: 'B', gDrive: 90, legs: 9 }, { name: 'C', gDrive: 90, legs: 9 }],
      stats: {
        A: { driveMin: 140, planned: 10, visited: 10, left: 725 },
        B: { driveMin: 140, planned: 8, visited: 2, left: 725 }, // didn't follow the route
        C: { driveMin: 140, planned: 8, visited: 8, left: 525 }, // left in the morning, other work
      },
    },
  };
  const plans = { '2026-12-01': { start: 720 } };
  assert.deepEqual(driveSamples(history, plans), [{ date: '2026-12-01', name: 'A', legs: 11, google: 100, real: 140 }]);
});
