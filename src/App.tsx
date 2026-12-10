import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BottomSheet, type SheetSnap } from '@/components/BottomSheet';
import { SearchSheet } from '@/components/SearchSheet';
import { LanguagePicker } from '@/components/LanguagePicker';
import { LazyMap } from '@/components/map/LazyMap';
import { useMap } from '@/components/map/MapContext';
import { MapPadding } from '@/components/map/MapPadding';
import { StopMarkers } from '@/components/map/StopMarkers';
import { RouteShapeLayer } from '@/components/map/RouteShapeLayer';
import { BusMarkers, TrackIcon } from '@/components/map/BusMarkers';
import { WalkRouteLayer } from '@/components/map/WalkRouteLayer';
import { UserMarker } from '@/components/map/UserMarker';
import { EndpointMarkers } from '@/components/map/EndpointMarkers';
import { FollowUser } from '@/components/map/FollowUser';
import { Home } from '@/screens/Home';
import { Results } from '@/screens/Results';
import { TripDetail, StartJourneyBar } from '@/screens/TripDetail';
import { StopDetail } from '@/screens/StopDetail';
import { JourneyNav, JourneyActionBar } from '@/screens/JourneyNav';
import { Saved } from '@/screens/Saved';
import { RouteDetail } from '@/screens/RouteDetail';
import { RouteFilter } from '@/components/RouteFilter';
import { useDayGraph, useTransitGraph } from '@/hooks/useTransitGraph';
import { useLiveStream } from '@/hooks/useLiveStream';
import { useGeolocation } from '@/hooks/useGeolocation';
import { usePlan } from '@/hooks/usePlan';
import { routeCodesOf } from '@/lib/transit/liveOverlay';
import { useOnline } from '@/hooks/useOnline';
import { useWideLayout } from '@/hooks/useWideLayout';
import { useWalkPaths } from '@/hooks/useWalkPaths';
import { useJourney } from '@/hooks/useJourney';
import { useNowMinutes } from '@/hooks/useNowMinutes';
import { useWakeLock } from '@/hooks/useWakeLock';
import { useSavedPlaces } from '@/store/savedPlaces';
import { useRecentTrips } from '@/store/recentTrips';
import { usePrefs } from '@/store/prefs';
import { hasBackend } from '@/config';
import {
  filteredRoutes,
  findRoute,
  HOME_SHAPE_LIMIT,
  routeStops,
  sortedRoutes,
  toggleRouteFilter,
} from '@/lib/transit/routeView';
import { boundsOf } from '@/lib/geo';
import { findSharedJourney, itinerarySignature, refreshItinerary } from '@/lib/transit/plan';
import { applyWalkPaths, walkLineOf } from '@/lib/transit/walkPaths';
import { riddenStopCodes } from '@/lib/transit/routeShape';
import {
  encodePlace,
  isUnresolvable,
  parsePlaceRef,
  resolvePlaceRef,
  type PlaceRef,
} from '@/lib/transit/places';
import { readUrlState, writeUrlState } from '@/lib/urlState';
import type { JourneyStep } from '@/lib/transit/journey';
import type { TrackTarget } from '@/lib/transit/tracking';
import { useT } from '@/i18n';
import { DayTimetableError, RtlApiError } from '@/api/rtl';
import type { Itinerary, Place, Route, Stop, TripTiming, WalkLeg } from '@/lib/transit/types';
import type { LatLng } from '@/lib/geo';
import { otherDayOf, timingFromUrl, timingToUrl, today } from '@/lib/tripTiming';

type View = 'home' | 'results' | 'detail' | 'stop' | 'saved' | 'route';
type Searching = 'origin' | 'destination' | 'save' | null;

