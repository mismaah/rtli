import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import maplibregl from 'maplibre-gl';
import { useTrackedBuses } from '@/hooks/useTrackedBuses';
import { formatSpeed, isStopped, type BusTrack } from '@/lib/transit/busTracks';
import { compassPoint } from '@/lib/geo';
import { formatAgo } from '@/lib/time';
import { readableOn } from '@/components/RouteChip';
import type { Route } from '@/lib/transit/types';
import { BusTrails } from './BusTrails';
import { useMap } from './MapContext';
import { routeText, useT } from '@/i18n';

interface MarkerEntry {
  marker: maplibregl.Marker;
  el: HTMLDivElement;
  dir: HTMLDivElement;
  body: HTMLButtonElement;
  /** Unwrapped rotation in degrees, so 350° -> 10° turns the short way. */
  angle: number;
  /** Where the marker is currently drawn, which lags the fix while gliding. */
  atLng: number;
  atLat: number;
  /** The fix it is gliding towards, and when the glide began. */
  toLng: number;
  toLat: number;
  fromLng: number;
  fromLat: number;
  startedAt: number;
}

/**
 * How long a marker takes to slide from its previous fix to its newest one.
 *
 * This is *catch-up* interpolation, not extrapolation: both endpoints are
 * positions the bus was actually reported at, and the animation only fills in
 * the travel between them. No position ahead of the data is ever invented, so a
 * bus is never drawn somewhere it has not been — which is the distinction that
 * keeps this honest. The popup's "updated Xs ago" continues to report the true
 * age of the fix, not the age of the animation.
 *
 * Kept well under the ~11 s upstream cadence so the marker settles long before
 * the next fix arrives, rather than permanently trailing reality.
 */
const GLIDE_MS = 900;

/** Ease-out: buses decelerate into a position rather than stopping dead. */
function ease(t: number): number {
  return 1 - (1 - t) * (1 - t);
}

const BUS_GLYPH = `<svg viewBox="0 0 24 24" width="13" height="13" fill="#fff" aria-hidden="true"><path d="M4 16c0 .9.4 1.7 1 2.2V20a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1h8v1a1 1 0 0 0 1 1h1a1 1 0 0 0 1-1v-1.8c.6-.5 1-1.3 1-2.2V6c0-3.5-3.6-4-8-4s-8 .5-8 4v10Zm3.5 1a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm9 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Zm1.5-6H6V6h12v5Z"/></svg>`;
// The viewBox is padded past the arrow so the outline drawn in CSS has room to
// sit outside it instead of being clipped; `.rtl-bus-dir svg` pulls that padding
// back in so the arrow stays exactly where it was.
const ARROW_GLYPH = `<svg viewBox="-1.6 -1.6 13.2 11.2" width="14.5" height="12.3" aria-hidden="true"><path d="M5 0 9.4 8 5 5.9.6 8Z" fill="currentColor"/></svg>`;

/**
 * Broadcasts which bus was just opened. Module-level because each route mounts
 * its own <BusMarkers>, and only one of them may hold the open popup.
 */
const selectionChannel = new EventTarget();
function announceSelection(busCode: string) {
  selectionChannel.dispatchEvent(new CustomEvent('select', { detail: busCode }));
}

/**
 * Live bus positions for a route, polled while the screen is in the foreground.
 *
 * Markers are kept and moved rather than recreated each poll, so buses glide to
 * their new position instead of flickering, and so an arrow can be swung to the
 * heading inferred in `busTracks` rather than snapping about.
 *
 * `poll: false` draws only what a live stream delivers, for the home map's
 * whole-fleet view; see `useTrackedBuses`.
 */
interface Props {
  route: Route;
  poll?: boolean;
  /** The bus on this route the map is following, if any. */
  trackedBus?: string | null;
  /** Offers following from the bus popup. Without it the popup has no Track button. */
  onTrack?: (busCode: string) => void;
  /** Called when following ends here: the rider moved the map, closed the popup, or the bus left. */
  onUntrack?: () => void;
}

