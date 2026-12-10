/**
 * End-to-end smoke check against a built app.
 *
 * Drives the real UI in a mobile viewport with geolocation pinned to Malé, then
 * pulls the network out to confirm the app still plans a trip from its cached
 * snapshot. Guards the things unit tests cannot see: the map actually sizing and
 * painting, the sheet framing the trip rather than hiding it, the wide layout
 * splitting instead of stacking, a live bus pointing the way it is travelling,
 * and a clean console.
 *
 *   npm run build && npm run preview &   # http://localhost:4173
 *   npm run e2e
 */
import { chromium } from 'playwright';

const URL = process.env.E2E_URL ?? 'http://localhost:4173/';
const RTL_API = 'https://bo.rtl.mv:4455/maldives/api';
const failures = [];

function check(condition, message) {
  console.log(`${condition ? 'ok  ' : 'FAIL'}  ${message}`);
  if (!condition) failures.push(message);
}

const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 }, // Malé
  permissions: ['geolocation'],
});
const page = await ctx.newPage();

const consoleErrors = [];
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 140));
});

await page.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await page.waitForTimeout(6000);

// The map must actually have a size — MapLibre's own CSS has collapsed it before.
const mapSize = await page.evaluate(() => {
  const el = document.querySelector('.maplibregl-map');
  return el ? { w: el.clientWidth, h: el.clientHeight } : null;
});
check(mapSize !== null && mapSize.h > 400, `map container sized (${JSON.stringify(mapSize)})`);

const tiles = await page.evaluate(
  () =>
    performance
      .getEntriesByType('resource')
      .filter((r) => r.name.includes('openfreemap') && r.name.endsWith('.pbf')).length,
);
check(tiles > 0, `basemap tiles fetched (${tiles})`);

// Plan a trip end to end.
await page.getByText('Where are you going?').click();
await page.locator('input[placeholder="Where to?"]').fill('Dhiraagu');
await page.waitForTimeout(1600);
await page.locator('button').filter({ hasText: '133 · 125 · 126' }).first().click();
await page.waitForTimeout(6000);

const results = await page.locator('body').innerText();
check(/\d+ min|\d+ hr/.test(results), 'itineraries returned');
check(/MVR/.test(results), 'fares shown');

// No option should transfer from a route straight back onto itself.
const chips = [...results.matchAll(/\bR\d{1,2}\b/g)].map((m) => m[0]);
check(!chips.some((c, i) => i > 0 && chips[i - 1] === c), 'no route-to-itself transfers');

await page.locator('button').filter({ hasText: /transfer|Direct/ }).first().click();
await page.waitForTimeout(6000);
const detail = await page.locator('body').innerText();
check(/BOARD/.test(detail) && /GET OFF/.test(detail), 'trip detail shows board and alight stops');

// Browsing by route: open a route from Home and see it drawn with its stops.
await page.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await page.waitForTimeout(4000);
await page.locator('[data-testid="home-routes"] button').filter({ hasText: /^R2$/ }).click();
await page.waitForTimeout(4000);
const routeScreen = await page.locator('body').innerText();
const routeStopRows = await page.locator('[data-testid="route-stop"]').count();
check(/stops/i.test(routeScreen) && routeStopRows > 5, `route screen lists its stops (${routeStopRows})`);
check(/[?&]line=R2\b/.test(page.url()), 'route screen is carried in the link');

// Everything above ran with a network, so nothing should have logged an error.
check(
  consoleErrors.length === 0,
  `console clean${consoleErrors.length ? `: ${consoleErrors[0]}` : ''}`,
);

// Pull the network and confirm the cached snapshot still plans. The RTL fetch is
// expected to fail here — falling back to the snapshot is the behaviour under test.
await ctx.setOffline(true);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(9000);
const offline = await page.locator('body').innerText();
check(/Offline/.test(offline), 'offline banner shown');
check(!/reach the bus service/.test(offline), 'app usable offline from cached snapshot');

const unexpected = consoleErrors.filter((e) => !/ERR_FAILED|ERR_INTERNET_DISCONNECTED/.test(e));
check(
  unexpected.length === 0,
  `no unexpected errors while offline${unexpected.length ? `: ${unexpected[0]}` : ''}`,
);

