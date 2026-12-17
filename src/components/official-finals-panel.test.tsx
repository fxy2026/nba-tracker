import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { EspnScoreboardView, EspnScoreGame } from "@/lib/espn-scoreboard";
import EspnScoreboard from "./EspnScoreboard";
import { lateReturnOffset } from "./OfficialLateReturnButton";
import { LookupReadingBoundary, captureBoxCompletionFocus, restoreBoxCompletionFocus, startOfficialDeadline, fetchOfficial, revealOfficialLookupFeedback, watchOfficialLookupReading, restoreLookupReading, captureLookupReading, safeLateReturnShift } from "./OfficialFinalsPanel";

import { canRecheckOfficialCard, isReturnedRecheckEnterRepeat, recheckTimerDelay, restoreOfficialRecheckKeyboardFocus } from "./OfficialFinalsPanel";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";

const flags = vi.hoisted(() => ({ locale: "zh" }));
vi.mock("./LocaleProvider", () => ({ useLocale: () => flags }));
vi.mock("./TeamLogo", () => ({ default: () => null }));

function event(id: string, tipoffUTC: string): EspnScoreGame {
  return {
    source: "espn", eventId: id, key: "espn:" + id, tipoffUTC, seasonYear: 2027,
    seasonType: 2, status: "final", statusText: "Final",
    sourceUrl: "https://www.espn.com/nba/game/_/gameId/" + id,
    home: { id: "10", abbreviation: "HOU", tricode: "HOU", name: "Houston", score: 102 },
    away: { id: "18", abbreviation: "NY", tricode: "NYK", name: "New York", score: 110 },
  };
}
const game = event("90001", "2026-12-15T01:30:00.000Z");
function view(games: EspnScoreGame[]): EspnScoreboardView {
  return { source: "espn", state: "ready", date: "2026-12-15", timeZone: "Asia/Singapore", retrievedAtUTC: "2026-12-15T13:00:00Z", games };
}
const show = (slate: EspnScoreboardView, supplemental = false) => renderToStaticMarkup(<EspnScoreboard view={slate} supplemental={supplemental} />);
beforeEach(() => { flags.locale = "zh"; });