export function BusMarkers({ route, poll = true, trackedBus = null, onTrack, onUntrack }: Props) {
  const map = useMap();
  const { tracks, updatedAt } = useTrackedBuses(route.code, poll);
  const markers = useRef(new Map<string, MarkerEntry>());
  const [selected, setSelected] = useState<string | null>(null);
  const [host] = useState(() => document.createElement('div'));
  const popup = useRef<maplibregl.Popup | null>(null);
  // Mirrors `selected` for the cross-route listener below, which runs before a
  // state update has been flushed.
  const selectedRef = useRef<string | null>(null);
  // Read from the animation loop and from map event handlers, which must not be
  // torn down and rebuilt every time the parent re-renders.
  const trackedRef = useRef<string | null>(trackedBus);
  trackedRef.current = trackedBus;
  const onUntrackRef = useRef(onUntrack);
  onUntrackRef.current = onUntrack;

  const untrack = useCallback(() => {
    if (!trackedRef.current) return;
    // Cleared here as well as by the parent, so the very next frame stops
    // steering the camera instead of fighting the gesture that ended it.
    trackedRef.current = null;
    onUntrackRef.current?.();
  }, []);

  const select = useCallback(
    (busCode: string | null) => {
      selectedRef.current = busCode;
      setSelected(busCode);
      if (busCode) announceSelection(busCode);
      // The followed bus is the one with its popup open. Closing that popup, or
      // opening another bus's, is a rider who has finished watching it.
      if (busCode !== trackedRef.current) untrack();
    },
    [untrack],
  );

  // A trip can put two or three routes on the map, each with its own markers.
  // Opening a bus on one route closes whatever another had open, so the map
  // never carries two popups at once.
  useEffect(() => {
    const onOther = (e: Event) => {
      const busCode = (e as CustomEvent<string>).detail;
      if (busCode !== selectedRef.current) select(null);
    };
    selectionChannel.addEventListener('select', onOther);
    return () => selectionChannel.removeEventListener('select', onOther);
  }, [select]);

  /** The zoom a newly followed bus is being brought down to, until it gets there. */
  const zoomTo = useRef<number | null>(null);

  // Following a bus opens its popup, so what it says stays in view as it moves.
  // Waits for the bus to appear, which on a freshly mounted route is a poll away.
  const trackedPresent = trackedBus !== null && tracks.some((t) => t.busCode === trackedBus);
  useEffect(() => {
    if (!trackedPresent || !trackedBus) return;
    if (selectedRef.current !== trackedBus) select(trackedBus);
    // Following a bus across the whole island tells nobody anything, so a map
    // still at overview zoom is brought down to street level as it starts. A
    // rider already closer than that keeps their zoom. Done by the follow
    // itself, frame by frame, so it waits out the sheet resizing rather than
    // cutting that animation off halfway.
    zoomTo.current = map.getZoom() < TRACK_ZOOM ? TRACK_ZOOM : null;
  }, [map, trackedBus, trackedPresent, select]);

  // A deliberate pan or zoom hands the camera back, exactly as it does when the
  // journey view is following the rider. Only gestures carry `originalEvent`;
  // the camera moves made below to follow the bus arrive without one.
  const following = trackedBus !== null;
  useEffect(() => {
    if (!following) return;
    const onGesture = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) untrack();
    };
    map.on('dragstart', onGesture);
    map.on('zoomstart', onGesture);
    return () => {
      map.off('dragstart', onGesture);
      map.off('zoomstart', onGesture);
    };
  }, [map, following, untrack]);

  const selectedTrack = useMemo(
    () => tracks.find((t) => t.busCode === selected) ?? null,
    [tracks, selected],
  );

  useEffect(() => {
    const current = markers.current;
    const now = Date.now();
    const seen = new Set<string>();

    for (const track of tracks) {
      seen.add(track.busCode);
      let entry = current.get(track.busCode);

      if (!entry) {
        entry = createMarker(route.color, () => select(track.busCode));
        entry.marker.setLngLat([track.lng, track.lat]).addTo(map);
        entry.atLng = entry.fromLng = entry.toLng = track.lng;
        entry.atLat = entry.fromLat = entry.toLat = track.lat;
        entry.startedAt = now - GLIDE_MS; // A new bus appears in place.
        current.set(track.busCode, entry);
      } else if (track.lng !== entry.toLng || track.lat !== entry.toLat) {
        // A new fix: glide from wherever the marker is now, so an update that
        // lands mid-glide redirects smoothly instead of snapping back.
        entry.fromLng = entry.atLng;
        entry.fromLat = entry.atLat;
        entry.toLng = track.lng;
        entry.toLat = track.lat;
        entry.startedAt = now;
      }

      entry.el.dataset.selected = String(track.busCode === selected);
      entry.el.dataset.motion = isStopped(track, now) ? 'stopped' : 'moving';
      entry.body.setAttribute('aria-label', describe(track, route, now));
      entry.body.title = describe(track, route, now);

      if (track.heading === null) {
        entry.el.dataset.heading = 'unknown';
      } else {
        entry.el.dataset.heading = 'known';
        // Rotate by the shortest arc so the arrow never spins the long way round.
        entry.angle += ((track.heading - entry.angle + 540) % 360) - 180;
        entry.dir.style.transform = `rotate(${entry.angle}deg)`;
      }
    }

    // A bus that stopped reporting has gone out of service.
    for (const [code, entry] of current) {
      if (!seen.has(code)) {
        entry.marker.remove();
        current.delete(code);
        if (code === selected) select(null);
      }
    }
  }, [map, tracks, route, selected, select]);

  /**
   * Slides each marker from its previous fix to its newest one.
   *
   * Runs for the life of the layer rather than per update, so a fix arriving
   * mid-glide simply redirects the one in flight. Only markers still in motion
   * are touched, so a map of parked buses costs nothing per frame.
   *
   * The open popup and a followed bus's camera ride the same drawn position as
   * the marker, not the raw fix, so neither jumps ahead of the bus it belongs to.
   */
  useEffect(() => {
    let frame = 0;
    let last = Date.now();

    const step = () => {
      const now = Date.now();
      const dt = now - last;
      last = now;
      for (const [code, entry] of markers.current) {
        const progress = Math.min(1, (now - entry.startedAt) / GLIDE_MS);
        if (progress >= 1) {
          // Settled: make sure it is exactly on the reported fix, not near it.
          if (entry.atLng !== entry.toLng || entry.atLat !== entry.toLat) {
            entry.atLng = entry.toLng;
            entry.atLat = entry.toLat;
            entry.marker.setLngLat([entry.atLng, entry.atLat]);
            if (code === selectedRef.current) popup.current?.setLngLat([entry.atLng, entry.atLat]);
          }
        } else {
          const t = ease(progress);
          entry.atLng = entry.fromLng + (entry.toLng - entry.fromLng) * t;
          entry.atLat = entry.fromLat + (entry.toLat - entry.fromLat) * t;
          entry.marker.setLngLat([entry.atLng, entry.atLat]);
          if (code === selectedRef.current) popup.current?.setLngLat([entry.atLng, entry.atLat]);
        }
        if (code === trackedRef.current) {
          zoomTo.current = followBus(map, entry.atLng, entry.atLat, dt, zoomTo.current);
        }
      }
      frame = requestAnimationFrame(step);
    };

    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [map]);

  const latest = useRef<BusTrack[]>(tracks);
  latest.current = tracks;

  // The popup is created once per selection and then only repositioned, so it
  // does not blink out of existence on every ten-second poll. Its opening
  // position is read through a ref for that reason — depending on `tracks` here
  // would rebuild it on each one.
  useEffect(() => {
    const opened = latest.current.find((t) => t.busCode === selected);
    if (!opened) return;

    const instance = new maplibregl.Popup({
      offset: 20,
      closeOnClick: false,
      maxWidth: '270px',
      focusAfterOpen: false,
    })
      .setLngLat([opened.lng, opened.lat])
      .setDOMContent(host)
      .addTo(map);
    // A followed bus is brought into frame by the follow itself, which an ease
    // started here would only interrupt.
    if (trackedRef.current !== opened.busCode) frameForPopup(map, [opened.lng, opened.lat]);
    const handleClose = () => select(null);
    instance.on('close', handleClose);
    popup.current = instance;

    return () => {
      // Detached first: `remove()` fires 'close' itself, which would otherwise
      // clear a selection that has just moved to a different bus.
      instance.off('close', handleClose);
      popup.current = null;
      instance.remove();
    };
  }, [map, host, selected, select]);

  useEffect(() => {
    const current = markers.current;
    return () => {
      for (const entry of current.values()) entry.marker.remove();
      current.clear();
    };
  }, []);

  return (
    <>
      <BusTrails routeCode={route.code} color={route.color} tracks={tracks} />
      {selectedTrack &&
        createPortal(
          <BusInfo
            track={selectedTrack}
            route={route}
            updatedAt={updatedAt}
            tracking={selectedTrack.busCode === trackedBus}
            onTrack={onTrack ? () => onTrack(selectedTrack.busCode) : undefined}
            onUntrack={untrack}
          />,
          host,
        )}
    </>
  );
}

