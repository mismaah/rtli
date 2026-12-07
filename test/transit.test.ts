import { describe, it, expect, beforeEach } from 'vitest';
import fixture from './fixtures/routedetails.json';
import roadShapeR1 from './fixtures/roadshape-r1.json';
import {
  buildGraph,
  DEFAULT_HEADWAY_MIN,
  estimateRideMinutes,
  measuredRideMinutes,
  MAX_PLAUSIBLE_BUS_KMH,
  MAX_TRANSFER_WALK_M,
  rideMeters,
} from '@/lib/transit/buildGraph';
import {
  findSameJourney,
  findSharedJourney,
  generalizedCost,
  itineraryEstimateReason,
  itinerarySignature,
  legEstimateReason,
  MAX_WRAP_STOPS,
  ARRIVE_BY_WINDOW_MIN,
  planArrivingBy,
  planJourney,
  refreshItinerary,
  totalDistanceM,
} from '@/lib/transit/plan';
import {
  mergeLiveEtas,
  preferEtas,
  routeCodesOf,
  type LiveEtaIndex,
} from '@/lib/transit/liveOverlay';
import { parseEta } from '@/lib/transit/parseEta';
import {
  parseClock,
  formatClock,
  formatDuration,
  minutesOfDay,
  formatAgo,
  msUntilNextMinute,
} from '@/lib/time';
import { haversineMeters, bearingDegrees, compassPoint, type LatLng } from '@/lib/geo';
import { patternGraph } from '@/lib/transit/patternGraph';
import {
  addDays,
  chooseDay,
  chooseMode,
  chooseTime,
  otherDayOf,
  timingFromUrl,
  timingToUrl,
} from '@/lib/tripTiming';
import {
  updateTracks,
  type BusTrack,
  isPlausibleFix,
  isStopped,
  MIN_MOVE_M,
  MAX_GAP_MS,
  HEADING_EXPIRY_MS,
  TRAIL_MAX_AGE_MS,
  TRAIL_MAX_POINTS,
  type TrackedBus,
} from '@/lib/transit/busTracks';
import { commitTracks, readTracks, resetTracks } from '@/lib/transit/trackStore';
import {
  FULL_SNAP_M,
  NO_SNAP_M,
  nearestOnPath,
  polylinesOf,
  snapToRoute,
} from '@/lib/transit/snapToRoute';
import {
  currentLocation,
  encodePlace,
  parsePlaceRef,
  placeKey,
  resolvePlaceRef,
  samePlace,
} from '@/lib/transit/places';
import { readUrlState, toQueryString, writeUrlState } from '@/lib/urlState';
import { applyWalkPaths, walkLineOf, walkPathKey } from '@/lib/transit/walkPaths';
import {
  bearingAt,
  riddenShape,
  riddenStopCodes,
  shapePath,
  stopOffsets,
} from '@/lib/transit/routeShape';
import {
  AT_STOP_M,
  hourOf,
  PARKED_AFTER_MS,
  positionEtas,
  routeProgress,
} from '@/lib/transit/positionEta';
import {
  APPROACH_RADIUS_M,
  ARRIVE_RADIUS_M,
  arrivalRadius,
  believedPosition,
  BOARD_MATCH_M,
  TRUST_M,
  VEHICLE_TRUST_M,
  buildJourney,
  journeyFraction,
  pickBoardedBus,
  shouldAutoAdvance,
  stepProgress,
  stopsRemaining,
} from '@/lib/transit/journey';
import { useRecentTrips } from '@/store/recentTrips';
import type { LiveBus } from '@/api/rtl';
import type { RouteDetailsResponse } from '@/api/rtl';
import type { HistorySummary } from '@/api/history';
import {
  applyHistory,
  dayTypeOf,
  earlyBufferAt,
  headwayMinutesAt,
  MAX_EARLY_BUFFER_MIN,
  runsAt,
  typicalLateMinAt,
  waitMinutesAt,
  expectedLateMinAt,
  MAX_EXPECTED_LATE_MIN,
} from '@/lib/transit/applyHistory';
import type { BusLeg, Itinerary, Place, TransitGraph, WalkLeg } from '@/lib/transit/types';
import type { WalkPath } from '@/api/walking';

const graph = buildGraph(fixture as unknown as RouteDetailsResponse);

/** Fixture captured live on 2026-08-26; trip 29 was the first full R1 trip in it. */
const R1_TRIP = 29;

function stopPlace(code: string): Place {
  const stop = graph.stops.get(code);
  if (!stop) throw new Error(`fixture is missing stop ${code}`);
  return { name: stop.name, lat: stop.lat, lng: stop.lng, stopCode: stop.code };
}

describe('buildGraph', () => {
  it('loads the 15 Greater Malé routes and 101 unique stops', () => {
    expect(graph.routes.size).toBe(15);
    expect(graph.stops.size).toBe(101);
  });

  it('ignores atollRouteResponse', () => {
    const withAtolls = buildGraph({
      ...(fixture as unknown as RouteDetailsResponse),
      atollRouteResponse: [{ name: 'R.Dhuvaafaru', routeResponse: [{ code: 'ZZZ' }] }],
    });
    expect(withAtolls.routes.size).toBe(15);
    expect(withAtolls.routes.has('ZZZ')).toBe(false);
  });

  it('trims trailing tabs and spaces from names', () => {
    for (const stop of graph.stops.values()) {
      expect(stop.name).toBe(stop.name.trim());
      expect(stop.name).not.toMatch(/\t/);
    }
    expect(graph.stops.get('201')?.name).toBe('Carnival');
    expect(graph.stops.get('1313')?.name).toBe('Villimale Hospital');
  });

  it('parses coordinates from strings into finite numbers', () => {
    for (const stop of graph.stops.values()) {
      expect(Number.isFinite(stop.lat)).toBe(true);
      expect(Number.isFinite(stop.lng)).toBe(true);
    }
  });

  it('pivots timings[].order into whole trips across every stop', () => {
    const r1 = graph.routes.get('133')!;
    const trip = r1.trips.find((t) => t.tripOrder === R1_TRIP)!;
    expect(trip).toBeDefined();
    expect(r1.stops).toHaveLength(18);
    // Stop 1 Maafannu Bus Terminal -> stop 18 Maafannu Bus Terminal OPP.
    expect(trip.times[0]).toBe(parseClock('12:45'));
    expect(trip.times[17]).toBe(parseClock('13:55'));
  });

  it('never joins two stops into a ride no bus could have driven', () => {
    // RTL numbers one stop a trip out of step with its neighbours on six of the
    // fifteen routes, which read at face value put R8 across the 6.5 km bridge
    // from MACL Flat to Senahiya in two minutes — 194 km/h.
    for (const route of graph.routes.values()) {
      for (const trip of route.trips) {
        for (let i = 0; i + 1 < route.stops.length; i++) {
          const from = trip.elapsed[i];
          const to = trip.elapsed[i + 1];
          if (from == null || to == null) continue;
          const meters = rideMeters(route, graph.stops, i, i + 1);
          // A minute of published rounding, as buildGraph itself allows.
          const kmh = meters / 1000 / ((to - from + 1) / 60);
          expect(`${route.routeNumber} leg ${i}: ${kmh.toFixed(0)} km/h`).toBe(
            `${route.routeNumber} leg ${i}: ${Math.min(kmh, MAX_PLAUSIBLE_BUS_KMH).toFixed(0)} km/h`,
          );
        }
      }
    }
  });

  it('realigns R8 across the bridge onto the trip that actually ran it', () => {
    const r8 = graph.routes.get('128')!;
    const macl = r8.stops.findIndex((s) => s.stopCode === '11003');
    const senahiya = r8.stops.findIndex((s) => s.stopCode === '204');
    expect(senahiya).toBe(macl + 1);

    const trip = r8.trips.find((t) => t.times[macl] === parseClock('18:04'))!;
    expect(trip).toBeDefined();
    // 17 minutes, in line with the 15 the same route publishes for the return
    // crossing — not the 2 that reading `timings[].order` straight produces.
    expect(trip.elapsed[senahiya]! - trip.elapsed[macl]!).toBe(17);
    expect(trip.repairsBefore[senahiya]).toBe(trip.repairsBefore[macl]);
  });

  it('estimates a leg whose time RTL never published, and says it did', () => {
    // R3 gives STELCO to the airport terminal two minutes for 3.1 km, and no
    // shift recovers the missing quarter hour: it is not in the feed at all.
    const r3 = graph.routes.get('123')!;
    const stelco = r3.stops.findIndex((s) => s.stopCode === '105');
    const via = r3.stops.findIndex((s) => s.stopCode === '306');
    const trip = r3.trips.find((t) => t.times[stelco] != null && t.times[via] != null)!;

    expect(trip.times[via]! - trip.times[stelco]!).toBe(2);
    expect(trip.elapsed[via]! - trip.elapsed[stelco]!).toBe(11);
    expect(trip.repairsBefore[via]).toBeGreaterThan(trip.repairsBefore[stelco]);
  });

  it('leaves a genuine layover alone — only impossible legs are touched', () => {
    // 15 minutes to cover the 181 m from the airport terminal to the MACL office
    // is a bus waiting, not a misjoin, and shortening it would strand riders.
    const r3 = graph.routes.get('123')!;
    const via = r3.stops.findIndex((s) => s.stopCode === '306');
    const macl = r3.stops.findIndex((s) => s.stopCode === '11306');
    const trip = r3.trips.find((t) => t.times[via] != null && t.times[macl] != null)!;
    expect(trip.elapsed[macl]! - trip.elapsed[via]!).toBe(trip.times[macl]! - trip.times[via]!);
  });

  it('leaves R1 alone, whose timetable joins up as published', () => {
    const r1 = graph.routes.get('133')!;
    for (const trip of r1.trips) {
      expect(trip.repairsBefore.every((n) => n === 0)).toBe(true);
      // Both run from the trip's first timed stop, which is not always its first.
      const anchor = trip.times.findIndex((t) => t != null);
      for (let i = anchor; i < trip.times.length; i++) {
        if (trip.times[i] == null) continue;
        expect(trip.elapsed[i]! - trip.elapsed[anchor]!).toBe(
          trip.times[i]! - trip.times[anchor]!,
        );
      }
    }
  });

  it('never rewrites a published time, so stop departure boards stay RTL\'s own', () => {
    const published = new Map<string, Set<number>>();
    for (const raw of (fixture as unknown as RouteDetailsResponse).routeResponse ?? []) {
      for (const stop of raw.busRouteStopList ?? []) {
        const key = `${raw.code}/${stop.code}`;
        const times = published.get(key) ?? new Set<number>();
        for (const t of stop.timings ?? []) {
          const minutes = parseClock(t.timing);
          if (minutes != null) times.add(minutes);
        }
        published.set(key, times);
      }
    }

    for (const route of graph.routes.values()) {
      route.stops.forEach((rs, index) => {
        const times = published.get(`${route.code}/${rs.stopCode}`);
        if (!times || times.size === 0) return;
        for (const trip of route.trips) {
          const at = trip.times[index];
          if (at == null) continue;
          // Trips running past midnight are rolled past 1440 to keep the
          // planner's arithmetic monotonic; the clock time is unchanged.
          expect(times.has(at % (24 * 60))).toBe(true);
        }
      });
    }
  });

  it('keeps route stops ordered outbound then along the OPP return leg', () => {
    const r1 = graph.routes.get('133')!;
    expect(r1.stops.map((s) => s.order)).toEqual([...r1.stops.map((s) => s.order)].sort((a, b) => a - b));
    expect(r1.stops[3].stopCode).toBe('106');   // Hulhumale' Cemetery
    expect(r1.stops[14].stopCode).toBe('11106'); // ...OPP, same coords, later order
  });

  it('marks R10, R11, R12 and R15 as frequency routes with no timetable', () => {
    for (const code of ['122', '121', '130', '146']) {
      const route = graph.routes.get(code)!;
      expect(route.trips).toHaveLength(0);
      expect(route.headwayMin).toBeGreaterThan(0);
    }
    // ...and the scheduled routes do have trips.
    expect(graph.routes.get('133')!.trips.length).toBeGreaterThan(10);
  });

  it('never creates a walk transfer that crosses water', () => {
    for (const [from, transfers] of graph.walkTransfers) {
      const a = graph.stops.get(from)!;
      for (const t of transfers) {
        const b = graph.stops.get(t.to)!;
        expect(haversineMeters(a, b)).toBeLessThanOrEqual(MAX_TRANSFER_WALK_M);
      }
    }
  });
});