// A wide screen splits rather than stacks: map on the left, panel beside it.
const wideCtx = await browser.newContext({
  viewport: { width: 1280, height: 800 },
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const widePage = await wideCtx.newPage();
await widePage.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await widePage.waitForTimeout(6000);

const split = await widePage.evaluate(() => {
  const map = document.querySelector('.maplibregl-map');
  const panel = document.querySelector('aside');
  if (!map || !panel) return null;
  const m = map.getBoundingClientRect();
  const p = panel.getBoundingClientRect();
  return {
    mapWidth: Math.round(m.width),
    mapRight: Math.round(m.right),
    panelLeft: Math.round(p.left),
    panelWidth: Math.round(p.width),
  };
});
check(
  split !== null && split.panelLeft >= split.mapRight - 1 && split.mapWidth > 600,
  `wide layout splits map and panel (${JSON.stringify(split)})`,
);
await wideCtx.close();

// A live bus must point where it is going, and say what it knows when tapped.
// The feed is stubbed with a bus walking due north so the inferred heading is a
// known answer rather than whatever RTL's fleet happens to be doing.
const liveCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const livePage = await liveCtx.newPage();
let step = 0;
// A transfer puts two routes on the map, each polling for its own buses. The
// fleet is handed to whichever asks first and the other route is left empty, so
// the same stub bus is never drawn twice in the same spot.
let fleetRoute = null;
await livePage.route('**/livecoordinates', (route) => {
  const routeCode = route.request().postDataJSON()?.routeCode ?? '';
  fleetRoute ??= routeCode;
  const busList =
    routeCode !== fleetRoute
      ? []
      : [
          {
            busCode: 'E2E-1',
            plateNumber: 'A1A1234',
            latitude: 4.1755 + step++ * 0.0009, // ~100 m north each poll
            longitude: 73.5093,
          },
          // Two more so the marker-position check below has a stack to catch: a
          // marker left in normal flow only misses its own position once it has
          // a sibling above it, so a single bus proves nothing. Parked well
          // clear of the lane E2E-1 drives up, so neither covers its button.
          { busCode: 'E2E-2', plateNumber: 'A1A5678', latitude: 4.17, longitude: 73.49 },
          { busCode: 'E2E-3', plateNumber: 'A1A9012', latitude: 4.165, longitude: 73.53 },
        ];
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ busList }),
  });
});

await livePage.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await livePage.waitForTimeout(6000);
await livePage.getByText('Where are you going?').click();
await livePage.locator('input[placeholder="Where to?"]').fill('Dhiraagu');
await livePage.waitForTimeout(1600);
await livePage.locator('button').filter({ hasText: '133 · 125 · 126' }).first().click();
await livePage.waitForTimeout(6000);
await livePage.locator('button').filter({ hasText: /transfer|Direct/ }).first().click();

const marker = livePage.locator('.rtl-bus').first();
await marker.waitFor({ timeout: 20_000 });
check(
  (await marker.getAttribute('data-heading')) === 'unknown',
  'a bus seen once claims no direction',
);

// A second poll gives it somewhere to have come from.
await livePage.waitForTimeout(12_000);
const rotation = await livePage
  .locator('.rtl-bus-dir')
  .first()
  .evaluate((el) => el.style.transform);
const degrees = Number(/-?[0-9.]+/.exec(rotation)?.[0]);
check(
  (await marker.getAttribute('data-heading')) === 'known' && Math.abs(degrees) < 2,
  `heading arrow points north for a northbound bus (${rotation || 'unrotated'})`,
);

await livePage.locator('.rtl-bus-body').first().click();
await livePage.waitForTimeout(800);
const info = await livePage.locator('.maplibregl-popup').innerText();
check(
  /A1A1234/.test(info) && /Heading north/.test(info) && /Updated/.test(info),
  'tapping a bus reveals plate, direction and how fresh the reading is',
);

// The popup is worthless if the sheet is sitting on top of it.
const card = await livePage.locator('.maplibregl-popup-content').boundingBox();
const sheet = await livePage.locator('div.absolute.inset-x-0.bottom-0.z-20').first().boundingBox();
check(
  card !== null && sheet !== null && card.y > 0 && card.y + card.height <= sheet.y + 1,
  `bus popup stays clear of the sheet (${Math.round(card?.y ?? -1)}..${Math.round((card?.y ?? 0) + (card?.height ?? 0))} vs ${Math.round(sheet?.y ?? -1)})`,
);

