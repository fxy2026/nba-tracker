import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EspnScoreboardView } from "@/lib/espn-scoreboard";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import { claimLateOfficialCardReturn, offerLateOfficialCardReturn, takeOfficialCardReturn, trackOfficialCardReturn } from "./official-card-return";

const origin = "https://example.test/?date=2026-12-14&tz=America%2FNew_York";
const player = "https://example.test/player/201939";
const base = { key: "origin", index: 0, url: origin };
const visit = { key: "destination", index: 1, url: player };
const official: NbaPublicFinal = {
  nbaGameId: "0022600361", season: "2026-27", phase: "regular", gameDate: "2026-12-14",
  gameDateTimeUTC: "2026-12-15T01:30:00Z",
  away: { teamId: 1610612744, tricode: "GSW", score: 129, periodPoints: [32, 32, 32, 33] },
  home: { teamId: 1610612763, tricode: "MEM", score: 135, periodPoints: [33, 34, 34, 34] },
};
function scoreboard(): EspnScoreboardView {
  return {
    source: "espn", state: "ready", date: "2026-12-14", timeZone: "America/New_York", retrievedAtUTC: "2026-12-15T06:00:00Z",
    games: [{
      key: "espn:1", eventId: "1", source: "espn", tipoffUTC: official.gameDateTimeUTC, seasonYear: 2027,
      seasonType: 2, status: "final", statusText: "", sourceUrl: "https://www.espn.com/nba/game/_/gameId/1",
      away: { id: "9", tricode: "GSW", abbreviation: "GSW", name: "Warriors", score: 129 },
      home: { id: "29", tricode: "MEM", abbreviation: "MEM", name: "Grizzlies", score: 135 },
    }],
  };
}
type Entry = typeof base;
let nav: { currentEntry: Entry; addEventListener: (type: string, fn: (event: unknown) => void) => void; removeEventListener: () => void };
let onEntryChange: ((event: unknown) => void) | undefined;
type Input = { isTrusted: boolean; type?: string; key?: string };
const inputListeners = new Map<string, Set<(event: Input) => void>>();
function onInput(event: Input) {
  for (const listener of inputListeners.get(event.type ?? "pointerdown") ?? []) listener(event);
}
const types = ["pointerdown", "keydown", "wheel", "touchstart", "focusin"] as const;
let onNavigate: ((event: unknown) => void) | undefined;
function go(next: Entry, navigationType: string, isTrusted = true) {
  const from = nav.currentEntry;
  nav.currentEntry = next;
  onEntryChange?.({ from, navigationType, isTrusted });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onEntryChange = onNavigate = undefined;
  inputListeners.clear();
  nav = {
    currentEntry: base,
    addEventListener: (type, fn) => { if (type === "currententrychange") onEntryChange = fn; if (type === "navigate") onNavigate = fn; },
    removeEventListener: (type?: string) => { if (type === "currententrychange") onEntryChange = undefined; if (type === "navigate") onNavigate = undefined; },
  };
  vi.stubGlobal("location", new URL(origin));
  vi.stubGlobal("window", { navigation: nav, location, setTimeout, clearTimeout, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("document", {
    addEventListener: (type: string, fn: (event: Input) => void) => {
      if (!inputListeners.has(type)) inputListeners.set(type, new Set());
      inputListeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event: Input) => void) => { inputListeners.get(type)?.delete(fn); },
  });
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function arm() {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  go(visit, "push");
}
function back() { go(base, "traverse"); }
const inRange = () => true;

it("returns the original final once after a direct push and backward traversal", () => {
  arm();
  expect(takeOfficialCardReturn(scoreboard(), inRange)).toBeNull();
  back();
  // A different-date render must not consume a delayed matching view.
  expect(takeOfficialCardReturn({ ...scoreboard(), date: "2026-12-13" }, inRange)).toBeNull();
  expect(takeOfficialCardReturn(scoreboard(), inRange)).toBe("espn:1");
  expect(takeOfficialCardReturn(scoreboard(), inRange)).toBeNull();
});

it.each(["score", "duplicate", "source", "expiry", "status"] as const)(
  "does not locate a final after a %s change", (kind) => {
    arm();
    back();
    const current = scoreboard();
    const game = current.games[0];
    if (kind === "score") game.away.score = 131;
    if (kind === "status") game.status = "live";
    if (kind === "source") game.sourceUrl = null;
    if (kind === "duplicate") current.games.unshift({ ...game, key: "espn:2", eventId: "2", status: "live" });
    expect(takeOfficialCardReturn(current, () => kind !== "expiry")).toBeNull();
    expect(takeOfficialCardReturn(scoreboard(), inRange)).toBeNull();
  },
);

it.each(["wrong-destination", "wrong-entry", "second-route", "untrusted", "refresh", "timeout", "user-input"] as const)(
  "does not take over history after %s", (kind) => {
    if (kind === "wrong-destination") {
      const view = scoreboard();
      trackOfficialCardReturn(view, view.games[0], official, player);
      go({ ...visit, url: "https://example.test/player/2544" }, "push");
    } else arm();
    if (kind === "second-route") go({ key: "third", index: 2, url: "https://example.test/team/GSW" }, "push");
    if (kind === "refresh") go(visit, "reload");
    if (kind === "wrong-entry") go({ ...base, key: "another-entry" }, "traverse");
    else if (kind === "untrusted") go(base, "traverse", false);
    else back();
    if (kind === "user-input") onInput({ isTrusted: true });
    if (kind === "timeout") vi.advanceTimersByTime(15001);
    expect(takeOfficialCardReturn(scoreboard(), inRange)).toBeNull();
  },
);

it.each(["before-push", "before-restore"] as const)("survives same-entry replacement %s", (when) => {
  const view = scoreboard();
  const initial = { ...base };
  nav.currentEntry = initial;
  trackOfficialCardReturn(view, view.games[0], official, player);
  if (when === "before-push") {
    initial.index = -1; // The browser disposes the replaced object, not the entry key.
    go({ ...base }, "replace");
  }
  go(visit, "push");
  back();
  if (when === "before-restore") go({ ...base }, "replace");
  expect(takeOfficialCardReturn(view, inRange)).toBe("espn:1");
});

it("accepts an original player push after a slow but bounded 4.2 seconds", () => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  vi.advanceTimersByTime(4200);
  go(visit, "push");
  back();
  expect(takeOfficialCardReturn(view, inRange)).toBe("espn:1");
});

it.each(["before-push", "before-restore"] as const)("checks elapsed time %s if a due timer has not run", (when) => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  if (when === "before-restore") { go(visit, "push"); back(); }
  const elapsed = vi.spyOn(performance, "now").mockReturnValue(when === "before-push" ? 45001 : 15001);
  try {
    if (when === "before-push") { go(visit, "push"); back(); }
    expect(takeOfficialCardReturn(view, inRange)).toBeNull();
  } finally {
    elapsed.mockRestore();
  }
});

