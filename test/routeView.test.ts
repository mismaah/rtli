import { describe, it, expect } from 'vitest';
import fixture from './fixtures/routedetails.json';
import { buildGraph } from '@/lib/transit/buildGraph';
import {
  filteredRoutes,
  findRoute,
  routeStops,
  sortedRoutes,
  toggleRouteFilter,
} from '@/lib/transit/routeView';
import type { RouteDetailsResponse } from '@/api/rtl';

const graph = buildGraph(fixture as unknown as RouteDetailsResponse);
const ALL = sortedRoutes(graph).map((r) => r.code);

describe('browsing by route', () => {
  it('lists routes in the order riders read their numbers', () => {
    const numbers = sortedRoutes(graph).map((r) => r.routeNumber);
    expect(numbers.slice(0, 3)).toEqual(['R1', 'R2', 'R3']);
    expect(numbers.indexOf('R9')).toBeLessThan(numbers.indexOf('R10'));
    expect(numbers).toHaveLength(graph.routes.size);
  });

  it("lists a route's stops in calling order, terminal visited twice included", () => {
    const r1 = findRoute(graph, 'R1')!;
    const stops = routeStops(r1, graph);
    expect(stops.map((s) => s.code)).toEqual(r1.stops.map((s) => s.stopCode));
    expect(stops[0].code).toBe('103');
    expect(stops.at(-1)!.code).toBe('11103');
  });

  it('drops a stop the graph does not know rather than showing it blank', () => {
    const r1 = findRoute(graph, 'R1')!;
    const broken = { ...r1, stops: [{ stopCode: 'nowhere', order: 0 }, ...r1.stops] };
    expect(routeStops(broken, graph)).toHaveLength(r1.stops.length);
  });

  it('finds a route from a link by its number, whatever the case, or by its code', () => {
    expect(findRoute(graph, 'R2')?.code).toBe('132');
    expect(findRoute(graph, 'r2')?.code).toBe('132');
    expect(findRoute(graph, '132')?.routeNumber).toBe('R2');
    expect(findRoute(graph, 'R99')).toBeNull();
    expect(findRoute(graph, '')).toBeNull();
  });
});

describe('the home map route filter', () => {
  it('narrows to the tapped route from "all", rather than unticking it', () => {
    expect(toggleRouteFilter(null, '132', ALL)).toEqual(['132']);
  });

  it('toggles routes in and out once narrowed', () => {
    expect(toggleRouteFilter(['132'], '133', ALL)).toEqual(['132', '133']);
    expect(toggleRouteFilter(['132', '133'], '132', ALL)).toEqual(['133']);
  });

  it('goes back to all when the last route is unticked or every one is ticked', () => {
    expect(toggleRouteFilter(['132'], '132', ALL)).toBeNull();
    const allButOne = ALL.slice(1);
    expect(toggleRouteFilter(allButOne, ALL[0], ALL)).toBeNull();
  });

  it('applies a stored filter to the routes that exist', () => {
    expect(filteredRoutes(null, ALL)).toEqual(ALL);
    // In route-number order, whatever order they were ticked in.
    expect(filteredRoutes(['132', '133'], ALL)).toEqual(['133', '132']);
    expect(filteredRoutes(['gone', '132'], ALL)).toEqual(['132']);
    // Only routes that have since disappeared: no filter at all.
    expect(filteredRoutes(['gone'], ALL)).toEqual(ALL);
  });
});
