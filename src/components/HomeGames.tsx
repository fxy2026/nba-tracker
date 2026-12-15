import type { ReactNode } from "react";
import { getTodayScoreboard, getScoreboardSourceDate, getScoreboardLiveObservedAt, type ScheduleGame } from "@/lib/api";
import { isCredibleScoreboardFinal } from "@/lib/scoreboard-final";
import { canScoreboardConfirmDate, getKnownScoreboardFinalState, getScoreboardRowConflict } from "@/lib/scoreboard-evidence";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import HomeClient from "./HomeClient";
import type { LiveObservations } from "./GamesList";

interface Props {
  initialDate: string;
  initialIsToday: boolean;
  afterGames?: ReactNode;
}

const easternDate = createZonedCalendarDate("America/New_York");

// Only ET-today uses the small live scoreboard. Dated views still leave the
// full schedule to the client, and timezone correction stays in HomeClient.
// This component suspends independently of the homepage's search/static shell.
export default async function HomeGames({ initialDate, initialIsToday, afterGames }: Props) {
  let initialGames: ScheduleGame[] | undefined;
  let initialLiveObservations: LiveObservations | undefined;
  if (initialIsToday) {
    try {
      const liveGames = await getTodayScoreboard();
      // The CDN can still serve the previous day's finals after ET midnight.
      // A non-empty seed suppresses the client's first day lookup. A
      // disputed final invalidates the whole seed, not just that row, so the
      // scoped lookup can recover other scores and independently saved finals.
      if (liveGames.length > 0 && getScoreboardSourceDate(liveGames) === initialDate &&
          canScoreboardConfirmDate(liveGames, initialDate) &&
          !liveGames.some(game => getScoreboardRowConflict(liveGames, game) !== null ||
            (game.gameStatus === 3 && !isCredibleScoreboardFinal(game)))) {
        // Keep exact duplicates once, and leave other ET days to their own
        // lookup. The clock reader still receives the original batch and row.
        const seen = new Set<string>();
        const seed = liveGames.filter(game => {
          const utc = game.gameTimeUTC;
          if (seen.has(game.gameId) || typeof utc !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(utc) ||
              !Number.isFinite(Date.parse(utc)) || easternDate(utc) !== initialDate) return false;
          seen.add(game.gameId);
          return true;
        });
        const observations: [string, LiveObservations[string]][] = [];
        for (const game of seed) {
          if (game.gameStatus !== 2) continue;
          const observedAt = getScoreboardLiveObservedAt(liveGames, game);
          if (observedAt !== null) observations.push([game.gameId, { source: "scoreboard", observedAt }]);
        }
        const mapped = seed.map(g => ({
          gameId: g.gameId,
          gameCode: g.gameCode,
          gameStatus: g.gameStatus,
          gameStatusText: g.gameStatusText,
          gameDateTimeUTC: g.gameTimeUTC,
          homeTeam: { ...g.homeTeam, teamSlug: "" },
          awayTeam: { ...g.awayTeam, teamSlug: "" },
          seriesText: g.seriesText,
          gameLeaders: g.gameLeaders,
        }));
        // The SSR seed has no independent archive attribution. Do not let a
        // raw row that conflicts with this process's known terminal prevent
        // the client from making its first scoped recovery request.
        if (!mapped.some(game => {
          const decision = getKnownScoreboardFinalState(game);
          return decision === "nonfinal-after-final" || decision === "conflicts-final";
        })) {
          initialGames = mapped;
          if (observations.length > 0) initialLiveObservations = Object.fromEntries(observations);
        }
      }
    } catch { /* Client fetch remains the fallback, never a fabricated empty day. */ }
  }
  return <HomeClient initialDate={initialDate} initialIsToday={initialIsToday} initialGames={initialGames} initialLiveObservations={initialLiveObservations} afterGames={afterGames} />;
}

export function HomeGamesLoading({ locale }: { locale: "en" | "zh" }) {
  return <div role="status" aria-busy="true">
    <span className="sr-only">{locale === "zh" ? "正在加载比赛…" : "Loading games…"}</span>
    <div aria-hidden="true">
      <div className="mx-auto mt-4 h-14 max-w-md rounded-lg skeleton-shimmer" />
      <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {Array.from({ length: 6 }, (_, i) => <div key={i} className="h-[180px] rounded-xl border border-border skeleton-shimmer" />)}
      </div>
    </div>
  </div>;
}
