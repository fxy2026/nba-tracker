"use client";

import { Component, createRef, useEffect, useState, useCallback, useRef, useMemo, type ReactNode } from "react";
import Link from "next/link";
import Image from "next/image";
import type { ScheduleGame } from "@/lib/nba-contracts";
import { teamLogoUrl } from "@/lib/teamUrls";
import { isPlayoff } from "@/lib/games";
import { hasRecentLiveGame } from "@/lib/live-game-relevance";
import { createLatestRequestGate } from "@/lib/latest-request";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { gameDetailUrl, homeDateUrl } from "@/lib/date-navigation";
import { localTz } from "@/lib/timezone";
import type { ScheduleNavigation } from "@/lib/schedule-navigation";
import { PlannedFixtureSection } from "./PlannedFixtures";
import { normalizePlannedFixtureView, type PlannedFixtureView } from "@/lib/planned-fixtures";
import ScheduleEmptyNavigation from "./ScheduleEmptyNavigation";
import GameCard from "./GameCard";
import ScoreTicker from "./ScoreTicker";
import LiveScoreRefresher from "./LiveScoreRefresher";
import TodayStars from "./TodayStars";
import EmptyState from "./EmptyState";
import EspnScoreboard from "./EspnScoreboard";
import { normalizeEspnScoreboardView, type EspnScoreboardView } from "@/lib/espn-scoreboard";
import { isCredibleScoreboardFinal } from "@/lib/scoreboard-final";
import { currentSeason } from "@/lib/constants";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import { matchedEspnFinals, normalizeArchivedFinalIdentities, remainingEspnGames, type ArchivedFinalIdentity } from "@/lib/partial-day-scoreboard";
import { AlertCircle } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";

const LIVE_WINDOW_MS = 30_000;

type LiveObservation = { source: "schedule" | "scoreboard"; observedAt: number };
export type LiveObservations = Readonly<Record<string, LiveObservation>>;

const EMPTY_OBSERVATIONS: LiveObservations = {};
type ClockPoint = { key: string; observedAt: number };
type LiveClock = { scope: string; revision: string; receivedAt: number | null; now: number; expired: Record<string, number> };

function validObservationTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 - LIVE_WINDOW_MS;
}

function readLiveObservations(value: unknown, rows: readonly ScheduleGame[]): LiveObservations {
  if (!value || typeof value !== "object" || Array.isArray(value)) return EMPTY_OBSERVATIONS;
  const input = value as Record<string, unknown>;
  const observations: Record<string, LiveObservation> = Object.create(null);
  const seen = new Set<string>();
  for (const { gameId, gameStatus } of rows) {
    if (seen.has(gameId)) { delete observations[gameId]; continue; }
    seen.add(gameId);
    if (gameStatus !== 2 || !/^\d{10}$/.test(gameId) || !Object.hasOwn(input, gameId)) continue;
    const record = input[gameId];
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const { source, observedAt } = record as Partial<LiveObservation>;
    if ((source === "schedule" || source === "scoreboard") && validObservationTime(observedAt)) {
      observations[gameId] = { source, observedAt };
    }
  }
  return observations;
}

type OrderedScore = { game: ScheduleGame; proof?: LiveObservation; archived: boolean; finalAt?: number; comparisonEpoch?: number; pendingFinal?: { home: number; away: number } };
type ScoreOrder = ReadonlyMap<string, OrderedScore>;
type ScoreSnapshot = {
  games: ScheduleGame[]; archivedFinalGameIds: string[]; liveObservations: LiveObservations;
  staleNba: boolean; order: ScoreOrder | null; receivedAt: number | null;
};

function scoreIdentity(game: ScheduleGame): string | null {
  const home = game.homeTeam?.teamId, away = game.awayTeam?.teamId;
  const tipoff = /(Z|[+-]\d{2}:\d{2})$/.test(game.gameDateTimeUTC) ? Date.parse(game.gameDateTimeUTC) : NaN;
  if (!/^\d{10}$/.test(game.gameId) || !Number.isFinite(tipoff) ||
    !Number.isSafeInteger(home) || !Number.isSafeInteger(away) || home <= 0 || away <= 0 || home === away) return null;
  return [game.gameId, tipoff, home, away].join(":");
}

const easternDate = createZonedCalendarDate("America/New_York");

// ESPN cannot distinguish two NBA IDs occupying the same slot. Include
// every visible row in this check, not just the rows with a live clock.
function conflictsWithFinal(game: ScheduleGame, other: ScheduleGame) {
  const sameMatch = game.homeTeam.teamId === other.homeTeam?.teamId &&
    game.awayTeam.teamId === other.awayTeam?.teamId &&
    Date.parse(game.gameDateTimeUTC) === Date.parse(other.gameDateTimeUTC);
  return other.gameId === game.gameId ? !sameMatch : sameMatch;
}

function uniqueFinalIdentity(game: ScheduleGame, slate: readonly ScheduleGame[]) {
  return slate.filter(row => row.gameId === game.gameId).length === 1 &&
    !slate.some(row => conflictsWithFinal(game, row));
}

function rememberedScore(game: ScheduleGame, proof: LiveObservation | undefined, archived: boolean, now: number,
  slate: readonly ScheduleGame[]): OrderedScore {
  // Store the time of acceptance, never a new source timestamp: an impossible
  // early score must not become trustworthy because a fallback arrived later.
  const accepted = game.gameStatus === 3 && uniqueFinalIdentity(game, slate) &&
    isCredibleScoreboardFinal({ ...game, gameTimeUTC: game.gameDateTimeUTC }, now);
  return { game, proof, archived, finalAt: accepted ? now : undefined };
}

