import { useEffect, useMemo, useReducer } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchStopEtas } from '@/api/rtl';
import { formatEta, parseEta } from '@/lib/transit/parseEta';
import { usePageVisible } from '@/hooks/usePageVisible';
import { usePositionEtas } from '@/hooks/usePositionEtas';
import { Dv, routeText, stopSecondary, stopText, useT } from '@/i18n';
import { RouteChip } from '@/components/RouteChip';
import { TrackIcon } from '@/components/map/BusMarkers';
import { readTracks, subscribeTracks } from '@/lib/transit/trackStore';
import { sameTarget, trackableRows, type LiveBusCodes, type TrackTarget } from '@/lib/transit/tracking';
import type { Stop, TransitGraph } from '@/lib/transit/types';

interface Props {
  stop: Stop;
  graph: TransitGraph;
  onClose: () => void;
  onRouteFrom: (stop: Stop) => void;
  onRouteTo: (stop: Stop) => void;
  /** Opens a route serving this stop on its own, with its buses live. */
  onOpenRoute: (routeCode: string) => void;
  /** Follows an arriving bus on the map. Without it the board offers no Track buttons. */
  onTrackBus?: (target: TrackTarget) => void;
  /** Stops following, for the button of the bus already being followed. */
  onUntrack?: () => void;
  /** The bus the map is following, so its row can say so. */
  tracked?: TrackTarget | null;
}

const POLL_MS = 20_000;