it("does not confuse a canceled pending push and a later independent visit", () => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  onInput({ isTrusted: true, type: "keydown", key: "Escape" });
  go(visit, "push");
  back();
  expect(takeOfficialCardReturn(view, inRange)).toBeNull();
  // Another click starts its own independent, verified attempt.
  arm();
  back();
  expect(takeOfficialCardReturn(view, inRange)).toBe("espn:1");
});

it("uses the exact destination abort signal, not a previous history action's error", () => {
  const view = scoreboard();
  const replacement = new AbortController(), push = new AbortController();
  trackOfficialCardReturn(view, view.games[0], official, player);
  onNavigate?.({ isTrusted: true, navigationType: "replace", destination: { url: origin }, signal: replacement.signal });
  replacement.abort();
  onNavigate?.({ isTrusted: true, navigationType: "push", destination: { url: player }, signal: push.signal });
  push.abort();
  go(visit, "push");
  back();
  expect(takeOfficialCardReturn(view, inRange)).toBeNull();
});

it("can restore after a 26.2s navigation and a 6.6s wait for the return card", () => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  vi.advanceTimersByTime(26200);
  go(visit, "push");
  vi.advanceTimersByTime(1000);
  back();
  vi.advanceTimersByTime(6600);
  expect(takeOfficialCardReturn(view, inRange)).toBe("espn:1");
});

it.each([
  { phase: "before-push", limit: 45000 },
  { phase: "while-away", limit: 120000 },
  { phase: "before-restore", limit: 15000 },
])("expires at the $phase limit even if the timer callback has not run", ({ phase, limit }) => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  if (phase !== "before-push") go(visit, "push");
  if (phase === "before-restore") back();
  const delayedClock = vi.spyOn(performance, "now").mockReturnValue(limit);
  try {
    if (phase === "before-push") go(visit, "push");
    if (phase !== "before-restore") back();
    expect(takeOfficialCardReturn(view, inRange)).toBeNull();
  } finally {
    delayedClock.mockRestore();
  }
});

it("allows a 44.999s push, 119.999s player stay and 14.999s return without expiring the next phase", () => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  vi.advanceTimersByTime(44999);
  go(visit, "push");
  vi.advanceTimersByTime(119999);
  back();
  vi.advanceTimersByTime(14999);
  expect(takeOfficialCardReturn(view, inRange)).toBe("espn:1");
});