describe('planJourney', () => {
  const noon = parseClock('12:00')!;

  it('finds the direct R1 ride from Maafannu Bus Terminal to Amin Avenue', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon });
    expect(results.length).toBeGreaterThan(0);

    const direct = results.find(
      (it) => it.legs.filter((l) => l.kind === 'bus').length === 1,
    )!;
    expect(direct).toBeDefined();

    const bus = direct.legs.find((l): l is BusLeg => l.kind === 'bus')!;
    expect(bus.route.routeNumber).toBe('R1');
    expect(bus.boardStop.code).toBe('103');
    expect(bus.alightStop.code).toBe('114');
    expect(bus.numStops).toBe(12);
    expect(bus.arriveAt - bus.departAt).toBe(42);
    expect(direct.transfers).toBe(0);
    expect(direct.totalFare).toBe(10);
    expect(direct.estimated).toBe(false);
  });

  it('reaches Hulhumalé Phase 2 from Malé within two transfers', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('602'), { departAt: noon });
    expect(results.length).toBeGreaterThan(0);
    for (const it of results) expect(it.transfers).toBeLessThanOrEqual(2);
  });

  it('never rides a bus backwards around the route loop', () => {
    // Alighting before the boarding stop in the list is legal only as the bus
    // closes its loop, and then by at most MAX_WRAP_STOPS — anything further is
    // a ride running the wrong way, or a whole second lap.
    for (const dest of ['114', '602', '401', '1109', '1009', '201']) {
      for (const it of planJourney(graph, stopPlace('103'), stopPlace(dest), { departAt: noon })) {
        for (const leg of it.legs) {
          if (leg.kind !== 'bus') continue;
          const n = leg.route.stops.length;
          const board = leg.route.stops.findIndex((s) => s.stopCode === leg.boardStop.code);
          const alight = leg.route.stops.findIndex((s) => s.stopCode === leg.alightStop.code);
          const position = alight > board ? alight : alight + n;
          expect(position).toBeGreaterThan(board);
          expect(position).toBeLessThan(n + MAX_WRAP_STOPS + 1);
        }
      }
    }
  });

  it('rides R2 past its last stop to Carnival, where the loop closes', () => {
    // R2's stop list ends at Artificial Beach, but its roadshape is a closed
    // loop that carries on 190 m to Carnival to start the next trip. Riding to
    // Carnival leaves a 388 m walk to MTCC Tower against 588 m from Artificial
    // Beach, so before the loop was modelled the planner could only offer the
    // longer walk.
    const results = planJourney(graph, stopPlace('11201'), stopPlace('1009'), { departAt: noon });
    const direct = results.find(
      (it) => it.legs.filter((l) => l.kind === 'bus').length === 1,
    )!;
    expect(direct).toBeDefined();

    const bus = direct.legs.find((l): l is BusLeg => l.kind === 'bus')!;
    expect(bus.route.routeNumber).toBe('R2');
    expect(bus.boardStop.code).toBe('11201');
    expect(bus.alightStop.code).toBe('201');
    // CHSE is index 5 of 11, so the ride is the six stops round to index 0.
    expect(bus.numStops).toBe(6);
    // Measured the way the bus drove, not backwards through the list.
    expect(bus.meters).toBeGreaterThan(0);
    expect(bus.arriveAt).toBeGreaterThan(bus.departAt);
  });

  it('will not carry a rider a whole lap back to the stop they boarded at', () => {
    for (const dest of ['201', '101', '103', '601']) {
      for (const it of planJourney(graph, stopPlace('11201'), stopPlace(dest), { departAt: noon })) {
        for (const leg of it.legs) {
          if (leg.kind !== 'bus') continue;
          expect(leg.alightStop.code).not.toBe(leg.boardStop.code);
        }
      }
    }
  });

  it('returns nothing for Malé to Villimalé, which is ferry-only', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('1301'), { departAt: noon });
    expect(results).toHaveLength(0);
  });

  it('takes the bridge in the time it takes, not the two minutes RTL prints', () => {
    // The trip behind the screenshot: R8 leaving MACL Flat at 18:04. It arrived
    // at Senahiya 18:06 — an 8-minute door-to-door journey across the bridge.
    const results = planJourney(graph, stopPlace('11003'), stopPlace('204'), {
      departAt: parseClock('17:58')!,
    });
    const direct = results.find(
      (it) => it.legs.filter((l) => l.kind === 'bus').length === 1,
    )!;
    const bus = direct.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(bus.route.routeNumber).toBe('R8');
    expect(bus.departAt).toBe(parseClock('18:04'));
    expect(bus.arriveAt).toBe(parseClock('18:21'));
    // Realigned onto real published times, so nothing here was guessed.
    expect(bus.estimated).toBe(false);
  });

  it('surfaces a ride over a repaired leg as an estimate', () => {
    const results = planJourney(graph, stopPlace('105'), stopPlace('306'), {
      departAt: parseClock('12:00')!,
    });
    const bus = results
      .flatMap((it) => it.legs)
      .find((l): l is BusLeg => l.kind === 'bus' && l.route.routeNumber === 'R3')!;

    expect(bus.arriveAt - bus.departAt).toBe(11);
    expect(bus.estimated).toBe(true);
  });

  it('flags itineraries that rely on an unscheduled minibus route', () => {
    // R13 is Villimalé-internal and scheduled; R11 is an unscheduled Malé minibus.
    const results = planJourney(graph, stopPlace('1102'), stopPlace('1109'), { departAt: noon });
    const usingFrequency = results.filter((it) =>
      it.legs.some((l) => l.kind === 'bus' && l.estimated),
    );
    for (const it of usingFrequency) expect(it.estimated).toBe(true);
  });

  it('walks instead of routing a bus when the destination is next door', () => {
    const from = stopPlace('103');
    const near: Place = { name: 'Around the corner', lat: from.lat + 0.0004, lng: from.lng };
    const results = planJourney(graph, from, near, { departAt: noon });
    expect(results[0].legs).toHaveLength(1);
    expect(results[0].legs[0].kind).toBe('walk');
    expect(results[0].totalFare).toBe(0);
    // Set off when the search does, not at midnight.
    expect(results[0].departAt).toBe(noon);
    expect(results[0].arriveAt).toBeGreaterThan(noon);
  });

  it('never chains one walk leg straight into another', () => {
    // A walk transfer exists so the next round can board elsewhere; ending a
    // journey on one produced 2.3 km of walking before this was fixed.
    for (const dest of ['114', '602', '401', '1109']) {
      for (const it of planJourney(graph, stopPlace('103'), stopPlace(dest), { departAt: noon })) {
        for (let i = 1; i < it.legs.length; i++) {
          expect(it.legs[i - 1].kind === 'walk' && it.legs[i].kind === 'walk').toBe(false);
        }
      }
    }
  });

  it('honours the per-leg and whole-trip walking caps', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('602'), {
      departAt: noon,
      maxWalkM: 500,
      maxTotalWalkM: 900,
    });
    for (const it of results) {
      expect(it.totalWalkM).toBeLessThanOrEqual(900);
      for (const leg of it.legs) {
        if (leg.kind === 'walk') expect(leg.meters).toBeLessThanOrEqual(500);
      }
    }
  });

  it('prefers staying on the bus over walking to shave a few minutes', () => {
    // R1 runs 103 -> 114 directly; alighting early and walking 594 m arrives
    // 4 min sooner but should not outrank the direct ride.
    const results = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon });
    const direct = results.findIndex(
      (it) => it.legs.length === 1 && it.legs[0].kind === 'bus',
    );
    const earlyDrop = results.findIndex((it) =>
      it.legs.some((l) => l.kind === 'bus' && l.alightStop.code === '108'),
    );
    expect(direct).toBeGreaterThanOrEqual(0);
    if (earlyDrop >= 0) expect(direct).toBeLessThan(earlyDrop);
  });

  it('measures how far each ride actually goes', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon });
    const direct = results.find((it) => it.legs.filter((l) => l.kind === 'bus').length === 1)!;
    const bus = direct.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    // 12 stops of R1; further than the straight line, and not implausibly so.
    const asTheCrowFlies = haversineMeters(bus.boardStop, bus.alightStop);
    expect(bus.meters).toBeGreaterThan(asTheCrowFlies);
    expect(bus.meters).toBeLessThan(15_000);
    expect(direct.totalRideM).toBeCloseTo(bus.meters, 6);
    expect(totalDistanceM(direct)).toBeCloseTo(direct.totalWalkM + direct.totalRideM, 6);
  });

  it('walks less when asked to, without exceeding the rider\'s walking cap either way', () => {
    const from = stopPlace('103');
    const to = stopPlace('602');
    const less = planJourney(graph, from, to, { departAt: noon, walkPreference: 'less' });
    const more = planJourney(graph, from, to, { departAt: noon, walkPreference: 'more' });

    expect(less.length).toBeGreaterThan(0);
    expect(more.length).toBeGreaterThan(0);
    expect(less[0].totalWalkM).toBeLessThanOrEqual(more[0].totalWalkM);
    for (const it of [...less, ...more]) expect(it.totalWalkM).toBeLessThanOrEqual(1600);
  });

  it('never transfers from a route onto the same route', () => {
    // The loop-shaped stop lists let the search alight from R2 and board R2
    // again further along, which no rider would ever do.
    for (const dest of ['113', '114', '602', '401', '109']) {
      for (const it of planJourney(graph, stopPlace('103'), stopPlace(dest), { departAt: noon })) {
        const codes = it.legs.filter((l) => l.kind === 'bus').map((l) => l.route.code);
        for (let i = 1; i < codes.length; i++) expect(codes[i]).not.toBe(codes[i - 1]);
      }
    }
  });

  it('produces legs that chain end to end', () => {
    const results = planJourney(graph, stopPlace('103'), stopPlace('602'), { departAt: noon });
    for (const it of results) {
      for (let i = 1; i < it.legs.length; i++) {
        const prev = it.legs[i - 1];
        const cur = it.legs[i];
        const prevEnd = prev.kind === 'walk' ? prev.to : { lat: prev.alightStop.lat, lng: prev.alightStop.lng };
        const curStart = cur.kind === 'walk' ? cur.from : { lat: cur.boardStop.lat, lng: cur.boardStop.lng };
        expect(haversineMeters(prevEnd, curStart)).toBeLessThan(1);
      }
    }
  });
});

/** Bare itinerary carrying only the fields the ranking reads. */
function ranked(over: Partial<Itinerary>): Itinerary {
  return {
    id: 'x',
    legs: [],
    departAt: 720,
    arriveAt: 760,
    totalWalkM: 0,
    totalRideM: 0,
    transfers: 0,
    totalFare: 0,
    estimated: false,
    ...over,
  };
}

describe('boarding where the rider is standing', () => {
  // R2 calls at Flat No. 147 (index 3) twelve minutes before Amin Avenue (index
  // 6), and both are within walking distance of the flats. The 14:11 departure
  // from Flat No. 147 is the 14:23 from Amin Avenue: the same bus.
  const flats = stopPlace('109');
  const carnival = stopPlace('201');
  const r2Only = (it: Itinerary) => {
    const buses = it.legs.filter((l): l is BusLeg => l.kind === 'bus');
    return buses.length === 1 && buses[0].route.routeNumber === 'R2';
  };

  it('boards the stop the rider is at while its bus is still to come', () => {
    const results = planJourney(graph, flats, carnival, { departAt: parseClock('14:11')! });
    const direct = results.find(r2Only)!;
    const bus = direct.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(bus.boardStop.code).toBe('109');
    expect(direct.totalWalkM).toBe(0);
  });

  it('walks ahead to intercept a bus that has already gone past', () => {
    // Once 14:11 is gone the next R2 from the flats is 14:26, and walking 531 m
    // to Amin Avenue catches the one that just left, fifteen minutes earlier.
    const results = planJourney(graph, flats, carnival, {
      departAt: parseClock('14:12')!,
      walkPreference: 'balanced',
    });
    const ahead = results.filter(r2Only).find((it) => it.totalWalkM > 0)!;
    const bus = ahead.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(bus.boardStop.code).toBe('114');
    expect(bus.departAt).toBe(parseClock('14:23'));
  });

  it('still offers the bus that comes to the rider, walking nothing', () => {
    // The whole point: the walk-ahead is a trade, not an instruction. Ranking on
    // earliest departure alone overwrote this option inside the route scan, so
    // it could not be shown however much walking it saved.
    for (const walkPreference of ['less', 'balanced', 'more'] as const) {
      const results = planJourney(graph, flats, carnival, {
        departAt: parseClock('14:12')!,
        walkPreference,
      });
      const waited = results.filter(r2Only).find((it) => it.totalWalkM === 0);

      expect(waited, `no wait-here option under ${walkPreference}`).toBeDefined();
      const bus = waited!.legs.find((l): l is BusLeg => l.kind === 'bus')!;
      expect(bus.boardStop.code).toBe('109');
      expect(bus.departAt).toBe(parseClock('14:26'));
    }
  });

  it('ranks the two by what the rider said walking is worth', () => {
    const under = (walkPreference: 'less' | 'more') =>
      planJourney(graph, flats, carnival, {
        departAt: parseClock('14:12')!,
        walkPreference,
      }).filter(r2Only);

    // Whichever comes first of the pair: waiting when walking is dear, the
    // earlier bus when it is cheap.
    expect(under('less')[0].totalWalkM).toBe(0);
    expect(under('more')[0].totalWalkM).toBeGreaterThan(0);
  });

  it('does not split a route into near-identical twins', () => {
    // A boarding a few doors down the road is the same journey, and offering it
    // twice spends a slot the rider needed for a different bus.
    const results = planJourney(graph, stopPlace('103'), stopPlace('114'), {
      departAt: parseClock('12:00')!,
    });
    const signatures = results.map(itinerarySignature);
    expect(new Set(signatures).size).toBe(signatures.length);

    for (const a of results) {
      for (const b of results) {
        if (a === b) continue;
        const sameRoutes =
          itinerarySignature(a).replace(/@[^>]*>/g, '>') ===
          itinerarySignature(b).replace(/@[^>]*>/g, '>');
        if (sameRoutes) expect(Math.abs(a.totalWalkM - b.totalWalkM)).toBeGreaterThanOrEqual(200);
      }
    }
  });
});

describe('finding a journey again in a later plan', () => {
  const results = planJourney(graph, stopPlace('109'), stopPlace('201'), {
    departAt: parseClock('14:12')!,
    walkPreference: 'balanced',
  });

  it('matches the trip a rider is waiting for, whatever the walk now measures', () => {
    const it = results[0];
    const routed = itinerarySignature(it).replace(/walk:\d+/g, 'walk:1');

    expect(findSameJourney(results, routed)).toBe(it);
    expect(findSameJourney(results, itinerarySignature(it))).toBe(it);
  });

  it('will not confuse two ways of riding the same route', () => {
    // Both ride R2 to Carnival; one walks to Amin Avenue first.
    const [ahead, waited] = results
      .filter((it) => it.legs.filter((l) => l.kind === 'bus').length === 1)
      .sort((a, b) => b.totalWalkM - a.totalWalkM);
    expect(ahead.totalWalkM).toBeGreaterThan(0);
    expect(waited.totalWalkM).toBe(0);

    expect(findSameJourney(results, itinerarySignature(ahead))).toBe(ahead);
    expect(findSameJourney(results, itinerarySignature(waited))).toBe(waited);
  });

  it('opens a shared link whose boarding stop the planner has since moved', () => {
    // A link written while the R2 was boarded at Centro Mall, opened at a time
    // when it is boarded elsewhere. Matched whole it finds nothing and strands
    // the rider on the results list, which is what makes a link unshareable.
    const link = 'walk:517|132@401>201';
    expect(findSameJourney(results, link)).toBeNull();

    const shared = findSharedJourney(results, link)!;
    expect(shared).toBeDefined();
    const bus = shared.legs.find((l): l is BusLeg => l.kind === 'bus')!;
    expect(bus.route.code).toBe('132');
    expect(bus.alightStop.code).toBe('201');
  });

  it('answers with nothing when those buses are not being offered', () => {
    expect(findSharedJourney(results, '999@103>114')).toBeNull();
    expect(findSharedJourney(results, 'walk:517|132@401>103')).toBeNull();
  });
});

describe('generalizedCost', () => {
  it('charges every fare, so a cheaper trip wins a near-tie on time', () => {
    const oneBus = ranked({ arriveAt: 763, totalFare: 10 });
    const twoBuses = ranked({ arriveAt: 760, totalFare: 25, transfers: 1 });
    expect(generalizedCost(oneBus)).toBeLessThan(generalizedCost(twoBuses));
  });

  it('still picks the dearer trip when it saves real time', () => {
    const slowAndCheap = ranked({ arriveAt: 800, totalFare: 10 });
    const fastAndDear = ranked({ arriveAt: 760, totalFare: 25, transfers: 1 });
    expect(generalizedCost(fastAndDear)).toBeLessThan(generalizedCost(slowAndCheap));
  });

  it('reorders the same two trips when the rider would rather not walk', () => {
    const shortWalk = ranked({ arriveAt: 768, totalWalkM: 150 });
    const longWalk = ranked({ arriveAt: 760, totalWalkM: 700 });

    expect(generalizedCost(longWalk, 'more')).toBeLessThan(generalizedCost(shortWalk, 'more'));
    expect(generalizedCost(shortWalk, 'less')).toBeLessThan(generalizedCost(longWalk, 'less'));
  });

  it('leaves distance ridden out of the ranking, since arrival time already pays for it', () => {
    const near = ranked({ totalRideM: 1_000 });
    const far = ranked({ totalRideM: 9_000 });
    expect(generalizedCost(near)).toBe(generalizedCost(far));
  });
});

describe('following the clock', () => {
  /**
   * The reported bug: the app sat on the results at 13:55 showing a 14:00
   * departure, and at 14:00 the list still showed it. Planning is pure, so the
   * regression is pinned here on the planner's contract — a plan made a minute
   * later must not still be offering the bus that has already gone.
   */
  it('drops a departure once the clock passes it', () => {
    const early = planJourney(graph, stopPlace('103'), stopPlace('114'), {
      departAt: parseClock('12:00')!,
    });
    const firstBus = early[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;

    const afterItLeft = planJourney(graph, stopPlace('103'), stopPlace('114'), {
      departAt: firstBus.departAt + 1,
    });
    const nextBus = afterItLeft[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(nextBus.departAt).toBeGreaterThan(firstBus.departAt);
  });

  it('keeps identifying the same journey across replans', () => {
    const noon = parseClock('12:00')!;
    const early = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon });
    // Replanned from just after that trip pulled away, as the minute tick does.
    const later = planJourney(graph, stopPlace('103'), stopPlace('114'), {
      departAt: early[0].departAt + 1,
    });

    const signature = itinerarySignature(early[0]);
    const same = later.find((it) => itinerarySignature(it) === signature);

    // Same buses, same stops, a later departure — this is what lets the detail
    // screen refresh in place instead of freezing on the trip that has gone.
    expect(same).toBeDefined();
    expect(same!.departAt).toBeGreaterThan(early[0].departAt);
  });
});

