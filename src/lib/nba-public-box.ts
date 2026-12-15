import { createHash } from "node:crypto";
import { hasUniqueKeys, nextDataScript } from "./nba-public-page";
import { officialScheduleSeasonYear } from "./recovery-official-schedule";
import { TEAM_META } from "./teams";

interface ExpectedSide {
  readonly teamId: number;
  readonly tricode: string;
  readonly score: number;
  readonly periodPoints: readonly number[];
}
export interface NbaPublicBoxExpected {
  readonly nbaGameId: string;
  readonly season: string;
  readonly phase: "regular";
  readonly gameDate: string;
  readonly gameDateTimeUTC: string;
  readonly home: ExpectedSide;
  readonly away: ExpectedSide;
}
export interface NbaPublicBoxContext {
  readonly sourceUrl: string;
  readonly observedAt: string;
  readonly expected: NbaPublicBoxExpected;
}
const countKeys = [
  "points", "reboundsTotal", "assists", "steals", "blocks", "turnovers", "foulsPersonal",
  "fieldGoalsMade", "fieldGoalsAttempted", "threePointersMade", "threePointersAttempted",
  "freeThrowsMade", "freeThrowsAttempted",
] as const;
export type NbaPublicBoxStatistics = Readonly<Record<typeof countKeys[number] | "plusMinusPoints", number>>;
export interface NbaPublicBoxPlayer {
  readonly personId: number;
  readonly firstName: string;
  readonly familyName: string;
  readonly secondsPlayed: number;
  readonly statistics: NbaPublicBoxStatistics;
}
export interface NbaPublicBoxSide extends ExpectedSide {
  readonly players: readonly NbaPublicBoxPlayer[];
}
export interface NbaPublicBox {
  readonly schemaVersion: 1;
  readonly kind: "nba-public-box";
  readonly source: {
    readonly publisher: "NBA";
    readonly url: string;
    readonly observedAt: string;
    /** SHA-256 of the supplied UTF-8 HTML, not independent proof of retrieval. */
    readonly htmlSha256: string;
  };
  readonly game: Omit<NbaPublicBoxExpected, "home" | "away"> & {
    readonly home: NbaPublicBoxSide;
    readonly away: NbaPublicBoxSide;
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1000;
const id = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const name = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 100 && !/[\p{Cc}\p{Cf}<>]/u.test(s);

function utc(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|\+00:00)$/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const canonical = new Date(ms).toISOString();
  return canonical.replace(".000Z", "Z") === value.replace(/\+00:00$/, "Z").replace(".000Z", "Z") ? canonical : null;
}
const easternClock = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
});
function easternWallTime(instant: string): string {
  const parts = Object.fromEntries(easternClock.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${instant.slice(19)}`;
}
function expectedTeam(value: unknown): value is ExpectedSide {
  if (!record(value) || typeof value.tricode !== "string" || !Object.hasOwn(TEAM_META, value.tricode) ||
      value.teamId !== TEAM_META[value.tricode].teamId || !count(value.score) || !Array.isArray(value.periodPoints) ||
      value.periodPoints.length < 4 || value.periodPoints.length > 10) return false;
  const points = Array.from(value.periodPoints);
  return points.every(count) && points.reduce((sum, n) => sum + n, 0) === value.score;
}

function gameSeconds(value: unknown): number | null {
  if (value === "") return 0; // Published roster row without recorded minutes.
  if (typeof value !== "string" || !/^\d{1,2}:[0-5]\d$/.test(value)) return null;
  const [minutes, seconds] = value.split(":").map(Number);
  return minutes * 60 + seconds;
}
function playerStatistics(raw: Record<string, unknown>): NbaPublicBoxStatistics | null {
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
function readSide(raw: unknown, expected: ExpectedSide, playedSeconds: number, seen: Set<number>): NbaPublicBoxSide | null {
  if (!record(raw) || raw.teamId !== expected.teamId || raw.teamTricode !== expected.tricode || raw.score !== expected.score ||
      !Array.isArray(raw.periods) || raw.periods.length !== expected.periodPoints.length ||
      !raw.periods.every((p, i) => record(p) && p.period === i + 1 && p.periodType === (i < 4 ? "REGULAR" : "OVERTIME") &&
        p.score === expected.periodPoints[i]) ||
      !Array.isArray(raw.players) || raw.players.length < 5 || raw.players.length > 30) return null;

  const players: NbaPublicBoxPlayer[] = [];
  let seconds = 0, points = 0;
  for (const row of raw.players) {
    if (!record(row) || !id(row.personId) || seen.has(row.personId) || !record(row.statistics)) return null;
    seen.add(row.personId);
    const time = gameSeconds(row.statistics.minutes);
    const statistics = playerStatistics(row.statistics);
    if (time === null || time > playedSeconds || !statistics) return null;
    if (time === 0) {
      // Do not publish roster identities or invent zero-point appearances.
      if (Object.values(statistics).some(n => n !== 0)) return null;
      continue;
    }
    if (!name(row.firstName) || !name(row.familyName)) return null;
    points += statistics.points;
    seconds += time;
    players.push({
      personId: row.personId, firstName: row.firstName, familyName: row.familyName,
      secondsPlayed: time, statistics,
    });
  }
  if (seconds !== playedSeconds * 5 || points !== expected.score) return null;
  return { teamId: expected.teamId, tricode: expected.tricode, score: expected.score, periodPoints: [...expected.periodPoints], players };
}

/** Parse only the trusted matchup's inert NBA public JSON. Does not execute
 * scripts, fetch URLs, infer absent data, or write to an archive. */
export function parseNbaPublicBox(html: string, context: NbaPublicBoxContext): NbaPublicBox | null {
  try {
    const { expected, sourceUrl } = context;
    const year = officialScheduleSeasonYear(expected.season), tipoff = utc(expected.gameDateTimeUTC);
    const observedAt = utc(context.observedAt);
    const { nbaGameId, season, phase, gameDate } = expected;
    if (year === null || !tipoff || !observedAt || phase !== "regular" ||
        typeof nbaGameId !== "string" || !/^002\d{7}$/.test(nbaGameId) || nbaGameId.slice(3, 5) !== season.slice(2, 4) ||
        Number(nbaGameId.slice(5)) === 0 || !expectedTeam(expected.home) || !expectedTeam(expected.away) ||
        expected.home.teamId === expected.away.teamId || expected.home.score === expected.away.score ||
        expected.home.periodPoints.length !== expected.away.periodPoints.length) return null;
    const { home: homeExpected, away: awayExpected } = expected;
    if (sourceUrl !== `https://www.nba.com/game/${awayExpected.tricode.toLowerCase()}-vs-${homeExpected.tricode.toLowerCase()}-${nbaGameId}/box-score`) return null;
    const local = easternWallTime(tipoff);
    if (gameDate !== local.slice(0, 10) || gameDate < `${year}-09-01` || gameDate >= `${year + 1}-09-01`) return null;
    const periods = homeExpected.periodPoints.length, overtime = periods - 4;
    // Each overtime must have followed a tie. Verify this even when the
    // caller supplies its own expected matchup rather than a parsed day.
    let margin = 0;
    for (let i = 0; i < periods - 1; i++) {
      margin += homeExpected.periodPoints[i] - awayExpected.periodPoints[i];
      if (i >= 3 && margin !== 0) return null;
    }
    const playedSeconds = (48 + 5 * overtime) * 60;
    if (Date.parse(observedAt) - Date.parse(tipoff) < playedSeconds * 1000) return null;

    const body = nextDataScript(html);
    if (body === null) return null;
    const root: unknown = JSON.parse(body);
    if (!record(root) || !record(root.props) || !record(root.props.pageProps) || !hasUniqueKeys(body)) return null;
    const raw = root.props.pageProps.game;
    const alternateFinal = overtime > 0 && `Final/${overtime === 1 ? "" : overtime}OT`;
    if (!record(raw) || raw.gameId !== nbaGameId || raw.gameCode !== `${gameDate.replaceAll("-", "")}/${awayExpected.tricode}${homeExpected.tricode}` ||
        raw.gameStatus !== 3 || (raw.gameStatusText !== "Final" && (!alternateFinal || raw.gameStatusText !== alternateFinal)) ||
        raw.period !== periods || utc(raw.gameTimeUTC) !== tipoff ||
        // NBA's display field labels an Eastern wall clock with a literal
        // UTC suffix. Compare that wall clock, never parse it as tipoff UTC.
        utc(raw.gameEt) !== local || raw.homeTeamId !== homeExpected.teamId || raw.awayTeamId !== awayExpected.teamId) return null;

    const seen = new Set<number>();
    const home = readSide(raw.homeTeam, homeExpected, playedSeconds, seen);
    const away = readSide(raw.awayTeam, awayExpected, playedSeconds, seen);
    if (!home || !away) return null;
    return {
      schemaVersion: 1, kind: "nba-public-box",
      source: { publisher: "NBA", url: sourceUrl, observedAt, htmlSha256: createHash("sha256").update(html, "utf8").digest("hex") },
      game: { nbaGameId, season, phase, gameDate, gameDateTimeUTC: tipoff, home, away },
    };
  } catch {
    return null;
  }
}