// Every bus must be drawn where MapLibre put it, at any zoom.
//
// MapLibre positions a marker by writing `transform` on an element its own
// stylesheet pins with `position: absolute`. Override that to `relative` and the
// markers fall back into normal flow, each one stacked below the last and so
// stranded a fixed number of pixels from its own coordinates — a gap that stays
// the same on screen while the map zooms, which is to say a bus that slides
// across the ground every time the zoom changes.
async function markerOffsets() {
  return livePage.evaluate(() => {
    const origin = document.querySelector('.maplibregl-canvas-container').getBoundingClientRect();
    return [...document.querySelectorAll('.rtl-bus')].map((el) => {
      const rect = el.getBoundingClientRect();
      // The inline transform is where MapLibre asked for the marker to go; the
      // -50% in front of it is what the element's own size cancels out.
      const put = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(el.style.transform);
      if (!put) return Infinity;
      return Math.hypot(
        rect.left + rect.width / 2 - origin.left - Number(put[1]),
        rect.top + rect.height / 2 - origin.top - Number(put[2]),
      );
    });
  });
}

const canvasBox = await livePage.locator('.maplibregl-canvas').boundingBox();
for (const notches of [-3, 6, -2]) {
  for (let i = 0; i < Math.abs(notches); i++) {
    await livePage.mouse.move(canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 3);
    await livePage.mouse.wheel(0, Math.sign(notches) * 120);
    await livePage.waitForTimeout(60);
  }
  // Long enough for the zoom to land and for the buses' own glide to finish.
  await livePage.waitForTimeout(1500);
  const offsets = await markerOffsets();
  check(
    offsets.length >= 3 && offsets.every((d) => d < 2),
    `every bus marker sits on its own position (${offsets.map((d) => d.toFixed(1)).join(', ')}px)`,
  );
}
await liveCtx.close();

// Following a bus from a stop's arrival board: the Track button on its row must
// keep the bus where it is on screen while it drives, and a pan must let go.
// Both feeds are stubbed so one known bus is arriving at one known stop, driving
// up the route's own stops ~every poll, which is what makes "the map moved with
// it" a measurable claim rather than whatever the fleet happens to be doing.
const rtlRoutes = (await (await fetch(`${RTL_API}/booking/v2/bus/routedetails`)).json()).routeResponse ?? [];
const r2 = rtlRoutes.find((r) => r.routeNumber === 'R2');
const r2Stops = [...(r2?.busRouteStopList ?? [])].sort((a, b) => a.order - b.order);
const TARGET_INDEX = 10;
const target = r2Stops[TARGET_INDEX];
const trackCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const trackPage = await trackCtx.newPage();
const trackErrors = [];
trackPage.on('pageerror', (e) => trackErrors.push(`pageerror: ${e.message}`));
let trackPolls = 0;
let trackStart = 0;
await trackPage.route('**/livecoordinates', (route) => {
  const routeCode = route.request().postDataJSON()?.routeCode ?? '';
  // Driven by the clock rather than by request count, since several hooks ask
  // for the same route: a stop every eight seconds, from eight stops out.
  if (routeCode === r2?.code) {
    trackPolls++;
    trackStart ||= Date.now();
  }
  const at = Math.min(TARGET_INDEX - 8 + (Date.now() - (trackStart || Date.now())) / 8_000, TARGET_INDEX);
  const from = r2Stops[Math.floor(at)];
  const to = r2Stops[Math.min(Math.floor(at) + 1, r2Stops.length - 1)];
  const f = at - Math.floor(at);
  const busList =
    routeCode !== r2?.code
      ? []
      : [
          {
            busCode: 'E2E-T',
            plateNumber: 'T1T0001',
            latitude: Number(from.latitude) + (Number(to.latitude) - Number(from.latitude)) * f,
            longitude: Number(from.longitude) + (Number(to.longitude) - Number(from.longitude)) * f,
          },
        ];
  return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ busList }) });
});
await trackPage.route('**/all-stops-of-route', (route) => {
  const routeCode = route.request().postDataJSON()?.routeCode ?? '';
  const rows =
    routeCode !== r2?.code
      ? []
      : [
          {
            eta: '5 Minutes ',
            vehicleCode: 'E2E-T',
            stopName: target.name,
            stopCode: target.code,
            stopOrder: target.order,
            routeCode,
            routeNumber: null,
            routeName: r2.name,
            destination: 'Somewhere',
            direction: 'O',
          },
        ];
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ inboundStopsETAList: rows, outboundStopsETAList: [] }),
  });
});

await trackPage.goto(`${URL}?line=R2`, { waitUntil: 'networkidle', timeout: 45_000 });
await trackPage.waitForTimeout(5000);
await trackPage.locator('[data-testid="route-stop"]').filter({ hasText: target.name }).first().click();
const trackButton = trackPage.locator('[data-testid="stop-track"]').first();
await trackButton.waitFor({ timeout: 20_000 }).catch(() => {});
check((await trackButton.count()) > 0, `an arriving bus on the stop board offers Track (${target.name})`);