describe('arriving by a time', () => {
  const from = stopPlace('103');
  const to = stopPlace('602');
  const deadline = parseClock('13:00')!;
  const noonish = parseClock('12:10')!;
  const options = planArrivingBy(graph, from, to, { arriveBy: deadline });
  const busOptions = options.filter((it) => it.legs.some((l) => l.kind === 'bus'));

  it('offers only trips that make the deadline', () => {
    expect(busOptions.length).toBeGreaterThan(0);
    for (const it of options) expect(it.arriveAt).toBeLessThanOrEqual(deadline);
  });

  it('leaves as late as each journey allows', () => {
    // The same buses a minute later are the next departure of each, and that
    // one must miss the deadline — otherwise the rider was told to leave early.
    for (const it of busOptions) {
      const next = refreshItinerary(graph, it, { now: it.departAt + 1 });
      if (next) expect(next.arriveAt).toBeGreaterThan(deadline);
    }
  });

  it('finds the trip a forward search would arrive on, leaving no earlier', () => {
    const forward = planJourney(graph, from, stopPlace('114'), { departAt: parseClock('12:00')! });
    const trip = forward.find((it) => it.legs.some((l) => l.kind === 'bus'))!;
    const back = planArrivingBy(graph, from, stopPlace('114'), {
      arriveBy: Math.ceil(trip.arriveAt),
      maxResults: 20,
    });
    const same = findSameJourney(back, itinerarySignature(trip));
    expect(same).not.toBeNull();
    expect(same!.departAt).toBeGreaterThanOrEqual(trip.departAt);
  });

  it('never sends the rider for a bus that has already left', () => {
    const notBefore = deadline - 40;
    for (const it of planArrivingBy(graph, from, to, { arriveBy: deadline, notBefore })) {
      expect(it.departAt).toBeGreaterThanOrEqual(notBefore);
    }
  });

  it('offers nothing when no trip can make it', () => {
    expect(
      planArrivingBy(graph, from, to, { arriveBy: deadline, notBefore: deadline - 2 }),
    ).toEqual([]);
  });

  it('looks no further back than its window', () => {
    for (const it of options) {
      expect(it.departAt).toBeGreaterThanOrEqual(deadline - ARRIVE_BY_WINDOW_MIN);
    }
  });

  it('gives back the same trip when re-timed from where its search began', () => {
    // What holds a trip picked for a chosen time on the detail screen. From its
    // own departure instead, a minibus leg would have its modelled wait added
    // twice and slide onto a later bus.
    for (const it of [
      ...busOptions,
      // R15 has no timetable, so this one rides the modelled wait.
      ...planJourney(graph, stopPlace('101'), stopPlace('1207'), { departAt: noonish }),
    ]) {
      const again = refreshItinerary(graph, it, { now: it.plannedFrom! });
      expect(again!.departAt).toBe(it.departAt);
      expect(again!.arriveAt).toBe(it.arriveAt);
    }
  });

  it('keys every option uniquely, though they come from separate searches', () => {
    const ids = planArrivingBy(graph, from, to, { arriveBy: deadline, maxResults: 50 }).map(
      (it) => it.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('times a walk the whole way to land on the deadline', () => {
    const near: Place = { name: 'Around the corner', lat: from.lat + 0.002, lng: from.lng };
    const walk = planArrivingBy(graph, from, near, { arriveBy: deadline }).find(
      (it) => it.legs.length === 1 && it.legs[0].kind === 'walk',
    )!;
    expect(walk.arriveAt).toBeCloseTo(deadline);
    expect(walk.departAt).toBeLessThan(deadline);
  });

  it('charges the time from leaving, so the later leaver ranks first', () => {
    const base: Itinerary = {
      id: 'x',
      legs: [],
      departAt: 0,
      arriveAt: 0,
      totalWalkM: 0,
      totalRideM: 0,
      transfers: 0,
      totalFare: 0,
      estimated: false,
    };
    const leavesEarly = { ...base, departAt: 700, arriveAt: 720 };
    const leavesLate = { ...base, departAt: 730, arriveAt: 755 };
    expect(generalizedCost(leavesLate, 'balanced', 760)).toBeLessThan(
      generalizedCost(leavesEarly, 'balanced', 760),
    );
    // Leaving now, the earlier arrival is the better trip.
    expect(generalizedCost(leavesEarly)).toBeLessThan(generalizedCost(leavesLate));
  });
});

describe('re-timing the trip a rider has chosen', () => {
  const busLegs = (it: Itinerary) => it.legs.filter((l): l is BusLeg => l.kind === 'bus');
  const firstBus = (it: Itinerary) => busLegs(it)[0];

  const noon = parseClock('12:00')!;
  const chosen = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon })[0];

  it('moves the whole trip onto the next departure once its bus has gone', () => {
    const missed = firstBus(chosen);
    const again = refreshItinerary(graph, chosen, { now: missed.departAt + 1 })!;
    const next = firstBus(again);

    expect(next.departAt).toBeGreaterThan(missed.departAt);
    expect(again.arriveAt).toBeGreaterThan(chosen.arriveAt);
    // The same journey, not a replanned one: the rider is still catching that
    // route at that stop, which is what they chose and where they are standing.
    expect(next.boardStop.code).toBe(missed.boardStop.code);
    expect(next.alightStop.code).toBe(missed.alightStop.code);
    expect(itinerarySignature(again)).toBe(itinerarySignature(chosen));
  });

  /**
   * The reported bug, and why matching the chosen trip in the current plan was
   * not enough on its own. Ranking keeps four options and one per combination of
   * routes, so a trip whose bus has just left is routinely replaced by the way of
   * riding that route that walks up it to intercept — and the rider waiting at
   * their own stop for the next one is then holding a trip the plan no longer
   * contains, which is what left the screen showing the times it was opened with.
   */
  it('keeps re-timing a trip the plan has stopped offering', () => {
    const trip = planJourney(graph, stopPlace('11201'), stopPlace('1009'), {
      departAt: parseClock('13:12')!,
    })[0];
    const now = firstBus(trip).departAt + 1;

    const replanned = planJourney(graph, stopPlace('11201'), stopPlace('1009'), { departAt: now });
    expect(findSameJourney(replanned, itinerarySignature(trip))).toBeNull();

    const again = refreshItinerary(graph, trip, { now })!;
    expect(again.arriveAt).toBeGreaterThan(trip.arriveAt);
  });

  it('hands back the same object while nothing has moved', () => {
    // Re-derived every time the minute turns and the ETAs are polled, so a fresh
    // object each time would redraw the map under a rider who is using it.
    expect(refreshItinerary(graph, chosen, { now: noon })).toBe(chosen);
  });

  it('leaves the bus the rider is already aboard exactly where it is', () => {
    const trip = planJourney(graph, stopPlace('11201'), stopPlace('1009'), { departAt: noon }).find(
      (it) => busLegs(it).length > 1,
    )!;
    const legIndex = trip.legs.indexOf(firstBus(trip));

    // Long past its departure, and long enough that a replan would have put the
    // rider on the bus behind the one they are sitting on.
    const aboard = refreshItinerary(graph, trip, {
      now: firstBus(trip).departAt + 20,
      fromLeg: legIndex,
      aboard: true,
    });
    expect(aboard).toBe(trip);

    // Missing it instead cascades: the connection it was going to make is judged
    // on the bus the rider actually catches.
    const missed = refreshItinerary(graph, trip, { now: firstBus(trip).departAt + 1 })!;
    expect(busLegs(missed)[1].departAt).toBeGreaterThan(busLegs(trip)[1].departAt);
  });

  it('does not send a rider standing at the stop back for the walk to it', () => {
    const trip = planJourney(graph, stopPlace('109'), stopPlace('201'), {
      departAt: parseClock('14:12')!,
    }).find((it) => it.legs[0].kind === 'walk' && busLegs(it).length > 0)!;
    const legIndex = trip.legs.indexOf(firstBus(trip));
    const now = firstBus(trip).departAt + 1;

    const atStop = refreshItinerary(graph, trip, { now, fromLeg: legIndex })!;
    const fromHome = refreshItinerary(graph, trip, { now })!;
    expect(firstBus(atStop).departAt).toBeLessThanOrEqual(firstBus(fromHome).departAt);
    expect(atStop.legs.length).toBe(trip.legs.length);
  });

  it('answers with nothing once the last bus of the day has gone', () => {
    expect(refreshItinerary(graph, chosen, { now: parseClock('23:59')! })).toBeNull();
  });
});

describe('live ETA overlay', () => {
  const noon = parseClock('12:00')!;
  const itineraries = planJourney(graph, stopPlace('103'), stopPlace('114'), { departAt: noon });

  it('collects the routes to poll, sorted and deduplicated', () => {
    const codes = routeCodesOf(itineraries);
    expect(codes.length).toBeGreaterThan(0);
    expect(codes).toEqual([...new Set(codes)]);
    expect(codes).toEqual([...codes].sort());
  });

  it('attaches an ETA to the leg boarding that stop', () => {
    const bus = itineraries[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;
    const index: LiveEtaIndex = new Map([
      [bus.route.code, new Map([[bus.boardStop.code, { minutes: 4, vehicleCode: 'B1', kind: 'due' as const }]])],
    ]);

    const merged = mergeLiveEtas(itineraries, index);
    const mergedBus = merged[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(mergedBus.liveEta?.minutes).toBe(4);
    // The schedule is untouched — live data annotates the plan, never rewrites it.
    expect(mergedBus.departAt).toBe(bus.departAt);
  });

  it('preserves identity when a poll matches nothing, so the list does not churn', () => {
    expect(mergeLiveEtas(itineraries, new Map())).toBe(itineraries);

    const irrelevant: LiveEtaIndex = new Map([
      ['NOPE', new Map([['999', { minutes: 1, vehicleCode: 'B9', kind: 'due' as const }]])],
    ]);
    const merged = mergeLiveEtas(itineraries, irrelevant);
    for (let i = 0; i < itineraries.length; i++) expect(merged[i]).toBe(itineraries[i]);
  });
});

describe('planning on live arrivals', () => {
  const noon = parseClock('12:00')!;
  const from = stopPlace('103');
  const to = stopPlace('114');
  const scheduled = planJourney(graph, from, to, { departAt: noon });
  const booked = scheduled[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;

  /** A feed reading for one stop, due at a given minute of the Malé day. */
  function reported(leg: BusLeg, expectedAt: number, vehicleCode = 'B7'): LiveEtaIndex {
    return new Map([
      [
        leg.route.code,
        new Map([
          [
            leg.boardStop.code,
            {
              minutes: Math.round(expectedAt - noon),
              vehicleCode,
              kind: 'due' as const,
              expectedAt,
            },
          ],
        ]),
      ],
    ]);
  }

  function boardings(itineraries: Itinerary[], leg: BusLeg): BusLeg[] {
    return itineraries
      .flatMap((it) => it.legs)
      .filter((l): l is BusLeg => l.kind === 'bus')
      .filter((l) => l.route.code === leg.route.code && l.boardStop.code === leg.boardStop.code);
  }

  it('boards at the stop the rider is standing at, not further up the line', () => {
    // Centro Mall and CHSE are consecutive on R2 and 716 m apart on foot. One bus
    // reaching Centro Mall at 10:06 is at CHSE at 10:09 — the same vehicle, the
    // same arrival — so comparing those two departures across stops made the
    // upstream boarding always look earlier, and walked a rider standing at CHSE
    // back up the route to catch the bus they were already beside.
    const at = (minute: number) => ({
      minutes: minute - 597,
      vehicleCode: 'C1180',
      kind: 'due' as const,
      expectedAt: minute,
    });
    const liveEtas: LiveEtaIndex = new Map([
      ['132', new Map([['401', at(606)], ['11201', at(609)]])],
    ]);

    const results = planJourney(graph, stopPlace('11201'), stopPlace('1009'), {
      departAt: 597,
      liveEtas,
    });
    const onR2 = results
      .flatMap((it) => it.legs)
      .filter((l): l is BusLeg => l.kind === 'bus')
      .filter((l) => l.route.code === '132');

    expect(onR2.length).toBeGreaterThan(0);
    for (const leg of onR2) expect(leg.boardStop.code).toBe('11201');
    expect(results[0].totalWalkM).toBeLessThan(500);
  });

  it('boards when the bus is reported, not when the timetable says', () => {
    const late = booked.departAt + 9;
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, late),
    });

    const found = boardings(plans, booked);
    expect(found.length).toBeGreaterThan(0);
    // The timetable still promises the earlier bus; the feed says it is not there
    // yet, and nothing may be planned on a departure the feed has ruled out.
    expect(found.every((l) => l.departAt >= late)).toBe(true);
    expect(found.some((l) => l.departAt === late)).toBe(true);
  });

  it('pulls the boarding forward for a bus running ahead of the timetable', () => {
    const early = booked.departAt - 6;
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, early),
    });

    expect(boardings(plans, booked).some((l) => l.departAt === early)).toBe(true);
  });

  it('carries the delay down the line to the alighting stop', () => {
    const late = booked.departAt + 9;
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, late),
    });

    const same = boardings(plans, booked).find(
      (l) => l.alightStop.code === booked.alightStop.code && l.departAt === late,
    )!;
    expect(same).toBeDefined();
    // A bus nine minutes behind is nine minutes behind all the way, which is what
    // makes the connection after it judgeable at all.
    expect(same.arriveAt).toBe(booked.arriveAt + 9);
  });

  it('drops a badly delayed bus down the ranking', () => {
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, booked.departAt + 40),
    });

    const top = plans[0].legs.find((l): l is BusLeg => l.kind === 'bus')!;
    expect(scheduled[0].legs.find((l): l is BusLeg => l.kind === 'bus')!.route.code).toBe(
      booked.route.code,
    );
    // Still offered, but no longer the option shown first.
    expect(top.route.code).not.toBe(booked.route.code);
  });

  it('records the reading a departure was planned from', () => {
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, booked.departAt + 3, 'B42'),
    });

    const found = boardings(plans, booked).find((l) => l.departAt === booked.departAt + 3)!;
    // The vehicle code is what lets the journey screen latch onto the right bus.
    expect(found.liveEta?.vehicleCode).toBe('B42');
  });

  it('ignores a bus that has gone before the rider can reach the stop', () => {
    const plans = planJourney(graph, from, to, {
      departAt: noon,
      liveEtas: reported(booked, noon - 5),
    });

    const found = boardings(plans, booked);
    expect(found.some((l) => l.departAt === booked.departAt)).toBe(true);
    // Nothing is claimed about the bus after the one that has been and gone.
    expect(found.every((l) => l.liveEta === undefined)).toBe(true);
  });

  it('ignores a reading with no time stamped on it', () => {
    const unstamped: LiveEtaIndex = new Map([
      [booked.route.code, new Map([[booked.boardStop.code, { minutes: 4, vehicleCode: 'B7', kind: 'due' as const }]])],
    ]);
    const plans = planJourney(graph, from, to, { departAt: noon, liveEtas: unstamped });

    expect(boardings(plans, booked).every((l) => l.departAt === booked.departAt)).toBe(true);
  });
});

describe('parseEta', () => {
  it('reads the numeric form, including the trailing space RTL sends', () => {
    expect(parseEta('5 Minutes ')).toEqual({ minutes: 5, vehicleCode: '', kind: 'due' });
    expect(parseEta('1 Minutes ')?.minutes).toBe(1);
    expect(parseEta('56 Minutes ')?.minutes).toBe(56);
  });

  it('reads the two known phrase forms', () => {
    expect(parseEta('Entering the station')).toMatchObject({ minutes: 0, kind: 'arriving' });
    expect(parseEta('Send in 5 minutes')).toMatchObject({ minutes: 5 });
  });

  it('returns null rather than a bogus number for junk', () => {
    for (const junk of ['', '   ', null, undefined, 'soon', 'N/A', '--']) {
      expect(parseEta(junk)).toBeNull();
    }
  });
});

describe('time helpers', () => {
  it('round-trips clock strings', () => {
    expect(parseClock('13:40:00')).toBe(820);
    expect(formatClock(820)).toBe('13:40');
    expect(parseClock('00:00:00')).toBe(0);
  });

  it('rejects malformed clocks', () => {
    for (const bad of ['', '25:00', '12:70', 'abc', null]) expect(parseClock(bad)).toBeNull();
  });

  it('wraps times past midnight when formatting', () => {
    expect(formatClock(1450)).toBe('00:10');
  });

  it('formats durations', () => {
    expect(formatDuration(5)).toBe('5 min');
    expect(formatDuration(60)).toBe('1 hr');
    expect(formatDuration(95)).toBe('1 hr 35 min');
  });

  it('pins minutesOfDay to UTC+5 regardless of host timezone', () => {
    // 2026-08-26T07:30:00Z is 12:30 in Malé.
    expect(minutesOfDay(new Date('2026-08-26T07:30:00Z'))).toBe(12 * 60 + 30);
  });

  it('re-arms the clock tick on the minute boundary, not 60s from now', () => {
    // 13:55:59 in Malé — a fixed 60s interval would next fire at 13:56:59,
    // leaving the 13:56 departure listed for the whole minute after it left.
    const late = Date.parse('2026-08-26T08:55:59.000Z');
    expect(msUntilNextMinute(late)).toBe(1_000);

    expect(msUntilNextMinute(Date.parse('2026-08-26T08:55:00.000Z'))).toBe(60_000);
    expect(msUntilNextMinute(Date.parse('2026-08-26T08:55:30.500Z'))).toBe(29_500);
  });

  it('crosses the minute so a departure at 14:00 stops being in the future', () => {
    const before = Math.floor(minutesOfDay(new Date('2026-08-26T08:59:30Z')));
    const after = Math.floor(minutesOfDay(new Date('2026-08-26T09:00:30Z')));

    expect(before).toBe(13 * 60 + 59);
    expect(after).toBe(14 * 60);
  });
});

