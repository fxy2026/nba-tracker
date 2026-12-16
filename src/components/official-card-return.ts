import type { EspnScoreboardView, EspnScoreGame } from "@/lib/espn-scoreboard";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import { matchedEspnFinals } from "@/lib/partial-day-scoreboard";
import { currentSeason } from "@/lib/constants";
import { TEAM_META } from "@/lib/teams";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";

type HistoryEntry = { key: string; url: string | null; index: number };
type EntryNavigation = EventTarget & { currentEntry: HistoryEntry | null };
type PendingNavigation = Event & { navigationType: string; destination: { url: string }; signal: AbortSignal };
type EntryChange = Event & { navigationType: "push" | "replace" | "reload" | "traverse" | null; from: HistoryEntry };
type Card = {
  day: string; zone: string; dateET: string; key: string; sourceUrl: string | null;
  away: number; home: number; season: string; tipoff: string; awayScore: number; homeScore: number;
  recheck: NbaPublicFinal | null;
};
// Keep each phase independently bounded; rendering and the history push can
// finish separately. These limits never extend a phase already in progress.
const PLAYER_PUSH_MS = 45_000;
const PLAYER_STAY_MS = 120_000;
const RETURN_READY_MS = 15_000;
const LATE_READY_MS = 45_000;
export type LateOfficialCardReturn = { key: string; away: string; home: string };
type Return = {
  card: Card; expires: number; autoUntil: number; cancel: () => void;
  matched: LateOfficialCardReturn | null; finishWait: () => void;
};
let ready: Return | null = null;
let dispose: (() => void) | undefined;
const listeners = new Set<() => void>();
export function subscribeToOfficialCardReturn(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const easternDate = createZonedCalendarDate("America/New_York");
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1000;

/** Keep only verified matching facts. Neither extra response fields nor its
 * mutable team and period objects survive the trip to the player page. */
function copyRecheckIdentity(game: NbaPublicFinal): NbaPublicFinal | null {
  const { nbaGameId, phase, season, gameDate, gameDateTimeUTC } = game;
  if (typeof gameDateTimeUTC !== "string") return null;
  const instant = Date.parse(gameDateTimeUTC);
  if (phase !== "regular" || typeof nbaGameId !== "string" || !/^002\d{7}$/.test(nbaGameId) ||
      !Number(nbaGameId.slice(5)) || !Number.isFinite(instant) ||
      new Date(instant).toISOString().replace(".000Z", "Z") !== gameDateTimeUTC.replace(".000Z", "Z") ||
      easternDate(gameDateTimeUTC) !== gameDate || season !== currentSeason(new Date(gameDate + "T12:00:00Z")) ||
      season.slice(2, 4) !== nbaGameId.slice(3, 5)) return null;
  const copySide = (team: NbaPublicFinal["home"]) => {
    if (typeof team.tricode !== "string" || !Object.hasOwn(TEAM_META, team.tricode) || TEAM_META[team.tricode].teamId !== team.teamId || !count(team.score) ||
        !Array.isArray(team.periodPoints) || team.periodPoints.length < 4 || team.periodPoints.length > 20) return null;
    const periodPoints = [...team.periodPoints];
    if (!periodPoints.every(count) || periodPoints.reduce((n, p) => n + p, 0) !== team.score) return null;
    return { teamId: team.teamId, tricode: team.tricode, score: team.score, periodPoints };
  };
  const away = copySide(game.away), home = copySide(game.home);
  if (!away || !home || away.teamId === home.teamId || away.score === home.score ||
      away.periodPoints.length !== home.periodPoints.length) return null;
  let margin = 0;
  for (let i = 0; i < away.periodPoints.length - 1; i++) {
    margin += home.periodPoints[i] - away.periodPoints[i];
    if (i >= 3 && margin !== 0) return null;
  }
  return { nbaGameId, phase, season, gameDate, gameDateTimeUTC, away, home };
}

export function trackOfficialCardReturn(
  view: EspnScoreboardView, original: EspnScoreGame, game: NbaPublicFinal, href: string,
) {
  dispose?.();
  const nav = (window as Window & { navigation?: EntryNavigation }).navigation;
  const origin = nav?.currentEntry;
  const target = new URL(href, window.location.href);
  if (!nav || !origin?.key || origin.index < 0 || origin.url !== location.href || location.pathname !== "/" ||
      target.origin !== location.origin || !/^\/player\/\d+$/.test(target.pathname) || target.search || target.hash) return;
  // A same-URL replace keeps the entry key, but disposes the old entry object
  // (including its index). Copy only the scalars needed to verify a traversal.
  const { key: originKey, index: originIndex, url: originUrl } = origin;
  const card: Card = {
    day: view.date, zone: view.timeZone, dateET: game.gameDate, key: original.key, sourceUrl: original.sourceUrl,
    away: game.away.teamId, home: game.home.teamId, season: game.season, tipoff: game.gameDateTimeUTC,
    awayScore: game.away.score, homeScore: game.home.score, recheck: copyRecheckIdentity(game),
  };
  // Do not retain the player URL after the initial push has been verified.
  let expected = target.href, visited: string | null = null;
  let pendingSignal: AbortSignal | undefined;
  const userInputs = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
  let timeout = 0, clearFastIdentity = 0, expires = 0;
  function setLifetime(ms: number) {
    window.clearTimeout(timeout);
    expires = performance.now() + ms;
    timeout = window.setTimeout(cancel, ms);
  }
  function watchInput() {
    for (const type of userInputs) document.addEventListener(type, abandon, { capture: true, passive: true });
  }
  function unwatchInput() {
    for (const type of userInputs) document.removeEventListener(type, abandon, true);
  }
  function cancel() {
    if (dispose !== cancel) return;
    window.clearTimeout(timeout);
    window.clearTimeout(clearFastIdentity);
    window.removeEventListener("pagehide", cancel);
    nav?.removeEventListener("currententrychange", change);
    unwatchNavigation();
    unwatchInput();
    document.removeEventListener("focusin", abandon, true);
    const hadOffer = Boolean(ready?.matched);
    ready = null;
    dispose = undefined;
    if (hadOffer) listeners.forEach(listener => listener());
  }
  function abandon(event: Event) { if (event.isTrusted) cancel(); }
  function unwatchNavigation() {
    nav?.removeEventListener("navigate", watchNavigation);
    pendingSignal?.removeEventListener("abort", cancel);
    pendingSignal = undefined;
  }
  function watchNavigation(event: Event) {
    if (!event.isTrusted) return;
    const { navigationType, destination, signal } = event as PendingNavigation;
    // A replaced history action can emit a late navigation error as the
    // actual push begins. Only the intended push's own signal can cancel it.
    if (navigationType !== "push" || destination?.url !== expected || !signal) return;
    if (pendingSignal || signal.aborted || performance.now() >= expires) { cancel(); return; }
    pendingSignal = signal;
    signal.addEventListener("abort", cancel, { once: true });
  }
  function change(event: Event) {
    if (!event.isTrusted) return;
    if (performance.now() >= expires) return cancel();
    const { from, navigationType } = event as EntryChange;
    const next = nav?.currentEntry;
    if (!from?.key || !next?.key) return cancel();
    if (navigationType === "replace" && from.key === next.key && from.url === next.url) {
      if ((!visited || ready) && next.key === originKey && next.index === originIndex && next.url === originUrl) return;
      if (visited && !ready && next.key === visited && next.index === originIndex + 1) return;
      return cancel();
    }
    if (!visited && navigationType === "push" && from.key === originKey && from.url === originUrl &&
        next.index === originIndex + 1 && next.url === expected) {
      visited = next.key;
      expected = "";
      unwatchInput();
      unwatchNavigation();
      setLifetime(PLAYER_STAY_MS);
      return;
    }
    if (!ready && visited && navigationType === "traverse" && from.key === visited &&
        next.key === originKey && next.url === originUrl && next.index === originIndex) {
      setLifetime(LATE_READY_MS);
      clearFastIdentity = window.setTimeout(() => { card.recheck = null; }, RETURN_READY_MS);
      watchInput();
      document.addEventListener("focusin", abandon, { capture: true, passive: true });
      ready = {
        card, expires, autoUntil: expires - LATE_READY_MS + RETURN_READY_MS, cancel, matched: null,
        finishWait() {
          window.clearTimeout(timeout);
          window.clearTimeout(clearFastIdentity);
          expires = Infinity; // A verified offer belongs only to the active history entry.
          unwatchInput();
          document.removeEventListener("focusin", abandon, true);
        },
      };
      listeners.forEach(listener => listener());
      return;
    }
    cancel();
  }
  dispose = cancel;
  window.addEventListener("pagehide", cancel);
  nav.addEventListener("currententrychange", change);
  nav.addEventListener("navigate", watchNavigation);
  watchInput();
  setLifetime(PLAYER_PUSH_MS);
}

function matchingCard(view: EspnScoreboardView, card: Card, canReadDate: (date: string) => boolean) {
  if (view.state !== "ready" || view.date !== card.day || view.timeZone !== card.zone ||
      view.source !== "espn" || !canReadDate(card.dateET) || Date.parse(card.tipoff) > Date.parse(view.retrievedAtUTC)) return null;
  const match = matchedEspnFinals(view.games, [{
    phase: "regular", season: card.season, gameDateTimeUTC: card.tipoff, awayTeamId: card.away, homeTeamId: card.home,
  }]);
  const [game] = match.keys();
  if (game?.key !== card.key || game.sourceUrl !== card.sourceUrl || game.source !== "espn" || game.status !== "final" ||
      game.away.score !== card.awayScore || game.home.score !== card.homeScore) return null;
  return game;
}

/** Consume the fast path at most once. Late matches can never focus or pass
 * official box-score identity to the optional recheck action. */
export function takeOfficialCardReturn(
  view: EspnScoreboardView, canReadDate: (date: string) => boolean, onRecheck?: (game: NbaPublicFinal) => void,
) {
  if (!ready) return null;
  const { card, expires, autoUntil, cancel } = ready;
  const now = performance.now();
  if (!ready.matched && now >= expires) { cancel(); return null; }
  if (now >= autoUntil) { card.recheck = null; return null; }
  if (view.state !== "ready" || view.date !== card.day || view.timeZone !== card.zone) return null;
  cancel();
  const game = matchingCard(view, card, canReadDate);
  if (!game) return null;
  if (card.recheck && onRecheck) {
    try { onRecheck(card.recheck); } catch { /* Optional handoff cannot prevent the original focus restore. */ }
  }
  return game.key;
}

function matchingLateCard(view: EspnScoreboardView, card: Card, canReadDate: (date: string) => boolean) {
  const game = matchingCard(view, card, canReadDate);
  if (!game || !Number.isFinite(Date.parse(view.retrievedAtUTC)) ||
      createZonedCalendarDate(card.zone)(game.tipoffUTC) !== card.day ||
      view.games.filter(row => row.key === card.key).length !== 1) return null;
  const away = game.away.tricode, home = game.home.tricode;
  if (!away || !home || !Object.hasOwn(TEAM_META, away) || !Object.hasOwn(TEAM_META, home) ||
      TEAM_META[away].teamId !== card.away || TEAM_META[home].teamId !== card.home) return null;
  return { key: game.key, away, home };
}

export function offerLateOfficialCardReturn(view: EspnScoreboardView, canReadDate: (date: string) => boolean) {
  const active = ready;
  if (!active) return null;
  const now = performance.now();
  if (now < active.autoUntil) return null;
  active.card.recheck = null;
  if (!active.matched && now >= active.expires) { active.cancel(); return null; }
  if (!active.matched && view.state !== "ready") return null;
  const game = matchingLateCard(view, active.card, canReadDate);
  if (!game) { active.cancel(); return null; }
  if (!active.matched) {
    active.matched = game;
    active.finishWait();
  }
  return active.matched;
}

export function isActiveLateOfficialCardReturn(offer: LateOfficialCardReturn) {
  return ready?.matched === offer;
}

export function dismissLateOfficialCardReturn(offer: LateOfficialCardReturn) {
  if (ready?.matched === offer) ready.cancel();
}

export function claimLateOfficialCardReturn(
  offer: LateOfficialCardReturn, view: EspnScoreboardView, canReadDate: (date: string) => boolean,
) {
  if (ready?.matched !== offer) return null;
  const game = matchingLateCard(view, ready.card, canReadDate);
  ready.cancel();
  return game?.key ?? null;
}