/** Where the followed bus is drawn on screen. */
const busOnScreen = () =>
  trackPage.evaluate(() => {
    const el = document.querySelector('.rtl-bus[data-selected="true"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });

if ((await trackButton.count()) > 0) {
  await trackButton.click();
  await trackPage.waitForTimeout(3000);
  const pill = trackPage.locator('[data-testid="tracking-pill"]');
  check(
    (await pill.count()) > 0 && /Tracking R2 · E2E-T/.test(await pill.innerText()),
    'tracking says which bus it is following',
  );
  check(/T1T0001/.test(await trackPage.locator('.maplibregl-popup').innerText().catch(() => '')), 'the followed bus has its popup open');

  const before = await busOnScreen();
  const pollsBefore = trackPolls;
  // Long enough for at least one new fix and its glide to land.
  await trackPage.waitForTimeout(13_000);
  const after = await busOnScreen();
  const drift = before && after ? Math.hypot(after.x - before.x, after.y - before.y) : Infinity;
  check(
    trackPolls > pollsBefore && drift < 8,
    `the map moves with the followed bus (${trackPolls - pollsBefore} fixes, drifted ${drift.toFixed(1)}px)`,
  );
  check(after !== null && Math.abs(after.x - 195) < 12, `the followed bus is centred across the map (x=${after?.x.toFixed(0)})`);

  // A deliberate pan hands the camera back.
  const box = await trackPage.locator('.maplibregl-canvas').boundingBox();
  await trackPage.mouse.move(box.x + box.width / 2, box.y + 520);
  await trackPage.mouse.down();
  await trackPage.mouse.move(box.x + box.width / 2 + 80, box.y + 560, { steps: 8 });
  await trackPage.mouse.up();
  await trackPage.waitForTimeout(800);
  check((await pill.count()) === 0, 'panning the map stops following the bus');

  // The control for the drift check above: once let go, the same fixes move the
  // bus across a map that stays put.
  const loose = await busOnScreen();
  const pollsLoose = trackPolls;
  await trackPage.waitForTimeout(12_000);
  const moved = await busOnScreen();
  const shift = loose && moved ? Math.hypot(moved.x - loose.x, moved.y - loose.y) : 0;
  check(
    trackPolls > pollsLoose && shift > 8,
    `a bus no longer followed moves across the map (${shift.toFixed(1)}px)`,
  );
}

// The same follow, started from a bus's own popup on the route screen.
await trackPage.goto(`${URL}?line=R2`, { waitUntil: 'networkidle', timeout: 45_000 });
await trackPage.locator('.rtl-bus-body').first().waitFor({ timeout: 20_000 }).catch(() => {});
await trackPage.locator('.rtl-bus-body').first().click().catch(() => {});
await trackPage.waitForTimeout(800);
const popupTrack = trackPage.locator('[data-testid="bus-track"]');
check((await popupTrack.count()) > 0 && /Track this bus/.test(await popupTrack.innerText()), 'a bus popup offers Track');
if ((await popupTrack.count()) > 0) {
  await popupTrack.click();
  await trackPage.waitForTimeout(1500);
  check(
    (await trackPage.locator('[data-testid="tracking-pill"]').count()) > 0 &&
      /Stop tracking/.test(await popupTrack.innerText()),
    'tracking from the popup shows it is following',
  );
  await trackPage.locator('[data-testid="tracking-pill"] button').click();
  await trackPage.waitForTimeout(500);
  check(
    (await trackPage.locator('[data-testid="tracking-pill"]').count()) === 0 &&
      /Track this bus/.test(await popupTrack.innerText()),
    'the pill stops following and leaves the popup open',
  );
}
check(trackErrors.length === 0, `no page errors while tracking${trackErrors.length ? `: ${trackErrors[0]}` : ''}`);
await trackCtx.close();

// A trip is state, not a session: the address bar carries it, so a refresh comes
// back to it and the link works on somebody else's phone. The same params are
// what let the offline reload above land where it left off.
const linkCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const linkPage = await linkCtx.newPage();

const planTo = async (page, destination) => {
  await page.getByText('Where are you going?').click();
  await page.locator('input[placeholder="Where to?"]').fill(destination);
  await page.waitForTimeout(1600);
  await page.locator('button').filter({ hasText: '133 · 125 · 126' }).first().click();
  await page.waitForTimeout(6000);
};

await linkPage.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await linkPage.waitForTimeout(6000);
await planTo(linkPage, 'Dhiraagu');

// `URL` is taken by the base address above, so these read the query directly.
const query = (href) => href.split('?')[1] ?? '';
const planned = query(linkPage.url());
check(
  /(^|&)from=me(&|$)/.test(planned) && /(^|&)to=stop:/.test(planned),
  `the trip is in the address bar (${planned || 'no params'})`,
);

await linkPage.locator('button').filter({ hasText: /transfer|Direct/ }).first().click();
await linkPage.waitForTimeout(3000);
const shared = linkPage.url();
check(/(^|&)route=/.test(query(shared)), `the chosen trip is too (${query(shared) || 'no params'})`);

const guestCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const guestPage = await guestCtx.newPage();
await guestPage.goto(shared, { waitUntil: 'networkidle', timeout: 45_000 });
await guestPage.waitForTimeout(10_000);
const guestText = await guestPage.locator('body').innerText();
check(
  /All options/.test(guestText) && /BOARD/.test(guestText) && /GET OFF/.test(guestText),
  'a shared link opens the same trip on a device that has never seen it',
);
await guestCtx.close();

// The rider is somewhere else every time they open the app, and the same journey
// used to be filed under recents once per fix.
await linkPage.goto(URL.split('?')[0], { waitUntil: 'domcontentloaded' });
await linkPage.waitForTimeout(7000);
await linkCtx.setGeolocation({ latitude: 4.1912, longitude: 73.5389 });
await planTo(linkPage, 'Dhiraagu');

await linkPage.goto(URL.split('?')[0], { waitUntil: 'domcontentloaded' });
await linkPage.waitForTimeout(7000);
const recents = await linkPage.locator('button').filter({ hasText: 'from My location' }).count();
check(recents === 1, `the same trip is listed once under recents (${recents})`);
await linkCtx.close();

// Results must follow the clock. A rider who opens the app at 13:55 and waits
// for the 14:00 bus is the ordinary case, and the plan used to be computed once
// at mount — so 14:00 came and went with the departed bus still top of the list.
// The clock is driven rather than waited on, so this costs a second, not five
// minutes, and it exercises the real timers the app schedules.
const clockCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.1755, longitude: 73.5093 },
  permissions: ['geolocation'],
});
const clockPage = await clockCtx.newPage();
await clockPage.clock.install({ time: new Date('2026-08-26T08:55:00Z') }); // 13:55 in Malé
await clockPage.goto(URL, { waitUntil: 'networkidle', timeout: 45_000 });
await clockPage.clock.runFor(6000);
await clockPage.waitForTimeout(2000);