it.each(["zh", "en"])("offers one independent Eastern day before the external cards without preloading (%s)", locale => {
  flags.locale = locale;
  const html = show(view([game, event("90002", "2026-12-15T02:30:00Z")]));
  const heading = locale === "zh" ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com";
  expect(html).toContain(heading);
  expect(html).toContain(locale === "zh" ? "美东 2026-12-14" : "2026-12-14 ET");
  expect(html.indexOf(heading)).toBeLessThan(html.indexOf("<article"));
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
  expect(html.match(/href="https:\/\/www\.espn\.com\//g)).toHaveLength(2);
  expect(html).not.toContain("/api/official-finals");
  expect(html).not.toContain("href=\"/game/");
  expect(html).not.toContain("www.nba.com");
});

it("separates two Eastern dates within one local date and never folds them into ESPN identities", () => {
  const html = show(view([game, event("90002", "2026-12-15T06:30:00Z")]), true);
  expect(html).toContain("美东 2026-12-14");
  expect(html).toContain("美东 2026-12-15");
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  expect(html).toContain("备用比分");
  expect(html).not.toContain("href=\"/game/");
});

it.each([
  { ...game, status: "live" as const }, { ...game, status: "scheduled" as const },
  { ...game, seasonType: 1 as const }, { ...game, seasonType: 3 as const },
  { ...game, tipoffUTC: "2026-12-14T01:30:00Z" },
  { ...game, tipoffUTC: "2026-12-15T14:30:00Z" },
])("does not offer a lookup for an ineligible or wrong-local-date card", row => {
  expect(show(view([row]))).not.toContain("aria-expanded");
});

it("offers a day exactly 14 Eastern dates ago but does not offer an expired day", () => {
  const before = view([game]);
  before.retrievedAtUTC = "2026-12-29T04:59:59Z";
  expect(show(before)).toContain("美东 2026-12-14");
  expect(show({ ...before, retrievedAtUTC: "2026-12-29T05:00:00Z" })).not.toContain("aria-expanded");
});

it.each([false, true])("rechecks the Eastern cutoff before an explicit request, even with an old render (box=%s)", async box => {
  const read = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", read);
  vi.useFakeTimers();
  try {
    const query = new URLSearchParams({ date: "2026-12-14" });
    if (box) query.set("gameId", "0022600362");
    const { signal } = new AbortController();
    vi.setSystemTime(new Date("2026-12-29T04:59:59.999Z"));
    expect(await fetchOfficial(query, signal)).toEqual({ ok: true });
    vi.setSystemTime(new Date("2026-12-29T05:00:00Z"));
    expect(await fetchOfficial(query, signal)).toBeNull();
    vi.setSystemTime(new Date("2026-12-14T04:59:59Z"));
    expect(await fetchOfficial(query, signal)).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith("/api/official-finals?" + query, {
      signal, credentials: "omit", cache: "no-store", redirect: "error",
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["zh", "en"])("offers a scoped card lookup for a regular-season final without a request (%s)", locale => {
  flags.locale = locale;
  const read = vi.fn();
  vi.stubGlobal("fetch", read);
  try {
    const other = { ...event("90002", "2026-12-15T02:30:00Z"), status: "live" as const };
    const html = show(view([game, other]));
    const title = locale === "zh" ? "查找本站技术统计" : "Find box score";
    const articles = html.match(/<article\b[\s\S]*?<\/article>/g) ?? [];
    expect(articles).toHaveLength(2);
    expect(articles[0]).toContain(title);
    expect(articles[0]).toContain("min-h-[44px]");
    expect(articles[0]).toMatch(/<button\b[^>]*\bme-8\b/);
    expect(articles[1]).not.toContain(title);
    expect(html).toContain(locale === "zh" ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com");
    expect(read).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  { active: true, hidden: true, shouldScroll: true },
  { active: true, hidden: false, shouldScroll: false },
  { active: false, hidden: true, shouldScroll: false },
])("only reveals obscured lookup feedback while the source still holds focus ($active, $hidden)", ({ active, hidden, shouldScroll }) => {
  const scrollIntoView = vi.fn(), focus = vi.fn();
  const rect = (top: number, bottom: number) => ({ left: 40, width: 200, height: bottom - top, top, bottom });
  const status = {
    hasAttribute: (name: string) => name === "data-official-card-feedback", getBoundingClientRect: () => rect(424, 460),
    contains: () => true,
  };
  const doc: { activeElement?: unknown; defaultView: object; documentElement: object; elementFromPoint: () => object } = {
    defaultView: { innerHeight: 900, getComputedStyle: () => ({ scrollPaddingTop: "132px", scrollPaddingBottom: "56px" }) },
    documentElement: {}, elementFromPoint: () => ({}),
  };
  const trigger = {
    ownerDocument: doc, isConnected: true, nextElementSibling: status,
    getBoundingClientRect: () => hidden ? rect(35, 79) : rect(380, 424), contains: () => true, scrollIntoView, focus,
  };
  doc.activeElement = active ? trigger : {};
  revealOfficialLookupFeedback(trigger as unknown as HTMLButtonElement);
  expect(focus).not.toHaveBeenCalled();
  if (shouldScroll) expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "center", inline: "nearest", behavior: "instant" });
  else expect(scrollIntoView).not.toHaveBeenCalled();
});

function readingSession() {
  const listeners = new Map<string, EventListener>();
  const host = {
    scrollY: 100, innerWidth: 800, document: { documentElement: { clientWidth: 785, clientHeight: 600 } }, performance: { now: () => 100 },
    addEventListener(type: string, listener: EventListener) { listeners.set(type, listener); },
    removeEventListener(type: string) { listeners.delete(type); },
  };
  const guard = watchOfficialLookupReading(host as unknown as Window);
  const emit = (type: string, event = {}) => {
    listeners.get(type)?.({ type, isTrusted: true, ...event } as Event);
  };
  const move = () => { host.scrollY += 25; };
  const scroll = () => { move(); emit("scroll"); };
  return { guard, emit, move, scroll, listeners };
}
it.each([
  ["wheel", { deltaY: 25 }],
  ["touchmove", { touches: [{ clientY: 50 }] }],
  ["keydown", { key: "ArrowDown" }],
] as const)("gives up only the focus opportunity after actual %s scrolling", (type, event) => {
  const { emit, guard, scroll, listeners } = readingSession();
  emit(type, event);
  expect(guard.canFocus()).toBe(true);
  scroll();
  expect(guard.canFocus()).toBe(false);
  expect(listeners.size).toBe(0);
});
it.each([
  ["scroll", {}],
  ["touchstart", {}],
  ["wheel", { deltaY: 25, isTrusted: false }],
  ["keydown", { key: "Tab" }],
  ["keydown", { key: "ArrowDown", defaultPrevented: true }],
  ["wheel", { deltaX: 25, deltaY: 0 }],
] as const)("preserves normal lookup after non-scroll input %s", (type, event) => {
  const { emit, guard, scroll, listeners } = readingSession();
  emit(type, event);
  scroll();
  expect(guard.canFocus()).toBe(true);
  guard.stop();
  expect(listeners.size).toBe(0);
});

it("recognizes a single compositor wheel step already applied before its notification", () => {
  const { guard, emit, move, listeners } = readingSession();
  move();
  emit("wheel", { deltaY: 25 });
  expect(guard.canFocus()).toBe(false);
  expect(listeners.size).toBe(0);
});

it.each([
  { x: 793, release: false, invalidates: true },
  { x: 745, release: false, invalidates: false },
  { x: 793, release: true, invalidates: false },
])("only treats active classic scrollbar input as a reading move ($x, $release)", ({ x, release, invalidates }) => {
  const { guard, emit, scroll } = readingSession();
  emit("pointerdown", { pointerType: "mouse", button: 0, clientX: x, clientY: 55 });
  expect(guard.canFocus()).toBe(true);
  if (release) emit("pointerup");
  scroll();
  expect(guard.canFocus()).toBe(!invalidates);
});

it("does not use a page-only position change as evidence for a later wheel", () => {
  const { guard, emit, scroll } = readingSession();
  scroll();
  emit("wheel", { deltaY: 25 });
  expect(guard.canFocus()).toBe(true);
});

it.each([{ after: 315, delta: 0 }, { after: 565, delta: 250 }, { after: 200, delta: -115 }])(
  "compensates only the selected card's residual layout shift ($delta)", ({ after, delta }) => {
    const scrollBy = vi.fn();
    const card = { isConnected: true, getBoundingClientRect: () => ({ top: after }) };
    restoreLookupReading({ card: card as unknown as HTMLElement, top: 315 }, { scrollBy } as unknown as Window);
    if (delta) expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: delta, behavior: "instant" });
    else expect(scrollBy).not.toHaveBeenCalled();
  },
);

it.each([
  { top: -900, bottom: -350, y: 1200, edge: "bottom", expected: -350 },
  { top: 746, bottom: 980, y: 44, edge: undefined, expected: undefined },
  { top: 375, bottom: 620, y: 0, edge: undefined, expected: undefined },
  { top: 310, bottom: 555, y: 208, edge: "card", expected: 310 },
])("chooses the current reading anchor at viewport scroll $y ($edge)", ({ top, bottom, y, edge, expected }) => {
  const card = { getBoundingClientRect: () => ({ top, bottom, height: bottom - top, width: 270 }) };
  const section = { querySelectorAll: () => [card], getBoundingClientRect: () => ({ bottom: bottom + 20 }) };
  const anchor = captureLookupReading(section as unknown as HTMLElement, y, 100, 765);
  expect(anchor?.top).toBe(edge === "bottom" ? expected! + 20 : expected);
  expect(anchor?.card).toBe(edge === "bottom" ? section : edge === "card" ? card : undefined);
});
it("repairs movement of the section end even when expansion does not move its start", () => {
  const scrollBy = vi.fn();
  const card = { isConnected: true, getBoundingClientRect: () => ({ top: -1900, bottom: 78 }) };
  restoreLookupReading({ card: card as unknown as HTMLElement, top: -402, edge: "bottom" }, { scrollBy } as unknown as Window);
  expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: 480, behavior: "instant" });
});

it.each([1, 20, 45, 71])("preserves content below an unreadable trailing strip of %ipx, even with section padding", sliver => {
  const top = 100, bottom = top + sliver;
  const card = { getBoundingClientRect: () => ({ top: bottom - 246, bottom, width: 280 }) };
  const section = { querySelectorAll: () => [card], getBoundingClientRect: () => ({ bottom: bottom + 120 }) };
  const anchor = captureLookupReading(section as unknown as HTMLElement, 1600, top, 765);
  expect(anchor).toMatchObject({ card: section, edge: "bottom", top: bottom + 120 });
});

it.each(["valid", "score", "repeat live", "expired", "source", "zone"] as const)(
  "requires the original fresh and unique ESPN card for a recheck (%s)", kind => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(kind === "expired" ? "2026-12-30T17:00:00Z" : "2026-12-15T14:00:00Z"));
      const card = structuredClone(game), current = view([card]);
      const final: NbaPublicFinal = {
        nbaGameId: "0022600362", phase: "regular", season: "2026-27", gameDate: "2026-12-14",
        gameDateTimeUTC: card.tipoffUTC,
        away: { teamId: 1610612752, tricode: "NYK", score: 110, periodPoints: [25, 25, 30, 30] },
        home: { teamId: 1610612745, tricode: "HOU", score: 102, periodPoints: [25, 25, 25, 27] },
      };
      const offer = { key: card.key, sourceUrl: card.sourceUrl, date: current.date, zone: current.timeZone, final, expires: 100 };
      if (kind === "score") card.home.score = 103;
      if (kind === "source") card.sourceUrl = null;
      if (kind === "zone") current.timeZone = "UTC";
      if (kind === "repeat live") current.games.push({ ...card, key: "espn:90002", eventId: "90002", status: "live" });
      expect(canRecheckOfficialCard(offer, current, card)).toBe(kind === "valid");
    } finally { vi.useRealTimers(); }
  },
);