// A new worker may not have seen the last response's confirmed final. Only
// reconcile an exact, unique match within this browser's date + zone scope.
// A previous result is not an archive receipt or a newly observed score.
function reconcileTerminalFallback(order: ScoreOrder, slate: readonly ScheduleGame[], current: EspnScoreboardView | null,
  failed: boolean, previous: readonly ScheduleGame[], now: number) {
  const remembered: ScheduleGame[] = [];
  if (!failed && !current?.games.some(event => event.status === "live")) return { view: current, remembered };
  const present = new Set(slate.map(row => row.gameId));
  const candidates = [...order.values()];
  const finals = candidates.flatMap(({ game, finalAt }) => {
    if (finalAt === undefined || finalAt > now || !/^002\d{7}$/.test(game.gameId) || Number(game.gameId.slice(5)) === 0 ||
        candidates.some(other => conflictsWithFinal(game, other.game)) ||
        slate.some(row => conflictsWithFinal(game, row))) return [];
    const season = currentSeason(new Date(easternDate(game.gameDateTimeUTC) + "T12:00:00Z"));
    return season.slice(2, 4) === game.gameId.slice(3, 5) ? [{
      game, season, phase: "regular" as const, gameDateTimeUTC: game.gameDateTimeUTC,
      awayTeamId: game.awayTeam.teamId, homeTeamId: game.homeTeam.teamId,
    }] : [];
  });
  const matched = matchedEspnFinals(current?.games ?? [], finals);
  const excluded = new Set<ScheduleGame>();
  const games = current?.games.filter(event => {
    const match = matched.get(event);
    if (!match || event.status !== "live") return true;
    excluded.add(match.game);
    return false;
  });
  for (const { game } of finals) {
    if (!present.has(game.gameId) && (excluded.has(game) || (failed && previous.includes(game)))) remembered.push(game);
  }
  return { view: current && games && excluded.size ? { ...current, games } : current, remembered };
}

// A newer request can carry an older snapshot. Order only comparable rows in
// this date/zone, never point totals: an actual correction can lower a score.
function orderScores(rows: ScheduleGame[], rawProofs: unknown, archived: Set<unknown>,
  previous: ScoreSnapshot | null, now: number, comparisonEpoch: number) {
  const order = new Map(previous?.order);
  const proofs = { ...readLiveObservations(rawProofs, rows) };
  const archivedIds: string[] = [];
  // A server seed has no ordering state until the browser receives a response.
  if (previous && !previous.order) {
    for (const game of previous.games) {
      const key = scoreIdentity(game), proof = previous.liveObservations[game.gameId];
      if (key && (game.gameStatus === 3 || (proof && proof.observedAt <= now))) {
        order.set(key, { ...rememberedScore(game, proof, previous.archivedFinalGameIds.includes(game.gameId), now, previous.games), comparisonEpoch: 0 });
      }
    }
  }
  const games = rows.map(game => {
    const { gameId, gameStatus } = game;
    const key = scoreIdentity(game);
    const saved = gameStatus === 3 && archived.has(gameId);
    if (!key) {
      delete proofs[gameId];
      if (saved) archivedIds.push(gameId);
      return game;
    }
    const prior = order.get(key);
    const proof = proofs[gameId];
    const incoming = proof && proof.observedAt <= now ? proof : undefined;
    if (!incoming) delete proofs[gameId];
    if (prior?.game.gameStatus === 3 && (gameStatus !== 3 || (saved && !prior.archived &&
      (game.homeTeam.score !== prior.game.homeTeam.score || game.awayTeam.score !== prior.game.awayTeam.score)))) {
      delete proofs[gameId];
      if (prior.archived) archivedIds.push(gameId);
      return prior.game;
    }
    const candidateFinal = gameStatus === 3 ? rememberedScore(game, incoming, saved, now, rows) : null;
    if (prior?.pendingFinal && prior.comparisonEpoch === comparisonEpoch && candidateFinal && saved) {
      if (!uniqueFinalIdentity(game, rows)) return game;
      // An archive can corroborate the confirmed score, but cannot order two
      // conflicting ordinary results. Never transfer an unrelated archive mark.
      const confirmsSameScore = candidateFinal.finalAt !== undefined &&
        game.homeTeam.score === prior.game.homeTeam.score && game.awayTeam.score === prior.game.awayTeam.score;
      if (confirmsSameScore) {
        order.set(key, { ...candidateFinal, comparisonEpoch, pendingFinal: prior.pendingFinal });
        archivedIds.push(gameId);
        return game;
      }
      if (prior.archived) archivedIds.push(gameId);
      return prior.game;
    }
    if (prior?.finalAt !== undefined && prior.comparisonEpoch === comparisonEpoch &&
        (!prior.archived || prior.pendingFinal) && candidateFinal && !saved) {
      if (!uniqueFinalIdentity(game, rows)) return game;
      if (prior.archived) archivedIds.push(gameId);
      const home = game.homeTeam.score, away = game.awayTeam.score;
      if (candidateFinal.finalAt === undefined) return prior.game;
      if (home !== prior.game.homeTeam.score || away !== prior.game.awayTeam.score) {
        if (home !== prior.pendingFinal?.home || away !== prior.pendingFinal?.away) {
          order.set(key, { ...prior, pendingFinal: { home, away } });
        }
        return prior.game;
      }
      if (prior.pendingFinal) return prior.game;
    }
    if (gameStatus === 2 && prior?.proof && (!incoming || incoming.observedAt <= prior.proof.observedAt)) {
      // An omitted row, a failed request or a missing clock breaks continuity.
      // Only a strictly newer observation may then turn LIVE back on.
      if (incoming && !previous?.staleNba && previous?.liveObservations[gameId] === prior.proof) {
        proofs[gameId] = prior.proof;
      } else {
        delete proofs[gameId];
      }
      return prior.game;
    }
    if (gameStatus === 3 || incoming) {
      order.delete(key);
      order.set(key, { ...(candidateFinal ?? rememberedScore(game, incoming, saved, now, rows)), comparisonEpoch });
    }
    if (saved) archivedIds.push(gameId);
    return game;
  });
  // Keep brief absences ordered without synthesizing rows or retaining an
  // unbounded collection of replaced identities in a long-running tab.
  for (const key of order.keys()) {
    if (order.size <= 64) break;
    order.delete(key);
  }
  return { games, proofs, archivedIds, order };
}