await clockPage.getByText('Where are you going?').click();
await clockPage.locator('input[placeholder="Where to?"]').fill('Dhiraagu');
await clockPage.clock.runFor(1600);
await clockPage.waitForTimeout(1200);
await clockPage.locator('button').filter({ hasText: '133 · 125 · 126' }).first().click();
await clockPage.clock.runFor(4000);
await clockPage.waitForTimeout(2500);

const departures = async () =>
  ((await clockPage.locator('body').innerText()).match(/\d{2}:\d{2} – \d{2}:\d{2}/g) ?? []).join();

const atFirstSight = await departures();
check(atFirstSight.length > 0, `itineraries planned at 13:55 (${atFirstSight || 'none'})`);

await clockPage.clock.runFor(60_000);
await clockPage.waitForTimeout(400);
const aMinuteLater = await departures();
check(
  aMinuteLater !== atFirstSight,
  `results follow the clock (13:55 "${atFirstSight}" -> 13:56 "${aMinuteLater}")`,
);
await clockCtx.close();

// Riding it, rather than reading about it. The rider is guided step by step, the
// fix moves them on where it can be trusted to, and the address bar carries the
// step so a phone that dies at the stop comes back to the same instruction.
//
// The rider is walked to the first stop by moving the fix, which is the part no
// unit test can prove: the app has to notice on its own and move the journey on
// without a tap. Boarding and alighting stay taps by design.
const navCtx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  geolocation: { latitude: 4.17873, longitude: 73.50953 }, // ~400 m north of City Square
  permissions: ['geolocation'],
});
const navPage = await navCtx.newPage();
const navErrors = [];
// Which stop the planner picks depends on the timetable at the moment this runs,
// so the stop to walk to is read back out of the instruction and looked up,
// rather than pinned to whichever one it chose the day this was written.
const stopCoords = new Map();
for (const route of rtlRoutes) {
  for (const stop of route.busRouteStopList ?? []) {
    if (!stopCoords.has(stop.name)) {
      stopCoords.set(stop.name, {
        latitude: Number(stop.latitude),
        longitude: Number(stop.longitude),
      });
    }
  }
}
navPage.on('pageerror', (e) => navErrors.push(`pageerror: ${e.message}`));

