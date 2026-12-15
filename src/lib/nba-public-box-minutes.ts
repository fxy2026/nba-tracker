import type { NbaPublicBox, NbaPublicBoxSide } from "./nba-public-box";
import { TEAM_META } from "./teams";

const countKeys = [
  "points", "reboundsTotal", "assists", "steals", "blocks", "turnovers", "foulsPersonal",
  "fieldGoalsMade", "fieldGoalsAttempted", "threePointersMade", "threePointersAttempted",
  "freeThrowsMade", "freeThrowsAttempted",
] as const;

export type NbaPublicBoxStatistics = Readonly<Record<typeof countKeys[number] | "plusMinusPoints", number>>;

export interface NbaPublicBoxMinutesDiscrepancy {
  readonly kind: "player-total-over-team-by-one-second";
  readonly teamSide: "home" | "away";
  readonly teamId: number;
  readonly teamSecondsPublished: 14400;
  readonly playerSecondsTotal: 14401;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1000;
export const isPublicBoxPlayerName = (s: unknown): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= 100 && !/[\p{Cc}\p{Cf}<>]/u.test(s);

export function readNbaPublicBoxStatistics(raw: unknown): NbaPublicBoxStatistics | null {
  if (!record(raw)) return null;
  const stats = {} as Record<typeof countKeys[number] | "plusMinusPoints", number>;
  for (const key of countKeys) {
    const n = raw[key];
    if (!count(n)) return null;
    stats[key] = n;
  }
  const plusMinus = raw.plusMinusPoints;
  if (typeof plusMinus !== "number" || !Number.isSafeInteger(plusMinus) || Math.abs(plusMinus) > 1000) return null;
  stats.plusMinusPoints = plusMinus;
  const {
    fieldGoalsMade: fgm, fieldGoalsAttempted: fga, threePointersMade: threes,
    threePointersAttempted: threeAttempts, freeThrowsMade: ftm, freeThrowsAttempted: fta, points,
  } = stats;
  return fgm <= fga && threes <= threeAttempts && threeAttempts <= fga && threes <= fgm &&
    fgm - threes <= fga - threeAttempts && ftm <= fta && points === 2 * fgm + threes + ftm ? stats : null;
}

function summarizeRegulationSide(side: NbaPublicBoxSide, seen: Set<number>) {
  if (!side || typeof side.tricode !== "string" || !Object.hasOwn(TEAM_META, side.tricode) ||
      side.teamId !== TEAM_META[side.tricode].teamId || !count(side.score) ||
      !Array.isArray(side.periodPoints) || side.periodPoints.length !== 4 || !Array.from(side.periodPoints).every(count) ||
      side.periodPoints.reduce((sum, period) => sum + period, 0) !== side.score ||
      !Array.isArray(side.players) || side.players.length < 5 || side.players.length > 30) return null;
  let seconds = 0, points = 0, plusMinus = 0;
  for (const row of side.players) {
    if (!row || !Number.isSafeInteger(row.personId) || row.personId <= 0 || seen.has(row.personId) ||
        !isPublicBoxPlayerName(row.firstName) || !isPublicBoxPlayerName(row.familyName) ||
        !Number.isSafeInteger(row.secondsPlayed) || row.secondsPlayed <= 0 || row.secondsPlayed > 48 * 60) return null;
    const stats = readNbaPublicBoxStatistics(row.statistics);
    if (!stats) return null;
    seen.add(row.personId);
    seconds += row.secondsPlayed;
    points += stats.points;
    plusMinus += stats.plusMinusPoints;
  }
  return points === side.score ? { seconds, plusMinus } : null;
}

/** Validate only the explicitly annotated exception. Source attribution is
 * established by the server's NBA parser, never inferred from the wire math. */
export function validateNbaPublicBoxMinutesDiscrepancy(
  game: Pick<NbaPublicBox["game"], "phase" | "home" | "away">,
  evidence: unknown,
): NbaPublicBoxMinutesDiscrepancy | null {
  if (game?.phase !== "regular" || !record(evidence) || evidence.kind !== "player-total-over-team-by-one-second" ||
      (evidence.teamSide !== "home" && evidence.teamSide !== "away") ||
      evidence.teamSecondsPublished !== 14_400 || evidence.playerSecondsTotal !== 14_401) return null;
  const teamSide = evidence.teamSide, affected = game[teamSide];
  if (!affected || evidence.teamId !== affected.teamId || !Array.isArray(affected.players) || affected.players.length < 6) return null;
  const seen = new Set<number>();
  const home = summarizeRegulationSide(game.home, seen), away = summarizeRegulationSide(game.away, seen);
  if (!home || !away || game.home.teamId === game.away.teamId || game.home.score === game.away.score ||
      home.seconds !== (teamSide === "home" ? 14_401 : 14_400) ||
      away.seconds !== (teamSide === "away" ? 14_401 : 14_400)) return null;
  const margin = game.home.score - game.away.score;
  if (home.plusMinus !== 5 * margin || away.plusMinus !== -5 * margin) return null;
  return {
    kind: "player-total-over-team-by-one-second", teamSide, teamId: affected.teamId,
    teamSecondsPublished: 14_400, playerSecondsTotal: 14_401,
  };
}
