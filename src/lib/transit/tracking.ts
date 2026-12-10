/**
 * Following one bus around the map.
 *
 * A bus is named by its route as well as its code because each route draws its
 * own markers, and only the layer for the right route can find the marker to
 * follow.
 */
export interface TrackTarget {
  routeCode: string;
  busCode: string;
}

/** Bus codes currently reporting a position, per route. */
export type LiveBusCodes = ReadonlyMap<string, ReadonlySet<string>>;

interface ArrivalRow {
  routeCode: string;
  eta: { vehicleCode: string };
}

/**
 * Which arrivals on a stop's board name a bus that can be followed.
 *
 * Only a bus the live feed is placing on the map right now qualifies. RTL's own
 * ETA rows sometimes name a bus still waiting at the terminal ("Send in 5
 * minutes"), or whichever bus its engine happens to be projecting round the loop
 * at the moment, and a Track button that opened onto nothing would be worse
 * than none. Rows the app worked out from positions always name a placed bus,
 * so in practice those are the ones that get the button.
 */
export function trackableRows<R extends ArrivalRow>(
  rows: readonly R[],
  live: LiveBusCodes,
): (R & { track: TrackTarget | null })[] {
  return rows.map((row) => {
    const busCode = row.eta.vehicleCode;
    const trackable = busCode !== '' && live.get(row.routeCode)?.has(busCode) === true;
    return { ...row, track: trackable ? { routeCode: row.routeCode, busCode } : null };
  });
}

/** Whether two targets are the same bus. */
export function sameTarget(a: TrackTarget | null, b: TrackTarget | null): boolean {
  return a !== null && b !== null && a.routeCode === b.routeCode && a.busCode === b.busCode;
}
