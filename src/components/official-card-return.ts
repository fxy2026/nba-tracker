import type { EspnScoreboardView, EspnScoreGame } from "@/lib/espn-scoreboard";
import type { NbaPublicFinal } from "@/lib/nba-public-finals";
import { matchedEspnFinals } from "@/lib/partial-day-scoreboard";

type HistoryEntry = { key: string; url: string | null; index: number };
type EntryNavigation = EventTarget & { currentEntry: HistoryEntry | null };
type PendingNavigation = Event & { navigationType: string; destination: { url: string }; signal: AbortSignal };
type EntryChange = Event & { navigationType: "push" | "replace" | "reload" | "traverse" | null; from: HistoryEntry };
type Card = {
  day: string; zone: string; dateET: string; key: string; sourceUrl: string | null;
  away: number; home: number; season: string; tipoff: string; awayScore: number; homeScore: number;
};
// Keep each phase independently bounded; rendering and the history push can
// finish separately. These limits never extend a phase already in progress.
const PLAYER_PUSH_MS = 45_000;
const PLAYER_STAY_MS = 120_000;
const RETURN_READY_MS = 15_000;
let ready: { card: Card; expires: number; cancel: () => void } | null = null;
let dispose: (() => void) | undefined;
const listeners = new Set<() => void>();
export function subscribeToOfficialCardReturn(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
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
    awayScore: game.away.score, homeScore: game.home.score,
  };
  // Do not retain the player URL after the initial push has been verified.
  let expected = target.href, visited: string | null = null;
  let pendingSignal: AbortSignal | undefined;
  const userInputs = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
  let timeout = 0, expires = 0;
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
    window.removeEventListener("pagehide", cancel);
    nav?.removeEventListener("currententrychange", change);
    unwatchNavigation();
    unwatchInput();
    document.removeEventListener("focusin", abandon, true);
    ready = null;
    dispose = undefined;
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
      setLifetime(RETURN_READY_MS);
      watchInput();
      document.addEventListener("focusin", abandon, { capture: true, passive: true });
      ready = { card, expires, cancel };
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

/** Consume at most once. All current rows, including non-final duplicates,
 * participate in the same identity check as the original official lookup. */
export function takeOfficialCardReturn(view: EspnScoreboardView, canReadDate: (date: string) => boolean) {
  if (!ready || view.state !== "ready") return null;
  const { card, expires, cancel } = ready;
  if (performance.now() >= expires) { cancel(); return null; }
  if (view.date !== card.day || view.timeZone !== card.zone) return null;
  cancel();
  if (view.source !== "espn" || !canReadDate(card.dateET) || Date.parse(card.tipoff) > Date.parse(view.retrievedAtUTC)) return null;
  const match = matchedEspnFinals(view.games, [{
    phase: "regular", season: card.season, gameDateTimeUTC: card.tipoff, awayTeamId: card.away, homeTeamId: card.home,
  }]);
  const [game] = match.keys();
  return game?.key === card.key && game.sourceUrl === card.sourceUrl && game.source === "espn" && game.status === "final" &&
      game.away.score === card.awayScore && game.home.score === card.homeScore ? game.key : null;
}
