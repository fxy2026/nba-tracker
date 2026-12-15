import { espnAbbrToTricode } from "./draft";
import { ESPN_TEAM_TRICODES, type EspnScoreGame, type EspnScoreTeam } from "./espn-scoreboard";
import type { ScheduleGame } from "./nba-contracts";
import { TEAM_META } from "./teams";
import { createZonedCalendarDate } from "./zoned-calendar-date";

const easternDate = createZonedCalendarDate("America/New_York");

/** Minimal identity of a terminal game verified on the server. This module is
 * also used by the browser: never import the archive or a server dependency. */
export interface ArchivedFinalIdentity {
  nbaGameId: string;
  season: string;
  phase: "regular" | "playoffs" | "play-in";
  gameDateTimeUTC: string;
  awayTeamId: number;
  homeTeamId: number;
}

function utcInstant(value: unknown): number | null {
  if (typeof value !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}

export function matchesArchivedFinalIdentity(row: ScheduleGame, identity: ArchivedFinalIdentity): boolean {
  const tipoff = utcInstant(row.gameDateTimeUTC);
  return row.gameStatus === 3 && row.gameId === identity.nbaGameId && tipoff !== null &&
    tipoff === utcInstant(identity.gameDateTimeUTC) && row.awayTeam.teamId === identity.awayTeamId &&
    row.homeTeam.teamId === identity.homeTeamId;
}

/** Do not infer a proof from a displayed score or a legacy list of IDs. Accept
 * only one explicit, well-formed proof for a displayed official terminal row. */
export function normalizeArchivedFinalIdentities(value: unknown, games: readonly ScheduleGame[]): ArchivedFinalIdentity[] {
  if (!Array.isArray(value) || value.length > games.length) return [];
  const items = value.filter((item): item is ArchivedFinalIdentity => !!item && typeof item === "object" && !Array.isArray(item)
    && typeof item.nbaGameId === "string");
  const suppliedIds = counts(items.map(item => item.nbaGameId));
  const shownIds = counts(games.map(game => game.gameId));
  const gamesById = new Map(games.map(game => [game.gameId, game]));
  const result: ArchivedFinalIdentity[] = [];
  for (const { nbaGameId, season, phase, gameDateTimeUTC, awayTeamId, homeTeamId } of items) {
    if (!/^00[245]\d{7}$/.test(nbaGameId) || suppliedIds.get(nbaGameId) !== 1 || shownIds.get(nbaGameId) !== 1 ||
      typeof season !== "string" || !/^20\d{2}-\d{2}$/.test(season) || nbaGameId.slice(3, 5) !== season.slice(2, 4) ||
      Number(season.slice(5)) !== Number(season.slice(2, 4)) + 1 ||
      phase !== (nbaGameId.startsWith("002") ? "regular" : nbaGameId.startsWith("004") ? "playoffs" : "play-in") ||
      !Number.isSafeInteger(awayTeamId) || !Number.isSafeInteger(homeTeamId) || awayTeamId === homeTeamId) continue;
    const identity = { nbaGameId, season, phase, gameDateTimeUTC, awayTeamId, homeTeamId };
    const row = gamesById.get(nbaGameId);
    if (row && matchesArchivedFinalIdentity(row, identity)) result.push(identity);
  }
  return result;
}

/** A local date can span two ET slates. A live or complete later slate must not
 * conceal a separate earlier segment that only has a few archived finals. */
export function hasArchivedPartialSegment(
  games: readonly ScheduleGame[], finals: readonly ArchivedFinalIdentity[], season: string,
  requiredDatesET: readonly string[], coveredDatesET: readonly string[],
): boolean {
  const archived = new Set(finals.filter(game => game.season === season).map(game => game.nbaGameId));
  if (!archived.size) return false;
  const knownDates = new Set(coveredDatesET);
  const byDate = new Map<string, boolean[]>();
  for (const game of games) {
    if (utcInstant(game.gameDateTimeUTC) === null) continue;
    const date = easternDate(game.gameDateTimeUTC);
    const rows = byDate.get(date) ?? [];
    rows.push(archived.has(game.gameId));
    byDate.set(date, rows);
  }
  // Preserve supplementation of an unknown date segment on an archive-only
  // local slate, but never let an ordinary, mixed segment trigger it itself.
  const onlyArchived = games.length > 0 && games.every(game => archived.has(game.gameId));
  return requiredDatesET.some(date => {
    if (knownDates.has(date)) return false;
    const rows = byDate.get(date);
    return rows ? rows.every(Boolean) : onlyArchived;
  });
}

function teamId(team: EspnScoreTeam): number | null {
  const code = Object.hasOwn(ESPN_TEAM_TRICODES, team.id) ? ESPN_TEAM_TRICODES[team.id] : null;
  if (!code || code !== team.tricode || code !== espnAbbrToTricode(team.abbreviation) || !Object.hasOwn(TEAM_META, code)) return null;
  return TEAM_META[code].teamId;
}

function matchKey(year: number, tipoff: string, away: number | null, home: number | null): string | null {
  const instant = utcInstant(tipoff);
  if (instant === null || away === null || home === null || away === home) return null;
  return `${year}:${instant}:${away}:${home}`;
}

function counts(keys: readonly (string | null)[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const key of keys) if (key !== null) result.set(key, (result.get(key) ?? 0) + 1);
  return result;
}

/** A unique identity on each side is required. ESPN's postseason flag cannot
 * establish the exact NBA phase, so only regular-season rows are comparable. */
export function matchedEspnFinals<T extends Pick<ArchivedFinalIdentity, "season" | "phase" | "gameDateTimeUTC" | "awayTeamId" | "homeTeamId">>(
  espn: readonly EspnScoreGame[], finals: readonly T[],
): ReadonlyMap<EspnScoreGame, T> {
  const officialKeys = finals.map(game => game.phase === "regular"
    ? matchKey(Number(game.season.slice(0, 4)) + 1, game.gameDateTimeUTC, game.awayTeamId, game.homeTeamId)
    : null);
  const official = counts(officialKeys);
  const keys = espn.map(game => game.seasonType === 2
    ? matchKey(game.seasonYear, game.tipoffUTC, teamId(game.away), teamId(game.home))
    : null);
  const provider = counts(keys);
  const pairs = new Map<EspnScoreGame, T>();
  keys.forEach((key, i) => {
    if (key !== null && official.get(key) === 1 && provider.get(key) === 1) {
      pairs.set(espn[i], finals[officialKeys.indexOf(key)]);
    }
  });
  return pairs;
}

export function remainingEspnGames(espn: readonly EspnScoreGame[], finals: readonly ArchivedFinalIdentity[]): EspnScoreGame[] {
  const paired = matchedEspnFinals(espn, finals);
  return espn.filter(game => !paired.has(game));
}
