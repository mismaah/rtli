import type { Route, RouteCode, Stop, TransitGraph } from './types';

/**
 * The pieces of "look at a route" that are worth testing apart from the screen.
 *
 * Browsing by route is the other way into the network: instead of saying where
 * they are going, a rider picks the bus they already know and watches it.
 */

/**
 * Every route, in the order a rider reads route numbers: R1, R2 … R10, not the
 * R1, R10, R11 a plain string sort gives.
 */
export function sortedRoutes(graph: TransitGraph): Route[] {
  return [...graph.routes.values()].sort((a, b) =>
    a.routeNumber.localeCompare(b.routeNumber, 'en', { numeric: true }),
  );
}

/**
 * A route's stops in calling order, the loop's outbound run and then its way
 * back, resolved to the stops themselves.
 *
 * Not split into "outbound" and "return": RTL marks neither. Return stops are
 * sometimes named `… OPP`, but their codes carry no suffix and several loops
 * (R2, R5, R7) have no stop that says where the bus turns, so a heading would be
 * a guess. Calling order is what the timetable and the buses follow.
 *
 * A code missing from the graph is dropped rather than shown blank.
 */
export function routeStops(route: Route, graph: TransitGraph): Stop[] {
  return route.stops.flatMap((rs) => {
    const stop = graph.stops.get(rs.stopCode);
    return stop ? [stop] : [];
  });
}

/**
 * Finds a route from the `line` the address bar carries.
 *
 * Written as the route number (`R2`), which is what riders call it and what a
 * shared link should read as; RTL's internal code (`132`) is accepted too.
 */
export function findRoute(graph: TransitGraph, line: string): Route | null {
  const wanted = line.trim().toUpperCase();
  if (!wanted) return null;
  for (const route of graph.routes.values()) {
    if (route.routeNumber.toUpperCase() === wanted) return route;
  }
  return graph.routes.get(line.trim()) ?? null;
}

/**
 * Which routes the home map shows, as the filter stores it: `null` is all of
 * them, which is also what a rider who has never touched the filter sees.
 */
export type RouteFilter = RouteCode[] | null;

/**
 * Most routes whose shapes the home map draws at once. Beyond this the lines
 * stack on top of one another through central Malé and say nothing; the buses
 * alone still show where everything is.
 */
export const HOME_SHAPE_LIMIT = 3;

/**
 * Tapping a route chip on the home map's filter.
 *
 * From "all", a tap narrows to that one route, which is nearly always what was
 * meant: a rider looking for one bus among fifteen routes' worth does not want
 * to untick fourteen. After that, chips toggle. Emptying the selection goes back
 * to all, because a map showing no buses at all helps nobody.
 */
export function toggleRouteFilter(
  current: RouteFilter,
  code: RouteCode,
  all: readonly RouteCode[],
): RouteFilter {
  if (current === null) return [code];
  const next = current.includes(code) ? current.filter((c) => c !== code) : [...current, code];
  if (next.length === 0) return null;
  // Every route ticked by hand is the same thing as "all".
  if (all.every((c) => next.includes(c))) return null;
  return next;
}

/** The filter applied to the routes that exist, dropping codes that no longer do. */
export function filteredRoutes(filter: RouteFilter, all: readonly RouteCode[]): RouteCode[] {
  if (filter === null) return [...all];
  const kept = all.filter((c) => filter.includes(c));
  // A stored filter naming only routes that have since gone is no filter at all.
  return kept.length > 0 ? kept : [...all];
}
