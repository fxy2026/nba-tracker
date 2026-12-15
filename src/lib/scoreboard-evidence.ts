import type { NbaGame, ScheduleDate, ScheduleGame } from "./nba-contracts";
import { currentSeason } from "./constants";
import { isPrematureScheduleResult } from "./scoreboard-final";
import { createZonedCalendarDate } from "./zoned-calendar-date";

export type ScoreboardRowConflict =
  | "different-row"
  | "duplicate-id"
  | "identity-conflict"
  | "older-final"
  | "uncertain-final-order"
  | "invalid-final"
  | "live-timing"
  | "terminal-timing";
type Placeholder = Readonly<Pick<ScheduleGame, "gameId" | "gameDateTimeUTC">>;
type ScheduleIdentityRow = Placeholder & {
  homeTeam: Pick<ScheduleGame["homeTeam"], "teamId">;
  awayTeam: Pick<ScheduleGame["awayTeam"], "teamId">;
};
interface ScoreboardTerminalIdentity {
  nbaGameId: string;
  season: string;
  phase: "regular";
  gameDateTimeUTC: string;
  homeTeamId: number;
  awayTeamId: number;
}
type Decision = () => ScoreboardRowConflict | null;
type BoundDecision = { row: string; read: Decision };
const boardDecisions = new WeakMap<readonly NbaGame[], WeakMap<NbaGame, BoundDecision>>();
const knownScoreboardFinals = new Map<string,{ identity: string; homeScore: number; awayScore: number }>();
// Recent exact identities only; independent schedule evidence can refute
// a nonfinal, not provide a score or a new revision timestamp.
let scheduledFinals: ReadonlyMap<string, string> = new Map();
export function replaceScheduledFinalIdentities(current: ReadonlyMap<string, string>) {
  scheduledFinals = current;
}
const withheldIdentities = new WeakMap<Placeholder, { tipoff: number; homeTeamId: number; awayTeamId: number }>();
const easternDate = createZonedCalendarDate("America/New_York");

