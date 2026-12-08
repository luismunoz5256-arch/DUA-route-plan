// Sides of town: each driver can have a home side (west, east, Lower Valley / Socorro / Horizon, central), and each
// stop's side comes from where it is compared with the warehouse. A stop leans toward the driver
// of its side, but it's only a preference: it moves to another driver when that saves money.
// The lines suit El Paso with the warehouse on Hawkins (downtown is about 10 km west of it).

export const SIDES = ['west', 'east', 'southeast', 'central'];

// Which side a place is on: km east (dx) and north (dy) of the warehouse.
// I-10 from Ascarate to past Horizon, as [km east, km north] of the warehouse (traced from clients
// on each side of it: North Loop, Delta, South Yarbrough and 800 N Zaragoza south of it; North
// Yarbrough, Lee Trevino, George Dieter, North Zaragoza and Bob Hope north of it). The Lower Valley
// is south of it.
const I10 = [[-4.5, 0.4], [0, -0.5], [3, -2.0], [5.5, -2.9], [8, -4.4], [11, -6.0], [20, -12]];
function southOfI10(dx, dy) {
  if (dx < I10[0][0] || dx > I10[I10.length - 1][0]) return false;
  for (let k = 1; k < I10.length; k++) {
    const [x0, y0] = I10[k - 1];
    const [x1, y1] = I10[k];
    if (dx <= x1) return dy < y0 + ((dx - x0) / (x1 - x0)) * (y1 - y0);
  }
  return false;
}

export function sideOf(place, depot) {
  const dx = (Number(place.lng) - depot.lng) * 111.32 * Math.cos((depot.lat * Math.PI) / 180);
  const dy = (Number(place.lat) - depot.lat) * 110.57;
  if (dx < -12) return 'west'; // the west side, Sunland Park, Canutillo, Anthony
  if ((dy < -6 && dx > -6) || southOfI10(dx, dy)) return 'southeast'; // Lower Valley (south of I-10 from Ascarate), Socorro, Horizon City
  if (dx > 4) return 'east';
  return 'central'; // downtown, northeast, around the warehouse
}

// sides: { driverName: side }. The first driver in `order` whose side it is, or ''.
export function sideDriver(place, depot, sides, order) {
  if (!depot || !sides) return '';
  const side = sideOf(place, depot);
  return order.find((name) => sides[name] === side) || '';
}

// The sides as first set up: Driver 1 west, 2 east, 3 Lower Valley / Socorro / Horizon, 4 central.
export function defaultSides(order) {
  return Object.fromEntries(SIDES.map((side, i) => [order[i], side]).filter(([name]) => name));
}

// How far inside its side of town a place is: km to the nearest spot on another side (looked for
// in every direction, up to `max` km). Stops near a line between sides are cheap to hand over.
export function sideDepth(place, depot, max = 6) {
  const side = sideOf(place, depot);
  const kmLng = 111.32 * Math.cos((depot.lat * Math.PI) / 180);
  for (let km = 0.5; km <= max; km += 0.5) {
    for (let a = 0; a < 16; a++) {
      const ang = (a / 16) * 2 * Math.PI;
      const q = { lat: Number(place.lat) + (km * Math.sin(ang)) / 110.57, lng: Number(place.lng) + (km * Math.cos(ang)) / kmLng };
      if (sideOf(q, depot) !== side) return km - 0.25;
    }
  }
  return max;
}

// Share of the "keep with usual driver" amount for a stop kept by its side of town: nothing on the
// line, all of it from `full` km inside.
export const sideShare = (place, depot, full = 4) => Math.min(1, sideDepth(place, depot, full) / full);