describe('bearing', () => {
  const male = { lat: 4.1755, lng: 73.5093 };

  it('reads due north, east, south and west', () => {
    expect(bearingDegrees(male, { lat: male.lat + 0.01, lng: male.lng })).toBeCloseTo(0, 1);
    expect(bearingDegrees(male, { lat: male.lat, lng: male.lng + 0.01 })).toBeCloseTo(90, 1);
    expect(bearingDegrees(male, { lat: male.lat - 0.01, lng: male.lng })).toBeCloseTo(180, 1);
    expect(bearingDegrees(male, { lat: male.lat, lng: male.lng - 0.01 })).toBeCloseTo(270, 1);
  });

  it('always answers in 0..360', () => {
    const b = bearingDegrees(male, { lat: male.lat - 0.01, lng: male.lng - 0.01 });
    expect(b).toBeGreaterThan(180);
    expect(b).toBeLessThan(270);
  });

  it('names the eight compass points, wrapping at north', () => {
    expect(compassPoint(0)).toBe('north');
    expect(compassPoint(45)).toBe('north-east');
    expect(compassPoint(181)).toBe('south');
    expect(compassPoint(359)).toBe('north');
    expect(compassPoint(-90)).toBe('west');
  });
});

describe('bus tracks', () => {
  const START = 1_000_000;
  /** ~11.1 m per 0.0001° of latitude at the equator. */
  const bus = (lat: number, lng = 73.5093): LiveBus[] => [
    { busCode: 'B1', plateNumber: 'A0A0000', latitude: lat, longitude: lng },
  ];

  it('has no heading for a bus seen only once', () => {
    const tracks = updateTracks(new Map(), bus(4.1755), START);
    const t = tracks.get('B1')!;
    expect(t.heading).toBeNull();
    expect(t.speedMps).toBeNull();
    expect(t.firstSeenAt).toBe(START);
  });

  it('infers heading and speed once the bus clears the jitter radius', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    // 0.0009° north is ~100 m, well beyond MIN_MOVE_M.
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);

    const t = tracks.get('B1')!;
    expect(t.heading).toBeCloseTo(0, 0);
    expect(t.speedMps).toBeCloseTo(10, 0);
    expect(t.movedAt).toBe(START + 10_000);
  });

  it('ignores GPS jitter: no heading, and movedAt stays put', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    // ~5.5 m, under the threshold.
    tracks = updateTracks(tracks, bus(4.17555), START + 10_000);

    const t = tracks.get('B1')!;
    expect(haversineMeters({ lat: 4.1755, lng: 73.5093 }, t)).toBeLessThan(MIN_MOVE_M);
    expect(t.heading).toBeNull();
    expect(t.movedAt).toBe(START);
    // The reported position is still shown, even though it did not re-anchor.
    expect(t.lat).toBe(4.17555);
    expect(t.updatedAt).toBe(START + 10_000);
  });

  it('measures from the anchor, so a slow crawl still yields a heading', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    // Three sub-threshold steps that add up to ~16 m.
    tracks = updateTracks(tracks, bus(4.17555), START + 10_000);
    tracks = updateTracks(tracks, bus(4.1756), START + 20_000);
    tracks = updateTracks(tracks, bus(4.17565), START + 30_000);

    expect(tracks.get('B1')!.heading).toBeCloseTo(0, 0);
  });

  it('keeps the last heading while a bus sits still, and reports it stopped', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    const heading = tracks.get('B1')!.heading;
    tracks = updateTracks(tracks, bus(4.1764), START + 70_000);

    const t = tracks.get('B1')!;
    expect(t.heading).toBe(heading);
    expect(isStopped(t, START + 70_000)).toBe(true);
    expect(isStopped(t, START + 20_000)).toBe(false);
  });

  it('keeps a heading across a brief gap, since the bus is likely still on its trip', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    const heading = tracks.get('B1')!.heading;
    expect(heading).not.toBeNull();

    // Gone longer than MAX_GAP_MS, so no new bearing is claimed — but well
    // inside HEADING_EXPIRY_MS, so the one on screen still stands.
    tracks = updateTracks(tracks, bus(4.1773), START + 10_000 + MAX_GAP_MS + 1);
    expect(tracks.get('B1')!.heading).toBe(heading);
  });

  it('drops a heading once the silence is too long for it to mean anything', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    expect(tracks.get('B1')!.heading).not.toBeNull();

    // Overnight: the bus may have turned at a terminal, finished its run, or
    // been swapped out. Last night's direction is not this morning's.
    tracks = updateTracks(tracks, bus(4.1773), START + 10_000 + HEADING_EXPIRY_MS + 1);

    const t = tracks.get('B1')!;
    expect(t.heading).toBeNull();
    expect(t.speedMps).toBeNull();
    // It is still the same bus, and still where the feed says it is.
    expect(t.firstSeenAt).toBe(START);
    expect(t.lat).toBeCloseTo(4.1773, 6);
  });

  it('will not guess a heading across a long reporting gap', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + MAX_GAP_MS + 1);

    const t = tracks.get('B1')!;
    expect(t.heading).toBeNull();
    // But it re-anchors, so the next ordinary poll can infer one.
    tracks = updateTracks(tracks, bus(4.1773), START + MAX_GAP_MS + 11_000);
    expect(tracks.get('B1')!.heading).toBeCloseTo(0, 0);
  });

  it('rejects an impossible jump rather than reporting 400 km/h', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.2755), START + 10_000);

    expect(tracks.get('B1')!.speedMps).toBeNull();
  });

  it('drops buses that stop reporting and skips broken coordinates', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, [], START + 10_000);
    expect(tracks.size).toBe(0);

    tracks = updateTracks(
      new Map(),
      [{ busCode: 'B2', plateNumber: 'X', latitude: NaN, longitude: 73.5 }],
      START,
    );
    expect(tracks.size).toBe(0);
  });

  // RTL's feed emitted (0, 0) in production on 2026-09-02. Snapped, it reported
  // an 8,195 km offset and put the bus in the Gulf of Guinea for a frame.
  //
  // Mirrors TestUpdateRejectsImplausibleFix in server/internal/track/tracks_test.go.
  it('rejects an implausible reading outright', () => {
    const cases: [string, number, number][] = [
      ['null island', 0, 0],
      ['latitude only', 4.1755, 0],
      ['longitude only', 0, 73.5093],
      ['far west', 4.1755, 0.5],
      ['far north', 60, 73.5093],
      ['NaN', NaN, 73.5093],
      ['Infinity', 4.1755, Infinity],
    ];

    for (const [name, latitude, longitude] of cases) {
      const tracks = updateTracks(
        new Map(),
        [{ busCode: 'B1', plateNumber: 'A0A0000', latitude, longitude }],
        START,
      );
      expect(tracks.size, name).toBe(0);
    }
  });

  it('leaves a tracked bus undisturbed by a bad reading', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    const good = tracks.get('B1')!;

    // Absent for this poll, exactly as when RTL stops reporting a bus.
    tracks = updateTracks(
      tracks,
      [{ busCode: 'B1', plateNumber: 'A0A0000', latitude: 0, longitude: 0 }],
      START + 20_000,
    );
    expect(tracks.has('B1')).toBe(false);
    expect(good.lat).toBe(4.1764);
  });

  // The bounds are a garbage filter, not a service-area check: every position
  // the fleet was actually observed at must pass.
  it('admits the full range of observed operations', () => {
    // Range of all 37,303 fixes recorded on 2026-09-02.
    expect(isPlausibleFix(4.16896261027325, 73.4832148107506)).toBe(true);
    expect(isPlausibleFix(4.23446885129297, 73.5495485357263)).toBe(true);
  });

  it('formats live ages in seconds before minutes', () => {
    expect(formatAgo(0)).toBe('just now');
    expect(formatAgo(12_000)).toBe('12s ago');
    expect(formatAgo(120_000)).toBe('2 min ago');
    expect(formatAgo(7_200_000)).toBe('2 hr ago');
  });
});

describe('bus trails', () => {
  const START = 1_000_000;
  const bus = (lat: number, lng = 73.5093): LiveBus[] => [
    { busCode: 'B1', plateNumber: 'A0A0000', latitude: lat, longitude: lng },
  ];

  it('starts empty and grows only where the bus was confirmed to have been', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    expect(tracks.get('B1')!.trail).toEqual([]);

    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    tracks = updateTracks(tracks, bus(4.1773), START + 20_000);

    const trail = tracks.get('B1')!.trail;
    expect(trail.map((p) => p.lat)).toEqual([4.1755, 4.1764]);
    // Oldest first, so the drawn line ends at where the bus is now.
    expect(trail[0].at).toBeLessThan(trail[1].at);
  });

  it('leaves no smear behind a parked bus', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.17553), START + 10_000);
    tracks = updateTracks(tracks, bus(4.17551), START + 20_000);

    expect(tracks.get('B1')!.trail).toEqual([]);
  });

  it('restarts rather than drawing a line across an unexplained jump', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    tracks = updateTracks(tracks, bus(4.1764), START + 10_000);
    expect(tracks.get('B1')!.trail).toHaveLength(1);

    tracks = updateTracks(tracks, bus(4.2764), START + 20_000);
    expect(tracks.get('B1')!.trail).toEqual([]);
  });

  it('keeps the trail short and recent', () => {
    let tracks = updateTracks(new Map(), bus(4.1755), START);
    for (let i = 1; i <= TRAIL_MAX_POINTS + 5; i++) {
      tracks = updateTracks(tracks, bus(4.1755 + i * 0.0009), START + i * 10_000);
    }
    expect(tracks.get('B1')!.trail).toHaveLength(TRAIL_MAX_POINTS);

    const later = START + TRAIL_MAX_AGE_MS + 10 * 60_000;
    tracks = updateTracks(tracks, bus(4.3), later);
    tracks = updateTracks(tracks, bus(4.3009), later + 10_000);
    expect(tracks.get('B1')!.trail).toHaveLength(1);
  });
});

describe('adopting the backend\'s own inference', () => {
  const START = 1_000_000;
  /** What the stream delivers: a position the server has already been tracking. */
  const streamed = (skewMs = 0): TrackedBus[] => [
    {
      busCode: 'B1',
      plateNumber: 'A0A0000',
      latitude: 4.1773,
      longitude: 73.5093,
      inferred: {
        heading: 0,
        speedMps: 10,
        movedAt: START + skewMs,
        updatedAt: START + skewMs,
        firstSeenAt: START - 300_000 + skewMs,
        anchor: { lat: 4.1764, lng: 73.5093 },
        anchorAt: START + skewMs,
        trail: [
          { lat: 4.1755, lng: 73.5093, at: START - 20_000 + skewMs },
          { lat: 4.1764, lng: 73.5093, at: START - 10_000 + skewMs },
        ],
      },
    },
  ];

  it('draws a heading and a trail on the very first frame', () => {
    const t = updateTracks(new Map(), streamed(), START).get('B1')!;

    expect(t.heading).toBe(0);
    expect(t.speedMps).toBe(10);
    expect(t.trail.map((p) => p.lat)).toEqual([4.1755, 4.1764]);
    // The position on screen is still the one this client snapped.
    expect(t.lat).toBe(4.1773);
  });

  it('rebases the server\'s clock onto this one, so skew cannot age a trail out', () => {
    const skew = 3 * 60_000;
    const t = updateTracks(new Map(), streamed(-skew), START).get('B1')!;

    expect(t.trail).toHaveLength(2);
    expect(t.trail[1].at).toBe(START - 10_000);
    expect(t.anchorAt).toBe(START);
  });

  it('adopts the snapshot even when a poll got there first', () => {
    // Selecting a route fires the poll immediately while the stream is still
    // opening, so a track with no history exists by the time the snapshot lands.
    let tracks = updateTracks(
      new Map(),
      [{ busCode: 'B1', plateNumber: 'A0A0000', latitude: 4.1773, longitude: 73.5093 }],
      START,
    );
    expect(tracks.get('B1')!.trail).toEqual([]);

    tracks = updateTracks(tracks, streamed(), START + 1_000);

    const t = tracks.get('B1')!;
    expect(t.trail.map((p) => p.lat)).toEqual([4.1755, 4.1764]);
    expect(t.heading).toBe(0);
  });

  it('goes on inferring locally from where the server left off', () => {
    let tracks = updateTracks(new Map(), streamed(), START);
    tracks = updateTracks(tracks, [
      { busCode: 'B1', plateNumber: 'A0A0000', latitude: 4.1782, longitude: 73.5093 },
    ], START + 10_000);

    const t = tracks.get('B1')!;
    expect(t.heading).toBeCloseTo(0, 0);
    expect(t.trail.map((p) => p.lat)).toEqual([4.1755, 4.1764, 4.1764]);
  });
});

describe('the shared track store', () => {
  const START = 1_000_000;
  const bus = (lat: number): TrackedBus[] => [
    { busCode: 'B1', plateNumber: 'A0A0000', latitude: lat, longitude: 73.5093 },
  ];

  beforeEach(() => resetTracks());

  it('keeps a route\'s trail across leaving it and coming back', () => {
    commitTracks('R1', bus(4.1755), START);
    commitTracks('R1', bus(4.1764), START + 10_000);
    expect(readTracks('R1', START + 10_000)[0].trail).toHaveLength(1);

    // <BusMarkers> unmounts and remounts; the history is not the component's.
    expect(readTracks('R1', START + 11_000)[0].trail).toHaveLength(1);
  });

  it('keeps routes apart', () => {
    commitTracks('R1', bus(4.1755), START);
    expect(readTracks('R2', START)).toEqual([]);
  });

  it('folds a poll once however many hooks commit it', () => {
    commitTracks('R1', bus(4.1755), START);
    commitTracks('R1', bus(4.1764), START + 10_000);
    // The boarded-bus hook commits the same poll the markers just did.
    commitTracks('R1', bus(4.1764), START + 10_000);

    expect(readTracks('R1', START + 10_000)[0].trail).toHaveLength(1);
  });

  it('drops history too old to be drawn as current', () => {
    commitTracks('R1', bus(4.1755), START);
    expect(readTracks('R1', START + TRAIL_MAX_AGE_MS)).toHaveLength(1);
    expect(readTracks('R1', START + TRAIL_MAX_AGE_MS + 1)).toEqual([]);
  });
});

describe('snapping buses onto their route', () => {
  // A straight north-south line; at this latitude 0.0001° of longitude is ~11 m.
  const line: [number, number][] = [
    [73.5, 4.17],
    [73.5, 4.19],
  ];
  const east = (meters: number) => ({ lat: 4.18, lng: 73.5 + meters / 111_320 / Math.cos((4.18 * Math.PI) / 180) });

  it('reads LineString and MultiLineString road shapes alike', () => {
    const shape = {
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line } },
        {
          type: 'Feature',
          properties: {},
          geometry: { type: 'MultiLineString', coordinates: [line, line] },
        },
        { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: line[0] } },
      ],
    } as unknown as GeoJSON.FeatureCollection;

    expect(polylinesOf(shape)).toHaveLength(3);
    expect(polylinesOf(null)).toEqual([]);
  });

  it('measures the distance to the nearest point on the line', () => {
    const nearest = nearestOnPath(east(25), [line])!;
    expect(nearest.offsetM).toBeCloseTo(25, 0);
    expect(nearest.lng).toBeCloseTo(73.5, 5);
    expect(nearest.lat).toBeCloseTo(4.18, 5);
  });

  it('clamps to the end of the line rather than running off it', () => {
    const beyond = nearestOnPath({ lat: 4.2, lng: 73.5 }, [line])!;
    expect(beyond.lat).toBeCloseTo(4.19, 5);
  });

  it('puts a bus a few metres out back on the road', () => {
    const snapped = snapToRoute(east(20), [line]);
    expect(snapped.lng).toBeCloseTo(73.5, 5);
    expect(snapped.offsetM).toBeCloseTo(20, 0);
    expect(snapped.movedM).toBeCloseTo(20, 0);
  });

  it('only eases a bus that is further out, and leaves a distant one alone', () => {
    const halfway = snapToRoute(east((FULL_SNAP_M + NO_SNAP_M) / 2), [line]);
    // Half the correction applied: 80 m out, moved 40, still 40 m off the line.
    expect(halfway.movedM).toBeCloseTo(40, 0);
    expect(nearestOnPath(halfway, [line])!.offsetM).toBeCloseTo(40, 0);

    const far = east(NO_SNAP_M + 200);
    const untouched = snapToRoute(far, [line]);
    expect(untouched.movedM).toBe(0);
    expect(untouched.lng).toBe(far.lng);
  });

  it('leaves the position alone when the route has no geometry yet', () => {
    const reported = east(500);
    expect(snapToRoute(reported, [])).toMatchObject({ lat: reported.lat, lng: reported.lng, movedM: 0 });
  });
});