it("rearms an early expiry wake and expires exactly at or after the deadline", () => {
  expect(recheckTimerDelay(30000, 29999.75)).toBe(1);
  expect(recheckTimerDelay(30000, 30000)).toBe(0);
  expect(recheckTimerDelay(30000, 75000)).toBe(0);
});

it("keeps the late return over unused viewport space and away from visible controls", () => {
  const dock = { left: 100, right: 355, top: 678, bottom: 724 };
  expect(lateReturnOffset(dock, [{ left: 0, right: 375, top: 756, bottom: 812 }], 128)).toBe(0);
  expect(lateReturnOffset(dock, [{ left: 280, right: 375, top: 680, bottom: 728 }], 128)).toBe(58);
  expect(lateReturnOffset(dock, [{ left: 0, right: 375, top: 0, bottom: 812 }], 128)).toBeNull();
  expect(lateReturnOffset(dock, [], 700)).toBeNull();
  expect(lateReturnOffset({ ...dock, top: 688, bottom: 732 }, [
    { left: 0, right: 375, top: 617, bottom: 631 },
    { left: 0, right: 375, top: 724, bottom: 916 },
  ], 128)).toBe(16);
});

it("chooses an uncluttered repeat-tap landing inside the original card visibility window", () => {
  const blockers = [{ top: 680, bottom: 730 }, { top: 770, bottom: 790 }];
  expect(safeLateReturnShift(0, -100, 90, 710, blockers)).toBe(-55);
  expect(safeLateReturnShift(0, -12, 12, 710, blockers)).toBeNull();
  expect(safeLateReturnShift(-5, -40, 40, 710, [])).toBe(-5);
});