function createMarker(color: string, onClick: () => void): MarkerEntry {
  const el = document.createElement('div');
  el.className = 'rtl-bus';
  el.style.setProperty('--rtl-bus-color', color);
  el.dataset.heading = 'unknown';

  const dir = document.createElement('div');
  dir.className = 'rtl-bus-dir';
  dir.innerHTML = ARROW_GLYPH;

  // A button rather than a div: the dot is the only interactive part of the
  // marker, and this is what makes it reachable by keyboard and announced.
  const body = document.createElement('button');
  body.type = 'button';
  body.className = 'rtl-bus-body';
  body.innerHTML = BUS_GLYPH;

  el.append(dir, body);
  body.addEventListener('click', (e) => {
    // Otherwise the map's own click handlers treat this as a tap on the basemap.
    e.stopPropagation();
    onClick();
  });

  return {
    marker: new maplibregl.Marker({ element: el }),
    el,
    dir,
    body,
    angle: 0,
    atLng: 0,
    atLat: 0,
    toLng: 0,
    toLat: 0,
    fromLng: 0,
    fromLat: 0,
    startedAt: 0,
  };
}

/** The marker's accessible name — the popup's content, said in one line. */
function describe(track: BusTrack, route: Route, now: number): string {
  const bus = `${route.routeNumber} bus ${track.plateNumber || track.busCode}`;
  if (track.heading === null) return `${bus}, direction not known yet`;
  if (isStopped(track, now)) return `${bus}, stopped, last headed ${compassPoint(track.heading)}`;
  return `${bus}, heading ${compassPoint(track.heading)}`;
}