await navPage.goto(`${URL}?from=4.17873,73.50953,Test&to=stop:111`, {
  waitUntil: 'networkidle',
  timeout: 45_000,
});
await navPage.waitForTimeout(7000);
await navPage.locator('button').filter({ hasText: /transfer|Direct/ }).first().click();
await navPage.waitForTimeout(3000);

await navPage.getByRole('button', { name: 'Start journey' }).click();
await navPage.waitForTimeout(2500);

// The action lives in the sheet's own footer, out of the scrolling content, so
// it is in the same place whatever the instruction above it says.
const navAction = navPage.locator('div.absolute.inset-x-0.bottom-0.z-20 > div:last-child button').first();
const navHeading = () => navPage.locator('h2').first().innerText();
const navBody = () => navPage.locator('body').innerText();

const firstStep = await navHeading();
check(/^Walk to /.test(firstStep), `a started journey opens with the first instruction (${firstStep})`);
check(/step=walk-0/.test(navPage.url()), `the step is in the address bar (${query(navPage.url())})`);
check(/\d+ m away/.test(await navBody()), 'the rider is told how far off they are');

// Standing at the stop. Nothing is tapped: the app must see it.
const walkTarget = stopCoords.get(/^Walk to (.+)$/.exec(firstStep)?.[1]?.trim());
check(walkTarget !== undefined, `the stop being walked to is a real stop (${firstStep})`);
await navCtx.setGeolocation(walkTarget);
await navPage.waitForTimeout(3000);
check(/^Wait for /.test(await navHeading()), 'arriving on foot advances the journey by itself');
check(/step=wait-/.test(navPage.url()), 'and the address bar follows it');

// A reload mid-journey is a rider whose phone died at the stop.
const resumed = navPage.url();
await navPage.reload({ waitUntil: 'networkidle' });
await navPage.waitForTimeout(9000);
check(
  /^Wait for /.test(await navHeading()) && query(navPage.url()) === query(resumed),
  'a reload comes back to the same step of the same journey',
);

await navAction.click();
await navPage.waitForTimeout(1500);
check(/^Ride to /.test(await navHeading()), 'boarding is the rider\'s word, never the app\'s');
check(/stops? to go|Getting off here/.test(await navBody()), 'the ride counts the stops left');

// Tap through whatever remains — a transfer, a last walk — to the end.
//
// The fix has not moved since the first stop, which is the ordinary state of a
// phone in a pocket on a bus. Every step after a confirmed one is therefore
// measured from what the rider said, not from where the handset thinks it is:
// getting off at a transfer must leave them at that stop and metres from the
// next instruction, never kilometres away from it.
let wasRiding = false;
for (let i = 0; i < 8; i++) {
  if (/Done/.test(await navAction.innerText())) break;
  wasRiding = /^Ride to /.test(await navHeading());
  await navAction.click();
  await navPage.waitForTimeout(1500);
  if (wasRiding) {
    const after = await navBody();
    check(
      !/\d[\d.]* km away/.test(after),
      `getting off puts the rider at that stop, not where the fix was left (${
        /(\d[\d.]* (?:k?m) away)/.exec(after)?.[1] ?? 'no distance claimed'
      })`,
    );
  }
}
check(
  /You have reached your destination/.test(await navBody()),
  'the journey ends by saying so, and summarises the trip',
);

await navAction.click();
await navPage.waitForTimeout(1200);
check(
  /Start journey/.test(await navBody()) && !/step=/.test(navPage.url()),
  'finishing hands the trip back and clears the journey from the url',
);
// The basemap host 404s one glyph range at street zoom, which is upstream and
// not the app's to fix, so only errors the page itself raised are counted.
check(navErrors.length === 0, `no page errors while navigating${navErrors.length ? `: ${navErrors[0]}` : ''}`);
await navCtx.close();

await browser.close();
console.log(failures.length === 0 ? '\nAll checks passed.' : `\n${failures.length} failed.`);
process.exit(failures.length === 0 ? 0 : 1);