it("uses the measured lower dock strip without encroaching on the bottom navigation", () => {
  const dock = { left: 212, right: 363, top: 688, bottom: 732 };
  const surrounding = [
    { left: 0, right: 375, top: 0, bottom: 694 },
    { left: 0, right: 375, top: 755, bottom: 812 },
  ];
  expect(lateReturnOffset(dock, surrounding, 116)).toBeNull();
  expect(lateReturnOffset(dock, surrounding, 116, 747)).toBe(-14);
  expect(lateReturnOffset(dock, surrounding, 116, 745)).toBeNull();
});

function keyboardRecheckFixture({
  buttonTop = 124, pageY = 600, height = 812, viewportTop = 0, viewportHeight = height,
  connected = true, disabled = false, hidden = false, inert = false, focusAccepted = true,
}: {
  buttonTop?: number; pageY?: number; height?: number; viewportTop?: number; viewportHeight?: number;
  connected?: boolean; disabled?: boolean; hidden?: boolean; inert?: boolean; focusAccepted?: boolean;
} = {}) {
  const scrollBy = vi.fn();
  const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 24, right: 224, height, width: 200 });
  const header = { getBoundingClientRect: () => rect(0, 48) };
  const date = { getBoundingClientRect: () => rect(48, 66) };
  const bottom = { getBoundingClientRect: () => rect(height - 56, 56) };
  const doc = {
    hidden, activeElement: null as unknown, documentElement: {},
    querySelector(selector: string) { return selector.includes("sticky-offset") ? date : selector.includes("safe-area-top") ? header : bottom; },
    scrollingElement: { scrollHeight: 2200 },
    defaultView: {
      innerHeight: height, innerWidth: 390, scrollY: pageY, scrollBy,
      visualViewport: { offsetTop: viewportTop, offsetLeft: 0, height: viewportHeight, width: 390 },
      getComputedStyle: () => ({ visibility: "visible", scrollPaddingTop: "64px", scrollPaddingBottom: "68px" }),
    },
  };
  const focus = vi.fn(() => { if (focusAccepted) doc.activeElement = source; });
  const source = {
    ownerDocument: doc, isConnected: connected, disabled, closest: () => inert ? {} : null,
    getBoundingClientRect: () => rect(buttonTop, 44), focus,
  } as unknown as HTMLButtonElement;
  vi.stubGlobal("getComputedStyle", () => ({ position: "sticky", top: "48px" }));
  return { source, focus, scrollBy };
}

