import { describe, it, expect } from 'vitest';
import { sameTarget, trackableRows } from '@/lib/transit/tracking';

const row = (routeCode: string, vehicleCode: string) => ({
  routeCode,
  eta: { minutes: 5, vehicleCode, kind: 'due' as const },
  destination: 'Somewhere',
});

describe('following a bus from a stop board', () => {
  const live = new Map([
    ['133', new Set(['C1223', 'C1197'])],
    ['134', new Set(['C1300'])],
  ]);

  it('offers a bus the live feed is placing on the map', () => {
    const [r] = trackableRows([row('133', 'C1223')], live);
    expect(r.track).toEqual({ routeCode: '133', busCode: 'C1223' });
    expect(r.destination).toBe('Somewhere');
  });

  it('offers nothing for a bus RTL names but nothing is placing', () => {
    // A bus still at the terminal ("Send in 5 minutes"), or one the ETA engine
    // is projecting round the loop that has since left the feed.
    expect(trackableRows([row('133', 'C9999')], live)[0].track).toBeNull();
  });

  it('matches a bus on its own route only', () => {
    expect(trackableRows([row('134', 'C1223')], live)[0].track).toBeNull();
  });

  it('offers nothing for a row with no bus named, or a route with no feed', () => {
    expect(trackableRows([row('133', '')], live)[0].track).toBeNull();
    expect(trackableRows([row('140', 'C1223')], live)[0].track).toBeNull();
  });

  it('keeps the board in its order', () => {
    const rows = trackableRows([row('134', 'C1300'), row('133', 'X'), row('133', 'C1197')], live);
    expect(rows.map((r) => r.track?.busCode ?? null)).toEqual(['C1300', null, 'C1197']);
  });

  it('tells the same bus apart from another', () => {
    const a = { routeCode: '133', busCode: 'C1223' };
    expect(sameTarget(a, { ...a })).toBe(true);
    expect(sameTarget(a, { routeCode: '134', busCode: 'C1223' })).toBe(false);
    expect(sameTarget(a, null)).toBe(false);
    expect(sameTarget(null, null)).toBe(false);
  });
});