describe('place identity', () => {
  const here = { lat: 4.1755, lng: 73.5093 };

  it('treats every reading of "my location" as the same place', () => {
    const morning = currentLocation(here);
    const afternoon = currentLocation({ lat: 4.1801, lng: 73.5121 });
    expect(placeKey(morning)).toBe('me');
    expect(samePlace(morning, afternoon)).toBe(true);
  });

  it('keys stops by code, and everything else by rounded coordinates', () => {
    expect(placeKey(stopPlace('201'))).toBe('stop:201');
    const a: Place = { name: 'Rasfannu', lat: 4.17553, lng: 73.50931 };
    const b: Place = { name: 'Rasfannu beach', lat: 4.175531, lng: 73.509314 };
    expect(samePlace(a, b)).toBe(true);
    expect(samePlace(a, { ...a, lat: 4.19 })).toBe(false);
  });

  it('round-trips a place through the URL', () => {
    for (const place of [currentLocation(here), stopPlace('201'), { name: 'Ha, there', ...here }]) {
      const ref = parsePlaceRef(encodePlace(place))!;
      const resolved = resolvePlaceRef(ref, graph, here)!;
      expect(samePlace(resolved, place)).toBe(true);
      expect(resolved.name).toBe(place.name);
    }
  });

  it('holds a reference it cannot resolve yet instead of inventing one', () => {
    expect(resolvePlaceRef({ kind: 'current' }, graph, null)).toBeNull();
    expect(resolvePlaceRef({ kind: 'stop', code: '201' }, undefined, here)).toBeNull();
    expect(resolvePlaceRef({ kind: 'stop', code: 'nope' }, graph, here)).toBeNull();
  });

  it('ignores nonsense in the query string', () => {
    expect(parsePlaceRef(undefined)).toBeNull();
    expect(parsePlaceRef('')).toBeNull();
    expect(parsePlaceRef('stop:')).toBeNull();
    expect(parsePlaceRef('over,there')).toBeNull();
    expect(parsePlaceRef('91,73.5,Off the planet')).toBeNull();
  });
});

describe('url state', () => {
  it('reads the trip out of a shared link', () => {
    const state = readUrlState('?from=me&to=stop:201&route=133%40201%3E106&zoom=14');
    expect(state).toEqual({ from: 'me', to: 'stop:201', route: '133@201>106' });
  });

  it('carries a journey in progress, so a reload comes back to the same step', () => {
    expect(readUrlState('?from=me&to=stop:201&step=ride-1&since=720')).toEqual({
      from: 'me',
      to: 'stop:201',
      step: 'ride-1',
      since: '720',
    });
    expect(toQueryString({ to: 'stop:201', step: 'wait-1', since: '720' })).toBe(
      '?to=stop:201&step=wait-1&since=720',
    );
  });

  it('carries a chosen departure or arrival time', () => {
    expect(readUrlState('?from=me&to=stop:201&arrive=17:30')).toEqual({
      from: 'me',
      to: 'stop:201',
      arrive: '17:30',
    });
    expect(toQueryString({ from: 'me', to: 'stop:201', depart: '08:05' })).toBe(
      '?from=me&to=stop:201&depart=08:05',
    );
  });

  it('carries a route being looked at on its own, beside any trip', () => {
    expect(readUrlState('?line=R2')).toEqual({ line: 'R2' });
    expect(readUrlState('?from=me&to=stop:201&line=R2')).toEqual({
      from: 'me',
      to: 'stop:201',
      line: 'R2',
    });
    expect(toQueryString({ from: 'me', to: 'stop:201', line: 'R2' })).toBe(
      '?from=me&to=stop:201&line=R2',
    );
  });

  it('writes links a person can read', () => {
    expect(toQueryString({ from: 'me', to: 'stop:201' })).toBe('?from=me&to=stop:201');
    expect(toQueryString({ to: '4.17550,73.50930,Rasfannu' })).toBe(
      '?to=4.17550,73.50930,Rasfannu',
    );
    expect(toQueryString({})).toBe('');
  });

  it('escapes what would otherwise break the query string', () => {
    expect(toQueryString({ to: '4.1,73.5,Bru & Co' })).toBe('?to=4.1,73.5,Bru%20%26%20Co');
  });

  it('replaces the address bar, so a refresh comes back to the same trip', () => {
    writeUrlState({ from: 'me', to: 'stop:201', route: '133@201>106' });
    expect(window.location.search).toBe('?from=me&to=stop:201&route=133@201%3E106');
    expect(readUrlState(window.location.search)).toEqual({
      from: 'me',
      to: 'stop:201',
      route: '133@201>106',
    });

    writeUrlState({});
    expect(window.location.search).toBe('');
  });
});

