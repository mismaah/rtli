import { useMemo } from 'react';
import { RouteChip } from '@/components/RouteChip';
import { useTrackedBuses } from '@/hooks/useTrackedBuses';
import { usePositionEtas } from '@/hooks/usePositionEtas';
import { formatEta } from '@/lib/transit/parseEta';
import { routeStops } from '@/lib/transit/routeView';
import { Dv, routeSecondary, routeText, stopSecondary, stopText, useT } from '@/i18n';
import type { Route, TransitGraph } from '@/lib/transit/types';

interface Props {
  route: Route;
  graph: TransitGraph;
  onClose: () => void;
  onSelectStop: (stopCode: string) => void;
}

/**
 * One route on its own: where its buses are and when the next one reaches each
 * stop, for a rider who already knows which bus they want and only needs to see
 * it coming.
 *
 * The buses themselves are on the map — App mounts the route's shape and
 * markers while this screen is open. This is the list beside it.
 *
 * Arrivals are the app's own, worked out from where the buses actually are (see
 * `positionEta.ts`); RTL's ETA feed is not shown here, because what it says per
 * stop is a cumulative offset for one vehicle rather than the next bus.
 */
export function RouteDetail({ route, graph, onClose, onSelectStop }: Props) {
  const { t, lang } = useT();
  const { tracks, updatedAt } = useTrackedBuses(route.code);
  const stops = useMemo(() => routeStops(route, graph), [route, graph]);
  const codes = useMemo(() => [route.code], [route.code]);
  const etas = usePositionEtas(graph, codes).get(route.code);
  const dv = routeSecondary(route, lang);

  const timetable =
    route.trips.length > 0
      ? null
      : [
          route.headwayMin ? t('aboutEvery', { n: Math.round(route.headwayMin) }) : null,
          t('noTimetableEstimated'),
        ]
          .filter(Boolean)
          .join(' · ');

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={onClose}
          aria-label={t('back')}
          className="grid size-10 shrink-0 place-items-center rounded-full text-ink-500 active:bg-white/10"
        >
          <svg viewBox="0 0 24 24" className="size-5 fill-current rtl:-scale-x-100" aria-hidden>
            <path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20z" />
          </svg>
        </button>
        <div className="min-w-0 flex-1 pt-1.5">
          <div className="flex items-center gap-2">
            <RouteChip route={route} />
            <h2 className="truncate text-lg font-semibold text-ink-100">{routeText(route, lang)}</h2>
          </div>
          {dv && <Dv className="mt-0.5 block truncate text-sm text-ink-300">{dv}</Dv>}
          <p className="mt-1 text-xs text-ink-500">
            {[t('fare', { amount: route.fare }), route.isMiniBus ? t('minibus') : null]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {timetable && <p className="mt-0.5 text-xs text-amber-200/80">{timetable}</p>}
        </div>
      </div>

      <p className="flex items-center gap-2 text-sm">
        <span
          className={
            tracks.length > 0 ? 'size-2 rounded-full bg-live-500' : 'size-2 rounded-full bg-ink-500'
          }
        />
        {tracks.length > 0 ? (
          <span className="text-ink-100">
            {t(tracks.length === 1 ? 'busesLiveOne' : 'busesLiveMany', { n: tracks.length })}
          </span>
        ) : (
          <span className="text-ink-500">
            {updatedAt ? t('noBusesReporting') : t('checkingBuses')}
          </span>
        )}
      </p>

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-ink-500">
          {t('routeStops')}
        </h3>
        <ol className="overflow-hidden rounded-xl bg-ink-900">
          {stops.map((stop, i) => {
            const eta = etas?.get(stop.code);
            const secondary = stopSecondary(stop, lang);
            return (
              // A loop calls at its terminal twice, so the position is part of the key.
              <li key={`${stop.code}-${i}`}>
                <button
                  type="button"
                  onClick={() => onSelectStop(stop.code)}
                  className="flex min-h-12 w-full items-center gap-3 border-b border-white/5 px-3 py-2 text-start active:bg-white/5"
                  data-testid="route-stop"
                >
                  <span
                    className="size-2.5 shrink-0 rounded-full border-2"
                    style={{ borderColor: route.color }}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-ink-100">
                      {stopText(stop, lang)}
                    </span>
                    {secondary && (
                      <Dv className="block truncate text-xs text-ink-500">{secondary}</Dv>
                    )}
                  </span>
                  {eta ? (
                    <span className="shrink-0 text-sm font-semibold tabular-nums text-live-500">
                      {eta.minutes === 0 ? t('now') : formatEta(eta, t)}
                    </span>
                  ) : (
                    <span
                      className="shrink-0 text-sm text-ink-500"
                      title={t('noLiveEstimateLabel')}
                      aria-label={t('noLiveEstimateLabel')}
                    >
                      {t('noLiveEstimate')}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}