function useLiveClock(scope: string, points: ClockPoint[], enabled: boolean, receivedAt: number | null): LiveClock | null {
  const [sample, setSample] = useState<LiveClock | null>(null);
  const revision = points.map(({ key, observedAt }) => `${key}:${observedAt}`).sort().join(",");
  useEffect(() => {
    if (!enabled || points.length === 0 || typeof window === "undefined" || typeof document === "undefined") return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const synchronize = () => {
      clearTimeout(timeout);
      if (document.visibilityState === "hidden") return;
      const now = Date.now();
      let nextExpiry = Infinity;
      for (const { observedAt } of points) {
        if (observedAt <= now && now < observedAt + LIVE_WINDOW_MS) nextExpiry = Math.min(nextExpiry, observedAt + LIVE_WINDOW_MS);
      }
      setSample(previous => {
        // An expired observation must not reappear after a clock rollback or a cache replay.
        const expired = previous?.scope === scope ? { ...previous.expired } : {};
        for (const { key, observedAt } of points) {
          if (now - observedAt >= LIVE_WINDOW_MS) expired[key] = Math.max(expired[key] ?? 0, observedAt);
        }
        return { scope, revision, receivedAt, now, expired };
      });
      if (Number.isFinite(nextExpiry)) timeout = setTimeout(synchronize, Math.max(1, nextExpiry - now));
    };
    synchronize();
    document.addEventListener("visibilitychange", synchronize);
    window.addEventListener("pageshow", synchronize);
    window.addEventListener("focus", synchronize);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", synchronize);
      window.removeEventListener("pageshow", synchronize);
      window.removeEventListener("focus", synchronize);
    };
  }, [scope, revision, points, enabled, receivedAt]);
  if (!enabled) return null;
  const current = sample?.scope === scope ? sample : null;
  if (current?.revision === revision && current.receivedAt === receivedAt) return current;
  // The server seed must wait for the first browser clock check. A refresh
  // already carries that check: use receipt time to measure age, never as
  // the observation itself or to extend a previously expired observation.
  return receivedAt === null ? null : {
    scope, revision, receivedAt, now: receivedAt, expired: current?.expired ?? {},
  };
}

function isFresh(clock: LiveClock | null, key: string, observedAt: number | undefined): boolean {
  return clock !== null && observedAt !== undefined && observedAt <= clock.now &&
    clock.now - observedAt < LIVE_WINDOW_MS && observedAt > (clock.expired[key] ?? 0);
}

type GridFocusProps = {
  scope: string; arrangement: string; pendingLinks?: ReadonlySet<string>; children: ReactNode;
};
type GridFocusSnapshot = {
  focused: Element; card: Element; bottom: number; height: number; ring: number;
  topEdge: number; navEdge: number; desktopPending: boolean;
};

const GAME_CARD_LINK = 'a[aria-label][href^="/game/"]';

function cardInGrid(grid: HTMLElement, target: Element) {
  let card = target;
  while (card.parentElement && card.parentElement !== grid) card = card.parentElement;
  return card.parentElement === grid && card.querySelector(GAME_CARD_LINK) ? card : null;
}

function mobileFocusFrame(document: Document, view: Window) {
  const nav = document.querySelector('nav[aria-label="Mobile navigation"]')?.getBoundingClientRect();
  const top = view.visualViewport?.offsetTop ?? 0;
  const bottom = top + (view.visualViewport?.height ?? view.innerHeight);
  return nav && nav.width > 0 && nav.height > 0 && nav.top > top && nav.top < bottom
    ? { top, navEdge: nav.top, left: nav.left, right: nav.right }
    : null;
}

function desktopFocusFrame(doc: Document, view: Window, x: number) {
  const viewport = view.visualViewport;
  const top = viewport?.offsetTop ?? 0;
  const left = viewport?.offsetLeft ?? 0;
  const navEdge = top + (viewport?.height ?? view.innerHeight);
  let topEdge = top;
  for (const selector of ['nav[aria-label="Main navigation"]',
    '[role="navigation"][aria-label="Date navigation"], [role="navigation"][aria-label="日期导航"]']) {
    const rect = doc.querySelector(selector)?.getBoundingClientRect();
    if (rect && rect.height > 0 && rect.left <= x && rect.right >= x && rect.top < navEdge) {
      topEdge = Math.max(topEdge, rect.bottom);
    }
  }
  return { top: topEdge, navEdge, left, right: left + (viewport?.width ?? view.innerWidth) };
}

// The snapshot precedes DOM movement. Read layout for a group move (mobile)
// or a newly pending result on the focused game itself (desktop).
export class GameFocusGrid extends Component<GridFocusProps> {
  private grid = createRef<HTMLDivElement>();
  private pointerFocus: Element | null = null;

  private markPointer = (event: { nativeEvent: { isTrusted: boolean } }) => {
    if (event.nativeEvent.isTrusted) this.pointerFocus = this.grid.current?.ownerDocument.activeElement ?? null;
  };

  getSnapshotBeforeUpdate(previous: GridFocusProps): GridFocusSnapshot | null {
    if (previous.scope !== this.props.scope) return null;
    const moved = previous.arrangement !== this.props.arrangement;
    const pending = this.props.pendingLinks;
    if (!moved && (!pending || !Array.from(pending).some(href => !previous.pendingLinks?.has(href)))) return null;
    const grid = this.grid.current;
    const doc = grid?.ownerDocument;
    const focused = doc?.activeElement;
    if (!grid || !doc || !focused || doc.visibilityState === "hidden" || !doc.hasFocus() ||
        this.pointerFocus === focused || !grid.contains(focused) || !focused.matches(":focus-visible")) return null;
    const card = cardInGrid(grid, focused);
    if (!card) return null;
    const view = doc.defaultView ?? window;
    const mobile = mobileFocusFrame(doc, view);
    if (mobile) {
      if (!moved) return null;
    } else {
      const href = card.querySelector(GAME_CARD_LINK) === focused ? focused.getAttribute("href") : null;
      if (!href || !pending?.has(href) || previous.pendingLinks?.has(href)) return null;
    }

    const rect = focused.getBoundingClientRect(), outline = view.getComputedStyle(focused);
    const x = rect.left + rect.width / 2;
    const frame = mobile ?? desktopFocusFrame(doc, view, x);
    const ring = Math.max(0, (parseFloat(outline.outlineWidth) || 0) + (parseFloat(outline.outlineOffset) || 0));
    // On desktop the link body must have been visible, but the old lower
    // outline may already be clipped, and native Tab scrolling can round the
    // link's bottom by one CSS pixel.
    if (!rect.width || !rect.height || rect.top - ring < frame.top ||
        rect.bottom + (mobile ? ring : -1) > frame.navEdge ||
        rect.left >= frame.right || rect.right <= frame.left) return null;
    // A sticky header or another overlay may already obscure the target.
    const edge = Math.min(1, rect.height / 2);
    if (!card.contains(doc.elementFromPoint(x, rect.top + edge)) ||
        !card.contains(doc.elementFromPoint(x, mobile ? rect.bottom - edge :
          Math.min(rect.bottom - edge, frame.navEdge - 1)))) return null;
    return { focused, card, bottom: rect.bottom, height: rect.height, ring, topEdge: frame.top,
      navEdge: frame.navEdge, desktopPending: mobile === null };
  }

