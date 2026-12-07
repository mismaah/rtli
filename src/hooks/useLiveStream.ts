import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_BASE } from '@/config';
import { usePageVisible } from './usePageVisible';
import type { InferredTrack, TrackedBus } from '@/lib/transit/busTracks';
import type { LiveBus } from '@/api/rtl';

/**
 * Live bus positions pushed from the backend, instead of polled.
 *
 * Measured, the upstream GPS feed advances each bus on a ~11 s cycle, so polling
 * faster collects nothing. What a stream buys is *promptness*: a 10 s poll sits
 * at a random phase against that cycle and is ~5.5 s stale on average, which at
 * the measured 64 m per update is roughly 30 m of error. The server polls
 * tightly on everyone's behalf and forwards each new fix within a second or so.
 *
 * The stream also arrives with headings and trails already inferred, which
 * polling cannot do: the client has to watch a bus travel 12 m across two polls
 * before it can draw an arrow, and it discards that history on every route
 * change.
 *
 * Results are written into the same react-query cache key `useLiveBuses` uses,
 * so `useTrackedBuses`, `BusMarkers` and `useBoardedBus` need no changes and
 * keep de-duplicating. When there is no backend, or the stream will not open,
 * `useLiveBuses` goes on polling exactly as before.
 */

/** Matches the server's snapshot payload: a position plus its own inference. */
interface StreamTrack extends LiveBus, InferredTrack {
  lat: number;
  lng: number;
}

interface SnapshotEvent {
  routeCode: string;
  tracks: StreamTrack[];
}

/**
 * Server tracks carry lat/lng; the cache wants RTL's latitude/longitude.
 *
 * The heading and trail the server worked out come across too. They are what
 * makes the first frame of a route already look tracked — the server has been
 * watching these buses all along, so there is no reason for a client that has
 * just tuned in to spend two polls re-deriving what is already known.
 */
function toTrackedBus(track: StreamTrack): TrackedBus {
  return {
    busCode: track.busCode,
    plateNumber: track.plateNumber,
    latitude: track.lat,
    longitude: track.lng,
    inferred: {
      heading: track.heading,
      speedMps: track.speedMps,
      movedAt: track.movedAt,
      updatedAt: track.updatedAt,
      firstSeenAt: track.firstSeenAt,
      anchor: track.anchor,
      anchorAt: track.anchorAt,
      trail: track.trail ?? [],
    },
  };
}

/**
 * Which routes currently have a live stream feeding them, and how many.
 *
 * `useLiveBuses` reads this and stands its poll down for those routes, so the
 * two never both fetch the same positions. It is a module-level registry rather
 * than context because the reader and the writer sit in unrelated parts of the
 * tree.
 *
 * Counted rather than a plain set because a tab can hold two streams for a
 * moment — the home map's passive one and a screen's own — and the one closing
 * must not take a route away from the one opening.
 */
const streamCounts = new Map<string, number>();
const streamedRoutes = {
  has: (routeCode: string) => (streamCounts.get(routeCode) ?? 0) > 0,
  add: (routeCode: string) => streamCounts.set(routeCode, (streamCounts.get(routeCode) ?? 0) + 1),
  delete: (routeCode: string) => {
    const next = (streamCounts.get(routeCode) ?? 0) - 1;
    if (next > 0) streamCounts.set(routeCode, next);
    else streamCounts.delete(routeCode);
  },
};
const listeners = new Set<() => void>();

/**
 * A frozen copy of the above, rebuilt only when it changes.
 *
 * `useSyncExternalStore` compares snapshots by identity, so handing it the live
 * set — which is mutated in place — would report that nothing had happened.
 */
const EMPTY_ROUTES: ReadonlySet<string> = new Set();
let streamedSnapshot: ReadonlySet<string> = EMPTY_ROUTES;

function notify(): void {
  streamedSnapshot = streamCounts.size === 0 ? EMPTY_ROUTES : new Set(streamCounts.keys());
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every route a stream is currently delivering positions for. */
export function useStreamedRoutes(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => streamedSnapshot,
    () => EMPTY_ROUTES,
  );
}

/** True while a stream is delivering positions for this route. */
export function useIsStreamed(routeCode: string | null): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (routeCode !== null && streamedRoutes.has(routeCode)),
    () => false,
  );
}

export interface LiveStreamState {
  /** True while a stream is open and carrying this route. */
  streaming: boolean;
}

