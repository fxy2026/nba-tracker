import { offsetCalendarDate } from "./calendar-date";
import type { EspnScoreboardView, EspnScoreGame } from "./espn-scoreboard";
import type { NbaPublicFinal } from "./nba-public-finals";
import { matchedEspnFinals } from "./partial-day-scoreboard";
import { createZonedCalendarDate } from "./zoned-calendar-date";

const easternDate = createZonedCalendarDate("America/New_York");

function instant(value: string): number {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

/** Match only within an already-validated, currently open official date result.
 * The UI must also check the current ET window when reusing a disclosure. This
 * pure matcher uses the supplied scoreboard receipt, not a local clock. */
export function matchOfficialFinalForCard(
  view: EspnScoreboardView, game: EspnScoreGame, date: string, finals: readonly NbaPublicFinal[],
): string | null {
  if (view.state !== "ready" || !view.games.includes(game) || game.status !== "final" || game.seasonType !== 2) return null;
  const tipoff = instant(game.tipoffUTC), received = instant(view.retrievedAtUTC);
  if (!Number.isFinite(tipoff) || !Number.isFinite(received) || tipoff > received || easternDate(game.tipoffUTC) !== date) return null;

  const receiptDate = easternDate(view.retrievedAtUTC);
  if (date < offsetCalendarDate(receiptDate, -14) || date > receiptDate) return null;
  try {
    if (createZonedCalendarDate(view.timeZone)(game.tipoffUTC) !== view.date) return null;
  } catch {
    return null;
  }

  if (new Set(finals.map(row => row.nbaGameId)).size !== finals.length) return null;
  const official = finals.filter(row => row.gameDate === date && Number.isFinite(instant(row.gameDateTimeUTC)) &&
    easternDate(row.gameDateTimeUTC) === date)
    .map(row => ({ ...row, awayTeamId: row.away.teamId, homeTeamId: row.home.teamId }));
  // Keep all ESPN rows as competing identities, even if a copy is marked live.
  // The target alone must be terminal, and totals never pick a winner among duplicates.
  const matched = matchedEspnFinals(view.games, official).get(game);
  return matched && matched.away.score === game.away.score && matched.home.score === game.home.score
    ? matched.nbaGameId : null;
}