it("discards a pending activation on user input even late in the slow interval", () => {
  const view = scoreboard();
  trackOfficialCardReturn(view, view.games[0], official, player);
  vi.advanceTimersByTime(25000);
  onInput({ isTrusted: true, type: "pointerdown" });
  go(visit, "push");
  back();
  expect(takeOfficialCardReturn(view, inRange)).toBeNull();
});

it("hands off a minimal by-value official identity once, only after the exact trusted return", () => {
  const snapshot = structuredClone(official);
  const withExtras = Object.assign(snapshot, { source: { url: "omit" }, players: [{ name: "omit" }] });
  Object.assign(snapshot.away, { players: [{ personId: 1 }] });
  const view = scoreboard(), recheck = vi.fn();
  trackOfficialCardReturn(view, view.games[0], withExtras, player);
  snapshot.nbaGameId = "0022600362";
  snapshot.away.periodPoints[0] = 99;
  go(visit, "push");
  expect(takeOfficialCardReturn(view, inRange, recheck)).toBeNull();
  back();
  expect(takeOfficialCardReturn(view, inRange, recheck)).toBe("espn:1");
  expect(recheck).toHaveBeenCalledExactlyOnceWith(official);
  expect(recheck.mock.calls[0][0]).not.toBe(official);
  expect(recheck.mock.calls[0][0].away.periodPoints).not.toBe(official.away.periodPoints);
  expect(takeOfficialCardReturn(view, inRange, recheck)).toBeNull();
  expect(recheck).toHaveBeenCalledTimes(1);
});

it.each([
  ["missing NBA ID", { nbaGameId: "" }],
  ["wrong season", { season: "2025-26" }],
  ["wrong phase", {}],
  ["invalid quarterly sum", { home: { ...official.home, periodPoints: [33, 34, 34, 33] } }],
  ["missing quarters", {}],
  ["mismatched code and ID", { away: { ...official.away, tricode: "CHI" } }],
] satisfies [string, Partial<NbaPublicFinal>][])("keeps the original focus path without a recheck for %s", (kind, patch) => {
  const view = scoreboard(), recheck = vi.fn();
  const candidate = { ...official, ...patch };
  if (kind === "wrong phase") {
    Object.defineProperty(candidate, "phase", { value: "playoffs", enumerable: true });
  } else if (kind === "missing quarters") {
    candidate.away = { ...candidate.away };
    // Model malformed runtime data without widening the typed fixtures.
    Object.defineProperty(candidate.away, "periodPoints", { value: undefined, enumerable: true });
  }
  trackOfficialCardReturn(view, view.games[0], candidate, player);
  go(visit, "push");
  back();
  const current = scoreboard();
  if (kind === "wrong season") current.games[0].seasonYear = 2026;
  expect(takeOfficialCardReturn(current, inRange, recheck)).toBe("espn:1");
  expect(recheck).not.toHaveBeenCalled();
});

it.each(["expired", "canceled", "duplicate", "swapped", "rescheduled", "different-score", "different-source"] as const)(
  "does not hand off an official identity after %s", kind => {
    arm();
    back();
    const current = scoreboard(), recheck = vi.fn(), card = current.games[0];
    if (kind === "expired") vi.advanceTimersByTime(15000);
    if (kind === "canceled") onInput({ isTrusted: true });
    if (kind === "duplicate") current.games.push({ ...card, key: "espn:2", eventId: "2", status: "live" });
    if (kind === "swapped") [card.away, card.home] = [card.home, card.away];
    if (kind === "rescheduled") card.tipoffUTC = "2026-12-15T01:31:00Z";
    if (kind === "different-score") card.home.score = 136;
    if (kind === "different-source") card.sourceUrl = null;
    expect(takeOfficialCardReturn(current, inRange, recheck)).toBeNull();
    expect(recheck).not.toHaveBeenCalled();
  },
);

it("preserves the consumed return value even if the optional handoff fails", () => {
  arm();
  back();
  const recheck = vi.fn(() => { throw new Error("optional action unavailable"); });
  expect(takeOfficialCardReturn(scoreboard(), inRange, recheck)).toBe("espn:1");
  expect(takeOfficialCardReturn(scoreboard(), inRange, recheck)).toBeNull();
  expect(recheck).toHaveBeenCalledTimes(1);
});