export interface LiveStreamOptions {
  /**
   * Ask for the positions the server is collecting anyway, without marking the
   * routes as watched. The home map's whole-fleet view uses this: watching all
   * fifteen routes would put every one on the server's tight poll and roughly
   * double what RTL was measured to sustain. Positions then arrive at the
   * ~10 s recording cadence, which is plenty for an overview, and no arrivals
   * are sent.
   */
  passive?: boolean;
}

/**
 * Opens one SSE stream for the given routes.
 *
 * The stream is closed whenever the tab is backgrounded, matching how polling
 * already pauses: there is no reason to hold a connection open for a screen
 * nobody is looking at.
 */
export function useLiveStream(
  routeCodes: string[],
  { passive = false }: LiveStreamOptions = {},
): LiveStreamState {
  const queryClient = useQueryClient();
  const visible = usePageVisible();
  const streaming = useRef(false);

  // Sorted and joined so the effect re-runs on a real change of routes rather
  // than on every render that rebuilds the array.
  const key = [...routeCodes].sort().join(',');

  useEffect(() => {
    if (!API_BASE || !visible || key.length === 0) return;

    const source = new EventSource(
      `${API_BASE}/v1/live/stream?routes=${encodeURIComponent(key)}${passive ? '&passive=1' : ''}`,
    );
    const routes = key.split(',');

    const writeBuses = (routeCode: string, update: (buses: TrackedBus[]) => TrackedBus[]) => {
      queryClient.setQueryData<TrackedBus[]>(['rtl', 'livecoordinates', routeCode], (previous) =>
        update(previous ?? []),
      );
    };

    // Whether this stream's routes are currently counted in the registry. The
    // count is shared with any other stream, so this one must add and release
    // exactly once each however many times it errors and reconnects.
    let registered = false;
    const register = () => {
      streaming.current = true;
      if (registered) return;
      registered = true;
      for (const routeCode of routes) streamedRoutes.add(routeCode);
      notify();
    };
    const release = () => {
      streaming.current = false;
      if (!registered) return;
      registered = false;
      for (const routeCode of routes) streamedRoutes.delete(routeCode);
      notify();
    };

    source.addEventListener('open', register);

    source.addEventListener('snapshot', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as SnapshotEvent;
        writeBuses(data.routeCode, () => data.tracks.map(toTrackedBus));
      } catch {
        // A malformed frame is not worth tearing the stream down for.
      }
    });

    source.addEventListener('bus', (event) => {
      try {
        const track = JSON.parse((event as MessageEvent<string>).data) as StreamTrack;
        const bus = toTrackedBus(track);
        // Which route this bus belongs to is not on the delta, so every
        // subscribed route is updated where it already knows the bus. Route
        // membership is stable, so this cannot move a bus between routes.
        //
        // Routes that do not know it are skipped before writing, not after:
        // a write stamps the query as updated even when nothing changed, and
        // on a fifteen-route stream that woke every route for every bus.
        for (const routeCode of routes) {
          const known = queryClient.getQueryData<TrackedBus[]>(['rtl', 'livecoordinates', routeCode]);
          if (!known?.some((b) => b.busCode === bus.busCode)) continue;
          writeBuses(routeCode, (buses) => {
            const index = buses.findIndex((b) => b.busCode === bus.busCode);
            if (index === -1) return buses;
            const next = buses.slice();
            next[index] = bus;
            return next;
          });
        }
      } catch {
        // Ignore.
      }
    });

    source.addEventListener('bus-gone', (event) => {
      try {
        const { busCode } = JSON.parse((event as MessageEvent<string>).data) as { busCode: string };
        for (const routeCode of routes) {
          writeBuses(routeCode, (buses) => buses.filter((b) => b.busCode !== busCode));
        }
      } catch {
        // Ignore.
      }
    });

    source.addEventListener('error', () => {
      // EventSource reconnects on its own. Releasing the routes here hands them
      // straight back to polling, so a dropped stream degrades to the old
      // behaviour within one poll rather than going quiet.
      release();
      // Nothing polls behind a passive stream, so what it last delivered would
      // sit on the map as if it were live. Cleared instead; the snapshot that
      // opens the reconnected stream puts the buses back.
      if (passive) for (const routeCode of routes) writeBuses(routeCode, () => []);
    });

    return () => {
      release();
      source.close();
    };
  }, [key, visible, queryClient, passive]);

  return { streaming: streaming.current };
}
