"use client";

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import Link from "next/link";
import Image from "next/image";
import type { ScheduleGame } from "@/lib/nba-contracts";
import { teamLogoUrl } from "@/lib/teamUrls";
import { isPlayoff } from "@/lib/games";
import { hasRecentLiveGame } from "@/lib/live-game-relevance";
import { createLatestRequestGate } from "@/lib/latest-request";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { homeDateUrl } from "@/lib/date-navigation";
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
import { normalizeArchivedFinalIdentities, remainingEspnGames, type ArchivedFinalIdentity } from "@/lib/partial-day-scoreboard";
import { AlertCircle } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";

interface GamesListProps {
  selectedDate: string;
  timeZone?: string;
  initialGames?: ScheduleGame[];
  // HomeClient resolves the browser date/zone after hydration. Keep any valid
  // server seed visible, but avoid an immediately superseded initial request.
  readyToFetch?: boolean;
  // HomeClient supplies a server-stable first paint, then resolves local today.
  // Recent games can keep playing after this selected calendar day has ended.
  isToday: boolean;
}

export default function GamesList({ selectedDate, initialGames, isToday, timeZone, readyToFetch = true }: GamesListProps) {
  const { t, locale } = useLocale();
  const isZh = locale === "zh";
  // Keep implicit-local identity stable across SSR/hydration. Resolve the actual
  // browser timezone only in fetchGames, as before.
  const requestKey = `${selectedDate}:${timeZone ?? "local"}`;
  const [{ games: responseGames, archivedFinalGameIds, navigation, planned, espn: responseEspn,
    espnSupplemental: responseSupplemental, key: responseKey, archivedFinalIdentities,
    retainedNba, staleNba, staleEspn }, setResults] = useState<{
    games: ScheduleGame[]; navigation: ScheduleNavigation | null; planned: PlannedFixtureView | null;
    espn: EspnScoreboardView | null; espnSupplemental: boolean; key: string;
    archivedFinalGameIds: string[]; archivedFinalIdentities: ArchivedFinalIdentity[];
    retainedNba: boolean; staleNba: boolean; staleEspn: boolean;
  }>({
    games: initialGames || [], navigation: null, planned: null, espn: null, espnSupplemental: false,
    key: requestKey, archivedFinalGameIds: [], archivedFinalIdentities: [], retainedNba: false, staleNba: false, staleEspn: false,
  });
  const [loading, setLoading] = useState(!initialGames);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const initialSeedKey = useRef(initialGames?.length ? requestKey : null);
  const [requests] = useState(createLatestRequestGate);
  // Gate every score consumer before date/timezone effects run. Retained scores
  // and errors only belong to their requested day and timezone scope.
  const hasMatchingResults = responseKey === requestKey;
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
    setResults((previous) => ({ ...previous, navigation: null, planned: null }));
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
      const currentArchived = rawGames.filter(game => game.gameStatus === 3 && archived.has(game.gameId)).map(game => game.gameId);
      setResults(previous => {
        const sameScope = previous.key === key;
        const presentIds = new Set(rawGames.map(game => game.gameId));
        // Only explicitly verified archived finals survive missing data on a
        // failed refresh. Never retain an ordinary live NBA card as current.
        const retained = providerFailed && sameScope
          ? previous.games.filter(game => game.gameStatus === 3 && previous.archivedFinalGameIds.includes(game.gameId) && !presentIds.has(game.gameId))
          : [];
        const retainEspn = providerFailed && sameScope && previous.espn?.state === "ready" && previous.espn.games.length > 0;
        const retainedIds = new Set(retained.map(game => game.gameId));
        return {
          games: retained.length ? [...rawGames, ...retained] : rawGames,
          archivedFinalGameIds: [...currentArchived, ...retainedIds],
          archivedFinalIdentities: [
            ...normalizeArchivedFinalIdentities(gamesJson.archivedFinalIdentities, rawGames),
            ...previous.archivedFinalIdentities.filter(identity => retainedIds.has(identity.nbaGameId)),
          ],
          retainedNba: retained.length > 0,
          staleNba: false,
          staleEspn: retainEspn,
          // Keep the last successful scores and their original retrieval time
          // only for this exact date/zone. The banner labels a failed refresh.
          espn: retainEspn ? previous.espn : nextEspn,
          espnSupplemental: supplemental || retained.length > 0,
          planned: gamesJson.planned ? normalizePlannedFixtureView(gamesJson.planned, { mode: "day", date, timeZone: requestedTimeZone }) : null,
          navigation: rawGames.length === 0 ? gamesJson.navigation ?? null : null, key,
        };
      });
    } catch {
      if (request.isCurrent()) {
        setErrorKey(key);
        setResults(previous => {
          if (previous.key !== key) return previous;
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

  const { liveNow, upcoming, final } = useMemo(() => ({
    liveNow: games.filter((g) => g.gameStatus === 2),
    upcoming: games.filter((g) => g.gameStatus === 1),
    final: games.filter((g) => g.gameStatus === 3),
  }), [games]);
  // Recheck on each render/refresh so a stale live-looking schedule row ages
  // out. The after-midnight extension waits for HomeClient's hydration gate.
  const pollNba = liveNow.length > 0 && (isToday || (readyToFetch && hasRecentLiveGame(liveNow)));
  const hasLiveGames = pollNba && !staleNba;
  const espnHasLiveGames = !!espn?.games.some(game => game.status === "live");
  const showLiveRefresh = hasLiveGames || (espnHasLiveGames && !staleEspn);
  const refreshErrorMessage = staleEspn && espn?.games.length
    ? (isZh ? "刷新失败，正在显示上次成功获取的 ESPN 比分。" : "Refresh failed. Showing the last successfully retrieved ESPN scores.")
    : retainedNba ? t.home.refreshFailed : (isZh ? "比分刷新失败。" : "Refresh failed.");

  const gameOfTheDay = useMemo(() => {
    if (final.length === 0) return null;
    const closest = final.reduce((best, g) => {
      const diff = Math.abs(g.homeTeam.score - g.awayTeam.score);
      const bestDiff = Math.abs(best.homeTeam.score - best.awayTeam.score);
      return diff < bestDiff ? g : best;
    });
    const margin = Math.abs(closest.homeTeam.score - closest.awayTeam.score);
    if (margin > 20) return null;
    return { ...closest, margin };
  }, [final]);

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
      {/* Keep a needed retry timer, not a visible "Live" label for old scores. */}
      <div hidden={!showLiveRefresh}>
        <LiveScoreRefresher hasLiveGames={pollNba || espnHasLiveGames} onRefresh={refreshGames} />
      </div>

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
          href={`/game/${gameOfTheDay.gameId}`}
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

          {liveNow.length > 0 && (
            <div>
              <div className="flex items-center gap-3 mb-3">
                <h2 className={`text-[10px] font-mono uppercase tracking-[0.25em] flex items-center gap-2 ${staleNba ? "text-text-secondary" : "text-success"}`}>
                  {!staleNba && <span className="relative flex h-2 w-2">
                    <span className="absolute inline-flex h-full w-full rounded-full bg-success opacity-75 animate-ping" />
                    <span className="relative inline-flex rounded-full h-2 w-2 bg-success" />
                  </span>}
                  {staleNba ? (isZh ? "上次比分" : "Last known scores") : t.home.liveNow}
                </h2>
                <span className={`h-px flex-1 ${staleNba ? "bg-border" : "bg-success/30"}`} />
                <span className={`text-[10px] font-mono tabular-nums ${staleNba ? "text-text-secondary" : "text-success/80"}`}>
                  {liveNow.length} {isZh ? "场比赛" : liveNow.length === 1 ? "game" : "games"}
                  {pollNba && <span className="text-text-secondary/60 ml-2">· {staleNba
                    ? (isZh ? "自动重试" : "auto retry") : (isZh ? "自动刷新" : "auto")}</span>}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {liveNow.map((game) => (
                  <GameCard key={game.gameId} game={game} stale={staleNba} />
                ))}
              </div>
            </div>
          )}

          {upcoming.length > 0 && (
            <div>
              <div className="flex items-center gap-3 mb-3">
                <h2 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary flex items-center gap-2">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-accent" />
                  {t.common.upcoming}
                </h2>
                <span className="h-px flex-1 bg-border" />
                <span className="text-[10px] font-mono tabular-nums text-text-secondary/70">
                  {upcoming.length} {isZh ? "场比赛" : upcoming.length === 1 ? "game" : "games"}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {upcoming.map((game) => (
                  <GameCard key={game.gameId} game={game} />
                ))}
              </div>
            </div>
          )}

          {final.length > 0 && (
            <div>
              <div className="flex items-center gap-3 mb-3">
                <h2 className="text-[10px] font-mono uppercase tracking-[0.25em] text-text-secondary flex items-center gap-2">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-text-secondary/50" />
                  {t.common.final}
                </h2>
                <span className="h-px flex-1 bg-border" />
                <span className="text-[10px] font-mono tabular-nums text-text-secondary/70">
                  {final.length} {isZh ? "场比赛" : final.length === 1 ? "game" : "games"}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {final.map((game) => (
                  <GameCard key={game.gameId} game={game} />
                ))}
              </div>
            </div>
          )}
        </div>
      ) : espn?.state === "ready" ? (
        <EspnScoreboard view={espn} stale={staleEspn} />
      ) : hasMatchingResults && planned?.state === "snapshot" ? (
        <PlannedFixtureSection view={planned} />
      ) : (
        <div className="flex flex-col items-center justify-center py-12 text-text-secondary">
          <svg viewBox="0 0 80 80" className="w-16 h-16 mb-4 opacity-20">
            <circle cx="40" cy="40" r="30" fill="none" stroke="currentColor" strokeWidth="2" />
            <line x1="40" y1="10" x2="40" y2="70" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10,40 Q40,15 70,40" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10,40 Q40,65 70,40" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <ScheduleEmptyNavigation timeZone={timeZone} date={selectedDate} navigation={hasMatchingResults ? navigation : null} isZh={isZh} />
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
                <Link href={homeDateUrl(offsetCalendarDate(selectedDate,-1), timeZone)} className="flex flex-col items-center gap-1.5 p-4 glass-tile hover:border-accent/50 transition-colors">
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

      {espnSupplemental && espn?.state === "ready" && <EspnScoreboard view={espn} supplemental stale={staleEspn} />}
      {isToday && !espn && <TodayStars />}
    </>
  );
}