function instant(value: unknown): number | null {
  if (typeof value !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

// A game in this particular reply was already reported as final before it
// could finish. Carry only negative evidence across workers: absence from
// the list is not a freshness claim and cannot override a bad local clock.
const prematureScheduleRows = new WeakSet<ScheduleGame>();
export function bindScheduleFinalTimes(dates: readonly ScheduleDate[], latestPossibleAt: number, rejected?: unknown) {
  const ids = new Set<string>();
  if (Array.isArray(rejected)) for (const id of rejected) {
    if (typeof id === "string" && /^00[24]\d{7}$/.test(id)) ids.add(id);
  }
  const premature: string[] = [];
  for (const day of dates) for (const row of day.games) {
    if (row.gameStatus !== 3 || !/^00[24]/.test(row.gameId)) continue;
    if (ids.has(row.gameId) || isPrematureScheduleResult(row, latestPossibleAt)) {
      prematureScheduleRows.add(row);
      premature.push(row.gameId);
    }
  }
  return premature.length ? { prematureFinalIds: premature } : {};
}

export function wasPrematureScheduleFinal(row: ScheduleGame): boolean {
  return prematureScheduleRows.has(row);
}

function rowContent(row: NbaGame): string {
  // Ignore JSON object key order but preserve every field and array order.
  // Two records with differing periods/leaders are not safe to select by
  // their order even if their current totals happen to be equal.
  return JSON.stringify(row, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}

export function hasConflictingScoreboardId(games: readonly NbaGame[], row: NbaGame): boolean {
  const peers = games.filter(item => item !== row && item.gameId === row.gameId);
  if (!peers.length) return false;
  const expected = rowContent(row);
  return peers.some(peer => rowContent(peer) !== expected);
}

/** Register evidence produced by the transport on the original returned row.
 * Accepted-version readers can become false when a later correction wins. */
export function bindScoreboardRowDecision(games: readonly NbaGame[], row: NbaGame, read: Decision): void {
  let rows = boardDecisions.get(games);
  if (!rows) boardDecisions.set(games, rows = new WeakMap());
  rows.set(row, { row: rowContent(row), read });
}

/** Null is absence of a known conflict, not proof of provenance, freshness
 * or a credible final. Pass the original batch and original row. */
export function getScoreboardRowConflict(games: readonly NbaGame[], row: NbaGame): ScoreboardRowConflict | null {
  if (!games.includes(row)) return "different-row";
  if (hasConflictingScoreboardId(games, row)) return "duplicate-id";
  if (row.gameStatus !== 3 && scheduledFinals.has(row.gameId) &&
      scheduledFinals.get(row.gameId) === identityAt(row.gameTimeUTC, row.homeTeam?.teamId, row.awayTeam?.teamId)) return "older-final";
  const decision = boardDecisions.get(games)?.get(row);
  if (!decision) return null;
  return decision.row === rowContent(row) ? decision.read() : "different-row";
}

/** Use only for coverage after validating the board's declared source date.
 * A nonempty board describing exclusively another date is not today's empty
 * or complete board. Its eligible individual rows are still usable. */
export function canScoreboardConfirmDate(games: readonly NbaGame[], sourceDate: string): boolean {
  const day = Date.parse(sourceDate + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== sourceDate) return false;
  return games.length === 0 || games.some(row =>
    instant(row.gameTimeUTC) !== null && easternDate(row.gameTimeUTC) === sourceDate && getScoreboardRowConflict(games, row) === null);
}

/** The placeholder stays a frozen two-field object; it carries no enumerable
 * or nonenumerable scores or extra identity data. */
export function createWithheldSchedulePlaceholder(game: ScheduleIdentityRow): Placeholder {
  const placeholder = Object.freeze({ gameId: game.gameId, gameDateTimeUTC: game.gameDateTimeUTC });
  const tipoff = instant(game.gameDateTimeUTC);
  const { homeTeam, awayTeam } = game;
  if (tipoff !== null && Number.isSafeInteger(homeTeam?.teamId) && homeTeam.teamId > 0 &&
      Number.isSafeInteger(awayTeam?.teamId) && awayTeam.teamId > 0 && homeTeam.teamId !== awayTeam.teamId) {
    withheldIdentities.set(placeholder, { tipoff, homeTeamId: homeTeam.teamId, awayTeamId: awayTeam.teamId });
  }
  return placeholder;
}

export function matchesWithheldScheduleLiveGame(placeholder: Placeholder, row: NbaGame): boolean {
  const known = withheldIdentities.get(placeholder);
  return known !== undefined && row.gameId === placeholder.gameId &&
    instant(row.gameTimeUTC) === known.tipoff && row.homeTeam?.teamId === known.homeTeamId &&
    row.awayTeam?.teamId === known.awayTeamId;
}

function identityAt(time: string, homeTeamId: number, awayTeamId: number): string | null {
  const timeMs = instant(time);
  return timeMs !== null && Number.isSafeInteger(homeTeamId) && homeTeamId > 0 &&
    Number.isSafeInteger(awayTeamId) && awayTeamId > 0 && homeTeamId !== awayTeamId
    ? JSON.stringify([timeMs, homeTeamId, awayTeamId]) : null;
}

/** Internal only: identical to the scoreboard's exact tipoff and role key. */
export function independentlyScheduledIdentity(row: ScheduleGame): string | null {
  return /^00[1-6]\d{7}$/.test(row.gameId)
    ? identityAt(row.gameDateTimeUTC, row.homeTeam?.teamId, row.awayTeam?.teamId) : null;
}

/** The API writes only accepted, bounded terminals and forgets their entries
 * when the corresponding game history is no longer trusted. */
export function rememberKnownScoreboardFinal(row: NbaGame): void {
  const identity = identityAt(row.gameTimeUTC, row.homeTeam?.teamId, row.awayTeam?.teamId);
  if (identity !== null) knownScoreboardFinals.set(row.gameId, {
    identity, homeScore: row.homeTeam.score, awayScore: row.awayTeam.score,
  });
}

export function forgetKnownScoreboardFinal(gameId: string): void {
  knownScoreboardFinals.delete(gameId);
}

export type KnownScoreboardFinalState = "matches-final" | "nonfinal-after-final" | "conflicts-final";

/** A same-process conflict/confirmation, never a score lookup or proof of
 * global freshness. Requires the exact same game, instant, and team roles. */
export function getKnownScoreboardFinalState(row: ScheduleGame): KnownScoreboardFinalState | null {
  const known = knownScoreboardFinals.get(row.gameId);
  const identity = independentlyScheduledIdentity(row);
  if (row.gameStatus !== 3 && scheduledFinals.get(row.gameId) === identity) return "nonfinal-after-final";
  if (!known || identity === null || known.identity !== identity) return null;
  if (row.gameStatus !== 3) return "nonfinal-after-final";
  return row.homeTeam.score === known.homeScore && row.awayTeam.score === known.awayScore
    ? "matches-final" : "conflicts-final";
}

/** Match only an already accepted, in-process regular-season terminal with
 * unambiguous schedule identity evidence. Never exports a score, an archive
 * claim, or identity data on the placeholder itself. */
export function getKnownScoreboardTerminalIdentities(rows: readonly (ScheduleIdentityRow | Placeholder)[]): ScoreboardTerminalIdentity[] {
  const references = new Map<string, { key: string; proof: ScoreboardTerminalIdentity } | null>();
  const owners = new Map<string, Set<string>>();
  for (const row of rows) {
    const nbaGameId = row.gameId;
    if (!/^002\d{7}$/.test(nbaGameId) || Number(nbaGameId.slice(5)) === 0) continue;
    const withheld = withheldIdentities.get(row);
    const homeTeamId = withheld?.homeTeamId ?? ("homeTeam" in row ? row.homeTeam?.teamId : NaN);
    const awayTeamId = withheld?.awayTeamId ?? ("awayTeam" in row ? row.awayTeam?.teamId : NaN);
    const key = identityAt(row.gameDateTimeUTC, homeTeamId, awayTeamId);
    if (key === null) {
      references.set(nbaGameId, null);
      continue;
    }
    const season = currentSeason(new Date(easternDate(row.gameDateTimeUTC) + "T12:00:00Z"));
    if (season.slice(2, 4) !== nbaGameId.slice(3, 5)) {
      references.set(nbaGameId, null);
      continue;
    }
    const ids = owners.get(key) ?? new Set<string>();
    ids.add(nbaGameId);
    owners.set(key, ids);
    const prior = references.get(nbaGameId);
    references.set(nbaGameId, prior === null || (prior && prior.key !== key) ? null : {
      key, proof: { nbaGameId, season, phase: "regular", gameDateTimeUTC: row.gameDateTimeUTC, homeTeamId, awayTeamId },
    });
  }
  return Array.from(references.values()).flatMap(reference =>
    reference && owners.get(reference.key)?.size === 1 &&
      (knownScoreboardFinals.get(reference.proof.nbaGameId)?.identity === reference.key ||
        scheduledFinals.get(reference.proof.nbaGameId) === reference.key) ? [reference.proof] : []);
}