/**
 * Brings the tapped bus to the top of the strip the sheet leaves visible, so its
 * popup opens downwards into open map instead of underneath the sheet — which is
 * where MapLibre would otherwise put it, knowing only the container's own size.
 */
function frameForPopup(map: maplibregl.Map, center: [number, number]) {
  const { top, bottom } = map.getPadding();
  const visibleCenter = (top + (map.getContainer().clientHeight - bottom)) / 2;
  map.easeTo({ center, offset: [0, popupAnchor(map).y - visibleCenter], duration: 400 });
}

/** Street level: close enough to see which road a followed bus is on. */
const TRACK_ZOOM = 15;

/**
 * Where on screen a bus sits so its popup opens into open map: centred across
 * the visible strip, near its top. Shared by the one-off framing above and the
 * continuous follow below so a followed bus does not shift when it starts.
 */
function popupAnchor(map: maplibregl.Map): { x: number; y: number } {
  const { top, left, right } = map.getPadding();
  return { x: (left + (map.getContainer().clientWidth - right)) / 2, y: top + 56 };
}

/**
 * How quickly the camera closes on a followed bus, as a time constant. Short
 * enough that a gliding bus stays put on screen, long enough that starting to
 * follow, or the sheet changing size, slides the map rather than cutting it.
 */
const FOLLOW_TAU_MS = 90;

/**
 * Moves the camera one frame closer to holding the bus at `popupAnchor`.
 *
 * Steps aside while MapLibre is running its own animation — the sheet's padding
 * change, a popup's framing — because a camera jump would cancel it halfway.
 * The gap that leaves is closed on the frames after, which is what makes the
 * catch-up a slide rather than a cut.
 *
 * `zoomTo`, when given, is closed on in the same way, and what is left of it is
 * returned: null once the zoom has arrived.
 */
function followBus(
  map: maplibregl.Map,
  lng: number,
  lat: number,
  dtMs: number,
  zoomTo: number | null,
): number | null {
  if (map.isEasing() || map.isMoving()) return zoomTo;
  // Frame-rate independent: a throttled tab covers the same ground per second.
  const k = 1 - Math.exp(-Math.max(0, dtMs) / FOLLOW_TAU_MS);

  let remaining = zoomTo;
  if (zoomTo !== null) {
    const dz = zoomTo - map.getZoom();
    if (Math.abs(dz) < 0.01) {
      map.jumpTo({ zoom: zoomTo });
      remaining = null;
    } else {
      // Slower than the pan, so the bus is found before the streets come up.
      map.jumpTo({ zoom: map.getZoom() + dz * (k / 2) });
    }
  }

  const at = map.project([lng, lat]);
  const want = popupAnchor(map);
  const dx = at.x - want.x;
  const dy = at.y - want.y;
  if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return remaining;
  const centre = map.project(map.getCenter());
  map.jumpTo({ center: map.unproject([centre.x + dx * k, centre.y + dy * k]) });
  return remaining;
}