export default function App() {
  const { data, isLoading, isError, error, refetch } = useTransitGraph();
  const graph = data?.graph;
  const geo = useGeolocation(true);
  const online = useOnline();
  const wide = useWideLayout();
  const { t, lang } = useT();

  // Full Dhivehi turns the document around.
  //
  // Setting the direction per run was not enough: a sentence that opens with a
  // stop RTL never translated ("MACL Flat Stop އަށް ހިނގާފައި ދާން") takes its
  // base direction from that first Latin word and lays the Dhivehi out backwards
  // after it. Only a right-to-left paragraph orders the two scripts the way a
  // Dhivehi reader reads them, and once the paragraphs turn, the chrome around
  // them has to turn with them — which the logical properties throughout the
  // components do on their own.
  useEffect(() => {
    document.documentElement.lang = lang === 'dv' ? 'dv' : 'en';
    document.documentElement.dir = lang === 'dv' ? 'rtl' : 'ltr';
    document.documentElement.dataset.uiLang = lang;
  }, [lang]);

  const [origin, setOrigin] = useState<Place | null>(null);
  const [destination, setDestination] = useState<Place | null>(null);
  const [view, setView] = useState<View>('home');
  const [searching, setSearching] = useState<Searching>(null);
  const [selected, setSelected] = useState<Itinerary | null>(null);
  const [selectedStop, setSelectedStop] = useState<Stop | null>(null);
  /** The route being looked at on its own, and the screen to go back to from it. */
  const [selectedRoute, setSelectedRoute] = useState<Route | null>(null);
  const [routeBack, setRouteBack] = useState<View>('home');
  /** Whether the open stop was reached from a route, so closing it goes back there. */
  const [stopFromRoute, setStopFromRoute] = useState(false);
  const [snap, setSnap] = useState<SheetSnap>('half');
  /** Whether the map is still tracking the rider, or they have panned away. */
  const [following, setFollowing] = useState(true);
  /**
   * The one bus the map is following, if any. Belongs to the screen it was
   * started from: moving to another screen, or setting off on a journey, hands
   * the camera back to whatever that screen frames.
   */
  const [tracked, setTracked] = useState<TrackTarget | null>(null);
  const untrack = useCallback(() => setTracked(null), []);
  /**
   * The route whose buses the stop board has put on the map. Outlives the
   * tracking that put it there, so letting go of a bus — by panning to look
   * around — does not also make it vanish.
   */
  const [stopBusRoute, setStopBusRoute] = useState<string | null>(null);
  useEffect(() => {
    setTracked(null);
    setStopBusRoute(null);
  }, [view]);

  const addSaved = useSavedPlaces((s) => s.add);
  const removeSaved = useSavedPlaces((s) => s.remove);
  const savedPlaces = useSavedPlaces((s) => s.places);
  const recordTrip = useRecentTrips((s) => s.record);

  /**
   * What this load was asked for, before anything is known.
   *
   * A shared link names places by stop code or by `me`, neither of which can be
   * turned into a point until the timetable has loaded or the browser has
   * answered with a fix — so the request is held here and honoured when its
   * ingredients turn up. With no link, the origin defaults to the rider's own
   * position, which is the natural starting point.
   */
  const initialUrl = useMemo(() => readUrlState(), []);
  const pendingFrom = useRef<PlaceRef | null>(
    parsePlaceRef(initialUrl.from) ?? { kind: 'current' },
  );
  const pendingTo = useRef<PlaceRef | null>(parsePlaceRef(initialUrl.to));
  const pendingRoute = useRef<string | null>(initialUrl.route ?? null);
  // A journey in progress, held the same way: the step cannot be honoured until
  // the itinerary it belongs to has been planned and picked out of the results.
  const pendingStep = useRef<string | null>(initialUrl.step ?? null);
  const pendingSince = useRef<string | null>(initialUrl.since ?? null);
  // A route being looked at on its own, which needs the graph to be found in.
  const pendingLine = useRef<string | null>(initialUrl.line ?? null);

  /** Leaving now, unless the link pinned a departure or an arrival. */
  const [timing, setTiming] = useState<TripTiming>(() => timingFromUrl(initialUrl));

  const locationRefused = geo.status === 'denied' || geo.status === 'unavailable';

  useEffect(() => {
    const settle = (ref: PlaceRef | null, apply: (place: Place) => void) => {
      if (!ref) return ref;
      const place = resolvePlaceRef(ref, graph, geo.position);
      if (place) {
        apply(place);
        return null;
      }
      // Give up on what can never arrive, so the URL stops claiming it.
      const hopeless = isUnresolvable(ref, graph) || (ref.kind === 'current' && locationRefused);
      return hopeless ? null : ref;
    };

    pendingFrom.current = settle(pendingFrom.current, setOrigin);
    pendingTo.current = settle(pendingTo.current, setDestination);
  }, [graph, geo.position, locationRefused]);

  /**
   * Picking a place by hand settles that end of the trip for good; without this
   * a slow location fix would land a moment later and overwrite the choice.
   */
  const chooseOrigin = useCallback((place: Place) => {
    pendingFrom.current = null;
    setOrigin(place);
  }, []);

  const chooseDestination = useCallback((place: Place) => {
    pendingTo.current = null;
    setDestination(place);
  }, []);

  /**
   * The routes of the trip the rider has open, kept live even once the ranking
   * has stopped offering it — which is exactly what happens when its bus is
   * missed, and exactly when its times most need to keep moving.
   */
  const chosenRoutes = useMemo(() => routeCodesOf(selected ? [selected] : []), [selected]);

  const now = useNowMinutes();
  // Re-read as the minute turns, so the day rolls over at midnight with the app open.
  const todayDate = useMemo(() => today(), [now]);

  /**
   * A trip on a day still to come is planned on that day's timetable, which
   * only the backend has. Today's graph stays the one the map, the stops and
   * live tracking use; this is only what the plan is worked out on.
   */
  const planDay = otherDayOf(timing, todayDate);
  const dayGraph = useDayGraph(planDay);
  const planGraph = planDay ? dayGraph.data?.graph : graph;

  // Once its day arrives, a trip planned for it is simply today's.
  useEffect(() => {
    if (timing.kind !== 'now' && timing.date && timing.date <= todayDate) {
      setTiming({ kind: timing.kind, at: timing.at });
    }
  }, [timing, todayDate]);

  const { itineraries, liveEtas, liveApplied } = usePlan(planGraph, origin, destination, {
    timing,
    otherDay: planDay != null,
    watchRoutes: chosenRoutes,
  });

  /**
   * The screen on view, readable from effects that must not depend on it.
   * Assigned during render so the effect below sees the view of the same render.
   */
  const viewRef = useRef<View>(view);
  viewRef.current = view;

  useEffect(() => {
    if (origin && destination) {
      recordTrip(origin, destination);
      // A route being watched stays on screen when a location fix completes a
      // trip behind it — which is what a refresh on the route screen does, the
      // link carrying both the trip and the route.
      if (viewRef.current === 'route') return;
      setView('results');
      setSnap('half');
    }
  }, [origin, destination, recordTrip]);

  /** Opens a route on its own, remembering where to go back to. */
  const openRoute = useCallback((route: Route, back: View) => {
    setSelectedRoute(route);
    setRouteBack(back);
    setView('route');
    setSnap('half');
  }, []);

  // Honours `?line=` once there is a graph to find the route in.
  useEffect(() => {
    const line = pendingLine.current;
    if (!line || !graph) return;
    pendingLine.current = null;
    const route = findRoute(graph, line);
    if (route) openRoute(route, 'home');
  }, [graph, openRoute]);

  /**
   * Opens the trip a shared link points at, once the plan that contains it has
   * been worked out. Declared after the effect above so that on a link carrying
   * a route the detail screen, not the results list, is what settles.
   *
   * It waits for the live pass before giving up. A schedule-only plan is what
   * renders first, and the ETAs that follow it a moment later can move the
   * boarding stop or drop a departure entirely — abandoning the link on the
   * first plan therefore threw away trips that the very next render was about to
   * offer. Once the feed has been read the answer is as good as it gets.
   *
   * Still one shot: a bus that has since left takes its itinerary out of the
   * results, and a link that missed its trip should leave the rider on the list
   * rather than ambushing them with a detail screen minutes later when a
   * matching departure comes round again.
   */
  useEffect(() => {
    const signature = pendingRoute.current;
    if (!signature || itineraries.length === 0) return;

    const match = findSharedJourney(itineraries, signature);
    if (!match && !liveApplied) return;
    pendingRoute.current = null;

    if (!match) {
      // No trip to be part-way through.
      pendingStep.current = null;
      pendingSince.current = null;
      return;
    }
    setSelected(match);
    setView('detail');
    setSnap('half');
  }, [itineraries, liveApplied]);

  /**
   * How far into the chosen trip the rider has actually got, which is what stops
   * a re-timing from re-planning them onto a bus behind the one they are sitting
   * on. Held as state rather than read straight off `journey`, because the
   * journey is built from the re-timed itinerary and so cannot also be an input
   * to it; it settles a render after a step is completed, which is a frame.
   */
  const [reached, setReached] = useState<JourneyPoint>(TRIP_START);
  /** Whether a journey is under way, held a render behind for the same reason. */
  const [travelling, setTravelling] = useState(false);

  const stops = useMemo(() => (graph ? [...graph.stops.values()] : []), [graph]);

  // Mirrors BottomSheet's snap fractions so the map frames what the sheet leaves
  // visible. In the split layout nothing covers the map, so a plain margin does.
  const sheetHeightPx = useMemo(() => {
    if (wide) return 32;
    const fraction = snap === 'collapsed' ? 0.18 : snap === 'half' ? 0.55 : 0.92;
    return Math.round((typeof window === 'undefined' ? 800 : window.innerHeight) * fraction) + 24;
  }, [snap, wide]);

  /** The open route's stops, for the map to draw it by and frame it on. */
  const shownRouteStops = useMemo(
    () => (graph && view === 'route' && selectedRoute ? routeStops(selectedRoute, graph) : []),
    [graph, view, selectedRoute],
  );

  const highlighted = useMemo(() => {
    if (view === 'route') return shownRouteStops.map((s) => s.code);
    if (!selected) return [];
    return selected.legs.flatMap((l) =>
      l.kind === 'bus' ? [l.boardStop.code, l.alightStop.code] : [],
    );
  }, [selected, view, shownRouteStops]);

  /**
   * Each bus leg as the map needs to draw it: the route, where its stops are,
   * and which run of them the rider is actually aboard for.
   *
   * A route's stops are carried as codes, so the coordinates are looked up here
   * rather than in the layer. An incomplete lookup yields no points at all — the
   * layer then draws the route whole, which is what it did before any of this.
   */
  const busLegs = useMemo(() => {
    if (!graph || !selected) return [];
    return selected.legs.flatMap((leg) => {
      if (leg.kind !== 'bus') return [];
      const stopCodes = leg.route.stops.map((s) => s.stopCode);
      const points = stopCodes.map((code) => graph.stops.get(code));
      return [
        {
          route: leg.route,
          stopCodes,
          stopPoints: points.every((p) => p != null) ? (points as Stop[]) : [],
          boardIndex: stopCodes.indexOf(leg.boardStop.code),
          alightIndex: stopCodes.indexOf(leg.alightStop.code),
        },
      ];
    });
  }, [graph, selected]);

  // One SSE stream for whichever routes are on screen. It writes into the same
  // react-query cache useLiveBuses fills, so BusMarkers and useBoardedBus are
  // unchanged; with no backend, or no stream, they go on polling as before.
  //
  // The results list is covered as well as the detail view, because the app now
  // estimates arrivals from live positions and so wants them for every route it
  // is offering, not just the one being looked at. Streaming those is what keeps
  // that free: the server is already polling the whole fleet on everyone's
  // behalf, where a client left to poll would open one request per route per ten
  // seconds against a small public service.
  const streamedRoutes = useMemo(
    () =>
      // Live buses say nothing about a trip planned for another day.
      view === 'route' && selectedRoute
        ? [selectedRoute.code]
        : planDay
          ? []
          : view === 'detail'
            ? busLegs.map((leg) => leg.route.code)
            : view === 'results'
              ? routeCodesOf(itineraries)
              : [],
    [view, busLegs, itineraries, planDay, selectedRoute],
  );
  useLiveStream(streamedRoutes);

  /**
   * Every bus in the network on the home map, narrowed by the route filter.
   *
   * Streamed passively: the server is recording every route at its ~10 s floor
   * whatever anyone looks at, so showing those fixes costs RTL nothing, where
   * watching all fifteen routes would put each on the tight poll and double what
   * RTL was measured to sustain. For the same reason nothing is polled for this
   * view: with no backend, or no stream, the home map simply has no buses, and a
   * route's own screen is where its buses are polled.
   */
  const homeFilter = usePrefs((s) => s.homeRoutes);
  const setHomeFilter = usePrefs((s) => s.setHomeRoutes);
  const allRoutes = useMemo(() => (graph ? sortedRoutes(graph) : []), [graph]);
  const allRouteCodes = useMemo(() => allRoutes.map((r) => r.code), [allRoutes]);
  const homeRouteCodes = useMemo(
    () => filteredRoutes(homeFilter, allRouteCodes),
    [homeFilter, allRouteCodes],
  );
  const homeLive = view === 'home' && hasBackend;
  useLiveStream(homeLive ? homeRouteCodes : [], { passive: true });
  // Mounted before the stream opens rather than once it has, so its opening
  // snapshot lands in a query something is already observing — positions are
  // never cached unobserved — and the buses appear on the first frame.
  const homeBusRoutes = useMemo(
    () => (homeLive ? homeRouteCodes.flatMap((code) => graph?.routes.get(code) ?? []) : []),
    [homeLive, homeRouteCodes, graph],
  );
  /** A narrowed filter few enough to draw: its routes' shapes, and the map framed on them. */
  const homeShapeRoutes = useMemo(
    () =>
      homeLive && homeFilter !== null && homeRouteCodes.length <= HOME_SHAPE_LIMIT
        ? homeRouteCodes.flatMap((code) => graph?.routes.get(code) ?? [])
        : [],
    [homeLive, homeFilter, homeRouteCodes, graph],
  );
  const framedPoints = useMemo<LatLng[] | undefined>(() => {
    if (view === 'route') return shownRouteStops;
    if (graph && homeShapeRoutes.length > 0) {
      return homeShapeRoutes.flatMap((route) => routeStops(route, graph));
    }
    return undefined;
  }, [view, shownRouteStops, graph, homeShapeRoutes]);

  /** Stops on a drawn route that this journey passes by rather than uses. */
  const dimmedStops = useMemo(() => {
    if (view !== 'detail') return [];
    const ridden = new Set(
      busLegs.flatMap((leg) => riddenStopCodes(leg.stopCodes, leg.boardIndex, leg.alightIndex)),
    );
    const rest = new Set<string>();
    for (const leg of busLegs) {
      for (const code of leg.stopCodes) if (!ridden.has(code)) rest.add(code);
    }
    return [...rest];
  }, [view, busLegs]);

  /**
   * The journey as drawn and quoted, with its walks measured along real
   * footpaths instead of the crow flies.
   *
   * Only the opened trip is routed: the planner's estimate is what ranks the
   * options, and asking a shared public router about every walk in every
   * candidate would be both slow and rude. Until the answers land — or if they
   * never do, offline — this is the estimate, unchanged.
   *
   * Routed off the snapshot the rider tapped rather than off the re-timed trip
   * below, because re-timing never moves a stop: the walks are the same walks,
   * and re-asking the router every time a bus time changed would be traffic
   * spent on an answer already held.
   */
  const detail = useMemo(() => (view === 'detail' ? selected : null), [view, selected]);
  const { paths: walkPaths } = useWalkPaths(detail);
  const walked = useMemo(
    () => (detail ? applyWalkPaths(detail, walkPaths) : null),
    [detail, walkPaths],
  );

  /**
   * The trip detail screen is where a rider sits and waits, so it is the screen
   * that must not go stale: as the minute turns and the ETAs are polled, the
   * trip they chose is re-timed onto the next departure its buses actually have.
   * A missed bus therefore moves every time on the screen — when to leave, when
   * it comes, when they arrive — instead of leaving them reading the times the
   * screen was opened with.
   *
   * The snapshot stands only where re-timing has nothing left to offer: the last
   * bus of the day has gone. Losing the screen out from under someone waiting at
   * the stop would be worse than showing them a time that has run out.
   */
  const walkedDetail = useMemo(() => {
    if (!planGraph || !walked) return walked;
    return (
      refreshItinerary(planGraph, walked, {
        // A trip picked for a chosen time is held to it, as the list it was picked
        // from is: re-timed from the clock it would slide onto whatever leaves
        // next. Setting off is what puts it on the clock, since a rider who is
        // actually travelling needs the bus that is actually coming — today, that
        // is; a trip on another day stays on its timetable regardless.
        //
        // Held from where its search began, which gives back the same buses; no
        // later than when it now says to leave, so a routed walk longer than the
        // estimate moves that earlier rather than the trip onto a later bus.
        now:
          timing.kind === 'now' || (travelling && !planDay)
            ? now
            : Math.min(selected?.plannedFrom ?? walked.departAt, walked.departAt),
        liveEtas,
        fromLeg: reached.fromLeg,
        aboard: reached.aboard,
      }) ?? walked
    );
  }, [planGraph, walked, selected, now, liveEtas, reached, timing.kind, travelling, planDay]);

  /**
   * The journey as it is being travelled, rather than read about.
   *
   * Fed the same routed itinerary the map draws, so the step the rider is on is
   * measured against the footpath they are actually walking. It is built from
   * whatever trip is open, and only becomes a journey once they start one.
   */
  const journey = useJourney(walkedDetail, geo.position, {
    initialStepId: pendingStep.current,
    // A hand-edited or truncated link must not turn the elapsed clock into NaN.
    initialStartedAt: minutesFromUrl(pendingSince.current),
  });
  useWakeLock(journey.active);

  /**
   * The stops of the ride under way, board to alight, so the rider can follow
   * along out of the window. Empty when they are not aboard — and when a stop is
   * missing from the graph, since a count that cannot be right is worth less
   * than none.
   */
  const rideStops = useMemo(() => {
    const step = journey.step;
    if (!graph || step?.kind !== 'ride' || !step.bus) return [];
    const codes = step.bus.route.stops.map((s) => s.stopCode);
    const ridden = riddenStopCodes(
      codes,
      codes.indexOf(step.bus.boardStop.code),
      codes.indexOf(step.bus.alightStop.code),
    );
    const points = ridden.map((code) => graph.stops.get(code));
    return points.every((p) => p != null) ? (points as Stop[]) : [];
  }, [graph, journey.step]);

  // Feeds the rider's progress back to the re-timing above, one render behind,
  // which is what breaks the loop between the two: the journey is built from the
  // itinerary the point it reports is used to produce.
  const journeyStep = journey.step;
  useEffect(() => {
    setReached((current) => {
      const next = reachedPoint(journeyStep);
      return current.fromLeg === next.fromLeg && current.aboard === next.aboard ? current : next;
    });
  }, [journeyStep]);

  const journeyActive = journey.active;
  useEffect(() => setTravelling(journeyActive), [journeyActive]);

  const startJourney = useCallback(() => {
    pendingStep.current = null;
    pendingSince.current = null;
    setSnap('half');
    setFollowing(true);
    setTracked(null);
    journey.start();
  }, [journey.start]);

  const endJourney = useCallback(() => {
    pendingStep.current = null;
    pendingSince.current = null;
    // Reset here as well as from the effect above, so the trip chosen next is
    // re-timed whole from its first render rather than from where the last
    // journey had got to.
    setReached(TRIP_START);
    journey.end();
  }, [journey.end]);

  // Every new instruction reframes the map on it. Someone who panned away to
  // look at something has finished with that view once they are told to move.
  const stepId = journey.step?.id;
  useEffect(() => {
    if (stepId) setFollowing(true);
  }, [stepId]);

  /**
   * Mirrors the trip into the address bar, so a refresh comes back to it and a
   * copied link takes someone else there. Requests still waiting on the graph or
   * on a location fix are written back as they came in, so a reload during those
   * first seconds does not lose them — and that includes a journey under way,
   * which comes back at the step it was on rather than at the beginning.
   */
  useEffect(() => {
    const travelling = journey.active;
    writeUrlState({
      from: origin ? encodePlace(origin) : encodeRef(pendingFrom.current),
      to: destination ? encodePlace(destination) : encodeRef(pendingTo.current),
      ...timingToUrl(timing, todayDate),
      line:
        view === 'route' && selectedRoute
          ? selectedRoute.routeNumber
          : (pendingLine.current ?? undefined),
      route:
        view === 'detail' && selected
          ? itinerarySignature(selected)
          : (pendingRoute.current ?? undefined),
      step: travelling ? journey.step?.id : (pendingStep.current ?? undefined),
      since: travelling
        ? (journey.startedAt?.toString() ?? undefined)
        : (pendingSince.current ?? undefined),
    });
  }, [
    origin,
    destination,
    timing,
    todayDate,
    selected,
    selectedRoute,
    view,
    journey.active,
    journey.step,
    journey.startedAt,
  ]);

  const handlePick = useCallback(
    (place: Place) => {
      if (searching === 'origin') chooseOrigin(place);
      else if (searching === 'destination') chooseDestination(place);
      else if (searching === 'save') addSaved(place);
      setSearching(null);
    },
    [searching, addSaved, chooseOrigin, chooseDestination],
  );

  const handleStopSelect = useCallback(
    (stopCode: string) => {
      // Mid-journey the sheet belongs to the next instruction. Replacing it with
      // a stop's timetable would also take the trip the journey is following.
      if (journey.active) return;
      const stop = graph?.stops.get(stopCode);
      if (!stop) return;
      setSelectedStop(stop);
      setStopFromRoute(viewRef.current === 'route');
      setView('stop');
      setSnap('half');
    },
    [graph, journey.active],
  );

  /** The saved entry this destination already is, so the star can undo itself. */
  const savedDestination = useMemo(
    () =>
      destination &&
      savedPlaces.find(
        (p) => Math.abs(p.lat - destination.lat) < 1e-5 && Math.abs(p.lng - destination.lng) < 1e-5,
      ),
    [savedPlaces, destination],
  );

  const toggleSavedDestination = useCallback(() => {
    if (!destination) return;
    if (savedDestination) removeSaved(savedDestination.id);
    else addSaved(destination);
  }, [destination, savedDestination, addSaved, removeSaved]);

  const trackedRoute = tracked && graph ? (graph.routes.get(tracked.routeCode) ?? null) : null;
  const stopRoute = stopBusRoute && graph ? (graph.routes.get(stopBusRoute) ?? null) : null;

  /**
   * Following ends when the bus's route stops being drawn under it — the home
   * filter narrowed past it, say — rather than leaving a pill following nothing.
   * A bus that leaves the feed is let go by its own layer.
   */
  const drawnBusRoutes = useMemo(() => {
    const codes = new Set<string>();
    if (view === 'detail') busLegs.forEach((leg) => codes.add(leg.route.code));
    if (view === 'route' && selectedRoute) codes.add(selectedRoute.code);
    homeBusRoutes.forEach((route) => codes.add(route.code));
    if (view === 'stop' && stopBusRoute) codes.add(stopBusRoute);
    return codes;
  }, [view, busLegs, selectedRoute, homeBusRoutes, stopBusRoute]);
  useEffect(() => {
    if (tracked && !drawnBusRoutes.has(tracked.routeCode)) setTracked(null);
  }, [tracked, drawnBusRoutes]);

  /**
   * What each route's bus layer needs to offer and carry out following a bus.
   * Mid-journey the map follows the rider instead, so no bus offers it there.
   */
  const trackProps = (route: Route) => ({
    trackedBus: tracked?.routeCode === route.code ? tracked.busCode : null,
    onTrack: journey.active
      ? undefined
      : (busCode: string) => setTracked({ routeCode: route.code, busCode }),
    onUntrack: untrack,
  });

  /**
   * The one action the open screen exists to offer, pinned below it. A journey
   * is read while moving, so the button that completes the current step has to
   * be in the same place every time and never behind a scroll.
   */
  const sheetFooter =
    graph && view === 'detail' && journey.active && walkedDetail ? (
      <JourneyActionBar journey={journey} onExit={endJourney} />
    ) : graph && view === 'detail' && selected && !planDay ? (
      // A trip on another day is for reading tonight; it is travelled on the day.
      <StartJourneyBar onStart={startJourney} />
    ) : null;

  if (isError) {
    return <FatalError error={error} onRetry={() => refetch()} />;
  }

  return (
    <div className="relative flex h-[100dvh] w-full overflow-hidden bg-ink-950">
      <div className="relative min-w-0 flex-1">
        <LazyMap className="absolute inset-0">
          <MapPadding bottom={sheetHeightPx} />
          <StopMarkers
            stops={stops}
            onSelect={handleStopSelect}
            highlighted={highlighted}
            dimmed={dimmedStops}
          />
          <UserMarker position={geo.position} />
          <EndpointMarkers origin={origin} destination={destination} userPosition={geo.position} />
          {view === 'detail' &&
            busLegs.map((leg) => (
              <RouteShapeLayer
                key={leg.route.code}
                routeCode={leg.route.code}
                color={leg.route.color}
                stopPoints={leg.stopPoints}
                boardIndex={leg.boardIndex}
                alightIndex={leg.alightIndex}
              />
            ))}
          {view === 'detail' &&
            busLegs.map((leg) => (
              <BusMarkers key={leg.route.code} route={leg.route} {...trackProps(leg.route)} />
            ))}
          {view === 'route' && selectedRoute && (
            <>
              <RouteShapeLayer
                routeCode={selectedRoute.code}
                color={selectedRoute.color}
                stopPoints={NO_POINTS}
                boardIndex={-1}
                alightIndex={-1}
              />
              <BusMarkers route={selectedRoute} {...trackProps(selectedRoute)} />
            </>
          )}
          {homeShapeRoutes.map((route) => (
            <RouteShapeLayer
              key={route.code}
              routeCode={route.code}
              color={route.color}
              stopPoints={NO_POINTS}
              boardIndex={-1}
              alightIndex={-1}
            />
          ))}
          {homeBusRoutes.map((route) => (
            <BusMarkers key={route.code} route={route} poll={false} {...trackProps(route)} />
          ))}
          {/* The stop board draws no buses of its own; the route of one followed from it is. */}
          {view === 'stop' && stopRoute && (
            <BusMarkers key={stopRoute.code} route={stopRoute} {...trackProps(stopRoute)} />
          )}
          {walkedDetail && <WalkRouteLayer itinerary={walkedDetail} />}
          {journey.active ? (
            <FollowUser
              position={journey.position}
              step={journey.step}
              active={following}
              onUserMove={() => setFollowing(false)}
            />
          ) : (
            <FitBounds
              selected={walkedDetail}
              origin={origin}
              destination={destination}
              points={framedPoints}
            />
          )}
        </LazyMap>

        {journey.active && !following && geo.position && (
          <button
            type="button"
            onClick={() => setFollowing(true)}
            className="absolute end-4 z-10 inline-flex min-h-11 items-center gap-1.5 rounded-full bg-ink-900/90 px-4 text-sm font-medium text-brand-400 shadow-lg backdrop-blur active:bg-ink-800"
            style={{ bottom: sheetHeightPx + 12 }}
          >
            <LocateIcon />
            {t('recentre')}
          </button>
        )}

        {tracked && trackedRoute && (
          <div
            className="absolute inset-x-0 z-10 flex justify-center px-4"
            style={{ bottom: sheetHeightPx + 12 }}
          >
            <div
              data-testid="tracking-pill"
              className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full bg-ink-900/90 ps-4 text-sm font-medium text-brand-400 shadow-lg backdrop-blur"
            >
              <TrackIcon />
              <span className="truncate">
                {t('trackingBus', { route: trackedRoute.routeNumber, bus: tracked.busCode })}
              </span>
              <button
                type="button"
                onClick={untrack}
                aria-label={t('stopTracking')}
                className="grid size-11 shrink-0 place-items-center rounded-full text-ink-300 active:bg-white/10"
              >
                <svg viewBox="0 0 24 24" className="size-4 fill-current" aria-hidden>
                  <path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z" />
                </svg>
              </button>
            </div>
          </div>
        )}

        <header
          className="pointer-events-none absolute inset-x-0 top-0 z-10 px-4"
          style={{ paddingTop: 'calc(var(--safe-top) + 0.75rem)' }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-ink-900/85 px-3 py-1.5 backdrop-blur">
              <span className="text-sm font-bold tracking-tight text-ink-100">RTL Improved</span>
              <span className="text-[10px] text-ink-500">{t('region')}</span>
            </div>
            <LanguagePicker />
          </div>

          {homeLive && allRoutes.length > 0 && (
            <RouteFilter
              routes={allRoutes}
              value={homeFilter}
              onToggle={(code) => setHomeFilter(toggleRouteFilter(homeFilter, code, allRouteCodes))}
              onAll={() => setHomeFilter(null)}
            />
          )}

          {(!online || data?.fromCache) && (
            <div className="pointer-events-auto mt-2 inline-flex items-center gap-2 rounded-full bg-amber-500/15 px-3 py-1.5 text-[11px] font-medium text-amber-200 backdrop-blur">
              <span className="size-1.5 rounded-full bg-amber-400" />
              {t('offline')}
            </div>
          )}
        </header>
      </div>

      <BottomSheet snap={snap} onSnapChange={setSnap} footer={sheetFooter}>
        {isLoading && (
          <p className="py-8 text-center text-sm text-ink-500">{t('loadingRoutes')}</p>
        )}

        {graph && view === 'home' && (
          <Home
            graph={graph}
            origin={origin}
            destination={destination}
            geoStatus={geo.status}
            onRequestLocation={geo.request}
            onEditOrigin={() => setSearching('origin')}
            onEditDestination={() => setSearching('destination')}
            onPickRecent={(o, d) => {
              chooseOrigin(o);
              chooseDestination(d);
            }}
            onPickSaved={chooseDestination}
            onManageSaved={() => setView('saved')}
            onPickRoute={(route) => openRoute(route, 'home')}
          />
        )}

        {graph && view === 'results' && origin && destination && (
          <Results
            graph={graph}
            origin={origin}
            destination={destination}
            itineraries={itineraries}
            timing={timing}
            onTimingChange={setTiming}
            today={todayDate}
            loading={planDay != null && dayGraph.isPending}
            dayUnavailable={
              planDay != null && dayGraph.isError
                ? dayGraph.error instanceof DayTimetableError
                  ? dayGraph.error.reason
                  : 'unavailable'
                : null
            }
            standInFrom={planDay ? (dayGraph.data?.standInFrom ?? null) : null}
            dayBasis={planDay ? (dayGraph.data?.basis ?? null) : null}
            destinationSaved={Boolean(savedDestination)}
            onToggleSaveDestination={toggleSavedDestination}
            onSelect={(it) => {
              endJourney();
              setSelected(it);
              setView('detail');
              setSnap('half');
            }}
            onEditOrigin={() => setSearching('origin')}
            onEditDestination={() => setSearching('destination')}
          />
        )}

        {graph && view === 'detail' && selected && !journey.active && (
          <TripDetail
            itinerary={walkedDetail ?? selected}
            graph={graph}
            liveApplied={liveApplied}
            onBack={() => {
              setSelected(null);
              setView('results');
            }}
          />
        )}

        {graph && journey.active && walkedDetail && (
          <JourneyNav
            itinerary={walkedDetail}
            graph={graph}
            journey={journey}
            rideStops={rideStops}
            position={journey.position}
            liveApplied={liveApplied}
            onExit={endJourney}
          />
        )}

        {graph && view === 'stop' && selectedStop && (
          <StopDetail
            stop={selectedStop}
            graph={graph}
            onClose={() =>
              setView(
                stopFromRoute && selectedRoute
                  ? 'route'
                  : origin && destination
                    ? 'results'
                    : 'home',
              )
            }
            onOpenRoute={(code) => {
              const route = graph.routes.get(code);
              if (route) openRoute(route, origin && destination ? 'results' : 'home');
            }}
            tracked={tracked}
            onTrackBus={(target) => {
              setTracked(target);
              setStopBusRoute(target.routeCode);
              // The board stays reachable at the bottom; the bus needs the room.
              if (!wide) setSnap('collapsed');
            }}
            onUntrack={untrack}
            onRouteFrom={(s) => {
              chooseOrigin({ name: s.name, lat: s.lat, lng: s.lng, stopCode: s.code });
              setView(destination ? 'results' : 'home');
            }}
            onRouteTo={(s) => {
              chooseDestination({ name: s.name, lat: s.lat, lng: s.lng, stopCode: s.code });
            }}
          />
        )}

        {graph && view === 'route' && selectedRoute && (
          <RouteDetail
            route={selectedRoute}
            graph={graph}
            onClose={() => setView(routeBack === 'results' && !(origin && destination) ? 'home' : routeBack)}
            onSelectStop={handleStopSelect}
          />
        )}

        {graph && view === 'saved' && (
          <Saved onClose={() => setView('home')} onAdd={() => setSearching('save')} />
        )}
      </BottomSheet>

      {searching && (
        <SearchSheet
          graph={graph}
          userPosition={geo.position}
          title={
            searching === 'origin'
              ? t('searchFrom')
              : searching === 'destination'
                ? t('searchTo')
                : t('searchSave')
          }
          onPick={handlePick}
          onClose={() => setSearching(null)}
        />
      )}
    </div>
  );
}

/**
 * The leg a re-timing should start from, and whether the rider is already on its
 * bus. See `refreshItinerary`.
 */
interface JourneyPoint {
  fromLeg: number;
  aboard: boolean;
}

/** Nothing done yet: the whole trip is still ahead. */
const TRIP_START: JourneyPoint = { fromLeg: 0, aboard: false };
/** Past the last leg, so there is nothing left to re-time. */
const TRIP_DONE: JourneyPoint = { fromLeg: Number.MAX_SAFE_INTEGER, aboard: false };

function reachedPoint(step: JourneyStep | null): JourneyPoint {
  if (!step) return TRIP_START;
  if (step.kind === 'arrive') return TRIP_DONE;
  return { fromLeg: step.legIndex, aboard: step.kind === 'ride' };
}

function LocateIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-4 fill-current" aria-hidden>
      <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm8.9 3a9 9 0 0 0-7.9-7.9V1h-2v2.1A9 9 0 0 0 3.1 11H1v2h2.1a9 9 0 0 0 7.9 7.9V23h2v-2.1a9 9 0 0 0 7.9-7.9H23v-2h-2.1ZM12 19a7 7 0 1 1 0-14 7 7 0 0 1 0 14Z" />
    </svg>
  );
}