export function StopDetail({
  stop,
  graph,
  onClose,
  onRouteFrom,
  onRouteTo,
  onOpenRoute,
  onTrackBus,
  onUntrack,
  tracked = null,
}: Props) {
  const visible = usePageVisible();
  const { t, lang } = useT();
  const dvName = stopSecondary(stop, lang);

  const { data: arrivals, isLoading } = useQuery({
    queryKey: ['rtl', 'stop-etas', stop.code, stop.routes],
    queryFn: async ({ signal }) => {
      const perRoute = await Promise.all(
        stop.routes.map(async (routeCode) => {
          try {
            const res = await fetchStopEtas(routeCode, signal);
            const rows = [
              ...(res.inboundStopsETAList ?? []),
              ...(res.outboundStopsETAList ?? []),
            ].filter((r) => r.stopCode === stop.code);

            return rows
              .map((r) => ({ routeCode, eta: parseEta(r.eta, r.vehicleCode), destination: r.destination }))
              .filter((r): r is { routeCode: string; eta: NonNullable<ReturnType<typeof parseEta>>; destination: string } => r.eta !== null);
          } catch {
            return [];
          }
        }),
      );
      return perRoute.flat().sort((a, b) => a.eta.minutes - b.eta.minutes);
    },
    enabled: visible,
    refetchInterval: visible ? POLL_MS : false,
    // Overrides the app-wide default: timers are throttled or stopped while the
    // phone is asleep, so the arrivals on screen when it wakes are however old
    // the nap was until this refetches them.
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  /**
   * The same board, corrected by where the buses actually are.
   *
   * This is the screen the correction matters most on: a rider reading it is
   * standing at the stop. RTL's row for a route is the arrival of whichever bus
   * its engine is projecting round the loop, which is routinely not the one
   * about to pull in — so where the app can place a bus on the route itself, its
   * own estimate replaces every row RTL offered for that route rather than
   * sitting beside them. The destination is kept from RTL's row, which is the
   * one thing on it that was never in doubt.
   */
  const derived = usePositionEtas(graph, stop.routes);

  const shown = useMemo(() => {
    const rows = (arrivals ?? []).filter((a) => !derived.get(a.routeCode)?.has(stop.code));

    for (const [routeCode, byStop] of derived) {
      const eta = byStop.get(stop.code);
      if (!eta) continue;
      const reported = arrivals?.find((a) => a.routeCode === routeCode);
      rows.push({ routeCode, eta, destination: reported?.destination ?? '' });
    }

    return rows.sort((a, b) => a.eta.minutes - b.eta.minutes);
  }, [arrivals, derived, stop.code]);

  const live = useLiveBusCodes(stop.routes);
  const rows = useMemo(() => trackableRows(shown, live), [shown, live]);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-lg font-semibold text-ink-100">{stopText(stop, lang)}</h2>
          {dvName && <Dv className="block truncate text-sm text-ink-300">{dvName}</Dv>}
          <p className="mt-0.5 text-xs text-ink-500">{t('stopCode', { code: stop.code })}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          className="grid size-10 shrink-0 place-items-center rounded-full text-ink-500 active:bg-white/10"
        >
          <svg viewBox="0 0 24 24" className="size-5 fill-current" aria-hidden>
            <path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z" />
          </svg>
        </button>
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => onRouteFrom(stop)}
          className="min-h-11 flex-1 rounded-xl border border-white/10 bg-ink-800 text-sm font-medium text-ink-100 active:bg-ink-700"
        >
          {t('startHere')}
        </button>
        <button
          type="button"
          onClick={() => onRouteTo(stop)}
          className="min-h-11 flex-1 rounded-xl bg-brand-500 text-sm font-semibold text-white active:bg-brand-400"
        >
          {t('goHere')}
        </button>
      </div>

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-500">
          {t('nextBuses')}
        </h3>

        {isLoading && <p className="text-sm text-ink-500">{t('checkingArrivals')}</p>}

        {!isLoading && shown.length === 0 && (
          <p className="text-sm text-ink-500">{t('noArrivals')}</p>
        )}

        <div className="overflow-hidden rounded-xl bg-ink-900">
          {rows.map((a, i) => {
            const route = graph.routes.get(a.routeCode);
            if (!route) return null;
            return (
              <div
                key={`${a.routeCode}-${a.eta.vehicleCode}-${i}`}
                className="flex min-h-14 items-center gap-3 border-b border-white/5 px-3 py-2.5 last:border-0"
              >
                <RouteChip route={route} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-ink-100">
                    {routeText(route, lang)}
                  </span>
                  {a.destination && (
                    <span className="block truncate text-xs text-ink-500">
                      {t('towards', { name: a.destination })}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-sm font-semibold tabular-nums text-live-500">
                  {a.eta.minutes === 0 ? t('now') : formatEta(a.eta, t)}
                </span>
                {onTrackBus && a.track && (
                  <TrackButton
                    target={a.track}
                    active={sameTarget(a.track, tracked)}
                    label={t('trackBusOnMap', { route: route.routeNumber, bus: a.track.busCode })}
                    onTrack={onTrackBus}
                    onUntrack={onUntrack}
                  />
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-500">
          {t('routesServingStop')}
        </h3>
        <div className="flex flex-wrap gap-2">
          {stop.routes.map((code) => {
            const route = graph.routes.get(code);
            return route ? (
              <button
                key={code}
                type="button"
                onClick={() => onOpenRoute(code)}
                aria-label={t('viewRoute', { route: route.routeNumber })}
                className="grid min-h-11 min-w-11 place-items-center rounded-xl border border-white/10 bg-ink-800/70 px-2 active:bg-ink-700/70"
              >
                <RouteChip route={route} />
              </button>
            ) : null;
          })}
        </div>
      </section>
    </div>
  );
}

function TrackButton({
  target,
  active,
  label,
  onTrack,
  onUntrack,
}: {
  target: TrackTarget;
  active: boolean;
  label: string;
  onTrack: (target: TrackTarget) => void;
  onUntrack?: () => void;
}) {
  return (
    <button
      type="button"
      data-testid="stop-track"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={() => (active ? onUntrack?.() : onTrack(target))}
      className={`-me-1.5 grid size-11 shrink-0 place-items-center rounded-full ${
        active ? 'bg-brand-500 text-white active:bg-brand-400' : 'text-brand-400 active:bg-white/10'
      }`}
    >
      <TrackIcon className="size-5" />
    </button>
  );
}

/**
 * Which buses each route has on the map right now, read from the same track
 * history the markers draw from. `usePositionEtas` above is what keeps those
 * routes fed while this board is open, so nothing extra is fetched for it.
 */
function useLiveBusCodes(routeCodes: string[]): LiveBusCodes {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const key = [...routeCodes].sort().join(',');

  useEffect(() => {
    const codes = key ? key.split(',') : [];
    const stop = codes.map((code) => subscribeTracks(code, bump));
    return () => stop.forEach((off) => off());
  }, [key]);

  return useMemo(() => {
    const codes = key ? key.split(',') : [];
    return new Map(codes.map((code) => [code, new Set(readTracks(code).map((t) => t.busCode))]));
  }, [key, version]); // eslint-disable-line react-hooks/exhaustive-deps -- `version` is the store changing
}