it.each([
  [84, -36], [63, -57], [49, -71], [124, 0], [720, 26],
])("returns keyboard focus and only compensates the actual obstruction at y=%i", (buttonTop, shift) => {
  const { source, focus, scrollBy } = keyboardRecheckFixture({ buttonTop });
  try {
    restoreOfficialRecheckKeyboardFocus(source);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    if (shift) expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: shift, behavior: "instant" });
    else expect(scrollBy).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it.each([
  { pageY: 20, buttonTop: 49 },
  { viewportTop: 60, viewportHeight: 160 },
  { connected: false },
  { disabled: true },
  { hidden: true },
  { inert: true },
])("does not move focus or scroll if a keyboard return is not possible (%j)", setup => {
  const { source, focus, scrollBy } = keyboardRecheckFixture(setup);
  try {
    restoreOfficialRecheckKeyboardFocus(source);
    expect(focus).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});

it("does not adjust scrolling if the original card button rejects focus", () => {
  const { source, focus, scrollBy } = keyboardRecheckFixture({ buttonTop: 84, focusAccepted: false });
  try {
    restoreOfficialRecheckKeyboardFocus(source);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(scrollBy).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});


it("remeasures after layout instead of committing an obsolete compensation", () => {
  const { source, focus, scrollBy } = keyboardRecheckFixture({ buttonTop: 84 });
  const scheduled: Array<() => void> = [];
  const bounds = source.getBoundingClientRect();
  try {
    expect(restoreOfficialRecheckKeyboardFocus(source, run => scheduled.push(run))).toBe(true);
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
    expect(scrollBy).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
    source.getBoundingClientRect = () => ({ ...bounds, top: 69, bottom: 113 });
    scheduled[0]();
    expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: -51, behavior: "instant" });
  } finally { vi.unstubAllGlobals(); }
});

it("does not pull the reader back if focus moved before correction", () => {
  const { source, scrollBy } = keyboardRecheckFixture({ buttonTop: 84 });
  const scheduled: Array<() => void> = [];
  try {
    expect(restoreOfficialRecheckKeyboardFocus(source, run => scheduled.push(run))).toBe(true);
    Object.defineProperty(source.ownerDocument, "activeElement", { value: null });
    scheduled[0]();
    expect(scrollBy).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});


it("recognizes only the trusted repeat aimed at the original Enter return button", () => {
  const source = {} as HTMLButtonElement, other = {} as HTMLButtonElement;
  const carriedEnter = { target: source, key: "Enter", repeat: true, isTrusted: true };
  expect(isReturnedRecheckEnterRepeat(source, carriedEnter)).toBe(true);
  expect(isReturnedRecheckEnterRepeat(null, carriedEnter)).toBe(false);
  expect(isReturnedRecheckEnterRepeat(source, { ...carriedEnter, target: other })).toBe(false);
  expect(isReturnedRecheckEnterRepeat(source, { ...carriedEnter, key: "Shift" })).toBe(false);
  expect(isReturnedRecheckEnterRepeat(source, { ...carriedEnter, repeat: false })).toBe(false);
  expect(isReturnedRecheckEnterRepeat(source, { ...carriedEnter, isTrusted: false })).toBe(false);
});

it.each([
  [false, "2026-12-29T05:00:00.000Z", true],
  [true, "2026-12-29T04:59:59.999Z", true],
  [true, "2026-12-29T05:00:00.000Z", false],
])("checks completed JSON against ET expiry (single=%s, time=%s)", async (single, completedAt, valid) => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-29T04:59:59.500Z"));
    let finish!: (value: object) => void;
    const body = new Promise<object>(resolve => { finish = resolve; });
    const json = vi.fn(() => body);
    const upstream = vi.fn().mockResolvedValue({ ok: true, redirected: false, json });
    vi.stubGlobal("fetch", upstream);
    const params = new URLSearchParams({ date: "2026-12-14" });
    if (single) params.set("gameId", "0022600361");
    const reading = fetchOfficial(params, new AbortController().signal);
    await Promise.resolve();
    expect(json).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date(completedAt));
    finish({ valid: true });
    expect(await reading).toEqual(valid ? { valid: true } : null);
    if (!valid) expect(await fetchOfficial(params, new AbortController().signal)).toBeNull();
    expect(upstream).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([
  [false, 20_000, true], [false, 22_000, false],
  [true, 22_930, true], [true, 24_585, true], [true, 29_000, true], [true, 30_000, false],
])("keeps the active request only within its own budget (single=%s, time=%s)", (single, receivedAt, accepts) => {
  vi.useFakeTimers();
  try {
    const controller = new AbortController();
    const fallback = vi.fn(() => controller.abort());
    const deadline = startOfficialDeadline(single, fallback);
    vi.advanceTimersByTime(receivedAt);
    expect(deadline.check()).toBe(accepts);
    expect(controller.signal.aborted).toBe(!accepts);
    deadline.stop();
    vi.advanceTimersByTime(40_000);
    expect(fallback).toHaveBeenCalledTimes(accepts ? 0 : 1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("blocks a late body even when the timer has not yet run", () => {
  vi.useFakeTimers();
  const now = vi.spyOn(performance, "now").mockReturnValue(50);
  try {
    const expired = vi.fn();
    const deadline = startOfficialDeadline(true, expired);
    now.mockReturnValue(30_050);
    expect(deadline.check()).toBe(false);
    expect(expired).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    now.mockRestore();
    vi.useRealTimers();
  }
});

it.each([
  ["visible-next", true, true, true, 185],
  ["already-visible", true, true, true, 0],
  ["offscreen", false, true, true, 0],
  ["earlier", true, false, true, 0],
  ["changed", true, true, false, 0],
  ["pointer", true, true, true, 0],
] as const)("protects only an unchanged visible later keyboard target on box completion (%s)", (mode, visible, after, same, delta) => {
  class LocalElement {}
  vi.stubGlobal("HTMLElement", LocalElement);
  vi.stubGlobal("Node", { DOCUMENT_POSITION_FOLLOWING: 4 });
  try {
    const scrollBy = vi.fn(), focus = vi.fn();
    const doc = {
      hidden: false, documentElement: {}, activeElement: null as unknown, defaultView: {
        innerHeight: 812,
        getComputedStyle: (node: unknown) => node === doc.documentElement
          ? { scrollPaddingTop: "80px", scrollPaddingBottom: "12px" } : { outlineOffset: "3px", outlineWidth: "3px" },
        scrollBy,
      },
      querySelector: (selector: string) => selector === "nav.safe-area-bottom"
        ? { getBoundingClientRect: () => ({ top: 761, bottom: 812, height: 51 }) } : null,
    };
    let y = visible ? 690 : 810;
    const target = Object.assign(new LocalElement(), { ownerDocument: doc, isConnected: true, focus,
      matches: () => mode !== "pointer", getBoundingClientRect: () => ({ top: y, bottom: y + 44, height: 44, width: 120 }),
    });
    doc.activeElement = target;
    const region = { ownerDocument: doc, contains: () => false, compareDocumentPosition: () => after ? 4 : 2 };
    const snap = captureBoxCompletionFocus(region as unknown as HTMLElement);
    expect(Boolean(snap)).toBe(visible && after && mode !== "pointer");
    y = mode === "already-visible" ? 690 : 896;
    if (!same) doc.activeElement = {};
    if (snap) restoreBoxCompletionFocus(snap);
    expect(scrollBy.mock.calls).toEqual(delta ? [[{ top: delta, behavior: "instant" }]] : []);
    expect(focus).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([[-2, true], [-18, true], [1, false]])("uses the actual bottom bar, not the scroll margin (outline gap %s)", (gap, visible) => {
  class LocalElement {}
  vi.stubGlobal("HTMLElement", LocalElement);
  vi.stubGlobal("Node", { DOCUMENT_POSITION_FOLLOWING: 4 });
  try {
    const scrollBy = vi.fn();
    const doc = { hidden: false, documentElement: {}, activeElement: null as unknown,
      defaultView: { innerHeight: 812, scrollBy, getComputedStyle: (node: unknown) => node === doc.documentElement
        ? { scrollPaddingTop: "80px", scrollPaddingBottom: "68px" } : { outlineOffset: "3px", outlineWidth: "3px" } },
      querySelector: (selector: string) => selector === "nav.safe-area-bottom"
        ? { getBoundingClientRect: () => ({ top: 755, bottom: 812, height: 57 }) } : selector === "nav.safe-area-top"
          ? { getBoundingClientRect: () => ({ top: 0, bottom: 64, height: 64 }) } : null,
    };
    let y = 755 + gap - 50;
    const target = Object.assign(new LocalElement(), { ownerDocument: doc, isConnected: true,
      matches: () => true, getBoundingClientRect: () => ({ top: y, bottom: y + 44, width: 90, height: 44 }),
    });
    doc.activeElement = target;
    const snapshot = captureBoxCompletionFocus({ ownerDocument: doc, contains: () => false, compareDocumentPosition: () => 4 } as unknown as HTMLElement);
    expect(Boolean(snapshot)).toBe(visible);
    if (snapshot) {
      restoreBoxCompletionFocus(snapshot);
      expect(scrollBy).not.toHaveBeenCalled();
      y += 400;
      restoreBoxCompletionFocus(snapshot);
      expect(scrollBy.mock.calls).toEqual([[{ top: 411 + gap, behavior: "instant" }]]);
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ["busy", "ready", true, 60], ["busy", "error", true, 60], ["busy", "failed", true, 60],
  ["busy", "error", true, 0], ["busy", "closed", true, 60], ["busy", "idle", true, 60],
  ["error", "busy", true, 60], ["busy", "error", false, 60],
] as const)("preserves focus on eligible committed single-game transitions %s → %s (box=%s, growth=%s)", (before, after, box, growth) => {
  class LocalElement {}
  vi.stubGlobal("HTMLElement", LocalElement);
  vi.stubGlobal("Node", { DOCUMENT_POSITION_FOLLOWING: 4 });
  try {
    const scrollBy = vi.fn();
    const doc = { hidden: false, documentElement: {}, activeElement: null as unknown,
      defaultView: { innerHeight: 812, scrollBy, getComputedStyle: (node: unknown) => node === doc.documentElement
        ? { scrollPaddingTop: "80px", scrollPaddingBottom: "68px" } : { outlineOffset: "3px", outlineWidth: "3px" } },
      querySelector: (selector: string) => selector === "nav.safe-area-bottom"
        ? { getBoundingClientRect: () => ({ top: 755, bottom: 812, height: 57 }) } : null,
    };
    let y = 703;
    const target = Object.assign(new LocalElement(), { ownerDocument: doc, isConnected: true,
      matches: () => true, getBoundingClientRect: () => ({ top: y, bottom: y + 44, width: 90, height: 44 }),
    });
    doc.activeElement = target;
    const region = { ownerDocument: doc, contains: () => false, compareDocumentPosition: () => 4 } as unknown as HTMLElement;
    const common = { children: null, box: box ? { current: region } : undefined };
    const previous = { ...common, change: before };
    const boundary = new LookupReadingBoundary({ ...common, change: after });
    const snapshot = boundary.getSnapshotBeforeUpdate(previous);
    y += growth;
    boundary.componentDidUpdate(previous, {}, snapshot);
    const completes = box && before === "busy" && ["ready", "error", "failed"].includes(after);
    expect(scrollBy.mock.calls).toEqual(completes && growth ? [[{ top: growth + 9, behavior: "instant" }]] : []);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  ["corner moves behind float", 500, 241, 324, 61],
  ["actual pre-render edge is visible", 500, 265, 324, 61],
  ["hidden float appears after correction", 500, 241, 390, 127],
  ["hidden float does not reserve space without displacement", 500, 241, 324, 0],
  ["left link remains clear", 132, 241, 324, 0],
  ["already under float", 500, 324, 420, 0],
  ["no float at narrow breakpoint", 500, 241, 324, 0],
] as const)("keeps the focused target clear of the floating corner: %s", (mode, right, initialY, settledY, expected) => {
  class LocalElement {}
  vi.stubGlobal("HTMLElement", LocalElement);
  vi.stubGlobal("Node", { DOCUMENT_POSITION_FOLLOWING: 4 });
  try {
    const scrollBy = vi.fn();
    const hidden = mode.startsWith("hidden");
    const float = { offsetWidth: 44, offsetHeight: 44,
      getBoundingClientRect: () => mode.startsWith("no float") ? {width:0, height:0}
        : { top: 305, bottom: 349, left: 495, right: 539, width: 44, height: 44 },
    };
    const doc = { hidden: false, documentElement: {}, activeElement: null as unknown,
      defaultView: { innerHeight: 400, innerWidth: 555, scrollBy, getComputedStyle: (node: unknown) => node === float ? { position: "fixed", right: "16px", bottom: "51px" } : node === doc.documentElement
        ? { scrollPaddingTop: "60px", scrollPaddingBottom: hidden ? "32px" : "0px" } : { outlineOffset: "3px", outlineWidth: "3px" } },
      querySelector: (selector: string) => selector.includes("Back to top") && selector.includes(hidden ? 'aria-hidden="true"' : 'aria-hidden="false"') ? float : null,
    };
    let y: number = initialY;
    const target = Object.assign(new LocalElement(), { ownerDocument: doc, isConnected: true, matches: () => true,
      getBoundingClientRect: () => ({ top: y, bottom: y + 33, left: 12, right, width: right - 12, height: 33 }),
    });
    doc.activeElement = target;
    const snapshot = captureBoxCompletionFocus({ ownerDocument: doc, contains: () => false, compareDocumentPosition: () => 4 } as unknown as HTMLElement);
    y = settledY;
    if (snapshot) restoreBoxCompletionFocus(snapshot);
    expect(scrollBy.mock.calls).toEqual(expected ? [[{ top: expected, behavior: "instant" }]] : []);
  } finally {
    vi.unstubAllGlobals();
  }
});