/** A clock reading out of the address bar, or null if it is not one. */
function minutesFromUrl(raw: string | null): number | null {
  const minutes = Number(raw);
  return raw && Number.isFinite(minutes) && minutes >= 0 && minutes < 1440 ? minutes : null;
}

/** A place request that has not resolved yet, written back as the URL had it. */
function encodeRef(ref: PlaceRef | null): string | undefined {
  if (!ref) return undefined;
  if (ref.kind === 'current') return 'me';
  if (ref.kind === 'stop') return `stop:${ref.code}`;
  return encodePlace(ref.place);
}

/** Keeps the visible map framed on whatever the sheet is currently showing. */
function FitBounds({
  selected,
  origin,
  destination,
  points: framed,
}: {
  selected: Itinerary | null;
  origin: Place | null;
  destination: Place | null;
  /** Something else the sheet is about — a route — framed instead of the trip. */
  points?: readonly LatLng[];
}) {
  const points = useMemo(() => {
    if (framed && framed.length > 0) return [...framed];
    if (selected) {
      return selected.legs.flatMap((l) =>
        l.kind === 'bus'
          ? [
              { lat: l.boardStop.lat, lng: l.boardStop.lng },
              { lat: l.alightStop.lat, lng: l.alightStop.lng },
            ]
          : // The whole footpath, not just its ends: a walk around a block leaves
            // the box its endpoints describe, and half of it would be off screen.
            walkLineOf(l as WalkLeg).map(([lng, lat]) => ({ lat, lng })),
      );
    }
    if (origin && destination) return [origin, destination];
    return [];
  }, [selected, origin, destination, framed]);

  return <FitBoundsInner points={points} />;
}

