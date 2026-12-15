import type { NbaGame, PeriodScore, ScheduleGame } from "./nba-contracts";
import { TEAM_META } from "./teams";

type ScoreSide = Pick<NbaGame["homeTeam"], "teamId" | "teamTricode" | "score" | "periods">;
type ScoreFrame = Pick<NbaGame, "gameId" | "gameTimeUTC" | "gameStatus" | "gameStatusText"> & {
  homeTeam: ScoreSide; awayTeam: ScoreSide;
};

export function scoreboardGameIdentity(row: ScoreFrame) {
  const { gameId, gameTimeUTC, homeTeam, awayTeam } = row;
  const tipoff = explicitTipoff(gameTimeUTC);
  if (typeof gameId !== "string" || !/^\d{10}$/.test(gameId) || !Number.isFinite(tipoff) ||
      !homeTeam || !awayTeam || !Number.isSafeInteger(homeTeam.teamId) || !Number.isSafeInteger(awayTeam.teamId) ||
      homeTeam.teamId === awayTeam.teamId || !Number.isSafeInteger(homeTeam.score) || homeTeam.score < 0 ||
      !Number.isSafeInteger(awayTeam.score) || awayTeam.score < 0) return null;
  return { tipoff, identity: JSON.stringify([tipoff, homeTeam.teamId, awayTeam.teamId]) };
}

const MINUTE = 60_000;
const REGULATION_MINUTES = 48;
const MAX_OVERTIMES = 20;
const nbaRegulationGame = /^00[24]\d{7}$/;

function explicitTipoff(value: unknown): number {
  return typeof value === "string" && /(Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

const periodKind = (item: PeriodScore) => typeof item?.periodType === "string" ? item.periodType.trim().toUpperCase() : "";
const isOvertime = (item: PeriodScore) => /^(?:OVERTIME|OT)$/.test(periodKind(item));

function countOvertimes(items: readonly PeriodScore[]): number | null {
  if (items.length > 4 + MAX_OVERTIMES) return null;
  const seen = new Set<number>();
  let last = 4;
  for (const item of items) {
    const period = item?.period;
    if (!Number.isSafeInteger(period) || period < 1 || period > 4 + MAX_OVERTIMES || seen.has(period) ||
        (isOvertime(item) && period <= 4) || (/^(?:REGULAR|REGULATION)$/.test(periodKind(item)) && period > 4)) return null;
    seen.add(period);
    last = Math.max(last, period);
  }
  for (let index = 5; index <= last; index++) if (!seen.has(index)) return null;
  return last - 4;
}

type TimedResult = Pick<ScoreFrame, "gameId" | "gameStatusText" | "homeTeam" | "awayTeam">;

function minimumFinalDuration(row: TimedResult): number | null {
  if (!nbaRegulationGame.test(row.gameId)) return 0;
  const text = typeof row.gameStatusText === "string" ? row.gameStatusText.trim() : "";
  const overtime = /^final(?:\s*(?:[/-]\s*)?(\d*)ot|\s*\(\s*(\d*)ot\s*\))$/i.exec(text);
  const stated = overtime ? Number((overtime[1] ?? overtime[2]) || "1") : null;
  if (stated !== null && (!Number.isSafeInteger(stated) || stated < 1 || stated > MAX_OVERTIMES)) return null;
  const periods = [row.homeTeam?.periods, row.awayTeam?.periods].filter(
    (items): items is PeriodScore[] => Array.isArray(items) && items.length > 0);
  let count = 0;
  // Historic summaries may omit periods. A stated OT count alone does not
  // extend the previous regulation floor. If detail exists, contradictory
  // or missing OT periods cannot be reinterpreted as regulation instead.
  if (periods.length && (stated !== null || periods.some(items => items.some(item => item?.period > 4 || isOvertime(item))))) {
    const counts = periods.map(countOvertimes);
    const agreed = counts[0];
    if (agreed === null || counts.some(value => value !== agreed) || (stated !== null && stated !== agreed)) return null;
    count = agreed;
  }
  return (REGULATION_MINUTES + 5 * count) * MINUTE;
}

/** Millisecond floor, not a reported duration. Null means contradictory
 * timing detail; 0 means this rule does not define the competition's floor. */
export function minimumScheduleFinalDuration(row: ScheduleGame): number | null {
  return minimumFinalDuration(row);
}

function failsFinalTiming(row: TimedResult, tipoff: number, latestPossibleAt: number): boolean {
  const minimum = minimumFinalDuration(row);
  return minimum === null || latestPossibleAt - tipoff < minimum;
}

/** Only negative evidence: not a freshness, provenance, or validity check.
 * Both the schedule projection and its consumers should use the same bound. */
export function isPrematureScheduleResult(row: ScheduleGame, latestPossibleAt: number): boolean {
  if (row.gameStatus !== 3 || !nbaRegulationGame.test(row.gameId) || !Number.isFinite(latestPossibleAt)) return false;
  const tipoff = explicitTipoff(row.gameDateTimeUTC);
  return Number.isFinite(tipoff) && failsFinalTiming(row, tipoff, latestPossibleAt);
}

/** An invalid label, team, score or period record disqualifies only this
 * board row. Only a structurally valid result can supply negative timing
 * evidence against an exact replay of the same score in the schedule. */
export function scoreboardFinalConflict(row: ScoreFrame, at: number): "invalid-final" | "terminal-timing" | null {
  if (row.gameStatus !== 3 || !Number.isFinite(at)) return "invalid-final";
  const pair = scoreboardGameIdentity(row);
  if (!pair || typeof row.gameStatusText !== "string" || row.gameStatusText.length > 100 ||
      !/^(?:final(?:\s*(?:[/-]\s*)?\d*ot|\s*\(\s*\d*ot\s*\))?|game\s+over|completed)$/i.test(row.gameStatusText.trim())) return "invalid-final";
  const { homeTeam, awayTeam } = row;
  if (homeTeam.score === awayTeam.score || homeTeam.score > 1000 || awayTeam.score > 1000 ||
      homeTeam.teamTricode === awayTeam.teamTricode) return "invalid-final";
  const validTeams = [homeTeam, awayTeam].every(team => team.teamId > 0 &&
    typeof team.teamTricode === "string" && /^[A-Z0-9]{3}$/.test(team.teamTricode) &&
    (Object.hasOwn(TEAM_META, team.teamTricode) ? TEAM_META[team.teamTricode].teamId === team.teamId
      : /^(001|003|006)/.test(row.gameId)));
  if (!validTeams) return "invalid-final";
  const minimum = minimumFinalDuration(row);
  if (minimum === null) return "invalid-final";
  return at - pair.tipoff < minimum ? "terminal-timing" : null;
}

/** Check a raw scoreboard row without changing the original batch. */
export function isCredibleScoreboardFinal(row: ScoreFrame, now = Date.now()): boolean {
  return scoreboardFinalConflict(row, now) === null;
}