describe('planning another day', () => {
  const today = '2026-11-13';
  const evening = parseClock('23:24')!;

  it('takes a time already gone today to mean tomorrow', () => {
    // The reported case: "arrive by 8 am", picked at night, meant tomorrow.
    const arriving = chooseMode({ kind: 'now' }, 'arrive', evening, today);
    expect(chooseTime(arriving as never, parseClock('08:00')!, evening, today)).toEqual({
      kind: 'arrive',
      at: parseClock('08:00'),
      date: '2026-11-14',
    });
    // Later today stays today.
    expect(chooseTime({ kind: 'depart', at: 600 }, 1430, 1400, today)).toEqual({
      kind: 'depart',
      at: 1430,
    });
    // A day already chosen is not second-guessed.
    expect(
      chooseTime({ kind: 'depart', at: 600, date: '2026-11-15' }, 300, evening, today),
    ).toEqual({ kind: 'depart', at: 300, date: '2026-11-15' });
  });

  it('starts an arrive-by late in the evening on tomorrow, not at 23:59', () => {
    // 23:40 plus half an hour is ten past midnight.
    expect(chooseMode({ kind: 'now' }, 'arrive', parseClock('23:40')!, today)).toEqual({
      kind: 'arrive',
      at: 10,
      date: '2026-11-14',
    });
    expect(chooseMode({ kind: 'now' }, 'depart', 600, today)).toEqual({ kind: 'depart', at: 600 });
  });

  it('keeps the day and time when switching between depart and arrive', () => {
    const tomorrow = { kind: 'depart', at: 480, date: '2026-11-14' } as const;
    expect(chooseMode(tomorrow, 'arrive', evening, today)).toEqual({ ...tomorrow, kind: 'arrive' });
    expect(chooseMode(tomorrow, 'now', evening, today)).toEqual({ kind: 'now' });
  });

  it('carries today as no date at all', () => {
    expect(chooseDay({ kind: 'arrive', at: 480, date: '2026-11-14' }, today, today)).toEqual({
      kind: 'arrive',
      at: 480,
    });
  });

  it('plans on another day only while that day is still to come', () => {
    expect(otherDayOf({ kind: 'arrive', at: 480, date: '2026-11-14' }, today)).toBe('2026-11-14');
    expect(otherDayOf({ kind: 'arrive', at: 480, date: today }, today)).toBeNull();
    // An app left open past midnight: the day has arrived.
    expect(otherDayOf({ kind: 'arrive', at: 480, date: '2026-11-14' }, '2026-11-14')).toBeNull();
    expect(otherDayOf({ kind: 'now' }, today)).toBeNull();
  });

  it('writes another day into the link, and reads it back', () => {
    const timing = { kind: 'arrive', at: 480, date: '2026-11-14' } as const;
    expect(timingToUrl(timing, today)).toEqual({ arrive: '2026-11-14T08:00' });
    expect(timingFromUrl({ arrive: '2026-11-14T08:00' }, today)).toEqual(timing);
    expect(timingToUrl({ kind: 'depart', at: 480 }, today)).toEqual({ depart: '08:00' });
    // Opened on the day itself, the same link is simply today.
    expect(timingFromUrl({ arrive: '2026-11-14T08:00' }, '2026-11-14')).toEqual({
      kind: 'arrive',
      at: 480,
    });
  });

  it('leaves a stale or out-of-range link leaving now', () => {
    expect(timingFromUrl({ arrive: '2026-11-12T08:00' }, today)).toEqual({ kind: 'now' });
    expect(timingFromUrl({ arrive: '2026-12-25T08:00' }, today)).toEqual({ kind: 'now' });
    expect(timingFromUrl({ depart: 'soon' }, today)).toEqual({ kind: 'now' });
  });

  it('counts days across a month end', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('planning a day no timetable has been recorded for', () => {
  const raw = fixture as unknown as RouteDetailsResponse;
  const saturdays = (routes: HistorySummary['routes']): HistorySummary => ({
    generatedAtMs: 0,
    fromMs: 0,
    days: 27,
    dayTypeDays: { week: 20, fri: 3, sat: 4 },
    routes,
  });
  const r1 = { headwaySamples: 500, latenessSamples: 0, activeDays: 27 };
  const r1Saturdays = saturdays({
    '133': {
      ...r1,
      dayTypes: { sat: { activeDays: 4, activeByHour: { '7': 1 }, waitByHour: { '7': 9 } } },
    },
  });

  it("plans it on how that kind of day's buses have been seen to run", () => {
    const g = patternGraph(raw, '2026-11-14', r1Saturdays)!;
    expect(g.serviceDate).toBe('2026-11-14');
    // No published times survive: every route is planned on its measurements.
    for (const route of g.routes.values()) expect(route.trips).toEqual([]);

    const arrive = parseClock('08:00')!;
    const options = planArrivingBy(g, stopPlace('103'), stopPlace('114'), { arriveBy: arrive });
    const r1Trip = options.find((it) =>
      it.legs.some((l) => l.kind === 'bus' && l.route.code === '133'),
    )!;
    expect(r1Trip.estimated).toBe(true);
    expect(r1Trip.arriveAt).toBeLessThanOrEqual(arrive);
    // Boarded in the hour Saturdays have it running, though the search window
    // opens an hour before it starts.
    const bus = r1Trip.legs.find((l): l is BusLeg => l.kind === 'bus')!;
    expect(Math.floor(bus.departAt / 60)).toBe(7);
    // R1 is a scheduled route planned without its timetable, not a minibus,
    // and must not be described to the rider as one.
    expect(legEstimateReason(bus)).toBe('untimed');
    expect(itineraryEstimateReason(r1Trip)).toBe('untimed');
  });

  it('names the reason an estimated leg is one', () => {
    const g = patternGraph(raw, '2026-11-14', r1Saturdays)!;
    const options = planArrivingBy(g, stopPlace('103'), stopPlace('114'), {
      arriveBy: parseClock('08:00')!,
    });
    const bus = options
      .flatMap((it) => it.legs)
      .find((l): l is BusLeg => l.kind === 'bus' && l.route.code === '133')!;
    const minibus = { ...bus, route: { ...bus.route, isMiniBus: true } };
    const timed = { ...bus, route: { ...bus.route, trips: graph.routes.get('133')!.trips } };
    expect(legEstimateReason(minibus)).toBe('minibus');
    expect(legEstimateReason(timed)).toBe('timetable');
    expect(legEstimateReason({ ...timed, estimated: false })).toBeNull();
  });

  it('offers no route the recorder has never seen running at that hour of such a day', () => {
    const g = patternGraph(
      raw,
      '2026-11-14',
      saturdays({ '133': { ...r1, dayTypes: { sat: { activeDays: 4, activeByHour: { '7': 0 } } } } }),
    )!;
    const options = planArrivingBy(g, stopPlace('103'), stopPlace('114'), {
      arriveBy: parseClock('08:00')!,
    });
    expect(options.some((it) => it.legs.some((l) => l.kind === 'bus' && l.route.code === '133'))).toBe(false);
  });

  it('has nothing to say about a kind of day never watched', () => {
    expect(patternGraph(raw, '2026-11-14', { ...saturdays({}), dayTypeDays: { week: 20 } })).toBeNull();
    expect(patternGraph(raw, '2026-11-14', null)).toBeNull();
  });
});

describe('recent trips', () => {
  beforeEach(() => useRecentTrips.getState().clear());

  it('lists a repeated trip once, however far the rider has since walked', () => {
    const { record } = useRecentTrips.getState();
    record(currentLocation({ lat: 4.1755, lng: 73.5093 }), stopPlace('201'));
    record(currentLocation({ lat: 4.1901, lng: 73.5222 }), stopPlace('201'));

    expect(useRecentTrips.getState().trips).toHaveLength(1);
  });

  it('does not record a journey from a place to itself', () => {
    useRecentTrips.getState().record(stopPlace('201'), stopPlace('201'));
    expect(useRecentTrips.getState().trips).toEqual([]);
  });

  it('still keeps genuinely different trips apart', () => {
    const { record } = useRecentTrips.getState();
    record(stopPlace('201'), stopPlace('106'));
    record(stopPlace('106'), stopPlace('201'));

    expect(useRecentTrips.getState().trips).toHaveLength(2);
  });
});

describe('walking paths', () => {
  const noon = parseClock('12:00')!;

  /** A trip that starts with a walk: 300 m north of the Maafannu terminal. */
  function tripWithLeadingWalk(): Itinerary {
    const terminal = stopPlace('103');
    const from: Place = { name: 'Up the road', lat: terminal.lat + 0.0027, lng: terminal.lng };
    const results = planJourney(graph, from, stopPlace('114'), { departAt: noon });
    const trip = results.find((it) => it.legs[0]?.kind === 'walk');
    if (!trip) throw new Error('fixture no longer produces a trip that starts on foot');
    return trip;
  }

  function pathFor(leg: WalkLeg, meters: number): [string, WalkPath] {
    return [
      walkPathKey(leg.from, leg.to),
      {
        meters,
        coordinates: [
          [leg.from.lng, leg.from.lat],
          [leg.from.lng, leg.to.lat],
          [leg.to.lng, leg.to.lat],
        ],
      },
    ];
  }

  it('keys a walk by its ends, rounded so a metre of GPS drift reuses the answer', () => {
    const a = { lat: 4.1755, lng: 73.5093 };
    const b = { lat: 4.179, lng: 73.5165 };
    expect(walkPathKey(a, b)).toBe(walkPathKey({ lat: a.lat + 0.000004, lng: a.lng }, b));
    // Direction matters: the way there can differ from the way back.
    expect(walkPathKey(a, b)).not.toBe(walkPathKey(b, a));
  });

  it('measures a walk along its real path instead of the crow flies', () => {
    const trip = tripWithLeadingWalk();
    const walk = trip.legs[0] as WalkLeg;
    const routedM = walk.meters + 180;

    const walked = applyWalkPaths(trip, new Map([pathFor(walk, routedM)]));
    const after = walked.legs[0] as WalkLeg;

    expect(after.meters).toBeCloseTo(routedM, 5);
    expect(after.seconds).toBeGreaterThan(walk.seconds);
    expect(after.path).toHaveLength(3);
    expect(walked.totalWalkM).toBeCloseTo(trip.totalWalkM + 180, 5);
  });

  it('leaves earlier when the real path is longer, without moving the bus', () => {
    const trip = tripWithLeadingWalk();
    const walk = trip.legs[0] as WalkLeg;
    const bus = trip.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    const walked = applyWalkPaths(trip, new Map([pathFor(walk, walk.meters + 300)]));
    const busAfter = walked.legs.find((l): l is BusLeg => l.kind === 'bus')!;

    expect(busAfter.departAt).toBe(bus.departAt);
    expect(walked.departAt).toBeLessThan(trip.departAt);
    expect(walked.arriveAt).toBe(trip.arriveAt);
  });

  it('keeps the itinerary it was given when nothing was routed', () => {
    const trip = tripWithLeadingWalk();
    expect(applyWalkPaths(trip, new Map())).toBe(trip);
    // A path for some other pair of points is not this trip's path.
    const elsewhere: Map<string, WalkPath> = new Map([
      [walkPathKey({ lat: 4.2, lng: 73.55 }, { lat: 4.21, lng: 73.56 }), { meters: 400, coordinates: [] }],
    ]);
    expect(applyWalkPaths(trip, elsewhere)).toBe(trip);
  });

  it('draws the direct line for a walk that has not been routed yet', () => {
    const trip = tripWithLeadingWalk();
    const walk = trip.legs[0] as WalkLeg;
    expect(walkLineOf(walk)).toEqual([
      [walk.from.lng, walk.from.lat],
      [walk.to.lng, walk.to.lat],
    ]);

    const walked = applyWalkPaths(trip, new Map([pathFor(walk, walk.meters)]));
    expect(walkLineOf(walked.legs[0] as WalkLeg)).toHaveLength(3);
  });

  it('leaves the itinerary it measured untouched', () => {
    // A shared link, and the lookup that re-finds this trip in the next plan,
    // both key off `itinerarySignature`, which counts the metres walked. The
    // routed copy is therefore a copy: refine the original in place and every
    // link to the trip would stop resolving to it.
    const trip = tripWithLeadingWalk();
    const walk = trip.legs[0] as WalkLeg;
    const before = itinerarySignature(trip);

    const walked = applyWalkPaths(trip, new Map([pathFor(walk, walk.meters + 250)]));

    expect(itinerarySignature(trip)).toBe(before);
    expect((trip.legs[0] as WalkLeg).path).toBeUndefined();
    expect(walked.legs[0]).not.toBe(trip.legs[0]);
    expect(walked.id).toBe(trip.id);
  });
});


describe('the ridden part of a route', () => {
  const graph = buildGraph(fixture as RouteDetailsResponse);
  const r1 = [...graph.routes.values()].find((r) => r.routeNumber === 'R1')!;
  const shape = roadShapeR1 as GeoJSON.FeatureCollection;
  const points = r1.stops.map((s) => graph.stops.get(s.stopCode)!);
  const names = r1.stops.map((s) => graph.stops.get(s.stopCode)!.name);

  it('places every stop on the geometry, in calling order', () => {
    const path = shapePath(shape)!;
    expect(path.length).toBeGreaterThan(15_000);

    const offsets = stopOffsets(path, points)!;
    expect(offsets).toHaveLength(r1.stops.length);
    for (let i = 1; i < offsets.length; i++) {
      expect(offsets[i]).toBeGreaterThan(offsets[i - 1]);
    }
    // One lap of the loop covers the lot; a sequence needing more than that has
    // sent the bus round twice to reach its own last stop.
    expect(offsets[offsets.length - 1] - offsets[0]).toBeLessThanOrEqual(path.length);
  });

  it('tells a stop from its twin on the opposite carriageway', () => {
    // R1 calls at Hulhumale' Cemetery on the way in and at its OPP pole on the
    // way back out. The two are metres apart, so nearest-point alone puts the
    // first one half a loop from where the bus actually passes it.
    const path = shapePath(shape)!;
    const offsets = stopOffsets(path, points)!;
    const arriving = names.indexOf("Hulhumale' Cemetery");
    const leaving = names.indexOf("Hulhumale' Cemetery OPP");

    expect(offsets[leaving] - offsets[arriving]).toBeGreaterThan(3_000);
  });

  it('cuts the loop into the stretch ridden and the stretch skipped', () => {
    const board = names.indexOf('STELCO');
    const alight = names.indexOf('Dhiraagu');
    const split = riddenShape(shape, points, board, alight)!;

    const ridden = split.features.filter((f) => f.properties?.ridden === true);
    const rest = split.features.filter((f) => f.properties?.ridden === false);
    expect(ridden).toHaveLength(1);
    expect(rest).toHaveLength(2);

    // Roughly STELCO to Dhiraagu: over the bridge and a little way into
    // Hulhumale', against a 18 km loop.
    const path = shapePath(shape)!;
    const riddenM = shapePath({ type: 'FeatureCollection', features: ridden })!.length;
    expect(riddenM).toBeGreaterThan(7_000);
    expect(riddenM).toBeLessThan(8_000);
    expect(riddenM).toBeLessThan(path.length / 2);
  });

  it('draws a ride that runs past the end of the line in two pieces', () => {
    // The geometry starts near the terminal, so the last leg back to it crosses
    // the line's own start and cannot be one slice of it.
    const board = names.indexOf("Hulhumale' Cemetery OPP");
    const alight = names.lastIndexOf('Maafannu Bus Terminal OPP');
    const split = riddenShape(shape, points, board, alight)!;

    expect(split.features.filter((f) => f.properties?.ridden === true)).toHaveLength(2);
    expect(split.features.filter((f) => f.properties?.ridden === false)).toHaveLength(1);
  });

  it('gives up rather than guessing when the ride cannot be placed', () => {
    expect(riddenShape(null, points, 0, 5)).toBeNull();
    // A stop the caller could not find, and a ride that goes nowhere.
    expect(riddenShape(shape, points, -1, 5)).toBeNull();
    expect(riddenShape(shape, points, 4, 4)).toBeNull();
    expect(riddenShape(shape, [], 0, 5)).toBeNull();
  });

  it('counts every stop called at between boarding and alighting', () => {
    const codes = r1.stops.map((s) => s.stopCode);
    expect(riddenStopCodes(codes, 2, 5)).toEqual(codes.slice(2, 6));
    expect(riddenStopCodes(codes, 3, 3)).toEqual([codes[3]]);
    expect(riddenStopCodes(codes, -1, 4)).toEqual([]);
  });
});


describe('a journey being travelled', () => {
  const noon = parseClock('12:00')!;

  /** A trip that walks to a stop, rides, and walks off — one of each kind of step. */
  function trip(): Itinerary {
    const terminal = stopPlace('103');
    const from: Place = { name: 'Up the road', lat: terminal.lat + 0.0027, lng: terminal.lng };
    const results = planJourney(graph, from, stopPlace('114'), { departAt: noon });
    const found = results.find(
      (it) => it.legs[0]?.kind === 'walk' && it.legs.some((l) => l.kind === 'bus'),
    );
    if (!found) throw new Error('fixture no longer produces a trip that starts on foot');
    return found;
  }

  /** A point `meters` due north of `of`. */
  function north(of: LatLng, meters: number): LatLng {
    return { lat: of.lat + meters / 110_540, lng: of.lng };
  }

  it('turns a bus leg into waiting for the bus and then riding it', () => {
    const steps = buildJourney(trip());
    const bus = trip().legs.findIndex((l) => l.kind === 'bus');

    expect(steps.map((s) => s.kind)).toContain('wait');
    expect(steps.filter((s) => s.kind === 'wait')).toHaveLength(1);
    expect(steps.find((s) => s.id === `wait-${bus}`)?.targetName).toBe(
      (trip().legs[bus] as BusLeg).boardStop.name,
    );
    expect(steps.find((s) => s.id === `ride-${bus}`)?.targetName).toBe(
      (trip().legs[bus] as BusLeg).alightStop.name,
    );
  });

  it('always ends by arriving, and never starts there', () => {
    const steps = buildJourney(trip());
    expect(steps[steps.length - 1].id).toBe('arrive');
    expect(steps.filter((s) => s.kind === 'arrive')).toHaveLength(1);
    expect(steps.length).toBeGreaterThan(2);
    expect(buildJourney(null)).toEqual([]);
  });

  it('completes a walk on its own, but never boards or alights for the rider', () => {
    const steps = buildJourney(trip());
    const there = { metersToTarget: 5, atTarget: true, approaching: false };

    expect(shouldAutoAdvance(steps.find((s) => s.kind === 'walk')!, there)).toBe(true);
    expect(shouldAutoAdvance(steps.find((s) => s.kind === 'wait')!, there)).toBe(false);
    expect(shouldAutoAdvance(steps.find((s) => s.kind === 'ride')!, there)).toBe(false);
  });

  it('counts a stop reached to the accuracy the fix actually claims', () => {
    const step = buildJourney(trip()).find((s) => s.kind === 'walk')!;
    const hundred = north(step.target, 100);

    expect(stepProgress(step, { ...hundred, accuracy: 5 }).atTarget).toBe(false);
    expect(stepProgress(step, { ...hundred, accuracy: 150 }).atTarget).toBe(true);
    // A wild reading does not turn the whole island into the bus stop.
    expect(arrivalRadius(9000)).toBe(120);
    expect(arrivalRadius(undefined)).toBe(ARRIVE_RADIUS_M);
  });

  it('says to get off before the stop, not as it goes past', () => {
    const ride = buildJourney(trip()).find((s) => s.kind === 'ride')!;
    const soon = stepProgress(ride, { ...north(ride.target, APPROACH_RADIUS_M - 50), accuracy: 10 });

    expect(soon.approaching).toBe(true);
    expect(soon.atTarget).toBe(false);
    expect(stepProgress(ride, { ...north(ride.target, 1000), accuracy: 10 }).approaching).toBe(
      false,
    );
  });

  it('claims nothing about where the rider is without a fix', () => {
    const step = buildJourney(trip())[0];
    expect(stepProgress(step, null)).toEqual({
      metersToTarget: null,
      atTarget: false,
      approaching: false,
    });
    expect(stepProgress(null, { lat: 4.17, lng: 73.5 })).toEqual({
      metersToTarget: null,
      atTarget: false,
      approaching: false,
    });
  });

  it('counts down the stops left as the bus works along the route', () => {
    const r1 = [...graph.routes.values()].find((r) => r.routeNumber === 'R1')!;
    const stops = r1.stops
      .slice(0, 5)
      .map((s) => graph.stops.get(s.stopCode)!)
      .map((s) => ({ lat: s.lat, lng: s.lng }));

    expect(stopsRemaining(stops, stops[0])).toBe(4);
    expect(stopsRemaining(stops, stops[3])).toBe(1);
    expect(stopsRemaining(stops, stops[4])).toBe(0);
    // Nothing to count without a fix, or with nowhere to count between.
    expect(stopsRemaining(stops, null)).toBeNull();
    expect(stopsRemaining([stops[0]], stops[0])).toBeNull();
  });

  it('believes the rider over a fix that has stopped agreeing with them', () => {
    const steps = buildJourney(trip());
    const walk = steps.find((s) => s.kind === 'walk')!;
    // Getting off a bus in Hulhumalé with a phone that last saw the sky in Malé.
    const anchor = { lat: 4.2113, lng: 73.5391 };
    const stale = { lat: 4.1755, lng: 73.5093, accuracy: 20 };

    expect(believedPosition(walk, anchor, stale)).toEqual(anchor);
    // Once it catches up, the fix is the better answer of the two.
    const caughtUp = { ...north(anchor, TRUST_M - 100), accuracy: 20 };
    expect(believedPosition(walk, anchor, caughtUp)).toEqual(caughtUp);
    // And walking the length of the step never makes the rider disbelieved.
    expect(believedPosition(walk, anchor, { ...walk.target, accuracy: 20 })?.lat).toBe(
      walk.target.lat,
    );
  });

  it('judges a fix taken mid-ride against the ride, not against its ends', () => {
    const ride = buildJourney(trip()).find((s) => s.kind === 'ride')!;
    const board = { lat: ride.bus!.boardStop.lat, lng: ride.bus!.boardStop.lng };
    const halfway = {
      lat: (board.lat + ride.target.lat) / 2,
      lng: (board.lng + ride.target.lng) / 2,
      accuracy: 20,
    };
    expect(believedPosition(ride, board, halfway)).toEqual(halfway);

    // A phone still reporting the island the rider left is not on this bus.
    const otherIsland = { lat: board.lat + 0.08, lng: board.lng + 0.08, accuracy: 20 };
    expect(believedPosition(ride, board, otherIsland)).toEqual(board);

    // With nothing reported at all, the last confirmed stop is all there is.
    expect(believedPosition(ride, board, null)).toEqual(board);
    expect(believedPosition(ride, null, null)).toBeNull();
  });

  it('rides on the bus\'s position rather than the phone\'s, once it knows the bus', () => {
    const ride = buildJourney(trip()).find((s) => s.kind === 'ride')!;
    const board = { lat: ride.bus!.boardStop.lat, lng: ride.bus!.boardStop.lng };
    const bus = north(board, 900);

    // A phone that has stopped reporting does not stop the ride from advancing.
    expect(believedPosition(ride, board, null, bus)).toEqual(bus);
    // Nor does one still reporting: the tracker is the better witness of the two.
    const laggingFix = { ...north(board, 800), accuracy: 40 };
    expect(believedPosition(ride, board, laggingFix, bus)).toEqual(bus);

    // Unless the two have parted company, which means the wrong bus was latched
    // onto — then the phone is believed again and judged as it was before.
    const elsewhere = { ...north(board, 900 + VEHICLE_TRUST_M + 100), accuracy: 40 };
    expect(believedPosition(ride, board, elsewhere, bus)).toEqual(elsewhere);

    // And a bus is only ever consulted about a ride.
    const walk = buildJourney(trip()).find((s) => s.kind === 'walk')!;
    expect(believedPosition(walk, board, null, bus)).toEqual(board);
  });

  it('picks the boarded bus by where it is, and by name when two are bunched', () => {
    const stop = { lat: 4.1755, lng: 73.5093 };
    const here = { busCode: 'C1186', ...north(stop, 30) };
    const alsoHere = { busCode: 'C1192', ...north(stop, 60) };
    const gone = { busCode: 'C1180', ...north(stop, BOARD_MATCH_M + 200) };

    expect(pickBoardedBus([gone, alsoHere, here], stop)).toBe('C1186');
    // The ETA feed's vehicle settles which of the two at the kerb was boarded.
    expect(pickBoardedBus([here, alsoHere], stop, 'C1192')).toBe('C1192');
    // A named bus the feed puts nowhere near is still better than nothing.
    expect(pickBoardedBus([gone], stop, 'C1180')).toBe('C1180');
    // But a name that is not in the feed at all cannot be followed.
    expect(pickBoardedBus([gone], stop, 'C9999')).toBeNull();
    expect(pickBoardedBus([], stop, 'C1186')).toBeNull();
  });

  it('measures progress by steps done, not by steps listed', () => {
    const steps = buildJourney(trip());
    expect(journeyFraction(steps, 0)).toBe(0);
    expect(journeyFraction(steps, steps.length - 1)).toBe(1);
    expect(journeyFraction(steps, 1)).toBeGreaterThan(0);
    expect(journeyFraction([], 0)).toBe(0);
  });
});

describe('applying measured history', () => {
  /** A fresh graph, so a test that mutates one cannot reach the shared fixture. */
  function freshGraph() {
    return buildGraph(fixture as unknown as RouteDetailsResponse);
  }

  function summary(routes: HistorySummary['routes']): HistorySummary {
    return { generatedAtMs: Date.now(), fromMs: 0, routes };
  }

  it('leaves the graph exactly as built when there is no history', () => {
    const g = freshGraph();
    const before = g.routes.get('122')!.headwayMin;
    applyHistory(g, null);
    expect(g.routes.get('122')!.headwayMin).toBe(before);
    expect(g.routes.get('122')!.measured).toBeUndefined();
  });

  it('replaces the assumed headway on a frequency route with the measured one', () => {
    const g = freshGraph();
    expect(g.routes.get('122')!.headwayMin).toBe(DEFAULT_HEADWAY_MIN);

    applyHistory(
      g,
      summary({ '122': { headwayMin: 22.5, headwaySamples: 400, latenessSamples: 0 } }),
    );
    expect(g.routes.get('122')!.headwayMin).toBe(22.5);
    expect(g.routes.get('122')!.measured?.headwaySamples).toBe(400);
  });

  // A thin bucket is one bus's afternoon. Planning a rider's journey on it is
  // worse than planning on an assumption that at least announces itself.
  it('keeps the assumption when too little was observed', () => {
    const g = freshGraph();
    applyHistory(
      g,
      summary({ '122': { headwayMin: 2, headwaySamples: 3, latenessSamples: 0 } }),
    );
    expect(g.routes.get('122')!.headwayMin).toBe(DEFAULT_HEADWAY_MIN);
    // Still attached, so a caller can see what was measured and how thinly.
    expect(g.routes.get('122')!.measured?.headwayMin).toBe(2);
  });

  // A scheduled route's own departures beat any median of the gaps between them.
  it('does not give a scheduled route a headway', () => {
    const g = freshGraph();
    applyHistory(
      g,
      summary({ '133': { headwayMin: 15, headwaySamples: 5000, latenessSamples: 100 } }),
    );
    expect(g.routes.get('133')!.headwayMin).toBeUndefined();
    expect(g.routes.get('133')!.measured?.headwayMin).toBe(15);
  });

  it('converts segment seconds to the minutes the planner adds up', () => {
    const g = freshGraph();
    const route = g.routes.get('122')!;
    const [a, b] = route.stops;
    applyHistory(
      g,
      summary({
        '122': {
          headwaySamples: 0,
          latenessSamples: 0,
          segmentSecs: { [`${a.stopCode}>${b.stopCode}`]: 150 },
        },
      }),
    );
    expect(route.measured?.segmentMin?.[`${a.stopCode}>${b.stopCode}`]).toBe(2.5);
  });

  // A single average speed cannot describe a network with both a city grid and
  // a link road in it. Where a stretch has been watched, the watching wins.
  it('rides a measured stretch at its measured time, not the assumed speed', () => {
    const g = freshGraph();
    const route = g.routes.get('122')!;
    const assumed = estimateRideMinutes(route, g.stops, 0, 1);

    const [a, b] = route.stops;
    applyHistory(
      g,
      summary({
        '122': {
          headwaySamples: 0,
          latenessSamples: 0,
          segmentSecs: { [`${a.stopCode}>${b.stopCode}`]: (assumed + 6) * 60 },
        },
      }),
    );
    expect(estimateRideMinutes(route, g.stops, 0, 1)).toBe(Math.round(assumed + 6));
  });

  // Most pairs measured and one never observed is the normal state of a route.
  // Falling back for that pair alone beats discarding every real measurement.
  it('falls back per stop pair rather than all at once', () => {
    const g = freshGraph();
    const route = g.routes.get('122')!;
    const wholeSpan = estimateRideMinutes(route, g.stops, 0, 2);
    const firstHop = estimateRideMinutes(route, g.stops, 0, 1);

    const [a, b] = route.stops;
    applyHistory(
      g,
      summary({
        '122': {
          headwaySamples: 0,
          latenessSamples: 0,
          segmentSecs: { [`${a.stopCode}>${b.stopCode}`]: (firstHop + 10) * 60 },
        },
      }),
    );
    // The measured hop moved; the unmeasured one beside it did not.
    expect(estimateRideMinutes(route, g.stops, 0, 2)).toBe(Math.round(wholeSpan + 10));
  });
});

describe('headwayMinutesAt', () => {
  const measured = {
    headwayMin: 20,
    headwaySamples: 500,
    headwayIsLap: false,
    headwayByHour: { '8': 12, '23': 45 },
    latenessSamples: 0,
  };

  it('prefers the measurement for the hour being planned', () => {
    expect(headwayMinutesAt(measured, 8 * 60 + 30, 15)).toBe(12);
    expect(headwayMinutesAt(measured, 23 * 60, 15)).toBe(45);
  });

  it('falls back to the route median for an hour with no measurement', () => {
    expect(headwayMinutesAt(measured, 14 * 60, 15)).toBe(20);
  });

  it('falls back to the caller assumption when nothing was measured', () => {
    expect(headwayMinutesAt(undefined, 8 * 60, 15)).toBe(15);
    expect(
      headwayMinutesAt({ ...measured, headwaySamples: 2 }, 8 * 60, 15),
    ).toBe(15);
  });

  // Planning runs past midnight, and the hour bucket has to come back round
  // rather than going negative or off the end.
  it('wraps past midnight', () => {
    // 08:00 the next day is still the 08:00 bucket.
    expect(headwayMinutesAt(measured, 24 * 60 + 8 * 60, 15)).toBe(12);
    // An hour before midnight is 23:00, not a negative hour off the end.
    expect(headwayMinutesAt(measured, -60, 15)).toBe(45);
    // And an hour with no measurement still falls back to the route median.
    expect(headwayMinutesAt(measured, 24 * 60 + 14 * 60, 15)).toBe(20);
  });
});

/**
 * Arrivals derived from where the buses are, rather than from RTL's own feed.
 *
 * The fixture is R1 with its real geometry, so the distances and the calling
 * order are the ones the route actually has and a stop's "next bus" is a
 * question about a real loop rather than a contrived line.
 */
describe('estimating arrivals from bus positions', () => {
  const graph = buildGraph(fixture as RouteDetailsResponse);
  const r1 = [...graph.routes.values()].find((r) => r.routeNumber === 'R1')!;
  const shape = roadShapeR1 as GeoJSON.FeatureCollection;
  const points = r1.stops.map((s) => graph.stops.get(s.stopCode)!);
  const path = shapePath(shape)!;
  const NOON = 12 * 60;
  const progress = routeProgress(r1, path, points, NOON)!;
  const NOW = Date.parse('2025-01-01T12:00:00+05:00');

  /** The point a given distance along the route's line, as a bus would be snapped to it. */
  function pointAlong(along: number): LatLng {
    const target = ((along % path.length) + path.length) % path.length;
    let i = 1;
    while (i < path.cumulative.length - 1 && path.cumulative[i] < target) i++;
    const span = path.cumulative[i] - path.cumulative[i - 1];
    const t = span === 0 ? 0 : (target - path.cumulative[i - 1]) / span;
    return {
      lng: path.line[i - 1][0] + (path.line[i][0] - path.line[i - 1][0]) * t,
      lat: path.line[i - 1][1] + (path.line[i][1] - path.line[i - 1][1]) * t,
    };
  }

  /** A bus on the route's own line, `offsetM` past the stop at `index`. */
  function busAt(index: number, busCode = 'B1', offsetM = 0): BusTrack {
    const along = progress.originM + progress.alongM[index] + offsetM;
    const at = pointAlong(along);
    return {
      ...at,
      busCode,
      plateNumber: busCode,
      heading: bearingAt(path, ((along % path.length) + path.length) % path.length),
      speedMps: 6,
      movedAt: NOW,
      updatedAt: NOW,
      firstSeenAt: NOW,
      anchor: at,
      anchorAt: NOW,
      trail: [],
    };
  }

  const read = (tracks: BusTrack[], previous?: Map<string, number>) =>
    positionEtas(r1, progress, path, tracks, NOON, NOW, previous);

  it('measures the loop in minutes as well as metres', () => {
    expect(progress.alongM).toHaveLength(r1.stops.length);
    expect(progress.lapM).toBeCloseTo(path.length, 6);
    // Forward-running and closing inside a single circuit: a ladder that lapped
    // itself would put stops behind buses that have not reached them.
    for (let i = 1; i < progress.alongM.length; i++) {
      expect(progress.alongM[i]).toBeGreaterThan(progress.alongM[i - 1]);
      expect(progress.minuteAt[i]).toBeGreaterThan(progress.minuteAt[i - 1]);
    }
    expect(progress.alongM[progress.alongM.length - 1]).toBeLessThan(progress.lapM);
    expect(progress.lapMin).toBeGreaterThan(progress.minuteAt[progress.minuteAt.length - 1]);
    // R1 publishes a timetable, so none of this rests on an assumed speed.
    expect(progress.timed).toBe(true);
    expect(progress.hour).toBe(12);
  });

  it('quotes a stop the bus approaching it, not the one that just left', () => {
    // The bug this whole module exists for: RTL reported a stop at 26 minutes
    // with a bus six metres from it, because it was projecting the bus behind.
    const justLeft = 4;
    const { etas } = read([busAt(justLeft, 'GONE', 120)]);

    // The stop it has passed is now most of a lap away, not moments away.
    const behind = etas.get(r1.stops[justLeft].stopCode)!;
    expect(behind.minutes).toBeGreaterThan(progress.lapMin / 2);
    // The stop ahead of it is close.
    const ahead = etas.get(r1.stops[justLeft + 1].stopCode)!;
    expect(ahead.minutes).toBeLessThan(behind.minutes);
  });

  it('keeps a bus a few metres past a stop at that stop', () => {
    // Snapping is worth metres, so a fix landing just beyond the stop must not
    // flip the answer from "arriving" to the better part of an hour.
    const { etas } = read([busAt(3, 'NUDGED', AT_STOP_M / 2)]);
    const eta = etas.get(r1.stops[3].stopCode)!;
    expect(eta.minutes).toBe(0);
    expect(eta.kind).toBe('arriving');
  });

  it('gives each stop the soonest bus of several', () => {
    const near = 6;
    const { etas } = read([busAt(near - 1, 'CLOSE'), busAt(near - 4, 'FURTHER')]);
    const eta = etas.get(r1.stops[near].stopCode)!;

    expect(eta.vehicleCode).toBe('CLOSE');
    expect(eta.source).toBe('position');
    // Stamped against the clock it was read at, which is what the planner uses.
    expect(eta.expectedAt).toBeGreaterThan(NOON);
  });

  it('ignores a bus that has been parked for too long', () => {
    const parked = { ...busAt(2, 'PARKED'), movedAt: NOW - PARKED_AFTER_MS - 1 };
    expect(read([parked]).etas.size).toBe(0);

    // Stopped at a light is not parked, and must still count.
    const waiting = { ...busAt(2, 'ATLIGHT'), movedAt: NOW - 60_000 };
    expect(read([waiting]).etas.size).toBeGreaterThan(0);
  });

  it('declines to place a bus it cannot tell the direction of', () => {
    // R1 runs down some streets twice. With no heading and no previous fix
    // there is nothing to separate the two passes, and they are half a loop
    // apart — so the bus is left out rather than guessed at.
    const cemetery = points.findIndex((p) => p.name === "Hulhumale' Cemetery");
    const blind = { ...busAt(cemetery, 'BLIND'), heading: null };
    const { etas, placed } = read([blind]);

    expect(placed.has('BLIND')).toBe(false);
    expect(etas.size).toBe(0);
  });

  it('holds a headless bus on the pass it was already on', () => {
    const cemetery = points.findIndex((p) => p.name === "Hulhumale' Cemetery");
    const seen = read([busAt(cemetery, 'KNOWN')]);
    expect(seen.placed.get('KNOWN')).toBeDefined();

    const blind = { ...busAt(cemetery, 'KNOWN'), heading: null };
    const again = read([blind], seen.placed);
    expect(again.placed.get('KNOWN')).toBeCloseTo(seen.placed.get('KNOWN')!, 0);
  });

  it('prefers the measured ride for the hour over the pooled one', () => {
    const key = `${r1.stops[0].stopCode}>${r1.stops[1].stopCode}`;
    const measured = {
      headwaySamples: 0,
      headwayIsLap: false,
      latenessSamples: 0,
      segmentMin: { [key]: 4 },
      segmentMinByHour: { [key]: { '8': 12 } },
    };
    const withHistory = { ...r1, measured };

    const pooled = routeProgress(withHistory, path, points, NOON)!;
    const peak = routeProgress(withHistory, path, points, 8 * 60)!;

    expect(pooled.minuteAt[1]).toBeCloseTo(4, 6);
    // The same stretch of road, eight minutes longer at the morning peak.
    expect(peak.minuteAt[1]).toBeCloseTo(12, 6);
    expect(peak.hour).toBe(8);
  });

  it('falls back to the pooled median for an hour nothing was measured in', () => {
    const key = `${r1.stops[0].stopCode}>${r1.stops[1].stopCode}`;
    const withHistory = {
      ...r1,
      measured: {
        headwaySamples: 0,
        headwayIsLap: false,
        latenessSamples: 0,
        segmentMin: { [key]: 4 },
        segmentMinByHour: { [key]: { '8': 12 } },
      },
    };

    expect(routeProgress(withHistory, path, points, 23 * 60)!.minuteAt[1]).toBeCloseTo(4, 6);
  });

  it('reads the hour off the Malé clock', () => {
    expect(hourOf(0)).toBe(0);
    expect(hourOf(8 * 60 + 59)).toBe(8);
    expect(hourOf(1440)).toBe(0);
    expect(hourOf(-30)).toBe(23);
  });
});

describe('choosing between the two sources of arrival', () => {
  const derived: LiveEtaIndex = new Map([
    ['133', new Map([['A', { minutes: 3, vehicleCode: 'X', kind: 'due' as const, source: 'position' as const }]])],
  ]);
  const reported: LiveEtaIndex = new Map([
    [
      '133',
      new Map([
        ['A', { minutes: 22, vehicleCode: 'Y', kind: 'due' as const }],
        ['B', { minutes: 9, vehicleCode: 'Z', kind: 'due' as const }],
      ]),
    ],
    ['122', new Map([['C', { minutes: 5, vehicleCode: 'W', kind: 'due' as const }]])],
  ]);

  it('takes the derived reading per stop and keeps the rest', () => {
    const merged = preferEtas(derived, reported);

    expect(merged.get('133')!.get('A')!.vehicleCode).toBe('X');
    // A stop the app could not place a bus for still gets RTL's answer, rather
    // than losing the whole route because one of its stops was covered.
    expect(merged.get('133')!.get('B')!.vehicleCode).toBe('Z');
    expect(merged.get('122')!.get('C')!.minutes).toBe(5);
  });

  it('passes either side through untouched when the other is empty', () => {
    expect(preferEtas(new Map(), reported)).toBe(reported);
    expect(preferEtas(derived, new Map())).toBe(derived);
  });
});

/**
 * Timing a ride on what it was measured to take, rather than on what RTL
 * published.
 *
 * The recorder times a ride end to end, from one bus's own arrival at each stop.
 * Across 798 stop pairs the published times overstate a typical ride by 16%,
 * reaching 44% on R2 and 38% on R6, while understating it on R5 — so the
 * schedule is the fallback here, not the answer.
 */
describe('riding on measured times', () => {
  const NOON = 12 * 60;
  const plain = [...buildGraph(fixture as unknown as RouteDetailsResponse).routes.values()].find(
    (r) => r.routeNumber === 'R1',
  )!;

  function graphWithRides(rides: Record<string, number>): TransitGraph {
    const g = buildGraph(fixture as unknown as RouteDetailsResponse);
    return applyHistory(g, {
      generatedAtMs: Date.now(),
      fromMs: 0,
      routes: {
        [plain.code]: {
          headwaySamples: 0,
          latenessSamples: 0,
          rideSecs: Object.fromEntries(
            Object.entries(rides).map(([pair, min]) => [pair, min * 60]),
          ),
        },
      },
    });
  }

  const routeOf = (g: TransitGraph) => g.routes.get(plain.code)!;

  /**
   * The itinerary that rides this stretch, not whichever ranked first.
   *
   * Changing a ride's length changes which option wins, so a test comparing
   * `[0]` across two plans would be comparing two different journeys.
   */
  function rideMinutes(g: TransitGraph, fromCode: string, toCode: string): number | null {
    const from = g.stops.get(fromCode)!;
    const to = g.stops.get(toCode)!;
    for (const it of planJourney(g, from, to, { departAt: NOON })) {
      const bus = it.legs.find(
        (l): l is BusLeg =>
          l.kind === 'bus' && l.boardStop.code === fromCode && l.alightStop.code === toCode,
      );
      if (bus) return bus.arriveAt - bus.departAt;
    }
    return null;
  }

  it('reads the measured ride for a pair of positions', () => {
    const from = plain.stops[2].stopCode;
    const to = plain.stops[6].stopCode;

    const route = routeOf(graphWithRides({ [`${from}>${to}`]: 9 }));
    expect(measuredRideMinutes(route, 2, 6)).toBe(9);
    // A pair nothing was measured for leaves the caller with what it had.
    expect(measuredRideMinutes(route, 3, 7)).toBeNull();
    // Backwards is not a ride.
    expect(measuredRideMinutes(route, 6, 2)).toBeNull();
  });

  it('does not read a lap as a ride', () => {
    const first = plain.stops[0].stopCode;
    // Wrapping a whole loop lands back on the boarding stop, and a key naming
    // the same stop at both ends would be that lap rather than a ride.
    const route = routeOf(graphWithRides({ [`${first}>${first}`]: 3 }));
    expect(measuredRideMinutes(route, 0, plain.stops.length)).toBeNull();
  });

  it('times the ride on the measurement rather than the timetable', () => {
    const from = plain.stops[2].stopCode;
    const to = plain.stops[6].stopCode;

    const scheduled = rideMinutes(buildGraph(fixture as unknown as RouteDetailsResponse), from, to);
    expect(scheduled).not.toBeNull();

    const measured = rideMinutes(graphWithRides({ [`${from}>${to}`]: 1 }), from, to);
    expect(measured).toBe(1);
    expect(measured!).toBeLessThan(scheduled!);
  });

  it('lets the measurement lengthen a ride the timetable was optimistic about', () => {
    const from = plain.stops[2].stopCode;
    const to = plain.stops[6].stopCode;
    const scheduled = rideMinutes(buildGraph(fixture as unknown as RouteDetailsResponse), from, to)!;

    // R5 is the route whose buses are slower than its timetable claims, so the
    // measurement has to be allowed to say so rather than only ever shorten.
    expect(rideMinutes(graphWithRides({ [`${from}>${to}`]: scheduled + 5 }), from, to)).toBe(
      scheduled + 5,
    );
  });

  // The measurement is inside the search, not a label on its answer: a stretch
  // measured slow enough stops being the way to go, and the rider is offered
  // whatever is genuinely quicker instead.
  it('reroutes around a stretch measured slow enough to lose', () => {
    const from = plain.stops[2].stopCode;
    const to = plain.stops[6].stopCode;
    const scheduled = rideMinutes(buildGraph(fixture as unknown as RouteDetailsResponse), from, to)!;

    expect(rideMinutes(graphWithRides({ [`${from}>${to}`]: scheduled + 20 }), from, to)).toBeNull();
  });

  it('leaves a pair it never measured on the published times', () => {
    const from = plain.stops[2].stopCode;
    const to = plain.stops[6].stopCode;
    const elsewhere = `${plain.stops[8].stopCode}>${plain.stops[9].stopCode}`;

    const scheduled = rideMinutes(buildGraph(fixture as unknown as RouteDetailsResponse), from, to);
    expect(rideMinutes(graphWithRides({ [elsewhere]: 1 }), from, to)).toBe(scheduled);
  });
});

describe('what the recorder says about when and how buses run', () => {
  const NOON = 12 * 60;
  const fresh = () => buildGraph(fixture as unknown as RouteDetailsResponse);
  const R1 = [...fresh().routes.values()].find((r) => r.routeNumber === 'R1')!.code;

  function withHistory(
    g: TransitGraph,
    routes: HistorySummary['routes'],
    extra: Partial<HistorySummary> = {},
  ): TransitGraph {
    return applyHistory(g, { generatedAtMs: Date.now(), fromMs: 0, routes, ...extra });
  }

  /** The direct R1 ride from Maafannu Bus Terminal to Amin Avenue, if offered. */
  function directR1(g: TransitGraph, departAt: number): { it: Itinerary; bus: BusLeg } | null {
    for (const it of planJourney(g, stopPlace('103'), stopPlace('114'), { departAt })) {
      const buses = it.legs.filter((l): l is BusLeg => l.kind === 'bus');
      if (buses.length === 1 && buses[0].route.code === R1) return { it, bus: buses[0] };
    }
    return null;
  }

  /** Whether any itinerary between two stops of a route rides that route. */
  function rides(g: TransitGraph, code: string, departAt: number): boolean {
    const stops = g.routes.get(code)!.stops;
    const from = g.stops.get(stops[0].stopCode)!;
    const to = g.stops.get(stops[Math.min(4, stops.length - 1)].stopCode)!;
    return planJourney(g, from, to, { departAt }).some((it) =>
      it.legs.some((l) => l.kind === 'bus' && l.route.code === code),
    );
  }

  describe('routes that are not running', () => {
    it('offers a frequency route nothing is known about', () => {
      expect(fresh().routes.get('121')!.trips).toHaveLength(0);
      expect(rides(fresh(), '121', NOON)).toBe(true);
    });

    // R11: watched for weeks, seen twice. Offering it every 15 minutes sends a
    // rider to wait for a bus that is not coming.
    it('stops offering a route the recorder never saw running', () => {
      const g = withHistory(fresh(), {}, { days: 28 });
      expect(runsAt(g.routes.get('121')!.measured, NOON)).toBe(false);
      expect(rides(g, '121', NOON)).toBe(false);
    });

    it('keeps the benefit of the doubt until enough days were watched', () => {
      const g = withHistory(fresh(), {}, { days: 3 });
      expect(rides(g, '121', NOON)).toBe(true);
    });

    // R12 runs until about 18:30. A missing 22:00 bucket used to fall back to
    // the all-day median and offer it every 39 minutes.
    it('stops offering a frequency route outside the hours it runs', () => {
      const g = withHistory(
        fresh(),
        { '121': { headwaySamples: 0, latenessSamples: 0, activeDays: 25, activeByHour: { '8': 0.9, '19': 0.04 } } },
        { days: 28 },
      );
      expect(rides(g, '121', 8 * 60 + 5)).toBe(true);
      expect(rides(g, '121', 19 * 60 + 5)).toBe(false);
      expect(rides(g, '121', 22 * 60)).toBe(false);
    });

    it('treats a route seen on a handful of days as not running', () => {
      const g = withHistory(
        fresh(),
        { '121': { headwaySamples: 0, latenessSamples: 0, activeDays: 2, activeByHour: { '12': 0.07 } } },
        { days: 28 },
      );
      expect(runsAt(g.routes.get('121')!.measured, NOON)).toBe(false);
    });

    it('still rides a reported bus on a route it thought had stopped', () => {
      const g = withHistory(fresh(), {}, { days: 28 });
      const route = g.routes.get('121')!;
      const board = route.stops[0].stopCode;
      const live: LiveEtaIndex = new Map([
        ['121', new Map([[board, { minutes: 5, vehicleCode: 'X', kind: 'due' as const, expectedAt: NOON + 5 }]])],
      ]);
      const stops = route.stops;
      const results = planJourney(g, g.stops.get(board)!, g.stops.get(stops[4].stopCode)!, {
        departAt: NOON,
        liveEtas: live,
      });
      expect(results.some((it) => it.legs.some((l) => l.kind === 'bus' && l.route.code === '121'))).toBe(true);
    });
  });

  describe('waiting on a frequency route', () => {
    const measured = {
      headwayMin: 10,
      headwaySamples: 500,
      headwayIsLap: false,
      latenessSamples: 0,
      waitMin: 7.5,
      waitByHour: { '8': 9 },
    };

    it('uses the measured wait, not half the headway', () => {
      expect(waitMinutesAt(measured, 8 * 60, 15)).toBe(9);
      expect(waitMinutesAt(measured, 14 * 60, 15)).toBe(7.5);
    });

    it('falls back to half the headway without a measured wait', () => {
      expect(waitMinutesAt({ ...measured, waitMin: undefined, waitByHour: undefined }, 14 * 60, 15)).toBe(5);
      expect(waitMinutesAt(undefined, 14 * 60, 15)).toBe(7.5);
    });

    it('boards after the measured wait', () => {
      const g = withHistory(fresh(), {
        '122': { headwayMin: 10, headwaySamples: 500, latenessSamples: 0, waitMin: 7.5 },
      });
      const route = g.routes.get('122')!;
      const from = g.stops.get(route.stops[0].stopCode)!;
      const to = g.stops.get(route.stops[3].stopCode)!;
      const bus = planJourney(g, from, to, { departAt: NOON })
        .flatMap((it) => it.legs)
        .find((l): l is BusLeg => l.kind === 'bus' && l.route.code === '122' && l.boardStop.code === from.code);
      expect(bus?.departAt).toBe(NOON + 7.5);
    });
  });

  describe('a route that runs early', () => {
    const early = (min: number) => ({ headwaySamples: 0, headwayIsLap: false, latenessSamples: 1000, earlyMin: min });

    it('rounds and caps the margin, and asks none of a route that keeps time', () => {
      expect(earlyBufferAt(early(6.6), NOON)).toBe(7);
      expect(earlyBufferAt(early(20), NOON)).toBe(MAX_EARLY_BUFFER_MIN);
      expect(earlyBufferAt(early(0), NOON)).toBe(0);
      expect(earlyBufferAt({ ...early(6), latenessSamples: 10 }, NOON)).toBe(0);
      expect(earlyBufferAt({ ...early(2), earlyByHour: { '12': 5 } }, NOON)).toBe(5);
    });

    // A rider who would reach the stop three minutes before a bus that is often
    // six early is not offered it: one in four of those buses has already gone.
    it('does not offer a bus the rider would reach too close to its time', () => {
      const due = directR1(fresh(), NOON)!.bus.departAt;

      expect(directR1(fresh(), due - 3)!.bus.departAt).toBe(due);
      const g = withHistory(fresh(), { [R1]: early(6) });
      expect(directR1(g, due - 3)!.bus.departAt).toBeGreaterThan(due);
    });

    it('says when to be at the stop, and leaves in time for it', () => {
      const due = directR1(fresh(), NOON)!.bus.departAt;
      const g = withHistory(fresh(), { [R1]: early(6) });
      const { it, bus } = directR1(g, due - 10)!;

      expect(bus.departAt).toBe(due);
      expect(bus.boardBy).toBe(due - 6);
      expect(it.departAt).toBe(due - 6);
    });

    it('asks nothing extra on a route that keeps time', () => {
      const { it, bus } = directR1(withHistory(fresh(), { [R1]: early(0) }), NOON)!;
      expect(bus.boardBy).toBeUndefined();
      expect(it.departAt).toBe(bus.departAt);
    });

    // Standing at the stop, the next bus is the next bus: the margin was about
    // getting there in time, and they are there.
    it('drops the margin once the rider is waiting at the stop', () => {
      const due = directR1(fresh(), NOON)!.bus.departAt;
      const g = withHistory(fresh(), { [R1]: early(6) });
      const planned = directR1(g, due - 10)!.it;
      const busIndex = planned.legs.findIndex((l) => l.kind === 'bus');

      const waiting = refreshItinerary(g, planned, { now: due - 3, fromLeg: busIndex })!;
      const bus = waiting.legs[busIndex] as BusLeg;
      expect(bus.departAt).toBe(due);
      expect(bus.boardBy).toBeUndefined();

      const notYetThere = refreshItinerary(g, planned, { now: due - 3 })!;
      expect((notYetThere.legs[busIndex] as BusLeg).departAt).toBeGreaterThan(due);
    });
  });

  describe('a route that runs late', () => {
    it('mentions typical lateness that is worth mentioning', () => {
      const due = directR1(fresh(), NOON)!.bus.departAt;
      const hour = String(Math.floor(due / 60));
      const late = (min: number) =>
        withHistory(fresh(), { [R1]: { headwaySamples: 0, latenessSamples: 1000, latenessByHour: { [hour]: min } } });

      expect(directR1(late(4.4), NOON)!.bus.typicalLateMin).toBe(4);
      expect(directR1(late(1.5), NOON)!.bus.typicalLateMin).toBeUndefined();
      // When to be at the stop stays the published time: turning up at the
      // median delay would miss half the buses.
      expect(directR1(late(4.4), NOON)!.bus.departAt).toBe(due);
    });

    // What the buses do outranks what was printed: a bus that typically leaves
    // six minutes behind gets there six minutes behind.
    it('gets there when the route typically does, not when it was printed to', () => {
      const plain = directR1(fresh(), NOON)!;
      const hour = String(Math.floor(plain.bus.departAt / 60));
      const late = withHistory(fresh(), {
        [R1]: { headwaySamples: 0, latenessSamples: 1000, latenessByHour: { [hour]: 6 } },
      });
      const { it, bus } = directR1(late, NOON)!;

      expect(bus.departAt).toBe(plain.bus.departAt);
      expect(bus.arriveAt).toBeCloseTo(plain.bus.arriveAt + 6);
      expect(it.arriveAt).toBeCloseTo(plain.it.arriveAt + 6);
      // Early-running or on-time hours stretch nothing.
      const early = withHistory(fresh(), {
        [R1]: { headwaySamples: 0, latenessSamples: 1000, latenessByHour: { [hour]: -2 } },
      });
      expect(directR1(early, NOON)!.bus.arriveAt).toBe(plain.bus.arriveAt);
    });

    it('stretches arrivals only on enough evidence, and only so far', () => {
      const m = { headwaySamples: 0, headwayIsLap: false, latenessSamples: 1000 };
      expect(expectedLateMinAt({ ...m, latenessByHour: { '12': 6 } }, NOON)).toBe(6);
      expect(expectedLateMinAt({ ...m, latenessByHour: { '12': 90 } }, NOON)).toBe(
        MAX_EXPECTED_LATE_MIN,
      );
      expect(expectedLateMinAt({ ...m, latenessSamples: 10, latenessByHour: { '12': 6 } }, NOON)).toBe(0);
    });

    it('only on enough evidence', () => {
      expect(typicalLateMinAt({ headwaySamples: 0, headwayIsLap: false, latenessSamples: 10, latenessByHour: { '12': 9 } }, NOON)).toBeUndefined();
    });
  });

  describe('a timetabled route the buses do not keep to', () => {
    // Weeks of watching outrank the printed timetable: a published R1 at an
    // hour nobody has seen an R1 running is not a bus to send a rider to.
    it('does not offer published trips at an hour the route was never seen running', () => {
      const plain = directR1(fresh(), NOON)!;
      const hour = Math.floor(plain.bus.departAt / 60);
      const g = withHistory(
        fresh(),
        {
          [R1]: {
            headwaySamples: 0,
            latenessSamples: 0,
            activeDays: 25,
            activeByHour: { [String(hour)]: 0, [String(hour + 1)]: 1, [String(hour + 2)]: 1 },
          },
        },
        { days: 27 },
      );
      const offered = directR1(g, NOON);
      expect(offered).not.toBeNull();
      expect(Math.floor(offered!.bus.departAt / 60)).toBeGreaterThan(hour);
    });
  });

  describe('day types', () => {
    it('reads Friday and Saturday as their own kinds of day', () => {
      expect(dayTypeOf('2026-11-13')).toBe('fri');
      expect(dayTypeOf('2026-11-14')).toBe('sat');
      expect(dayTypeOf('2026-11-15')).toBe('week');
    });

    // R14 waits 8 minutes on a Friday and 76 on a Saturday.
    it("plans on today's kind of day where enough of them were watched", () => {
      const g = fresh();
      g.serviceDate = '2026-11-13';
      withHistory(
        g,
        {
          '122': {
            headwaySamples: 500,
            latenessSamples: 0,
            waitByHour: { '8': 5, '9': 6 },
            activeDays: 20,
            activeByHour: { '8': 1, '9': 1 },
            dayTypes: { fri: { activeDays: 4, activeByHour: { '9': 1 }, waitByHour: { '8': 9 } } },
          },
        },
        { days: 20, dayTypeDays: { fri: 4, week: 16 } },
      );
      const measured = g.routes.get('122')!.measured!;
      expect(measured.dayType).toBe('fri');
      expect(measured.waitByHour).toEqual({ '8': 9, '9': 6 });
      // Seen at 09:00 on Fridays but never at 08:00.
      expect(runsAt(measured, 9 * 60)).toBe(true);
      expect(runsAt(measured, 8 * 60)).toBe(false);
    });

    it('keeps the pooled figures when too few such days were watched', () => {
      const g = fresh();
      g.serviceDate = '2026-11-13';
      withHistory(
        g,
        { '122': { headwaySamples: 500, latenessSamples: 0, waitByHour: { '8': 5 }, activeDays: 20, activeByHour: { '8': 1 } } },
        { days: 20, dayTypeDays: { fri: 2, week: 18 } },
      );
      const measured = g.routes.get('122')!.measured!;
      expect(measured.dayType).toBeUndefined();
      expect(measured.waitByHour).toEqual({ '8': 5 });
      expect(runsAt(measured, 8 * 60)).toBe(true);
    });

    it('treats a route never seen on this kind of day as not running on it', () => {
      const g = fresh();
      g.serviceDate = '2026-11-13';
      withHistory(
        g,
        { '122': { headwaySamples: 500, latenessSamples: 0, activeDays: 16, activeByHour: { '8': 1 }, dayTypes: {} } },
        { days: 20, dayTypeDays: { fri: 4, week: 16 } },
      );
      expect(runsAt(g.routes.get('122')!.measured, 8 * 60)).toBe(false);
    });
  });
});
