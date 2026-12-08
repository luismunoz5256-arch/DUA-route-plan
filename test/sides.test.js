import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sideOf, sideDriver, defaultSides, sideShare } from '../js/sides.js';

const depot = { lat: 31.7836, lng: -106.3874 }; // 840 N Hawkins Blvd

test('El Paso places land on the expected side of town', () => {
  const places = {
    'Sunland Park': [31.796, -106.58, 'west'],
    Canutillo: [31.911, -106.598, 'west'],
    Anthony: [31.999, -106.605, 'west'],
    'West side (Coronado)': [31.82, -106.56, 'west'],
    Downtown: [31.759, -106.487, 'central'],
    Northeast: [31.88, -106.43, 'central'],
    'Near the warehouse': [31.79, -106.37, 'central'],
    'East side': [31.78, -106.30, 'east'],
    'Far east': [31.80, -106.22, 'east'],
    Ysleta: [31.69, -106.32, 'southeast'],
    // Lower Valley: south of I-10 from Yarbrough east
    'North Loop at Yarbrough': [31.7501, -106.3547, 'southeast'],
    'South Yarbrough': [31.7366, -106.3737, 'southeast'],
    'Delta Dr (Ascarate) stays central': [31.7755, -106.4191, 'central'],
    // just north of I-10
    'North Zaragoza': [31.7583, -106.304, 'east'],
    'North Yarbrough': [31.7791, -106.3505, 'central'],
    Socorro: [31.654, -106.303, 'southeast'],
    'Horizon City': [31.693, -106.207, 'southeast'],
  };
  for (const [name, [lat, lng, side]] of Object.entries(places)) assert.equal(sideOf({ lat, lng }, depot), side, name);
});

test('each side belongs to the driver set for it', () => {
  const order = ['Driver 1', 'Driver 2', 'Driver 3', 'Driver 4'];
  const sides = defaultSides(order);
  assert.deepEqual(sides, { 'Driver 1': 'west', 'Driver 2': 'east', 'Driver 3': 'southeast', 'Driver 4': 'central' });
  assert.equal(sideDriver({ lat: 31.796, lng: -106.58 }, depot, sides, order), 'Driver 1');
  assert.equal(sideDriver({ lat: 31.654, lng: -106.303 }, depot, sides, order), 'Driver 3');
  assert.equal(sideDriver({ lat: 31.759, lng: -106.487 }, depot, { 'Driver 1': 'west' }, order), '');
  assert.equal(sideDriver({ lat: 31.759, lng: -106.487 }, null, sides, order), '');
});

test('a stop near the line between two sides is cheap to hand over, one deep inside is not', () => {
  // West starts about 12 km west of the warehouse.
  const kmLng = 111.32 * Math.cos((depot.lat * Math.PI) / 180);
  const at = (kmWest) => ({ lat: depot.lat, lng: depot.lng - kmWest / kmLng });
  assert.ok(sideShare(at(12.5), depot) < 0.2, 'just past the line');
  assert.equal(sideShare(at(25), depot), 1, 'deep in the west side');
  assert.ok(sideShare(at(14), depot) > sideShare(at(12.5), depot));
});