/**
 * What is actually known about one bus. RTL publishes no timestamp with a
 * position, so "updated" is when the feed answered, and everything about
 * movement is inferred — labelled as such rather than dressed up as telemetry.
 */
function BusInfo({
  track,
  route,
  updatedAt,
  tracking,
  onTrack,
  onUntrack,
}: {
  track: BusTrack;
  route: Route;
  updatedAt: number;
  tracking: boolean;
  onTrack?: () => void;
  onUntrack: () => void;
}) {
  const now = useTicker();
  const { t, lang } = useT();
  const stopped = isStopped(track, now);

  return (
    <div className="w-[228px] p-3.5 text-ink-100">
      <div className="flex items-center gap-2 pe-5">
        <span
          className="inline-flex items-center rounded-lg px-2 py-1 text-xs font-bold leading-none"
          style={{ background: route.color, color: readableOn(route.color) }}
        >
          {route.routeNumber}
        </span>
        <span className="min-w-0 truncate text-xs text-ink-300">{routeText(route, lang)}</span>
      </div>

      <p className="mt-2 text-sm font-semibold">
        {track.plateNumber || t('unmarkedBus')}
        <span className="ms-1.5 text-[11px] font-normal text-ink-500">{track.busCode}</span>
      </p>

      <p className="mt-2.5 flex items-center gap-1.5 border-t border-white/10 pt-2.5 text-xs">
        {track.heading === null ? (
          <span className="text-ink-500">{t('directionUnknown')}</span>
        ) : (
          <>
            <svg
              viewBox="0 0 10 8"
              className="size-2.5 shrink-0"
              style={{ transform: `rotate(${track.heading}deg)` }}
              aria-hidden
            >
              <path d="M5 0 9.4 8 5 5.9.6 8Z" fill="currentColor" />
            </svg>
            {stopped ? (
              <span>
                <span className="text-amber-200">{t('stopped')}</span>{' '}
                {t('lastHeaded', { direction: compassPoint(track.heading, t) })}
              </span>
            ) : (
              <span>
                {track.speedMps === null
                  ? t('headingTowards', { direction: compassPoint(track.heading, t) })
                  : t('headingTowardsAtSpeed', {
                      direction: compassPoint(track.heading, t),
                      speed: formatSpeed(track.speedMps, t),
                    })}
              </span>
            )}
          </>
        )}
      </p>

      <p className="mt-1 text-[11px] text-ink-500">
        {t('updatedAndMoved', {
          updated: formatAgo(now - (updatedAt || now), t),
          moved: formatAgo(now - track.movedAt, t),
        })}
      </p>

      <p className="mt-2 text-[10px] leading-snug text-ink-500">
        {track.heading === null ? t('positionOnlyNote') : t('inferredMotionNote')}
      </p>

      {(onTrack || tracking) && (
        <button
          type="button"
          data-testid="bus-track"
          aria-pressed={tracking}
          onClick={tracking ? onUntrack : onTrack}
          className={`mt-3 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-xl text-sm font-semibold ${
            tracking
              ? 'border border-white/15 bg-ink-800 text-ink-100 active:bg-ink-700'
              : 'bg-brand-500 text-white active:bg-brand-400'
          }`}
        >
          <TrackIcon />
          {tracking ? t('stopTracking') : t('trackBus')}
        </button>
      )}
    </div>
  );
}

/** Keeps the "12s ago" lines honest while the popup sits open. */
function useTicker(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** A crosshair: "keep this in the middle". Shared with the stop board and the map pill. */
export function TrackIcon({ className = 'size-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`${className} shrink-0 fill-current`} aria-hidden>
      <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm8.9 3A9 9 0 0 0 13 3.1V1h-2v2.1A9 9 0 0 0 3.1 11H1v2h2.1a9 9 0 0 0 7.9 7.9V23h2v-2.1a9 9 0 0 0 7.9-7.9H23v-2h-2.1ZM12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z" />
    </svg>
  );
}