  componentDidUpdate(_previous: GridFocusProps, _state: unknown, snapshot: GridFocusSnapshot | null) {
    if (!snapshot) return;
    const grid = this.grid.current;
    const doc = grid?.ownerDocument;
    const { focused, card, bottom, ring } = snapshot;
    if (!grid || !doc || doc.visibilityState === "hidden" || !doc.hasFocus() || doc.activeElement !== focused ||
        this.pointerFocus === focused || !focused.isConnected || !focused.matches(":focus-visible") ||
        cardInGrid(grid, focused) !== card) return;
    const view = doc.defaultView ?? window;
    const mobile = mobileFocusFrame(doc, view);
    if (mobile ? snapshot.desktopPending : !snapshot.desktopPending) return;
    const rect = focused.getBoundingClientRect();
    const frame = mobile ?? desktopFocusFrame(doc, view, rect.left + rect.width / 2);
    if (frame.navEdge !== snapshot.navEdge ||
        (snapshot.desktopPending ? rect.height <= snapshot.height : frame.top !== snapshot.topEdge)) return;
    const delta = Math.ceil(rect.bottom + ring - frame.navEdge);
    if (rect.bottom <= bottom || rect.left >= frame.right || rect.right <= frame.left ||
        delta <= 0 || rect.top - delta - ring < frame.top) return;
    view.scrollBy({ top: delta, behavior: "instant" });
  }

  render() {
    return <div ref={this.grid} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
      onPointerDownCapture={this.markPointer} onWheelCapture={this.markPointer}
      onKeyDownCapture={(event) => { if (event.nativeEvent.isTrusted) this.pointerFocus = null; }}
      onBlurCapture={(event) => { if (this.pointerFocus === event.target) this.pointerFocus = null; }}
    >{this.props.children}</div>;
  }
}

interface GamesListProps {
  selectedDate: string;
  onDateNavigate?: (date: string, zone?: string) => void;
  timeZone?: string;
  initialGames?: ScheduleGame[];
  initialLiveObservations?: LiveObservations;
  // HomeClient resolves the browser date/zone after hydration. Keep any valid
  // server seed visible, but avoid an immediately superseded initial request.
  readyToFetch?: boolean;
  // HomeClient supplies a server-stable first paint, then resolves local today.
  // Recent games can keep playing after this selected calendar day has ended.
  isToday: boolean;
}

