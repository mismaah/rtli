import { readableOn } from '@/components/RouteChip';
import { useT } from '@/i18n';
import type { RouteFilter as Filter } from '@/lib/transit/routeView';
import type { Route } from '@/lib/transit/types';

interface Props {
  routes: Route[];
  /** `null` is every route. */
  value: Filter;
  onToggle: (routeCode: string) => void;
  onAll: () => void;
}

/**
 * Which routes' buses the home map shows.
 *
 * Sits over the map rather than in the sheet, because it is a setting of the
 * map: the sheet's own row of routes opens a route's screen, and two rows of the
 * same chips doing different things in one place would be a guessing game.
 */
export function RouteFilter({ routes, value, onToggle, onAll }: Props) {
  const { t } = useT();

  return (
    <div
      role="group"
      aria-label={t('mapFilterLabel')}
      className="no-scrollbar pointer-events-auto -mx-4 mt-2 flex gap-1.5 overflow-x-auto px-4 pb-1"
      data-testid="route-filter"
    >
      <button
        type="button"
        aria-pressed={value === null}
        onClick={onAll}
        className={
          value === null
            ? 'min-h-8 shrink-0 rounded-full bg-ink-100 px-3 text-xs font-semibold text-ink-950 shadow'
            : 'min-h-8 shrink-0 rounded-full bg-ink-900/85 px-3 text-xs font-semibold text-ink-300 shadow backdrop-blur'
        }
      >
        {t('allRoutes')}
      </button>
      {routes.map((route) => {
        // Under "all" every chip is in, but drawn as unpressed so the one tap
        // that narrows to a route is the obvious thing to do.
        const on = value !== null && value.includes(route.code);
        return (
          <button
            key={route.code}
            type="button"
            aria-pressed={on}
            aria-label={t('showRouteOnMap', { route: route.routeNumber })}
            onClick={() => onToggle(route.code)}
            className="min-h-8 shrink-0 rounded-full px-3 text-xs font-bold shadow backdrop-blur"
            style={
              on
                ? { background: route.color, color: readableOn(route.color) }
                : {
                    background: 'rgb(11 17 32 / 0.85)',
                    color: route.color,
                    boxShadow: `inset 0 0 0 1.5px ${route.color}`,
                  }
            }
          >
            {route.routeNumber}
          </button>
        );
      })}
    </div>
  );
}