it.each([15000, 17200, 44999])("offers but never automatically restores a verified return at %sms", when => {
  arm(); back(); vi.advanceTimersByTime(when);
  const view = scoreboard(), recheck = vi.fn();
  expect(takeOfficialCardReturn(view, inRange, recheck)).toBeNull();
  expect(recheck).not.toHaveBeenCalled();
  const offer = offerLateOfficialCardReturn(view, inRange);
  expect(offer).toMatchObject({ key: "espn:1", away: "GSW", home: "MEM" });
  expect(offerLateOfficialCardReturn(view, inRange)).toBe(offer);
  expect(claimLateOfficialCardReturn(offer!, view, inRange)).toBe("espn:1");
  expect(claimLateOfficialCardReturn(offer!, view, inRange)).toBeNull();
  expect(offerLateOfficialCardReturn(view, inRange)).toBeNull();
});

it.each([14999, 45000, 45001])("does not expose a late button at an ineligible %sms", when => {
  arm(); back(); vi.advanceTimersByTime(when);
  expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
});

it("checks the late boundary even with a suspended timer", () => {
  arm(); back();
  const delayed = vi.spyOn(performance, "now").mockReturnValue(45000);
  try { expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull(); }
  finally { delayed.mockRestore(); }
  expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
});

it.each(["pointerdown", "keydown", "wheel", "touchstart", "focusin", "forward", "refresh", "date"] as const)(
  "does not offer the late return after intervening %s", input => {
    arm(); back(); vi.advanceTimersByTime(16900);
    if (input === "forward") go(visit, "traverse");
    else if (input === "refresh") go(base, "reload");
    else if (input === "date") go({ ...base, url: origin.replace("2026-12-14", "2026-12-15") }, "replace");
    else onInput({ isTrusted: true, type: input });
    expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
  },
);

it.each(["score", "duplicate", "duplicate-key", "reschedule", "swapped", "season", "source", "zone", "date", "cutoff"] as const)(
  "refuses a %s change after the offer and never reopens it", kind => {
    arm(); back(); vi.advanceTimersByTime(17200);
    const offer = offerLateOfficialCardReturn(scoreboard(), inRange)!;
    expect(offer).not.toBeNull();
    const next = scoreboard(), game = next.games[0];
    if (kind === "score") game.home.score = 136;
    if (kind === "duplicate") next.games.push({ ...game, key: "espn:2", eventId: "2", status: "live" });
    if (kind === "duplicate-key") next.games.push({ ...game, seasonYear: 2026 });
    if (kind === "reschedule") game.tipoffUTC = "2026-12-15T01:31:00Z";
    if (kind === "swapped") [game.away, game.home] = [game.home, game.away];
    if (kind === "season") game.seasonYear = 2026;
    if (kind === "source") game.sourceUrl = null;
    if (kind === "zone") next.timeZone = "Asia/Singapore";
    if (kind === "date") next.date = "2026-12-15";
    expect(claimLateOfficialCardReturn(offer, next, () => kind !== "cutoff")).toBeNull();
    expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
  },
);

it("keeps a verified offer keyboard-reachable without reopening the optional recheck", () => {
  arm(); back(); vi.advanceTimersByTime(17200);
  const view = scoreboard(), offer = offerLateOfficialCardReturn(view, inRange)!;
  expect(offer).not.toBeNull();
  onInput({ type: "keydown", isTrusted: true, key: "Tab" });
  vi.advanceTimersByTime(30000);
  expect(claimLateOfficialCardReturn(offer, view, inRange)).toBe("espn:1");
});

it("invalidates an accepted but unused offer on leaving the original history item", () => {
  arm(); back(); vi.advanceTimersByTime(17200);
  const view = scoreboard(), offer = offerLateOfficialCardReturn(view, inRange)!;
  expect(offer).not.toBeNull();
  go(visit, "traverse"); back();
  expect(claimLateOfficialCardReturn(offer, view, inRange)).toBeNull();
});

it.each(types)("registers trusted %s locally while awaiting and detaches every waiter on cancel", type => {
  arm(); back(); vi.advanceTimersByTime(17200);
  for (const listenerType of types) expect(inputListeners.get(listenerType)?.size).toBe(1);
  onInput({ type, isTrusted: false });
  expect(inputListeners.get(type)?.size).toBe(1);
  onInput({ type, isTrusted: true });
  for (const listenerType of types) expect(inputListeners.get(listenerType)?.size).toBe(0);
  expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
});

it("displays verified codes, not provider display names, and never accepts a contradictory code", () => {
  arm(); back(); vi.advanceTimersByTime(17200);
  const slate = scoreboard();
  slate.games[0].away.name = "Unverified team name ".repeat(50);
  const offer = offerLateOfficialCardReturn(slate, inRange);
  expect(offer).toEqual({ key: "espn:1", away: "GSW", home: "MEM" });
  slate.games[0].away.tricode = "BOS";
  expect(claimLateOfficialCardReturn(offer!, slate, inRange)).toBeNull();
  expect(offerLateOfficialCardReturn(scoreboard(), inRange)).toBeNull();
});