export default function GamesList({ selectedDate, initialGames, initialLiveObservations, isToday, timeZone, readyToFetch = true, onDateNavigate }: GamesListProps) {
  const { t, locale } = useLocale();
  const isZh = locale === "zh";
  // Keep implicit-local identity stable across SSR/hydration. Resolve the actual
  // browser timezone only in fetchGames, as before.
  const requestKey = `${selectedDate}:${timeZone ?? "local"}`;
  const [{ games: responseGames, archivedFinalGameIds, navigation, planned, espn: responseEspn,
    espnSupplemental: responseSupplemental, key: responseKey, archivedFinalIdentities,
    retainedNba, previousFinals, staleNba, staleEspn, liveObservations, retryLive, receivedAt, order, comparisonEpoch, answeredEpoch }, setResults] = useState<ScoreSnapshot & {
    navigation: ScheduleNavigation | null; planned: PlannedFixtureView | null;
    espn: EspnScoreboardView | null; espnSupplemental: boolean; key: string;
    archivedFinalIdentities: ArchivedFinalIdentity[];
    retainedNba: boolean; previousFinals: boolean; staleEspn: boolean;
    retryLive: boolean; comparisonEpoch: number; answeredEpoch: number;
  }>({
    order: null, comparisonEpoch: 0, answeredEpoch: 0, receivedAt: null, games: initialGames || [], navigation: null, planned: null, espn: null, espnSupplemental: false,
    key: requestKey, archivedFinalGameIds: [], archivedFinalIdentities: [], retainedNba: false, previousFinals: false, staleNba: false, staleEspn: false,
    liveObservations: readLiveObservations(initialLiveObservations, initialGames ?? []), retryLive: false,
  });
  const [loading, setLoading] = useState(!initialGames);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const initialSeedKey = useRef(initialGames?.length ? requestKey : null);
  const [requests] = useState(createLatestRequestGate);
  // Track actual request scope even when an intervening date never finishes loading.
  const finalScope = useRef({ key: "", epoch: 0 });
  // Gate every score consumer before date/timezone effects run. Retained scores
  // and errors only belong to their requested day and timezone scope.
  const unsettledConflictScope = answeredEpoch !== comparisonEpoch &&
    responseGames.some(game => {
      const key = scoreIdentity(game);
      const record = key ? order?.get(key) : undefined;
      return record?.game === game && !!record.pendingFinal;
    });
  const hasMatchingResults = responseKey === requestKey && !unsettledConflictScope;
  const games = useMemo(() => hasMatchingResults ? responseGames : [], [responseGames, hasMatchingResults]);
  const error = errorKey === requestKey;
  const espnSupplemental = hasMatchingResults && responseSupplemental && games.length > 0;
  const espn = useMemo(() => {
    if (!hasMatchingResults || (games.length > 0 && !espnSupplemental) || !responseEspn) return null;
    if (!staleEspn || responseEspn.state !== "ready" || !archivedFinalIdentities.length) return responseEspn;
    // Reconcile only the displayed snapshot; keep its original retrieval
    // timestamp and its unmodified events for another same-scope retry.
    return { ...responseEspn, games: remainingEspnGames(responseEspn.games, archivedFinalIdentities) };
  }, [archivedFinalIdentities, espnSupplemental, games.length, hasMatchingResults, responseEspn, staleEspn]);
  const archivedOnly = espnSupplemental && games.every(game => archivedFinalGameIds.includes(game.gameId));

  const fetchGames = useCallback(async (date: string) => {
    const request = requests.begin();
    const { signal } = request;
    const key = `${date}:${timeZone ?? "local"}`;
    const requestedTimeZone = timeZone ?? localTz();
    const scope = `${date}:${requestedTimeZone}`;
    if (scope !== finalScope.current.key) {
      finalScope.current = { key: scope, epoch: finalScope.current.epoch + Number(finalScope.current.key !== "") };
    }
    const epoch = finalScope.current.epoch;
    setResults((previous) => ({ ...previous, navigation: null, planned: null, comparisonEpoch: epoch }));
    try {
      const gamesRes = await fetch(`/api/games?date=${date}&tz=${encodeURIComponent(requestedTimeZone)}&navigation=1`, { signal });
      if (!gamesRes.ok) throw new Error("Failed to fetch games");
      const gamesJson = await gamesRes.json();
      if (!request.isCurrent()) return;
      const rawGames: ScheduleGame[] = gamesJson.data || [];
      rawGames.sort((a, b) => {
        const order = (s: number) => s === 2 ? 0 : s === 1 ? 1 : 2;
        return order(a.gameStatus) - order(b.gameStatus);
      });
      const nextEspn = gamesJson.espn ? normalizeEspnScoreboardView(gamesJson.espn, date, requestedTimeZone) : null;
      const supplemental = gamesJson.espnSupplemental === true && rawGames.length > 0;
      const providerFailed = (supplemental || (rawGames.length === 0 && !!gamesJson.espn)) &&
        (!nextEspn || nextEspn.state === "unavailable");
      setErrorKey(providerFailed ? key : null);
      const archived = new Set(Array.isArray(gamesJson.archivedFinalGameIds) ? gamesJson.archivedFinalGameIds : []);
      const receivedAt = Date.now();
      setResults(previous => {
        const sameScope = previous.key === key && previous.answeredEpoch === epoch;
        const ordered = orderScores(rawGames, gamesJson.liveObservations, archived, sameScope ? previous : null, receivedAt, epoch);
        const presentIds = new Set(ordered.games.map(game => game.gameId));
        // Keep explicit archive receipts separate from a previous response.
        // Never retain an ordinary live NBA card as current.
        const retained = providerFailed && sameScope
          ? previous.games.filter(game => game.gameStatus === 3 && previous.archivedFinalGameIds.includes(game.gameId) && !presentIds.has(game.gameId))
          : [];
        const retainEspn = providerFailed && sameScope && previous.espn?.state === "ready" && previous.espn.games.length > 0;
        const retainedIds = new Set(retained.map(game => game.gameId));
        const { view, remembered } = reconcileTerminalFallback(ordered.order, [...ordered.games, ...retained],
          retainEspn ? previous.espn : nextEspn, providerFailed, sameScope ? previous.games : [], receivedAt);
        const previousFinals = remembered.length > 0;
        const displayed = [...ordered.games, ...retained];
        const archiveIds = [...ordered.archivedIds, ...retainedIds];
        const displayedArchives = new Set(displayed.filter(row => archiveIds.includes(row.gameId)));
        const incomingArchives = new Set(rawGames.filter(row => archived.has(row.gameId) && displayedArchives.has(row)).map(row => row.gameId));
        const previousArchives = new Set(sameScope
          ? previous.games.filter(row => displayedArchives.has(row) && previous.archivedFinalGameIds.includes(row.gameId)).map(row => row.gameId)
          : []);
        // The identity receipt contains no scores. Its evidence belongs to
        // the source row, not another result for the same matchup.
        const incomingReceipts = normalizeArchivedFinalIdentities(gamesJson.archivedFinalIdentities, rawGames)
          .filter(receipt => incomingArchives.has(receipt.nbaGameId));
        const receiptIds = new Set(incomingReceipts.map(receipt => receipt.nbaGameId));
        const receipts = [...incomingReceipts, ...previous.archivedFinalIdentities.filter(
          receipt => previousArchives.has(receipt.nbaGameId) && !receiptIds.has(receipt.nbaGameId))];
        return {
          games: retained.length || previousFinals ? [...ordered.games, ...retained, ...remembered] : ordered.games,
          previousFinals,
          order: ordered.order, receivedAt, comparisonEpoch: epoch, answeredEpoch: epoch,
          archivedFinalGameIds: archiveIds,
          archivedFinalIdentities: normalizeArchivedFinalIdentities(receipts, displayed),
          retainedNba: retained.length > 0,
          staleNba: false,
          staleEspn: retainEspn,
          liveObservations: ordered.proofs,
          retryLive: gamesJson.retryLive === true,
          // Keep the last successful scores and their original retrieval time
          // only for this exact date/zone. The banner labels a failed refresh.
          espn: view,
          espnSupplemental: supplemental || retained.length > 0 || previousFinals,
          planned: gamesJson.planned ? normalizePlannedFixtureView(gamesJson.planned, { mode: "day", date, timeZone: requestedTimeZone }) : null,
          navigation: rawGames.length === 0 ? gamesJson.navigation ?? null : null, key,
        };
      });
    } catch {
      if (request.isCurrent()) {
        setErrorKey(key);
        setResults(previous => {
          if (previous.key !== key || previous.answeredEpoch !== epoch) return previous;
          // A whole-request failure on the ordinary NBA view does not mean
          // the previous scores were replaced. Keep them visible as stale and
          // keep polling if relevant. Never revive live rows in a mixed view.
          const keepNbaSnapshot = !previous.espnSupplemental && !previous.espn && previous.games.length > 0;
          const keptGames = keepNbaSnapshot ? previous.games : previous.games.filter(game => game.gameStatus !== 2);
          return {
            ...previous, games: keptGames, retainedNba: keptGames.length > 0, staleNba: keepNbaSnapshot,
            staleEspn: previous.espn?.state === "ready" && previous.espn.games.length > 0,
          };
        });
      }
    } finally {
      if (request.isCurrent()) setLoading(false);
    }
  }, [requests, timeZone]);

  useEffect(() => {
    if (!readyToFetch) return;
    const seededScope = initialSeedKey.current;
    initialSeedKey.current = null;
    if (seededScope === requestKey) {
      return () => requests.cancel();
    }
    setLoading(true);
    fetchGames(selectedDate);
    return () => requests.cancel();
  }, [selectedDate, fetchGames, requests, readyToFetch, requestKey]);

  const refreshGames = useCallback(() => {
    fetchGames(selectedDate);
  }, [fetchGames, selectedDate]);

  const { liveCandidates, upcoming, final } = useMemo(() => ({
    liveCandidates: games.filter((g) => g.gameStatus === 2),
    upcoming: games.filter((g) => g.gameStatus === 1),
    final: games.filter((g) => g.gameStatus === 3),
  }), [games]);
  // Keep the existing cross-midnight rule and independently honor a scoped
  // retry hint when the API has already withheld every stale live row.
  const pollNba = (hasMatchingResults && retryLive) ||
    (liveCandidates.length > 0 && (isToday || (readyToFetch && hasRecentLiveGame(liveCandidates))));
  const observations = hasMatchingResults ? liveObservations : EMPTY_OBSERVATIONS;
  const espnHasLiveGames = !!espn?.games.some(game => game.status === "live");
  const espnRetrievedAt = espnHasLiveGames && espn && /(Z|[+-]\d{2}:\d{2})$/.test(espn.retrievedAtUTC)
    ? Date.parse(espn.retrievedAtUTC) : undefined;
  const clockPoints = useMemo(() => {
    const points = liveCandidates.flatMap(({ gameId }) => observations[gameId]
      ? [{ key: gameId, observedAt: observations[gameId].observedAt }] : []);
    if (validObservationTime(espnRetrievedAt)) points.push({ key: "espn", observedAt: espnRetrievedAt });
    return points;
  }, [liveCandidates, observations, espnRetrievedAt]);
  const clock = useLiveClock(requestKey, clockPoints, readyToFetch, hasMatchingResults ? receivedAt : null);
  const liveNow = !staleNba && pollNba ? liveCandidates.filter(({ gameId }) =>
    isFresh(clock, gameId, observations[gameId]?.observedAt)) : [];
  const liveIds = new Set(liveNow.map(game => game.gameId));
  const lastKnown = liveCandidates.filter(game => !liveIds.has(game.gameId));
  const hasLiveGames = liveNow.length > 0;
  const espnDisplayStale = staleEspn || (espnHasLiveGames && !isFresh(clock, "espn", espnRetrievedAt));
  const showLiveRefresh = hasLiveGames || (espnHasLiveGames && !espnDisplayStale);
  const shouldPoll = pollNba || espnHasLiveGames;
  const refresher = (
    <div hidden={!showLiveRefresh}>
      <LiveScoreRefresher hasLiveGames={shouldPoll} onRefresh={refreshGames} />
    </div>
  );
  const refreshErrorMessage = staleEspn && espn?.games.length
    ? (isZh ? "刷新失败，正在显示上次成功获取的 ESPN 比分。" : "Refresh failed. Showing the last successfully retrieved ESPN scores.")
    : retainedNba ? t.home.refreshFailed : (isZh ? "比分刷新失败。" : "Refresh failed.");

  const pendingFinals = useMemo(() => {
    const pending = new Map<ScheduleGame, NonNullable<OrderedScore["pendingFinal"]>>();
    if (hasMatchingResults && order) for (const game of final) {
      const key = scoreIdentity(game);
      const record = key ? order.get(key) : undefined;
      if (record?.game === game && record.comparisonEpoch === comparisonEpoch && record.pendingFinal && uniqueFinalIdentity(game, games)) {
        pending.set(game, record.pendingFinal);
      }
    }
    return pending;
  }, [hasMatchingResults, order, final, games, comparisonEpoch]);
  const gameOfTheDay = useMemo(() => {
    const eligible = final.filter(game => !pendingFinals.has(game));
    if (eligible.length === 0) return null;
    const closest = eligible.reduce((best, g) => {
      const diff = Math.abs(g.homeTeam.score - g.awayTeam.score);
      const bestDiff = Math.abs(best.homeTeam.score - best.awayTeam.score);
      return diff < bestDiff ? g : best;
    });
    const margin = Math.abs(closest.homeTeam.score - closest.awayTeam.score);
    if (margin > 20) return null;
    return { ...closest, margin };
  }, [final, pendingFinals]);

  // Date breakdown for hero display — must run before any early return (rules-of-hooks)
  const dateObj = useMemo(() => new Date(selectedDate + "T12:00:00"), [selectedDate]);

  if (loading || (!hasMatchingResults && !error)) {
    return (
      <div className="mt-6">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div key={i} className="glass-tile p-4 h-[180px]">
              <div className="skeleton-shimmer h-4 w-16 rounded mb-3" />
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="skeleton-shimmer w-8 h-8 rounded-full" />
                    <div className="skeleton-shimmer h-4 w-32 rounded" />
                  </div>
                  <div className="skeleton-shimmer h-6 w-8 rounded" />
                </div>
                <div className="border-t border-border/50" />
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-3">
                    <div className="skeleton-shimmer w-8 h-8 rounded-full" />
                    <div className="skeleton-shimmer h-4 w-32 rounded" />
                  </div>
                  <div className="skeleton-shimmer h-6 w-8 rounded" />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // Full-screen error when this scope has nothing to show. A failed same-scope
  // refresh keeps its scores with a soft banner, never another date/zone's scores.
  if (error && games.length === 0 && !espn) {
    return (
      <div className="mt-6">
        {shouldPoll && refresher}
        <EmptyState
          icon={AlertCircle}
          tone="danger"
          title={t.home.failedToLoad}
          description={isZh ? "网络可能较慢，或数据源暂时不可用。" : "Network may be slow or the data source is temporarily unavailable."}
          action={{ label: t.common.retry, onClick: () => { setLoading(true); fetchGames(selectedDate); } }}
        />
      </div>
    );
  }

  // Compact editorial summary line — no padding tiles
  const monthShort = dateObj.toLocaleDateString("en-US", { month: "short" }).toUpperCase();
  const weekday = dateObj.toLocaleDateString("en-US", { weekday: "short" }).toUpperCase();
  const dayNum = dateObj.getDate();

  const cardGroups = [
    { id: "live", rows: liveNow, title: t.home.liveNow },
    { id: "last-known", rows: lastKnown, title: isZh ? "上次比分" : "Last known scores" },
    { id: "upcoming", rows: upcoming, title: t.common.upcoming },
    { id: "final", rows: final, title: t.common.final },
  ].filter(({ rows }) => rows.length > 0);

  return (
    <>
      {error && (
        <div className="mt-4 flex items-center gap-2 px-3 py-2 rounded-lg bg-warning/10 border border-warning/30 text-warning text-xs">
          <AlertCircle size={14} className="shrink-0" />
          <span className="flex-1" role="status">{refreshErrorMessage}</span>
          <button
            onClick={() => {
              if (staleNba) setErrorKey(null);
              fetchGames(selectedDate);
            }}
            className="font-medium underline decoration-dashed hover:no-underline"
          >
            {t.common.retry}
          </button>
        </div>
      )}
      {hasMatchingResults && previousFinals && (
        <p role="status" className="mt-3 text-xs text-text-secondary">
          {isZh ? "部分比赛显示上次确认的终场，暂未取得更新结果。" : "Some games show a previously confirmed final. No newer result is available."}
        </p>
      )}
      {/* Keep a needed retry timer, not a visible "Live" label for old scores. */}
      {refresher}

      {/* Live score ticker (only when live games — high-signal real-time element) */}
      {hasLiveGames && (
        <ScoreTicker
          games={liveNow.map((g) => ({
            gameId: g.gameId,
            awayTricode: g.awayTeam.teamTricode,
            homeTricode: g.homeTeam.teamTricode,
            awayScore: g.awayTeam.score,
            homeScore: g.homeTeam.score,
            gameStatusText: g.gameStatusText,
          }))}
        />
      )}

      {/* Editorial status line — minimal, only when games exist */}
      {games.length > 0 && (
        <div className="mt-4 flex items-center gap-3 font-mono text-[10px] uppercase tracking-[0.25em] text-text-secondary">
          <span>{weekday} {monthShort} {dayNum}</span>
          <span className="h-px flex-1 bg-border" />
          <span>
            <span className="text-text-primary font-semibold tabular-nums">{games.length}</span> {archivedOnly ? (isZh ? "场已保存的 NBA 终场" : "archived NBA finals")
              : espnSupplemental ? (isZh ? "场 NBA 记录" : "NBA records") : "games"}
          </span>
          {hasLiveGames && (
            <span className="flex items-center gap-1.5 text-success">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full rounded-full bg-success opacity-75 animate-ping" />
                <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-success" />
              </span>
              <span className="font-bold tabular-nums">{liveNow.length}</span> live
            </span>
          )}
        </div>
      )}

      {/* ─── Game of the Day featured tile ─────────────────── */}
      {gameOfTheDay && (
        <Link
          key={scoreIdentity(gameOfTheDay) ?? gameOfTheDay.gameId}
          href={gameDetailUrl(gameOfTheDay.gameId, timeZone)}
          prefetch={timeZone ? false : undefined}
          className="glass-tile glass-tile-featured block mt-5 cursor-pointer relative overflow-hidden group"
        >
          {/* Decorative watermark logos — 160×160 (down from 280×280) keeps
              the featured-tile "wow" effect without making the watermark the
              LCP candidate. CSS background-image, opacity-0.08, two corners. */}
          <div
            aria-hidden
            className="absolute -left-8 top-1/2 -translate-y-1/2 w-[160px] h-[160px] opacity-[0.08] group-hover:opacity-[0.14] transition-opacity pointer-events-none bg-no-repeat bg-contain bg-center"
            style={{ backgroundImage: `url('${teamLogoUrl(gameOfTheDay.awayTeam.teamId)}')` }}
          />
          <div
            aria-hidden
            className="absolute -right-8 top-1/2 -translate-y-1/2 w-[160px] h-[160px] opacity-[0.08] group-hover:opacity-[0.14] transition-opacity pointer-events-none bg-no-repeat bg-contain bg-center"
            style={{ backgroundImage: `url('${teamLogoUrl(gameOfTheDay.homeTeam.teamId)}')` }}
          />
          <div className="absolute inset-0 bg-gradient-to-r from-accent/10 via-transparent to-accent-amber/10 pointer-events-none" />

          <div className="relative p-5 sm:p-6 flex items-center gap-4 sm:gap-6">
            {/* Away team */}
            <div className="flex-1 flex items-center gap-3">
              <Image
                src={teamLogoUrl(gameOfTheDay.awayTeam.teamId)}
                alt={gameOfTheDay.awayTeam.teamTricode}
                width={48}
                height={48}
                unoptimized
                className="shrink-0"
              />
              <div className="min-w-0">
                <p className="text-[9px] font-mono uppercase tracking-[0.2em] text-text-secondary truncate">Away</p>
                <p className="text-sm font-bold text-text-primary truncate">{gameOfTheDay.awayTeam.teamTricode}</p>
              </div>
            </div>

            {/* Center: Score + label */}
            <div className="text-center shrink-0">
              <p className="text-[9px] font-mono uppercase tracking-[0.25em] text-accent-amber mb-1 flex items-center justify-center gap-1">
                <span>★</span> {t.home.gameOfTheDay} <span>★</span>
              </p>
              <p className="text-3xl sm:text-4xl font-light font-mono tabular-nums leading-none tracking-tight text-text-primary">
                {gameOfTheDay.awayTeam.score}
                <span className="text-text-secondary/40 mx-2 font-extralight">–</span>
                {gameOfTheDay.homeTeam.score}
              </p>
              <p className="text-[10px] font-mono tabular-nums text-text-secondary mt-1.5">
                <span className="text-accent-amber font-bold">{gameOfTheDay.margin}</span> pt margin
              </p>
            </div>

            {/* Home team */}
            <div className="flex-1 flex items-center gap-3 justify-end">
              <div className="min-w-0 text-right">
                <p className="text-[9px] font-mono uppercase tracking-[0.2em] text-text-secondary truncate">Home</p>
                <p className="text-sm font-bold text-text-primary truncate">{gameOfTheDay.homeTeam.teamTricode}</p>
              </div>
              <Image
                src={teamLogoUrl(gameOfTheDay.homeTeam.teamId)}
                alt={gameOfTheDay.homeTeam.teamTricode}
                width={48}
                height={48}
                unoptimized
                className="shrink-0"
              />
            </div>
          </div>
        </Link>
      )}

      {espn?.state === "unavailable" && <EspnScoreboard view={espn} supplemental={espnSupplemental} />}

      {/* Game cards by status — each group is its own section divider */}
      {games.length > 0 ? (
        <div className="space-y-6 mt-6">
          {games.some((g) => isPlayoff(g.gameId)) && (
            <div className="glass-tile glass-tile-featured px-4 py-2 text-center">
              <span className="text-xs font-bold text-accent-amber uppercase tracking-[0.25em]">★ {t.home.playoffGamesToday}</span>
            </div>
          )}

          {/* Keep keyed cards mounted when they move between status groups. */}
          <GameFocusGrid scope={requestKey}
            pendingLinks={pendingFinals.size > 0
              ? new Set(Array.from(pendingFinals.keys(), game => gameDetailUrl(game.gameId, timeZone)))
              : undefined}
            arrangement={JSON.stringify(cardGroups.map(({ id, rows }) => [id, rows.map(({ gameId }) => gameId)]))}>
            {cardGroups.flatMap(({ id, rows, title }, index) => {
              const live = id === "live";
              const stale = id === "last-known";
              const tracking = live || stale;
              return [
                <div key={`heading:${id}`} className={`col-span-full flex items-center gap-3 -mb-1${index ? " mt-2" : ""}`}>
                  <h2 className={`text-[10px] font-mono uppercase tracking-[0.25em] flex items-center gap-2 ${live ? "text-success" : "text-text-secondary"}`}>
                    {live && <span className="relative flex h-2 w-2">
                      <span className="absolute inline-flex h-full w-full rounded-full bg-success opacity-75 animate-ping" />
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-success" />
                    </span>}
                    {!tracking && <span className={`inline-block w-1.5 h-1.5 rounded-full ${id === "upcoming" ? "bg-accent" : "bg-text-secondary/50"}`} />}
                    {title}
                  </h2>
                  <span className={`h-px flex-1 ${live ? "bg-success/30" : "bg-border"}`} />
                  <span className={`text-[10px] font-mono tabular-nums ${live ? "text-success/80" : stale ? "text-text-secondary" : "text-text-secondary/70"}`}>
                    {rows.length} {isZh ? "场比赛" : rows.length === 1 ? "game" : "games"}
                    {tracking && pollNba && <span className="text-text-secondary/60 ml-2">· {stale
                      ? (staleNba ? (isZh ? "自动重试" : "auto retry") : (isZh ? "自动核验" : "auto checking"))
                      : (isZh ? "自动刷新" : "auto")}</span>}
                  </span>
                </div>,
                ...rows.map(game => {
                  const observedAt = tracking ? observations[game.gameId]?.observedAt : undefined;
                  return <GameCard key={scoreIdentity(game) ?? game.gameId} game={game} timeZone={timeZone} stale={tracking ? stale : undefined}
                    pendingFinal={pendingFinals.get(game)}
                    observedAt={clock && observedAt !== undefined && observedAt <= clock.now ? observedAt : undefined} />;
                }),
              ];
            })}
          </GameFocusGrid>
        </div>
      ) : espn?.state === "ready" ? (
        <EspnScoreboard view={espn} stale={espnDisplayStale} />
      ) : hasMatchingResults && planned?.state === "snapshot" ? (
        <PlannedFixtureSection view={planned} onDateNavigate={onDateNavigate} />
      ) : pollNba ? (
        <p role="status" className="py-12 text-center text-sm text-text-secondary">
          {isZh ? "比分仍在核验，暂无法确认。" : "Scores are still being checked and are not yet confirmed."}
        </p>
      ) : (
        <div className="flex flex-col items-center justify-center py-12 text-text-secondary">
          <svg viewBox="0 0 80 80" className="w-16 h-16 mb-4 opacity-20">
            <circle cx="40" cy="40" r="30" fill="none" stroke="currentColor" strokeWidth="2" />
            <line x1="40" y1="10" x2="40" y2="70" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10,40 Q40,15 70,40" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10,40 Q40,65 70,40" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <ScheduleEmptyNavigation timeZone={timeZone} date={selectedDate} navigation={hasMatchingResults ? navigation : null} isZh={isZh} onDateNavigate={onDateNavigate} />
          {(() => {
            const facts = [
              "Wilt Chamberlain scored 100 points in a single game on March 2, 1962.",
              "The NBA three-point line was introduced in the 1979-80 season.",
              "Kareem Abdul-Jabbar held the all-time regular season scoring record with 38,387 points (surpassed by LeBron in 2023).",
              "The longest NBA game lasted 6 overtimes — Indianapolis vs Rochester in 1951.",
              "The NBA has had 30 teams since the 2004-05 season.",
              "Michael Jordan has 6 NBA Finals MVP awards — the most in history.",
              "The shot clock was introduced in 1954 to speed up the game.",
              "Tim Duncan was drafted #1 overall in 1997 and won 5 championships with the Spurs.",
            ];
            const idx = new Date(selectedDate).getDate() % facts.length;
            return (
              <div className="glass-tile p-4 mb-4 max-w-md text-center">
                <p className="text-[10px] text-text-secondary uppercase font-medium mb-1">{t.home.funFact}</p>
                <p className="text-xs text-text-primary">{facts[idx]}</p>
              </div>
            );
          })()}
          <div className="flex items-center gap-3 text-xs">
            <Link href="/standings" className="px-3 py-1.5 bg-bg-card border border-border rounded-lg hover:border-accent/50 transition-colors">{t.home.rankings}</Link>
            <Link href="/search" className="px-3 py-1.5 bg-bg-card border border-border rounded-lg hover:border-accent/50 transition-colors">{t.home.searchPlayers}</Link>
            <Link href="/injuries" className="px-3 py-1.5 bg-bg-card border border-border rounded-lg hover:border-accent/50 transition-colors">{t.home.injuryReport}</Link>
          </div>
          {isToday && (
            <div className="mt-6 w-full max-w-lg">
              <p className="text-xs text-text-secondary uppercase font-medium mb-3 text-center">{isZh ? "更多浏览方式" : "More ways to explore"}</p>
              <div className="grid grid-cols-2 gap-3">
                <Link href={homeDateUrl(offsetCalendarDate(selectedDate,-1), timeZone)}
                  onNavigate={onDateNavigate ? () => onDateNavigate(offsetCalendarDate(selectedDate, -1), timeZone) : undefined} className="flex flex-col items-center gap-1.5 p-4 glass-tile hover:border-accent/50 transition-colors">
                  <span className="text-sm font-medium text-text-primary">{t.home.browseRecent}</span>
                  <span className="text-[10px] text-text-secondary">{isZh ? "前一天的比赛" : "Previous day’s games"}</span>
                </Link>
                <Link href="/standings" className="flex flex-col items-center gap-1.5 p-4 glass-tile hover:border-accent/50 transition-colors">
                  <span className="text-sm font-medium text-text-primary">{t.home.checkStandings}</span>
                  <span className="text-[10px] text-text-secondary">{t.home.conferenceRankings}</span>
                </Link>
                <Link href="/search" className="flex flex-col items-center gap-1.5 p-4 glass-tile hover:border-accent/50 transition-colors">
                  <span className="text-sm font-medium text-text-primary">{t.home.findPlayer}</span>
                  <span className="text-[10px] text-text-secondary">{t.home.findAnyPlayer}</span>
                </Link>
                <Link href="/injuries" className="flex flex-col items-center gap-1.5 p-4 glass-tile hover:border-accent/50 transition-colors">
                  <span className="text-sm font-medium text-text-primary">{t.home.injuryReport}</span>
                  <span className="text-[10px] text-text-secondary">{t.home.latestInjury}</span>
                </Link>
              </div>
            </div>
          )}
        </div>
      )}

      {espnSupplemental && espn?.state === "ready" && <EspnScoreboard view={espn} supplemental stale={espnDisplayStale} />}
      {isToday && !espn && <TodayStars />}
    </>
  );
}