/** No stops to split a route's shape by, so it is drawn whole. Stable across renders. */
const NO_POINTS: readonly LatLng[] = [];

const NOWHERE: [[number, number], [number, number]] = [
  [0, 0],
  [0, 0],
];

function FitBoundsInner({ points }: { points: { lat: number; lng: number }[] }) {
  const map = useMap();
  const bounds = useMemo(() => boundsOf(points), [points]);
  const [[west, south], [east, north]] = bounds ?? NOWHERE;

  // Keyed on the box rather than on the array that produced it: the plan is
  // rebuilt every time live times land, and re-fitting the map each minute would
  // yank it out from under a rider who had panned somewhere else.
  useEffect(() => {
    if (!bounds) return;
    // Padding is supplied by <MapPadding>, which tracks the sheet's snap point.
    map.fitBounds(bounds, { maxZoom: 16, duration: 500 });
  }, [map, west, south, east, north]);

  return null;
}

function FatalError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { t } = useT();
  // Known failures carry a catalogue key; anything else falls back to whatever
  // the throw site said, which is English but is also the only detail there is.
  const message =
    error instanceof RtlApiError && error.messageKey
      ? t(error.messageKey)
      : ((error as Error)?.message ?? t('apiUnreachable'));

  return (
    <div className="grid h-[100dvh] place-items-center bg-ink-950 px-6 text-center">
      <div className="max-w-sm">
        <h1 className="text-lg font-semibold text-ink-100">{t('fatalTitle')}</h1>
        <p className="mt-2 text-sm text-ink-300">{message}</p>
        <p className="mt-3 text-xs text-ink-500">{t('fatalPortHint')}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-5 min-h-11 rounded-xl bg-brand-500 px-6 text-sm font-semibold text-white active:bg-brand-400"
        >
          {t('tryAgain')}
        </button>
      </div>
    </div>
  );
}
