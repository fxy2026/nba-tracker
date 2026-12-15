import { coverageFromOfficialSchedule, normalizeScheduleCoverage, validOfficialScheduleEnvelope, type CanonicalScheduleCoverage } from './schedule-coverage';
import observedFinalRecords from '@/data/observed-final-games.json';
import { observedFinalsToSchedule, mergeObservedFinalSchedule } from './observed-final-schedule';
import { createZonedCalendarDate } from './zoned-calendar-date';
import { isPrematureScheduleResult, minimumScheduleFinalDuration, scoreboardFinalConflict, scoreboardGameIdentity } from './scoreboard-final';
import { bindScheduleFinalTimes, bindScoreboardRowDecision, createWithheldSchedulePlaceholder, forgetKnownScoreboardFinal,
  hasConflictingScoreboardId, independentlyScheduledIdentity, rememberKnownScoreboardFinal,
  replaceScheduledFinalIdentities, wasPrematureScheduleFinal } from './scoreboard-evidence';
// NBA Official CDN API — completely free, no key needed
// Data source: cdn.nba.com

import archiveSchedule from "@/data/schedule-2025-26.json";
import scheduleProjection from "@/data/schedule-projection-revision.json";
import archivePlayerIndex from "@/data/playerindex-2025-26.json";
import { currentSeason } from "@/lib/constants";
import { scheduleForSeason } from "@/lib/games";
import type {
  NbaGame,
  BoxScore,
  ShotAction,
  PlayByPlaySnapshot,
  ScheduleGame,
  ScheduleDate,
  RawScheduleTeam,
  RawScheduleGame,
  RawScheduleDate,
  PlayerInfo,
  PlayerIndexSnapshot,
} from "./nba-contracts";
import { normalizeGamePlayByPlay } from "./game-play-by-play";
import { isValidBoxScore } from "./box-score-validation";
import { TEAM_META } from "./teams";

export { isCredibleScoreboardFinal } from './scoreboard-final';

// Keep existing type imports from api.ts compatible.
export type {
  NbaTeam,
  GameLeader,
  PointsLeader,
  NbaGame,
  PlayerStats,
  PeriodScore,
  BoxScoreTeam,
  BoxScore,
  ShotAction,
  ScoringShot,
  PlayByPlaySnapshot,
  ScheduleGame,
  ScheduleDate,
  RawScheduleTeam,
  RawScheduleGame,
  RawScheduleDate,
  PlayerInfo,
  PlayerIndexSnapshot,
} from "./nba-contracts";

const CDN_BASE = "https://cdn.nba.com/static/json";
const HEADERS: HeadersInit = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  Referer: "https://www.nba.com/",
};

function projectScheduleTeam(t: RawScheduleTeam): ScheduleGame["homeTeam"] {
  return {
    teamId: t.teamId,
    teamTricode: t.teamTricode,
    teamName: t.teamName,
    teamCity: t.teamCity,
    teamSlug: t.teamSlug,
    score: t.score,
    wins: t.wins,
    losses: t.losses,
    seed: t.seed,
    ...(t.periods !== undefined ? { periods: t.periods } : {}),
  };
}

export function projectScheduleGame(raw: RawScheduleGame): ScheduleGame {
  return {
    gameId: raw.gameId,
    gameStatus: raw.gameStatus,
    gameStatusText: raw.gameStatusText,
    gameCode: raw.gameCode,
    gameDateTimeUTC: raw.gameDateTimeUTC,
    homeTeam: projectScheduleTeam(raw.homeTeam),
    awayTeam: projectScheduleTeam(raw.awayTeam),
    ...(raw.seriesText !== undefined ? { seriesText: raw.seriesText } : {}),
    ...(raw.ifNecessary !== undefined ? { ifNecessary: raw.ifNecessary } : {}),
    ...(raw.gameLeaders !== undefined ? { gameLeaders: raw.gameLeaders } : {}),
    ...(Array.isArray(raw.pointsLeaders)
      ? {
          pointsLeaders: raw.pointsLeaders.map((p) => ({
            personId: p.personId,
            firstName: p.firstName,
            lastName: p.lastName,
            teamId: p.teamId,
            teamTricode: p.teamTricode,
            points: p.points,
          })),
        }
      : {}),
    ...(raw.arenaName !== undefined ? { arenaName: raw.arenaName } : {}),
    ...(raw.arenaCity !== undefined ? { arenaCity: raw.arenaCity } : {}),
  };
}

export function projectScheduleDates(rawDates: RawScheduleDate[]): ScheduleDate[] {
  return rawDates.map((d) => ({ gameDate: d.gameDate, games: d.games.map(projectScheduleGame) }));
}

// ========== API Functions ==========

const LIVE_OBSERVATION_TTL = 30_000;
interface LiveObservation {
  readonly observedAt: number;
  expired: boolean;
}

function liveObservationExpired(observation: LiveObservation, now: number): boolean {
  if (now - observation.observedAt >= LIVE_OBSERVATION_TTL) observation.expired = true;
  return observation.expired;
}

function readableLiveObservedAt(observation: LiveObservation | undefined): number | null {
  const now = Date.now();
  return observation && observation.observedAt <= now && !liveObservationExpired(observation, now) ? observation.observedAt : null;
}

const scoreboardSourceDates = new WeakMap<NbaGame[], string>();
type ScoreboardRead = { gameId: string; frame: string; observation: LiveObservation };
type TerminalRead = { result: string; observedAt: number | null; latestPossibleAt: number };
type TerminalHistory = { latest: TerminalRead; seen: Set<string> };
interface ScoreboardGameHistory {
  identity: string;
  tipoff: number;
  frames: Set<string>;
  latest?: ScoreboardRead;
  terminal?: TerminalHistory;
  accepted?: { date: string; revision: number };
  discarded?: boolean;
}
const scoreboardLiveObservations = new WeakMap<NbaGame[], WeakMap<NbaGame, ScoreboardRead>>();
const scoreboardGameHistory = new Map<string, ScoreboardGameHistory>();
type ScheduleAnchor = { identity: string; tipoff: number; earliestFinish?: number; final?: boolean };
const independentScheduleAnchors = new Map<string, ScheduleAnchor>();
let scoreboardReadRevision = 0;
let trustedScoreboardRevision = 0;
let trustedScoreboardDate: string | null = null;
// A second game changing, adding or dropping out cannot replace a game's
// history. Keep this worker's current and immediately preceding ET slate
// bounded; if a cap is reached, withhold new clocks rather than forgetting
// a known frame and mistaking its replay for a new observation.
const MAX_SCOREBOARD_GAMES = 64;
const MAX_SCOREBOARD_FRAMES_PER_GAME = 512;
const MAX_SCOREBOARD_FINAL_VERSIONS_PER_GAME = 32;

// Index only verified independent schedule identities, not dashboard copies
// or request-derived points. Include the original rows before withholding so
// an expired live row can still protect its identity.
function registerIndependentScheduleAnchors(dates: ScheduleDate[], season: string, rejected: readonly PrematureScheduleGame[],
  observedAt: number): void {
  const now = Date.now(), window = 2 * 86_400_000;
  const candidates = new Map<string, ScheduleAnchor | null>();
  for (const day of dates) for (const game of day.games) {
    if (game.gameId.slice(3, 5) !== season.slice(2, 4)) continue;
    const identity = independentlyScheduledIdentity(game);
    const tipoff = Date.parse(game.gameDateTimeUTC);
    if (identity === null || Math.abs(now - tipoff) > window) continue;
    const earliestFinish = scheduleCache?.overtimeFloors.get(scheduleRowKey(game));
    const final = game.gameStatus === 3 && /^00[24]/.test(game.gameId) && !wasPrematureScheduleFinal(game) &&
      scoreboardFinalConflict({ ...game, gameTimeUTC: game.gameDateTimeUTC }, observedAt) === null;
    candidates.set(game.gameId, candidates.has(game.gameId) ? null : { identity, tipoff, earliestFinish, final });
  }
  for (const game of rejected) {
    if (game.gameId.slice(3, 5) !== season.slice(2, 4)) continue;
    const tipoff = Date.parse(game.gameDateTimeUTC);
    if (Math.abs(now - tipoff) > window) continue;
    const identity = JSON.stringify([tipoff, game.homeTeamId, game.awayTeamId]);
    // Sanitizing a score does not discard the independently identified
    // game. A rebased archive with the same identity is not a second game.
    const earliestFinish = game.overtimeCount ? tipoff + (48 + game.overtimeCount * 5) * 60_000 : undefined;
    if (!candidates.has(game.gameId)) candidates.set(game.gameId, { identity, tipoff, earliestFinish });
    else if (candidates.get(game.gameId)?.identity !== identity) candidates.set(game.gameId, null);
  }
  for (const [id, anchor] of independentScheduleAnchors) {
    if (Math.abs(now - anchor.tipoff) > window) independentScheduleAnchors.delete(id);
  }
  let discarded = false;
  for (const [id, anchor] of candidates) {
    if (!anchor || (!independentScheduleAnchors.has(id) && independentScheduleAnchors.size >= MAX_SCOREBOARD_GAMES)) continue;
    const previous = independentScheduleAnchors.get(id);
    if (previous?.identity === anchor.identity && previous.final) {
      anchor.final = true;
      anchor.earliestFinish ??= previous.earliestFinish;
    }
    independentScheduleAnchors.set(id, anchor);
    const provisional = scoreboardGameHistory.get(id);
    const boardTime = provisional?.terminal?.latest.latestPossibleAt;
    const impossible = anchor.earliestFinish !== undefined && boardTime != null && boardTime < anchor.earliestFinish;
    if (!provisional || (provisional.identity === anchor.identity && !impossible)) continue;
    // The board may complete first. Its contradicted candidate cannot
    // monopolize this official ID or the provisional transport watermark.
    provisional.discarded = true;
    if (provisional.latest) provisional.latest.observation.expired = true;
    forgetKnownScoreboardFinal(id);
    scoreboardGameHistory.delete(id);
    discarded = true;
  }
  // Share only the terminal bit, never a schedule score or revision. An
  // accepted schedule can disprove a later LIVE/preview on the same worker,
  // but cannot authorize or suppress a separate scoreboard correction.
  const finals = new Map<string, string>();
  for (const [id, anchor] of independentScheduleAnchors) if (anchor.final) finals.set(id, anchor.identity);
  replaceScheduledFinalIdentities(finals);
  if (discarded) {
    trustedScoreboardDate = null;
    trustedScoreboardRevision = 0;
    for (const { accepted } of scoreboardGameHistory.values()) if (accepted) {
      if (!trustedScoreboardDate || accepted.date > trustedScoreboardDate) trustedScoreboardDate = accepted.date;
      trustedScoreboardRevision = Math.max(trustedScoreboardRevision, accepted.revision);
    }
  }
}

export function getScoreboardSourceDate(games: NbaGame[]): string | null {
  return scoreboardSourceDates.get(games) ?? null;
}

function hasLiveTeamIdentity(row: NbaGame | ScheduleGame): boolean {
  if (row.homeTeam?.teamId === row.awayTeam?.teamId || row.homeTeam?.teamTricode === row.awayTeam?.teamTricode) return false;
  const specialGame = /^(001|003|006)/.test(row.gameId);
  return [row.homeTeam, row.awayTeam].every(team => team && Number.isSafeInteger(team.teamId) &&
    team.teamId > 0 && typeof team.teamTricode === "string" && /^[A-Z0-9]{3}$/.test(team.teamTricode) &&
    (Object.hasOwn(TEAM_META, team.teamTricode) ? TEAM_META[team.teamTricode].teamId === team.teamId : specialGame));
}

function scoreboardGameFrame(row: NbaGame, identity: string): string | null {
  if (row.gameStatus !== 2 || typeof row.gameStatusText !== "string" || row.gameStatusText.length > 100) return null;
  const { gameClock, period } = row as NbaGame & { gameClock?: unknown; period?: unknown };
  return JSON.stringify([identity, row.gameStatusText, typeof gameClock === "string" ? gameClock.slice(0, 32) : null,
    typeof period === "number" && Number.isSafeInteger(period) ? period : null, row.homeTeam.score, row.awayTeam.score]);
}

/** Read the time on the original scoreboard array and exact game object.
 * The compatibility read is the earliest bound only when every LIVE row has
 * its own proof. Never use it as an individual game's observation. */
export function getScoreboardLiveObservedAt(games: NbaGame[], game?: NbaGame): number | null {
  const proofs = scoreboardLiveObservations.get(games);
  if (!proofs || games.length > MAX_SCOREBOARD_GAMES) return null;
  const counts = scoreboardGameIdCounts(games);
  const at = (row: NbaGame) => {
    const proof = proofs.get(row);
    if (!proof || proof.gameId !== row.gameId || counts.get(row.gameId) !== 1 || !hasLiveTeamIdentity(row)) return null;
    const identity = scoreboardGameIdentity(row);
    const anchor = independentScheduleAnchors.get(row.gameId);
    if (anchor?.final && anchor.identity === identity?.identity) return null;
    return identity && scoreboardGameFrame(row, identity.identity) === proof.frame
      ? readableLiveObservedAt(proof.observation) : null;
  };
  if (game !== undefined) return games.includes(game) ? at(game) : null;
  let earliest: number | null = null;
  for (const row of games) {
    if (row.gameStatus !== 2) continue;
    const observedAt = at(row);
    if (observedAt === null) return null;
    earliest = earliest === null ? observedAt : Math.min(earliest, observedAt);
  }
  return earliest;
}

function expireScoreboardObservations(now: number) {
  for (const row of scoreboardGameHistory.values()) if (row.latest) liveObservationExpired(row.latest.observation, now);
}

function scoreboardSourceTime(headers: Headers | undefined, requestedAt: number, headersAt: number, completedAt: number): number | null {
  // Next's cache may replay original headers. The receive time and the
  // scoreboard's incidental body metadata cannot replace the HTTP bound.
  const httpDate = headers?.get("Date");
  if (!httpDate) return null;
  const originAt = Date.parse(httpDate);
  if (!Number.isFinite(originAt) || originAt <= 0 || originAt > headersAt || new Date(originAt).toUTCString() !== httpDate) return null;
  const cacheBound = rawScheduleLiveObservedAt(requestedAt, headersAt, completedAt, headers?.get("Age") ?? null);
  if (cacheBound === null) return null;
  const observedAt = Math.min(originAt, cacheBound);
  return completedAt - observedAt < LIVE_OBSERVATION_TTL ? observedAt : null;
}

function scoreboardTerminalTimes(headers: Headers | undefined, requestedAt: number, headersAt: number, completedAt: number) {
  if (headersAt < requestedAt || completedAt < headersAt) return { orderedAt: null, latestPossibleAt: null };
  const header = headers?.get("Date");
  const when = header ? Date.parse(header) : NaN;
  const originAt = Number.isFinite(when) && when > 0 && when <= headersAt && new Date(when).toUTCString() === header ? when : null;
  const age = headers?.get("Age") ?? null;
  const ageAt = age !== null && /^\d+$/.test(age) ? headersAt - Number(age) * 1000 : NaN;
  const cacheBound = Number.isSafeInteger(ageAt) && ageAt > 0 ? ageAt : null;
  const latestPossibleAt = originAt === null ? cacheBound : cacheBound === null ? originAt : Math.min(originAt, cacheBound);
  // A partial valid header may make a frame too early; only a comparable
  // Date and any supplied valid Age can put a revision in source order.
  return { orderedAt: originAt !== null && (age === null || cacheBound !== null) ? latestPossibleAt : null, latestPossibleAt };
}

function recordTerminalScore(games: NbaGame[], row: NbaGame, known: ScoreboardGameHistory,
  times: { orderedAt: number | null; latestPossibleAt: number }, mayAdvance: boolean): boolean {
  const { orderedAt: observedAt, latestPossibleAt } = times;
  const result = JSON.stringify([row.homeTeam.score, row.awayTeam.score]);
  const accepted = { result, observedAt, latestPossibleAt };
  let history = known.terminal;
  const register = (track: TerminalHistory) => bindScoreboardRowDecision(games, row, () =>
    known.discarded ? "identity-conflict" : track.latest.result === result ? null : "older-final");
  if (!history) {
    if (!mayAdvance) return false;
    history = { latest: accepted, seen: new Set([result]) };
    known.terminal = history;
    if (known.latest) known.latest.observation.expired = true;
    rememberKnownScoreboardFinal(row);
    register(history);
    return true;
  }
  if (history.latest.result === result) {
    // Bind the first comparable time to this same result once. An existing
    // bound and global transport order do not move on identical repeats.
    if (mayAdvance && history.latest.observedAt === null && observedAt !== null) history.latest = accepted;
    register(history);
    return false;
  }
  const previousAt = history.latest.observedAt;
  if (history.seen.has(result) || (observedAt !== null && previousAt !== null && observedAt < previousAt)) {
    // Remember positively older results when possible. If evidence reaches
    // the cap, later unrecognized results cannot be accepted as revisions.
    if (history.seen.size < MAX_SCOREBOARD_FINAL_VERSIONS_PER_GAME) history.seen.add(result);
    bindScoreboardRowDecision(games, row, () => "older-final");
    return false;
  }
  if (!mayAdvance || observedAt === null || previousAt === null || observedAt <= previousAt ||
      history.seen.size >= MAX_SCOREBOARD_FINAL_VERSIONS_PER_GAME) {
    bindScoreboardRowDecision(games, row, () => "uncertain-final-order");
    return false;
  }
  history.latest = accepted;
  history.seen.add(result);
  rememberKnownScoreboardFinal(row);
  register(history);
  return true;
}

function scoreboardGameIdCounts(games: NbaGame[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of games) counts.set(row.gameId, (counts.get(row.gameId) ?? 0) + 1);
  return counts;
}

function rememberScoreboardLiveObservation(games: NbaGame[], date: string, revision: number, headers: Headers | undefined,
  requestedAt: number, headersAt: number, completedAt: number): void {
  const day = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date || games.length > MAX_SCOREBOARD_GAMES) return;
  // Keep the raw batch available for scoped validation, but a purported
  // future ET slate cannot advance the current board's order or frame history.
  if (date > easternScheduleDate(new Date(completedAt).toISOString())) return;
  const mayAdvance = revision >= trustedScoreboardRevision && (!trustedScoreboardDate || date >= trustedScoreboardDate);
  const observedAt = scoreboardSourceTime(headers, requestedAt, headersAt, completedAt);
  const { orderedAt, latestPossibleAt } = scoreboardTerminalTimes(headers, requestedAt, headersAt, completedAt);
  // Even a headerless result already existed at receipt. Preserve that
  // negative bound for a later schedule without ordering corrections by it.
  const terminalTimes = { orderedAt, latestPossibleAt: latestPossibleAt ?? completedAt };
  const counts = scoreboardGameIdCounts(games);
  const proofs = new WeakMap<NbaGame, ScoreboardRead>();
  let advanced = false;
  const advance = (known: ScoreboardGameHistory) => {
    known.accepted = { date, revision };
    advanced = true;
  };
  const prune = () => {
    if (trustedScoreboardDate === date) return;
    for (const [id, row] of scoreboardGameHistory) if (row.tipoff < day - 86_400_000) {
      if (row.latest) row.latest.observation.expired = true;
      forgetKnownScoreboardFinal(id);
      scoreboardGameHistory.delete(id);
    }
  };
  for (const row of games) {
    const copies = counts.get(row.gameId) ?? 0;
    if (![1, 2, 3].includes(row.gameStatus)) continue;
    if (row.gameStatus === 3) {
      if (copies !== 1 && hasConflictingScoreboardId(games, row)) continue;
      const conflict = scoreboardFinalConflict(row, terminalTimes.latestPossibleAt);
      if (conflict) {
        // A downstream await can move the wall clock past the earliest
        // possible finish. Retain the original decision and its reason.
        bindScoreboardRowDecision(games, row, () => conflict);
        continue;
      }
    } else if (copies !== 1) continue;
    if (row.gameStatus === 2 && !hasLiveTeamIdentity(row)) {
      bindScoreboardRowDecision(games, row, () => "identity-conflict");
      continue;
    }
    let known = scoreboardGameHistory.get(row.gameId);
    const pair = scoreboardGameIdentity(row);
    const anchor = independentScheduleAnchors.get(row.gameId);
    if ((anchor && pair?.identity !== anchor.identity) || (known && pair?.identity !== known.identity)) {
      bindScoreboardRowDecision(games, row, () => "identity-conflict");
      continue;
    }
    if (!pair || pair.tipoff < day - 86_400_000) continue;
    if (row.gameStatus === 3 && anchor?.earliestFinish !== undefined &&
        terminalTimes.latestPossibleAt < anchor.earliestFinish) {
      // A detailed independent schedule can prove that a stripped recap
      // predates the physical finish, even without a comparable first Date.
      bindScoreboardRowDecision(games, row, () => "older-final");
      continue;
    }
    if (row.gameStatus !== 3 && (known?.terminal || anchor?.final)) {
      bindScoreboardRowDecision(games, row, () => "older-final");
      continue;
    }
    if (row.gameStatus === 2 && (terminalTimes.latestPossibleAt < pair.tipoff ||
        (observedAt !== null && observedAt < pair.tipoff))) {
      // This is not merely a missing clock. Even a "last score" SSR seed
      // would expose points for a game that could not yet have started.
      bindScoreboardRowDecision(games, row, () => "live-timing");
      continue;
    }
    if (pair.tipoff > completedAt || row.gameStatus === 1 || (!mayAdvance && !known)) continue;
    if (row.gameStatus === 2 && !mayAdvance) continue;
    const frame = row.gameStatus === 2 ? scoreboardGameFrame(row, pair.identity) : null;
    if (row.gameStatus === 2 && (observedAt === null || frame === null)) continue;
    if (!known) {
      prune();
      if (scoreboardGameHistory.size >= MAX_SCOREBOARD_GAMES) continue;
      known = { ...pair, frames: new Set() };
      scoreboardGameHistory.set(row.gameId, known);
    }
    if (row.gameStatus === 3) {
      if (recordTerminalScore(games, row, known, terminalTimes, mayAdvance)) advance(known);
      continue;
    }
    if (observedAt === null || frame === null) continue;
    if (known.frames.has(frame)) {
      const last = known.latest;
      if (last && last.frame === frame && observedAt >= last.observation.observedAt &&
          !liveObservationExpired(last.observation, completedAt)) {
        proofs.set(row, last);
        const recorded = known;
        bindScoreboardRowDecision(games, row, () => recorded.discarded ? "identity-conflict" : null);
      }
      // A known frame, expired or not, never advances trusted time or order.
      continue;
    }
    if ((known.latest && observedAt < known.latest.observation.observedAt) || known.frames.size >= MAX_SCOREBOARD_FRAMES_PER_GAME) continue;
    if (known.latest) known.latest.observation.expired = true;
    const next = { gameId: row.gameId, frame, observation: { observedAt, expired: false } };
    known.frames.add(frame);
    known.latest = next;
    proofs.set(row, next);
    const recorded = known;
    bindScoreboardRowDecision(games, row, () => recorded.discarded ? "identity-conflict" : null);
    advance(known);
  }
  scoreboardLiveObservations.set(games, proofs);
  if (advanced) {
    prune();
    trustedScoreboardRevision = revision;
    trustedScoreboardDate = date;
  }
}

// Get today's scoreboard (live data, refreshes frequently)
export async function getTodayScoreboard(): Promise<NbaGame[]> {
  const revision = ++scoreboardReadRevision;
  const requestedAt = Date.now();
  expireScoreboardObservations(requestedAt);
  try {
    const res = await fetch(
      `${CDN_BASE}/liveData/scoreboard/todaysScoreboard_00.json`,
      { headers: HEADERS, next: { revalidate: 30 }, signal: AbortSignal.timeout(8000) }
    );
    const headersAt = Date.now();
    if (!res.ok) return [];
    const data = await res.json();
    const games: NbaGame[] = data.scoreboard?.games || [];
    // Filter out games no longer needed after a playoff series was decided.
    const filtered = games.filter((g) => !(g.ifNecessary === true && g.gameStatus === 1 && /tbd/i.test(g.gameStatusText || "")));
    const sourceDate = data.scoreboard?.gameDate;
    if (Array.isArray(data.scoreboard?.games) && typeof sourceDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(sourceDate)) {
      scoreboardSourceDates.set(filtered, sourceDate);
      rememberScoreboardLiveObservation(filtered, sourceDate, revision, res.headers, requestedAt, headersAt, Date.now());
    }
    return filtered;
  } finally {
    expireScoreboardObservations(Date.now());
  }
}

// Keep when the NBA bytes were observed separate from when a worker loaded
// them. A projected response can be served repeatedly by Next/CDN caches.
const SCHEDULE_TTL = 2 * 60 * 60 * 1000;
export const SCHEDULE_OBSERVED_AT_HEADER = "X-NBA-Schedule-Observed-At";
type PrematureScheduleGame = Readonly<{
  gameId: string; gameDateTimeUTC: string; homeTeamId: number; awayTeamId: number; gameDate: string;
  /** Keep only an independently established overtime floor, never a score. */
  overtimeCount?: number;
}>;
interface ScheduleFeed {
  seasonYear: string;
  dates: ScheduleDate[];
  coverage: CanonicalScheduleCoverage | null;
  observedAt: number | null;
  // Omitted when the original schedule observation also applies to live rows.
  // Explicit null disclaims a usable live observation for the entire feed.
  liveObservedAt?: number | null;
  // A mixed raw read may update one game but replay another live frame.
  // This negative list can only remove a proof, never grant one.
  replayedLiveIds?: readonly string[];
  prematureFinalGames?: readonly PrematureScheduleGame[];
  // An accepted correction may omit the periods. Keep its physical bound
  // distinct from a rejected game: this row is still safe to show.
  overtimeLimits?: readonly PrematureScheduleGame[];
}
let scheduleCache: (ScheduleFeed & {
  loadedAt: number; revision: number;
  // Worker-local ordering fence for the same official season resource.
  // Not the time a score was published, and never serialized to the client.
  rawOriginFloor: number | null;
  overtimeFloors: ReadonlyMap<string, number>;
}) | null = null;
let scheduleRequestRevision = 0;
let scheduleInflight: Promise<ScheduleDate[]> | null = null;
let nextProjectionAttempt = 0;
const scheduleCoverage = new WeakMap<ScheduleDate[], Pick<ScheduleFeed, "coverage" | "observedAt">>();
interface ScheduleLiveObservation extends LiveObservation {
  readonly season: string;
}
const liveScheduleObservations = new WeakMap<ScheduleGame, ScheduleLiveObservation>();
const schedulesWithLiveRows = new WeakSet<ScheduleDate[]>();
// This worker keeps only its latest live observation. Re-parsing a response
// at the same season/time reuses its expiry state, not just its deadline.
let latestScheduleLiveObservation: ScheduleLiveObservation | null = null;
function scheduleLiveObservation(season: string, observedAt: number): ScheduleLiveObservation | null {
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0) return null;
  const latest = latestScheduleLiveObservation;
  if (latest) {
    if (season < latest.season || (season === latest.season && observedAt < latest.observedAt)) return null;
    if (season === latest.season && observedAt === latest.observedAt) return latest;
  }
  latestScheduleLiveObservation = { season, observedAt, expired: false };
  return latestScheduleLiveObservation;
}
function scheduleLiveProof(game: ScheduleGame): ScheduleLiveObservation | undefined {
  const proof = liveScheduleObservations.get(game);
  return proof && game.gameStatus === 2 && proof.observedAt >= Date.parse(game.gameDateTimeUTC) &&
    hasLiveTeamIdentity(game) && scoreboardGameIdentity({ ...game, gameTimeUTC: game.gameDateTimeUTC }) ? proof : undefined;
}
/** Read the clock from the original row before copying/overlaying its fields. */
export function getScheduleLiveObservedAt(game: ScheduleGame): number | null {
  return readableLiveObservedAt(scheduleLiveProof(game));
}
type WithheldLiveGame = Readonly<Pick<ScheduleGame, "gameId" | "gameDateTimeUTC">>;
const noWithheldLiveGames: readonly WithheldLiveGame[] = Object.freeze([]);
const withheldLiveGames = new WeakMap<ScheduleDate[], readonly WithheldLiveGame[]>();
const withheldFinalGames = new WeakMap<ScheduleDate[] | ScheduleGame[], readonly WithheldLiveGame[]>();
const scheduleViews = new WeakMap<ScheduleDate[], {
  dates: ScheduleDate[]; builtAt: number; expiresAt: number; liveObservations: readonly ScheduleLiveObservation[];
}>();

// Read-only identity/time only, for consumers deciding whether to use a
// secondary source alongside other known games. Never returns old scores.
export function getWithheldScheduleLiveGames(dates: ScheduleDate[]): readonly WithheldLiveGame[] {
  return withheldLiveGames.get(dates) ?? noWithheldLiveGames;
}
/** A negative bound on the reported final, even if a separate archive
 * supplies a score for this game. It never authorizes a new live lookup. */
export function getWithheldScheduleFinals(dates: ScheduleDate[] | ScheduleGame[]): readonly WithheldLiveGame[] {
  return withheldFinalGames.get(dates) ?? noWithheldLiveGames;
}
export function getScheduleCoverage(dates: ScheduleDate[]): CanonicalScheduleCoverage | null {
  const source = scheduleCoverage.get(dates);
  return source && scheduleFreshSeconds(source.observedAt) ? source.coverage : null;
}
export function scheduleFreshSeconds(observedAt: number | null): number {
  const now = Date.now();
  return observedAt !== null && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= now
    ? Math.max(0, Math.ceil((SCHEDULE_TTL - (now - observedAt)) / 1000)) : 0;
}
function readScheduleCache(): ScheduleFeed {
  const { seasonYear, dates, coverage, observedAt, liveObservedAt, replayedLiveIds, prematureFinalGames, overtimeLimits } = scheduleCache!;
  return { seasonYear, dates, coverage, observedAt, ...(liveObservedAt === undefined ? {} : { liveObservedAt }),
    ...(replayedLiveIds ? { replayedLiveIds } : {}), ...(prematureFinalGames ? { prematureFinalGames } : {}), ...(overtimeLimits ? { overtimeLimits } : {}) };
}
function commitSchedule(data: ScheduleDate[], seasonYear: string, coverage: CanonicalScheduleCoverage | null,
  observedAt: number | null, revision: number, fromRaw = false, liveObservedAt = observedAt,
  prematureFinalGames: readonly PrematureScheduleGame[] = [], orderedAt: number | null = null,
  limits: readonly PrematureScheduleGame[] = [], finalAt = observedAt, replayed: unknown = []): ScheduleFeed {
  const prior = scheduleCache;
  // Neither an older request, an older season, nor the same old observation
  // arriving from another worker can renew or displace newer evidence. Two
  // actual downloads in the same millisecond can still advance by revision.
  if (!prior || (coverage && observedAt !== null && revision >= prior.revision &&
      (prior.observedAt === null || observedAt > prior.observedAt || (fromRaw && observedAt === prior.observedAt)) &&
      (!prior.coverage || coverage.season >= prior.coverage.season))) {
    const hasLiveRows = data.some(day => day.games.some(game => game.gameStatus === 2));
    if (hasLiveRows) schedulesWithLiveRows.add(data);
    const skipped = Array.isArray(replayed) && replayed.length <= 2_000 &&
      replayed.every(id => typeof id === "string" && /^00[1-6]\d{7}$/.test(id)) ? new Set<string>(replayed) : null;
    const hasCandidate = hasLiveRows && skipped && (!skipped.size ||
      data.some(day => day.games.some(game => game.gameStatus === 2 && !skipped.has(game.gameId))));
    const observation = hasCandidate && coverage && liveObservedAt !== null ? scheduleLiveObservation(coverage.season, liveObservedAt) : null;
    const sharedLiveStamp = !hasLiveRows ? observedAt : observation && !observation.expired ? observation.observedAt : null;
    const sameSeason = coverage && prior?.coverage?.season === coverage.season;
    scheduleCache = { dates: data, seasonYear, coverage, observedAt, loadedAt: Date.now(), revision,
      rawOriginFloor: orderedAt ?? (sameSeason ? prior.rawOriginFloor : null),
      ...acceptedOvertimes(data, coverage?.season, finalAt, sameSeason ? prior.overtimeFloors : undefined, limits),
      ...(prematureFinalGames.length ? { prematureFinalGames } : {}),
      ...(sharedLiveStamp !== null && skipped?.size ? { replayedLiveIds: Object.freeze([...skipped]) } : {}),
      ...(sharedLiveStamp === observedAt ? {} : { liveObservedAt: sharedLiveStamp }) };
    bindWithheldFinalGames(data, prematureFinalGames);
    scheduleCoverage.set(data, { coverage, observedAt });
    scheduleViews.delete(data);
    if (coverage && finalAt !== null) registerIndependentScheduleAnchors(data, coverage.season, prematureFinalGames, finalAt);
    // The merging contract only carries finals from the baked archive for
    // this season. A different season (or a synthetic ID) cannot borrow the
    // source observation time of the newly covered league schedule.
    if (coverage && observation) {
      for (const { games } of data) for (const game of games) {
        if (game.gameStatus === 2 && !skipped?.has(game.gameId) && /^00[1-6]\d{7}$/.test(game.gameId) &&
            game.gameId.slice(3, 5) === coverage.season.slice(2, 4)) liveScheduleObservations.set(game, observation);
      }
    }
  }
  return readScheduleCache();
}

// 2026-07: NBA/Akamai cut non-browser clients off from cdn.nba.com's JSON
// endpoints and blackholed the stats.nba.com schedule endpoints for
// datacenter IPs, so the live pipeline can come back empty from every server
// we deploy on. The finished 2025-26 season was rebuilt from Wayback Machine
// scoreboard captures + ESPN finals (scripts/build-archive-schedule.py) and
// baked in below. Live data always wins — the archive only contributes dates
// the live feed doesn't cover, so an unblock or the 2026-27 feed heals
// seamlessly without dropping last season's history.
const reconstructedArchive = archiveSchedule as unknown as { seasonYear: string; dates: ScheduleDate[] };
const ARCHIVE_FEED = {
  ...reconstructedArchive,
  dates: reconstructedArchive.dates.map((date) => ({
    ...date,
    games: date.games.map((game) => {
      // Wayback leader snapshots may be in-progress even when the merged ESPN
      // totals are final. This applies only to baked archive provenance.
      const clean = { ...game };
      delete clean.gameLeaders;
      delete clean.pointsLeaders;
      return clean;
    }),
  })),
};

/** Server-side recorded season only: independent of live cache and refreshes.
 * Uses the cleaned baked archive; this is not a source-freshness assertion. */
export function getRecorded2025SeasonSchedule(): ScheduleDate[] {
  return scheduleForSeason(ARCHIVE_FEED.dates, "2025-26");
}

const OBSERVED_FINAL_DATES = observedFinalsToSchedule(observedFinalRecords);
const scheduleTeamIds = new Set(Object.values(TEAM_META).map(team => team.teamId));
const easternScheduleDate = createZonedCalendarDate("America/New_York");
function listedDay(date: string) {
  const [month, day, year] = date.slice(0, 10).split("/");
  return `${year}-${month}-${day}`;
}

function readPrematureScheduleGame(value: unknown): PrematureScheduleGame | null {
  if (!value || typeof value !== "object") return null;
  const { gameId, gameDateTimeUTC, homeTeamId, awayTeamId, gameDate, overtimeCount } = value as PrematureScheduleGame;
  if (typeof gameId !== "string" || !/^00[24]\d{7}$/.test(gameId) || typeof gameDateTimeUTC !== "string" ||
      !/(Z|[+-]\d{2}:\d{2})$/.test(gameDateTimeUTC) || !Number.isFinite(Date.parse(gameDateTimeUTC)) ||
      !scheduleTeamIds.has(homeTeamId) || !scheduleTeamIds.has(awayTeamId) || homeTeamId === awayTeamId ||
      typeof gameDate !== "string" || !/^\d{2}\/\d{2}\/\d{4} 00:00:00$/.test(gameDate)) return null;
  const iso = listedDay(gameDate), instant = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== iso) return null;
  // Explicitly select fields; transport objects cannot forward scores or leaders.
  return Object.freeze({ gameId, gameDateTimeUTC, homeTeamId, awayTeamId, gameDate,
    ...(typeof overtimeCount === "number" && Number.isSafeInteger(overtimeCount) && overtimeCount >= 1 &&
      overtimeCount <= 20 ? { overtimeCount } : {}) });
}

function scheduleGameKey(gameId: string, tipoff: string, homeTeamId: number, awayTeamId: number) {
  return JSON.stringify([gameId, Date.parse(tipoff), homeTeamId, awayTeamId]);
}
function prematureGameKey(game: PrematureScheduleGame) {
  return scheduleGameKey(game.gameId, game.gameDateTimeUTC, game.homeTeamId, game.awayTeamId);
}
function scheduleRowKey(row: ScheduleGame) {
  return scheduleGameKey(row.gameId, row.gameDateTimeUTC, row.homeTeam.teamId, row.awayTeam.teamId);
}
// A duplicated ID cannot establish which record's periods belong to the
// actual game. Do not propagate a physical limit from either duplicate.
function duplicatedScheduleIds(dates: readonly ScheduleDate[]) {
  const seen = new Set<string>(), duplicate = new Set<string>();
  for (const { games } of dates) for (const row of games) {
    if (seen.has(row.gameId)) duplicate.add(row.gameId);
    seen.add(row.gameId);
  }
  return duplicate;
}
function earliestScheduleFinish(game: PrematureScheduleGame) {
  return Date.parse(game.gameDateTimeUTC) + (48 + 5 * (game.overtimeCount ?? 0)) * 60_000;
}
// A slim consumer knows the periods, not the producer's transport clock.
// Retain only physical bounds, not scores or revision timestamps. A partial
// slate may omit a recent game. Keep its exact identity for the same short
// horizon as the schedule anchors; never extend a score or cache deadline.
function acceptedOvertimes(dates: ScheduleDate[], season: string | undefined, observedAt: number | null,
  prior: ReadonlyMap<string, number> | undefined, limits: readonly PrematureScheduleGame[]) {
  const floors = new Map<string, number>();
  if (!season || observedAt === null) return { overtimeFloors: floors };
  const relayed = new Map<string, number>();
  for (const game of limits) {
    if (!game.overtimeCount) continue;
    const earliest = earliestScheduleFinish(game);
    const key = prematureGameKey(game);
    if (earliest <= observedAt && earliest > (relayed.get(key) ?? 0)) relayed.set(key, earliest);
  }
  const stripped = new Map<string, PrematureScheduleGame>();
  if (prior) {
    const cutoff = observedAt - 2 * 86_400_000;
    for (const [key, minimum] of prior) if (minimum >= cutoff) floors.set(key, minimum);
  }
  const ambiguous = duplicatedScheduleIds(dates);
  for (const { games, gameDate } of dates) for (const game of games) {
    if (game.gameStatus !== 3 || game.gameId.slice(3, 5) !== season.slice(2, 4) || ambiguous.has(game.gameId)) continue;
    const minimum = minimumScheduleFinalDuration(game);
    if (minimum === null || (minimum <= 48 * 60_000 && !prior?.size && !relayed.size)) continue;
    const key = scheduleRowKey(game);
    const previous = Math.max(prior?.get(key) ?? 0, relayed.get(key) ?? 0);
    if (!previous && minimum <= 48 * 60_000) continue;
    const tipoff = game.gameDateTimeUTC;
    if (scoreboardFinalConflict({ ...game, gameTimeUTC: tipoff }, observedAt)) continue;
    const earliest = Math.max(previous, Date.parse(tipoff) + minimum);
    if (earliest > observedAt || (!floors.has(key) && floors.size >= 2_000)) continue;
    floors.set(key, earliest);
    if (earliest > Date.parse(tipoff) + minimum) {
      const limit = overtimeLimit(game, gameDate, earliest);
      if (limit) retainFinalBound(stripped, limit);
    }
  }
  return { overtimeFloors: floors, ...(stripped.size ? { overtimeLimits: Object.freeze([...stripped.values()]) } : {}) };
}

function overtimeLimit(row: ScheduleGame, gameDate: string, earliest: number) {
  return readPrematureScheduleGame({ gameId: row.gameId, gameDateTimeUTC: row.gameDateTimeUTC,
    homeTeamId: row.homeTeam.teamId, awayTeamId: row.awayTeam.teamId, gameDate,
    overtimeCount: ((earliest - Date.parse(row.gameDateTimeUTC)) / 60_000 - 48) / 5 });
}

function retainFinalBound(games: Map<string, PrematureScheduleGame>, game: PrematureScheduleGame) {
  const key = prematureGameKey(game), previous = games.get(key);
  if (!previous || (game.overtimeCount ?? 0) > (previous.overtimeCount ?? 0)) games.set(key, game);
}
function normalizePrematureScheduleGames(input: unknown): PrematureScheduleGame[] {
  if (!Array.isArray(input) || input.length > 2_000) return [];
  const games = new Map<string, PrematureScheduleGame>();
  for (const value of input) {
    const game = readPrematureScheduleGame(value);
    if (game) retainFinalBound(games, game);
  }
  return [...games.values()];
}

// A consumer of an expired projection may retry the original schedule.
// Relay any proven early recap whose game is absent from the last good
// slate. A present final carries its periods or an explicit overtime limit;
// a negative marker would incorrectly suppress the valid result.
function withholdOlderRecap(dates: ScheduleDate[], sourceAt: number, prior: NonNullable<typeof scheduleCache>): boolean {
  const blocked = new Map<string, PrematureScheduleGame>();
  for (const day of dates) for (const row of day.games) {
    if (row.gameStatus !== 3) continue;
    const earliest = prior.overtimeFloors.get(scheduleRowKey(row));
    if (earliest === undefined || sourceAt >= earliest) continue;
    const marker = overtimeLimit(row, day.gameDate, earliest);
    if (marker) retainFinalBound(blocked, marker);
  }
  if (!blocked.size) return false;
  for (const day of prior.dates) for (const game of day.games) {
    if (game.gameStatus === 3) blocked.delete(scheduleRowKey(game));
  }
  if (blocked.size) {
    for (const existing of prior.prematureFinalGames ?? []) retainFinalBound(blocked, existing);
    prior.prematureFinalGames = Object.freeze([...blocked.values()]);
    bindWithheldFinalGames(prior.dates, prior.prematureFinalGames);
    scheduleViews.delete(prior.dates);
  }
  return true;
}

// A conditional game can be listed without being a confirmed next date.
// Only true marks it as conditional; false and omission are equivalent.
// Formatting changes are not a new clock or a change to the score.
function sameScheduleFrame(old: ScheduleGame, row: ScheduleGame): boolean {
  const conditional = (g: ScheduleGame) => g.gameStatus === 1 && g.ifNecessary === true;
  const status = (g: ScheduleGame) => {
    const text = typeof g.gameStatusText === "string" ? g.gameStatusText.trim().replace(/\s+/g, " ").toUpperCase() : "";
    if (g.gameStatus !== 2) return text;
    // "Q2 2:15", "Q2 02:15" and "Q2 2:15.0" show the same clock.
    return text.replace(/\b(\d{1,2}):(\d{2})(?:\.(\d+))?\b/g,
      (_, minutes: string, seconds: string, fraction = "") =>
        `${Number(minutes)}:${seconds}.${fraction.replace(/0+$/, "")}`);
  };
  return old.gameStatus === row.gameStatus && status(old) === status(row) && conditional(old) === conditional(row) &&
    String(old.homeTeam.score) === String(row.homeTeam.score) && String(old.awayTeam.score) === String(row.awayTeam.score);
}

// A floor is not a retained score: only substitute the confirmed terminal
// still present in the cache for an undated same-identity reply. Other rows
// come from this read, never from the prior slate. A pure replay renews no clock.
function keepUnorderedOvertimeRows(dates: ScheduleDate[], prior: NonNullable<typeof scheduleCache>,
  terminalAt: number) {
  if (!prior.overtimeFloors.size) return null;
  const seasonYear = prior.seasonYear.slice(2);
  const ambiguous = duplicatedScheduleIds(dates), oldAmbiguous = duplicatedScheduleIds(prior.dates);
  const previous = new Map(prior.dates.flatMap(day => day.games
    .filter(row => !oldAmbiguous.has(row.gameId)).map(row => [scheduleRowKey(row), row])));
  const retained = new Map<string, { raw: ScheduleGame; original: ScheduleGame }>();
  for (const { games } of dates) for (const raw of games) {
    if (raw.gameStatus !== 3 || retained.has(raw.gameId)) continue;
    const key = scheduleRowKey(raw), original = previous.get(key), earliest = prior.overtimeFloors.get(key);
    if (original?.gameStatus === 3 && earliest !== undefined && terminalAt >= earliest) {
      retained.set(raw.gameId, { raw, original });
    }
  }
  if (!retained.size) return null;
  const replayedLiveIds: string[] = [];
  let changed = false;
  const merged = dates.flatMap(day => {
    const games = day.games.flatMap(row => {
      const kept = retained.get(row.gameId);
      // Conflicting copies of this ID in an undated batch cannot replace a
      // verified original, or become another positive observation.
      if (kept) return kept.raw === row ? [kept.original] : [];
      if (ambiguous.has(row.gameId) || row.gameId.slice(3, 5) !== seasonYear ||
          !independentlyScheduledIdentity(row) || !hasLiveTeamIdentity(row)) return [row];
      // A changed row need not be a readable score. Keep the new row for
      // the ordinary live/terminal checks below: an expired live score or
      // impossible final must not resurrect an old scheduled game.
      const key = scheduleRowKey(row), old = previous.get(key);
      previous.delete(key);
      if (!old || !sameScheduleFrame(old, row)) changed = true;
      else if (row.gameStatus === 2) replayedLiveIds.push(row.gameId);
      return [row];
    });
    return games.length || !day.games.length ? [{ ...day, games }] : [];
  });
  // Removing an active fixture also changes the slate. Exclude finals here:
  // prior dates include independent archive rows absent from a raw response.
  if (!changed) for (const old of previous.values()) {
    if (old.gameStatus !== 3 && old.gameId.slice(3, 5) === seasonYear) {
      changed = true;
      break;
    }
  }
  return { dates: merged, changed, replayedLiveIds };
}

function stillRejected(past: readonly PrematureScheduleGame[], now: readonly ScheduleDate[]) {
  if (!past.length) return past;
  // A mixed slate can contain an older, independently verified terminal.
  // Only the origin of this exact row can refute a relay marker. Neither
  // an undated neighbor update nor a projection supplies that proof.
  const confirmed = new Map<string, number>();
  for (const day of now) for (const row of day.games) {
    const origin = rawRecapOrigins.get(row)?.orderedAt;
    if (origin != null && !isPrematureScheduleResult(row, origin)) confirmed.set(scheduleRowKey(row), origin);
  }
  return past.filter(game => (confirmed.get(prematureGameKey(game)) ?? 0) < earliestScheduleFinish(game));
}

// Hold transport order only for the exact raw rows the worker still has.
// Do not borrow a replacement slate's clock or bind the independent archive.
const rawRecapOrigins = new WeakMap<ScheduleGame, { orderedAt: number | null; terminalAt: number }>();
function rememberRawRecaps(dates: readonly ScheduleDate[], orderedAt: number | null, terminalAt: number) {
  const proof = { orderedAt, terminalAt };
  for (const { games } of dates) for (const row of games) {
    if (row.gameStatus === 3) rawRecapOrigins.set(row, proof);
  }
}

// A proven bad recap needs a new, comparable origin to clear it. Merely
// knowing that the game lasted 58 minutes is weaker: it only disproves a
// result whose own latest possible origin falls short of that duration.
function provenEarly(positive: readonly PrematureScheduleGame[], dates: readonly ScheduleDate[], terminalAt: number) {
  const early = positive.filter(game => terminalAt < earliestScheduleFinish(game));
  if (!early.length) return [];
  const present = new Set<string>();
  for (const { games } of dates) for (const row of games) if (row.gameStatus === 3) present.add(scheduleRowKey(row));
  return early.filter(game => present.has(prematureGameKey(game)));
}

// A worker may already have finished a parallel raw read when the slim
// projection arrives. Apply the same guard as the in-flight case before
// reusing that snapshot. No fetch, no new revision, no renewed deadline.
function reconcileRawRecaps(rejected: readonly PrematureScheduleGame[], positive: readonly PrematureScheduleGame[]) {
  const prior = scheduleCache;
  if (!prior || (!rejected.length && !positive.length)) return;
  const byIdentity = new Map(rejected.map(game => [prematureGameKey(game), game]));
  const limits = new Map(positive.map(game => [prematureGameKey(game), game]));
  const removed = new Map<string, PrematureScheduleGame>();
  for (const { games } of prior.dates) for (const row of games) {
    const origin = rawRecapOrigins.get(row);
    if (origin === undefined) continue;
    const key = scheduleRowKey(row), negative = byIdentity.get(key), limit = limits.get(key);
    const bound = limit && origin.terminalAt < earliestScheduleFinish(limit) ? limit : negative;
    if (!bound || (origin.orderedAt !== null && !isPrematureScheduleResult(row, origin.orderedAt) &&
        origin.orderedAt >= earliestScheduleFinish(bound))) continue;
    removed.set(key, bound);
    const anchor = independentScheduleAnchors.get(row.gameId);
    if (anchor && anchor.identity === independentlyScheduledIdentity(row)) independentScheduleAnchors.delete(row.gameId);
  }
  if (!removed.size) return;
  const clean = prior.dates.flatMap(day => {
    const games = day.games.filter(row => !rawRecapOrigins.has(row) || !removed.has(scheduleRowKey(row)));
    return games.length === day.games.length ? [day] : games.length ? [{ ...day, games }] : [];
  });
  for (const marker of prior.prematureFinalGames ?? []) retainFinalBound(removed, marker);
  const withheld = Object.freeze([...removed.values()]);
  const dates = restoreIndependentFinals(clean, withheld);
  const source = scheduleCoverage.get(prior.dates);
  if (source) scheduleCoverage.set(dates, source);
  if (schedulesWithLiveRows.has(prior.dates)) schedulesWithLiveRows.add(dates);
  bindWithheldFinalGames(dates, withheld);
  scheduleCache = { ...prior, dates, prematureFinalGames: withheld };
  registerIndependentScheduleAnchors(dates, prior.coverage?.season ?? prior.seasonYear, withheld, prior.observedAt ?? prior.loadedAt);
}

function bindWithheldFinalGames(dates: ScheduleDate[], games: readonly PrematureScheduleGame[]) {
  if (!games.length) return;
  withheldFinalGames.set(dates, Object.freeze(games.map(game => createWithheldSchedulePlaceholder({
    gameId: game.gameId, gameDateTimeUTC: game.gameDateTimeUTC,
    homeTeam: { teamId: game.homeTeamId }, awayTeam: { teamId: game.awayTeamId },
  }))));
}

function withoutRejectedFinals(dates: ScheduleDate[], terminalAt: number, legacy: unknown,
  relayed: readonly PrematureScheduleGame[] = []) {
  const timing = bindScheduleFinalTimes(dates, terminalAt, legacy);
  if (!timing.prematureFinalIds && !relayed.length) return { dates, rejected: relayed };
  const rejected = new Map<string, PrematureScheduleGame>();
  for (const game of relayed) retainFinalBound(rejected, game);
  const clean = dates.map(day => {
    const games = day.games.filter(row => {
      const tooEarly = wasPrematureScheduleFinal(row);
      const key = scheduleRowKey(row);
      if (tooEarly) {
        const minimum = minimumScheduleFinalDuration(row);
        const game = readPrematureScheduleGame({ gameId: row.gameId, gameDateTimeUTC: row.gameDateTimeUTC,
          homeTeamId: row.homeTeam.teamId, awayTeamId: row.awayTeam.teamId, gameDate: day.gameDate,
          overtimeCount: minimum === null ? undefined : (minimum / 60_000 - 48) / 5 });
        if (game) retainFinalBound(rejected, game);
      }
      // Only a contradictory terminal is removed by a relay marker. A
      // separately observed, valid LIVE or tipoff row keeps its own evidence.
      return !tooEarly && (row.gameStatus !== 3 || !rejected.has(key));
    });
    return games.length === day.games.length ? day : { ...day, games };
  });
  const disputedDays = new Set<string>();
  for (const game of rejected.values()) {
    disputedDays.add(listedDay(game.gameDate));
    disputedDays.add(easternScheduleDate(game.gameDateTimeUTC));
  }
  return { dates: clean.filter((day, index) => day.games.length > 0 ||
    (dates[index].games.length === 0 && !disputedDays.has(listedDay(day.gameDate)))), rejected: Object.freeze([...rejected.values()]) };
}

function restoreIndependentFinals(dates: ScheduleDate[], rejected: readonly PrematureScheduleGame[]) {
  if (!rejected.length) return dates;
  const allowed = new Set(rejected.map(prematureGameKey));
  const defaults = [...OBSERVED_FINAL_DATES, ...ARCHIVE_FEED.dates].flatMap(day => {
    const games = day.games.filter(row => row.gameStatus === 3 && allowed.has(scheduleRowKey(row)));
    return games.length ? [{ ...day, games }] : [];
  });
  return mergeObservedFinalSchedule(dates, defaults);
}

function observedScheduleView(dates: ScheduleDate[]): ScheduleDate[] {
  const now = Date.now();
  const cached = scheduleViews.get(dates);
  if (cached && now >= cached.builtAt && now < cached.expiresAt &&
      !cached.liveObservations.some(observation => observation.expired)) return cached.dates;

  let expiresAt = Infinity;
  const withheld: WithheldLiveGame[] = [];
  const liveObservations = new Set<ScheduleLiveObservation>();
  const disputedEmptyDays = new Set<string>();
  const dateInET = createZonedCalendarDate("America/New_York");
  const readable = dates.flatMap(day => {
    const games = day.games.filter(game => {
      if (game.gameStatus !== 2) return true;
      const observation = scheduleLiveProof(game);
      if (observation && !liveObservationExpired(observation, now)) {
        const { observedAt } = observation;
        if (now < observedAt) {
          // Temporarily hide a not-yet-valid observation until its timestamp.
          expiresAt = Math.min(expiresAt, observedAt);
        } else {
          expiresAt = Math.min(expiresAt, observedAt + LIVE_OBSERVATION_TTL);
          liveObservations.add(observation);
          return true;
        }
      }
      withheld.push(createWithheldSchedulePlaceholder(game));
      // An explicit empty row still conflicts with an omitted game if it names
      // either the feed's listed day or the actual ET tipoff day.
      disputedEmptyDays.add(day.gameDate.slice(0, 10));
      const tipoff = game.gameDateTimeUTC;
      if (tipoff && /(Z|[+-]\d{2}:\d{2})$/.test(tipoff) && Number.isFinite(Date.parse(tipoff))) {
        const [year, month, dayOfMonth] = dateInET(tipoff).split("-");
        disputedEmptyDays.add(`${month}/${dayOfMonth}/${year}`);
      }
      return false;
    });
    if (games.length === day.games.length) return [day]; // includes real empty-day evidence
    return games.length ? [{ ...day, games }] : []; // suppression did not observe an empty day
  });

  let view = dates;
  if (withheld.length) {
    // Restore independently verified finals even if a stale live row
    // originally occupied their ID.
    view = mergeObservedFinalSchedule(
      readable.filter(day => day.games.length > 0 || !disputedEmptyDays.has(day.gameDate.slice(0, 10))),
      OBSERVED_FINAL_DATES,
    );
    // Preserve the source evidence for unrelated explicit empty dates.
    // getScheduleCoverage still checks its original schedule clock on each read.
    const source = scheduleCoverage.get(dates);
    if (source) scheduleCoverage.set(view, source);
    const withheldFinals = withheldFinalGames.get(dates);
    if (withheldFinals) withheldFinalGames.set(view, withheldFinals);
    const present = new Set(view.flatMap(day => day.games.map(game => game.gameId)));
    withheldLiveGames.set(view, Object.freeze(withheld.filter(game => !present.has(game.gameId))));
  }
  scheduleViews.set(dates, { dates: view, builtAt: now, expiresAt, liveObservations: [...liveObservations] });
  return view;
}

function mergeWithArchive(live: ScheduleDate[], coveredSeason?: string): ScheduleDate[] {
  const seen = new Set(live.map((d) => d.gameDate.slice(0, 10)));
  const merged = [...live, ...ARCHIVE_FEED.dates.filter((d) => !seen.has(d.gameDate.slice(0, 10))).map(day => ({ ...day, games: day.games.filter(game => !coveredSeason || game.gameId.slice(3, 5) !== coveredSeason.slice(2, 4) || game.gameStatus === 3) })).filter(day => day.games.length > 0)];
  return mergeObservedFinalSchedule(merged.sort((a, b) => Date.parse(a.gameDate) - Date.parse(b.gameDate)), OBSERVED_FINAL_DATES);
}

function archiveFallbackFeed(): ScheduleFeed {
  if (!scheduleCache) {
    console.error("schedule: live sources unavailable — serving baked 2025-26 archive");
    return commitSchedule(mergeObservedFinalSchedule(ARCHIVE_FEED.dates, OBSERVED_FINAL_DATES), ARCHIVE_FEED.seasonYear, null, null, 0);
  }
  return readScheduleCache();
}

// Keep independently readable game identities without treating a partial or
// unclocked schedule as proof of an empty day. Never replace a known ID.
function retainReadableSchedule(
  season: string, gameDates: unknown, revision: number, fromRaw: boolean, liveObservedAt: number | null,
  terminalAt: number, legacy?: unknown, relayed: readonly PrematureScheduleGame[] = [], orderedAt: number | null = null,
  positive: readonly PrematureScheduleGame[] = [],
): ScheduleFeed {
  const prior = archiveFallbackFeed();
  if (prior.observedAt !== null || revision < scheduleCache!.revision ||
      !validOfficialScheduleEnvelope({ leagueSchedule: { seasonYear: season, gameDates } })) return prior;
  const days = gameDates as RawScheduleDate[];
  const seen = new Set(prior.dates.flatMap(day => day.games.map(game => game.gameId)));
  const counts = new Map<string, number>();
  for (const { games } of days) for (const { gameId } of games) counts.set(gameId, (counts.get(gameId) ?? 0) + 1);
  const extra: ScheduleDate[] = [];
  for (const day of days) {
    const [month, date, year] = day.gameDate.slice(0, 10).split("/");
    const games: ScheduleGame[] = [];
    for (const game of day.games) {
      if (counts.get(game.gameId) !== 1 || (!fromRaw && game.gameStatus === 2)) continue;
      // +00:00 and Z identify the same instant. Validate on a copy without
      // converting the saved value into new season-coverage evidence.
      const utc = typeof game.gameDateTimeUTC === "string" ? game.gameDateTimeUTC.replace(/\+00:00$/, "Z") : "";
      const instant = Date.parse(utc);
      if (!Number.isFinite(instant) || new Date(instant).toISOString().replace(".000Z", "Z") !== utc.replace(".000Z", "Z")) continue;
      if (game.gameCode !== `${year}${month}${date}/${game.awayTeam.teamTricode}${game.homeTeam.teamTricode}`) continue;
      const single = { ...day, games: [{ ...game, gameDateTimeUTC: utc }] };
      if (!coverageFromOfficialSchedule({ leagueSchedule: { seasonYear: season, gameDates: [single] } })) continue;
      const row = projectScheduleGame({ ...game, gameLeaders: undefined, pointsLeaders: undefined });
      if (liveObservedAt !== null && row.gameStatus === 2) {
        const observation = scheduleLiveObservation(season, liveObservedAt);
        if (observation) liveScheduleObservations.set(row, observation);
      }
      games.push(row);
    }
    if (games.length) extra.push({ gameDate: day.gameDate, games });
  }
  if (fromRaw) rememberRawRecaps(extra, orderedAt, terminalAt);
  const protectedResults = stillRejected([...(prior.prematureFinalGames ?? []), ...relayed,
    ...provenEarly(positive, extra, terminalAt)], extra);
  const separated = withoutRejectedFinals(extra, terminalAt, legacy, protectedResults);
  if (!extra.length && !separated.rejected.length) return prior;
  const additions = separated.dates.map(day => ({ ...day, games: day.games.filter(row => !seen.has(row.gameId)) }));
  const negatives = normalizePrematureScheduleGames(separated.rejected);
  registerIndependentScheduleAnchors(additions, season, separated.rejected, terminalAt);
  const dates = restoreIndependentFinals(mergeObservedFinalSchedule(prior.dates, additions), negatives);
  bindWithheldFinalGames(dates, negatives);
  scheduleCache = { ...scheduleCache!, prematureFinalGames: negatives.length ? Object.freeze(negatives) : undefined,
    dates, revision, seasonYear: [prior.seasonYear, season.slice(0, 4)].sort()[1] };
  return readScheduleCache();
}

// Start year of the season the cached feed covers, e.g. "2025". The feed
// reports "2025-26"; normalized to the 4-digit start year so rollover
// checks are simple string compares.
export function getScheduleSeasonYear(): string | null {
  return scheduleCache?.seasonYear ?? null;
}

// Absolute origin for server-side self-fetches. No env pattern existed before
// this (sitemap/robots hardcode the prod domain): NEXT_PUBLIC_SITE_URL wins so
// prod self-fetches share the public CDN cache; VERCEL_PROJECT_PRODUCTION_URL
// covers Vercel with zero config; localhost covers dev and `next build`.
// Caveat: on preview deploys VERCEL_PROJECT_PRODUCTION_URL is the PROD domain,
// so previews consume prod's projection — set NEXT_PUBLIC_SITE_URL per env to override.
function internalBaseUrl(): string {
  if (process.env.NEXT_PUBLIC_SITE_URL) return process.env.NEXT_PUBLIC_SITE_URL.replace(/\/+$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return `http://localhost:${process.env.PORT || 3000}`;
}

// Raw reads are shared by the slim route and the consumer's direct fallback.
// They must not share the projection promise: it can be waiting on this route
// in the very same worker. Keep the retry gate even when a download fails.
type ProjectionGuards = { rejected: PrematureScheduleGame[]; positive: PrematureScheduleGame[] };
let rawFeedInflight: ({ read: Promise<ScheduleFeed> } & ProjectionGuards) | null = null;
let nextRawAttempt = 0;
function refreshRawSchedule(relay?: ProjectionGuards): Promise<ScheduleFeed> {
  // A projection may finish while a shared raw download is still in flight.
  // Share only identities and limits, never an observation or fresh score.
  if (rawFeedInflight) {
    if (relay) {
      rawFeedInflight.rejected.push(...relay.rejected);
      rawFeedInflight.positive.push(...relay.positive);
    }
    return rawFeedInflight.read;
  }
  const now = Date.now();
  if (now < nextRawAttempt) return Promise.resolve(archiveFallbackFeed());
  nextRawAttempt = now + SCHEDULE_TTL;
  const guards = { rejected: [...(relay?.rejected ?? [])], positive: [...(relay?.positive ?? [])] };
  const read = getRawScheduleDates(guards)
    .catch((err) => {
      console.error("schedule fetch error:", err);
      return archiveFallbackFeed();
    })
    .finally(() => { rawFeedInflight = null; });
  rawFeedInflight = { read, ...guards };
  return read;
}

export async function getCachedScheduleFeed(): Promise<ScheduleFeed> {
  const feed = scheduleCache && scheduleFreshSeconds(scheduleCache.observedAt) ? readScheduleCache() : await refreshRawSchedule();
  // Keep schedule facts in the projection, but never relay a known-expired
  // live clock as still usable if the producer wall clock has rolled back.
  const liveStamp = feed.liveObservedAt === undefined ? feed.observedAt : feed.liveObservedAt;
  const observation = latestScheduleLiveObservation;
  if (observation && schedulesWithLiveRows.has(feed.dates) && observation.observedAt === liveStamp &&
      observation.season === feed.coverage?.season && liveObservationExpired(observation, Date.now())) {
    return { ...feed, liveObservedAt: null };
  }
  return feed;
}

// Age of the in-memory schedule cache, in ms. Labels say "cache loaded",
// not that an archive or previously observed source is live.
export function getScheduleAge(): number | null {
  return scheduleCache ? Date.now() - scheduleCache.loadedAt : null;
}

// fetch wrapper with N retries and exponential backoff. Cold-start failures
// against cdn.nba.com used to silently leave callers with `[]`; this gives
// transient 5xx / DNS errors a real chance to succeed.
function retryDelay(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function fetchWithRetry(
  url: string,
  init: RequestInit & { next?: { revalidate?: number } } = {},
  retries = 2,
  baseDelay = 200
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    init.signal?.throwIfAborted();
    try {
      const res = await fetch(url, init);
      // Retry on 5xx only — 4xx is a programmer error, don't hammer the API.
      if (res.ok || res.status < 500 || attempt === retries) return res;
      // Release the failed response before retrying rather than leave its
      // body downloading while the next request begins.
      void res.body?.cancel().catch(() => {});
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (init.signal?.aborted || (err instanceof Error &&
        (err.name === "AbortError" || err.name === "TimeoutError"))) throw err;
      if (attempt === retries) throw err;
    }
    await retryDelay(baseDelay * Math.pow(2, attempt), init.signal);
  }
  throw lastErr;
}

// Age is a lower bound reported by the HTTP cache, not when the NBA published
// the facts. An absent header only permits a local observation; it proves no
// upstream age. An inverted request clock cannot establish even that.
function rawScheduleLiveObservedAt(
  requestedAt: number, headersAt: number, observedAt: number, ageHeader: string | null,
): number | null {
  if (headersAt < requestedAt || observedAt < headersAt) return null;
  if (ageHeader === null) return observedAt;
  if (!/^\d+$/.test(ageHeader)) return null;
  // The reported age was available at header receipt; reading the body cannot
  // restart any remaining lifetime.
  const oldestLiveClock = headersAt - Number(ageHeader) * 1000;
  return oldestLiveClock > 0 && observedAt - oldestLiveClock < LIVE_OBSERVATION_TTL ? oldestLiveClock : null;
}

// Direct download of the 11MB scheduleLeagueV2 feed, projected down to the
// declared ScheduleGame fields immediately after parse. cache: "no-store" is
// intentional — an 11MB body exceeds the data-cache entry limit, so the old
// revalidate hint never cached anything and only misled readers. Used ONLY
// by /api/schedule-slim and as the fallback when that route fails.
export async function getRawScheduleDates({ rejected: relayed, positive }: ProjectionGuards = { rejected: [], positive: [] }): Promise<ScheduleFeed> {
  const revision = ++scheduleRequestRevision;
  const requestedAt = Date.now();
  // One budget for connection, retries, backoff AND body download. This
  // matches the slim-route/scoreboard callers' existing 8s timeout. A caller's
  // Promise.race alone does not cancel the network request underneath it.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(
    new DOMException("Schedule download exceeded 8000ms", "TimeoutError")
  ), 8000);
  try {
    const res = await fetchWithRetry(
      `${CDN_BASE}/staticData/scheduleLeagueV2.json`,
      { headers: HEADERS, cache: "no-store", signal: controller.signal }
    );
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`schedule fetch failed: HTTP ${res.status}`);
    }
    const headersAt = Date.now();
    const data = await res.json();
    controller.signal.throwIfAborted();
    const observedAt = Date.now();
    const localLiveAt = rawScheduleLiveObservedAt(requestedAt, headersAt, observedAt, res.headers?.get("Age") ?? null);
    const { latestPossibleAt: sourceAt, orderedAt } = scoreboardTerminalTimes(res.headers, requestedAt, headersAt, observedAt);
    const liveBound = localLiveAt === null ? null : Math.min(localLiveAt, sourceAt ?? localLiveAt);
    const liveObservedAt = liveBound !== null && observedAt - liveBound < LIVE_OBSERVATION_TTL ? liveBound : null;
    const terminalAt = sourceAt ?? headersAt;
    const coverage = coverageFromOfficialSchedule(data);
    // A partial fill (e.g. equivalent UTC offsets) can supply known games,
    // but only canonical season coverage proves empty days or freshness.
    if (!coverage) {
      return retainReadableSchedule(data?.leagueSchedule?.seasonYear, data?.leagueSchedule?.gameDates,
        revision, true, liveObservedAt, terminalAt, undefined, relayed, orderedAt, positive);
    }
    // A later download can be an older version of this exact resource.
    // A validated origin sets the fence. Date or Age alone can disprove
    // recency, never raise the fence by themselves when the other is bad.
    // Return the existing snapshot intact: do not refresh either deadline.
    const rawDates: RawScheduleDate[] = data.leagueSchedule.gameDates;
    const projected = projectScheduleDates(rawDates);
    const prior = scheduleCache;
    if (prior?.coverage?.season === coverage.season && sourceAt !== null) {
      if (prior.overtimeFloors.size && withholdOlderRecap(projected, sourceAt, prior)) return readScheduleCache();
      if (prior.rawOriginFloor !== null && sourceAt < prior.rawOriginFloor) return readScheduleCache();
    }
    const mixed = orderedAt === null && prior?.coverage?.season === coverage.season
      ? keepUnorderedOvertimeRows(projected, prior, terminalAt) : null;
    if (mixed && !mixed.changed) return readScheduleCache();
    // Bind this transport proof only to rows actually read in this reply.
    rememberRawRecaps(projected, orderedAt, terminalAt);
    const earlier = [...(prior?.prematureFinalGames ?? []), ...relayed, ...provenEarly(positive, projected, terminalAt)];
    const effective = mixed?.dates ?? projected;
    const protectedResults = stillRejected(earlier, effective);
    const { dates: readable, rejected } = withoutRejectedFinals(effective, terminalAt, undefined, protectedResults);
    const dates = restoreIndependentFinals(mergeWithArchive(readable, coverage.season), rejected);
    return commitSchedule(dates, coverage.season.slice(0, 4), coverage, observedAt, revision, true, liveObservedAt,
      rejected, orderedAt, [...earlier, ...positive], observedAt, mixed?.replayedLiveIds);
  } finally {
    clearTimeout(timeout);
  }
}

export async function getFullSchedule(): Promise<ScheduleDate[]> {
  // Serve last-good or archived dates without making visitors wait for a
  // refresh. The observation time, not a stale fetch receipt, controls expiry.
  if (scheduleCache) {
    if (!scheduleFreshSeconds(scheduleCache.observedAt) && Date.now() >= Math.max(nextProjectionAttempt, nextRawAttempt)) {
      void loadScheduleFromProjection();
    }
    return observedScheduleView(scheduleCache.dates);
  }
  return observedScheduleView(await loadScheduleFromProjection());
}

// Current-season views must not aggregate the archive merged above. Evaluate
// the season per call so a warm server also handles the October rollover.
export async function getCurrentSeasonSchedule(season = currentSeason()): Promise<ScheduleDate[]> {
  const dates = await getFullSchedule();
  const filtered = scheduleForSeason(dates, season);
  const source = scheduleCoverage.get(dates);
  if (source) scheduleCoverage.set(filtered, source);
  const withheldFinals = withheldFinalGames.get(dates);
  if (withheldFinals) withheldFinalGames.set(filtered, Object.freeze(withheldFinals.filter(game =>
    game.gameId.slice(3, 5) === season.slice(2, 4))));
  return filtered;
}

// Prefer the shared slim projection. Cached HTTP replies carry the original
// NBA observation; stale data can backstop a cold worker but cannot renew it.
// A bad observation clock invalidates recency, not the number of periods
// played. Only a well-formed same-season final can back a positive bound.
// Never apply this list to the projection's own valid corrected result.
function projectionRecapBounds(dates: ScheduleDate[], season: string, at: number,
  limits: readonly PrematureScheduleGame[]) {
  const guards = new Map<string, PrematureScheduleGame>();
  const ambiguous = duplicatedScheduleIds(dates);
  const inherited = new Map(limits.map(game => [prematureGameKey(game), game]));
  for (const { games, gameDate } of dates) for (const row of games) {
    if (row.gameStatus !== 3 || row.gameId.slice(3, 5) !== season.slice(2, 4) || ambiguous.has(row.gameId)) continue;
    const minimum = minimumScheduleFinalDuration(row);
    if (minimum === null || (minimum <= 48 * 60_000 && !inherited.size)) continue;
    const tipoff = row.gameDateTimeUTC;
    if (scoreboardFinalConflict({ ...row, gameTimeUTC: tipoff }, at) === "invalid-final") continue;
    const old = inherited.get(scheduleRowKey(row));
    if (old?.overtimeCount) retainFinalBound(guards, old);
    if (minimum <= 48 * 60_000 || guards.size >= 2_000) continue;
    const bound = overtimeLimit(row, gameDate, Date.parse(tipoff) + minimum);
    if (bound) retainFinalBound(guards, bound);
  }
  return [...guards.values()];
}

type SlimScheduleRead = { dates: ScheduleDate[] } | (ProjectionGuards & {
  unclocked: ScheduleDate[]; season: string; revision: number; receivedAt: number;
  legacy?: unknown;
});
async function fetchSlimRouteOnce(): Promise<SlimScheduleRead | null> {
  const revision = ++scheduleRequestRevision;
  try {
    const { schema, revision: projectionRevision } = scheduleProjection;
    const signal = AbortSignal.timeout(8000);
    const res = await fetch(`${internalBaseUrl()}/api/schedule-slim?schema=${schema}&revision=${projectionRevision}`, { next: { revalidate: 7200 }, signal });
    if (!res.ok && res.status !== 503) return null;
    const receivedAt = Date.now();
    const stamp = res.headers?.get(SCHEDULE_OBSERVED_AT_HEADER) ?? null;
    const body = (await res.json()) as {
      schema?: number; revision?: string; seasonYear?: string; dates?: ScheduleDate[]; coverage?: unknown; liveObservedAt?: unknown; replayedLiveIds?: unknown;
      prematureFinalIds?: unknown; prematureFinalGames?: unknown; overtimeLimits?: unknown;
    };
    if (signal.aborted || body.schema !== schema || body.revision !== projectionRevision || !Array.isArray(body.dates)) return null;
    const coverage = normalizeScheduleCoverage(body.coverage);
    if (!body.seasonYear || !/^20\d{2}$/.test(body.seasonYear) ||
        (body.coverage != null && coverage?.season.slice(0, 4) !== body.seasonYear)) return null;
    const season = coverage?.season ?? `${body.seasonYear}-${String((Number(body.seasonYear) + 1) % 100).padStart(2, "0")}`;
    const rejected = normalizePrematureScheduleGames(body.prematureFinalGames)
      .filter(game => game.gameId.slice(3, 5) === season.slice(2, 4));
    const envelope = { leagueSchedule: { seasonYear: season, gameDates: body.dates } };
    if (!validOfficialScheduleEnvelope(envelope)) return null;
    const limits = normalizePrematureScheduleGames(body.overtimeLimits);
    const positive = projectionRecapBounds(body.dates, season, receivedAt, limits);
    reconcileRawRecaps(rejected, positive);
    const boundsOnly = { unclocked: [], season, revision, receivedAt, rejected, positive };
    if (stamp === null) return { ...boundsOnly, unclocked: body.dates, legacy: body.prematureFinalIds };
    const observedAt = /^\d+$/.test(stamp) ? Number(stamp) : NaN;
    // Preserve exact lower bounds, never a score or an authoritative empty
    // date, when the projection clock does not establish recency.
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > Date.now() || !coverage ||
        (!coverageFromOfficialSchedule(envelope) && !rejected.length)) return rejected.length || positive.length ? boundsOnly : null;
    const fresh = scheduleFreshSeconds(observedAt) > 0;
    // The producer and this clock can straddle the expiry boundary.
    // Retain the bound on a completed game, but never turn a producer's
    // 503 into proof of fresh coverage or a current live observation.
    const staleByStatus = !res.ok && fresh;
    const liveStamp = body.liveObservedAt;
    // Legacy projections shared one clock. A present but invalid live clock
    // never falls back to the season clock or makes the schedule unavailable.
    const liveObservedAt = liveStamp === undefined ? observedAt
      : typeof liveStamp === "number" && Number.isSafeInteger(liveStamp) && liveStamp > 0 && liveStamp <= observedAt ? liveStamp : null;
    const separated = withoutRejectedFinals(body.dates, Math.min(observedAt, receivedAt), body.prematureFinalIds, rejected);
    const dates = restoreIndependentFinals(mergeObservedFinalSchedule(separated.dates, OBSERVED_FINAL_DATES), separated.rejected);
    const accepted = commitSchedule(dates, body.seasonYear, coverage, staleByStatus ? null : observedAt, revision, false,
      staleByStatus ? null : liveObservedAt, separated.rejected, null,
      limits, observedAt, body.replayedLiveIds);
    if (staleByStatus) return boundsOnly;
    return fresh && scheduleFreshSeconds(accepted.observedAt) ? { dates: accepted.dates } : boundsOnly;
  } catch {
    return null;
  }
}
function loadScheduleFromProjection(): Promise<ScheduleDate[]> {
  if (scheduleInflight) return scheduleInflight;
  nextProjectionAttempt = Date.now() + SCHEDULE_TTL;
  scheduleInflight = (async () => {
    const projected = await fetchSlimRouteOnce();
    if (projected && "dates" in projected) {
      // A valid projection might have only seconds left; use its original
      // lifetime instead of waiting an extra two hours before checking again.
      nextProjectionAttempt = 0;
      return projected.dates;
    }
    const raw = await refreshRawSchedule(projected ?? undefined);
    if (scheduleFreshSeconds(raw.observedAt)) nextProjectionAttempt = 0;
    return projected && "unclocked" in projected && raw.observedAt === null
      ? retainReadableSchedule(projected.season, projected.unclocked, projected.revision, false, null,
        projected.receivedAt, projected.legacy, projected.rejected).dates
      : raw.dates;
  })().finally(() => { scheduleInflight = null; });
  return scheduleInflight;
}

// Get games for a specific date from the schedule
export async function getGamesByDate(dateStr: string): Promise<ScheduleGame[]> {
  const schedule = await getFullSchedule();
  // dateStr format: "2026-04-25", schedule uses "04/25/2026 00:00:00"
  const [year, month, day] = dateStr.split("-");
  const scheduleDate = `${month}/${day}/${year}`;

  // Exclude ghost playoff games. Carry the negative evidence to the
  // unzoned date view even if removing a false final left an empty list.
  const listed = schedule.find(day => day.gameDate.startsWith(scheduleDate));
  const games = listed?.games.filter(g => !(g.ifNecessary === true && g.gameStatus === 1 && /tbd/i.test(g.gameStatusText || ""))) ?? [];
  const withheld = getWithheldScheduleFinals(schedule).filter(game => easternScheduleDate(game.gameDateTimeUTC) === dateStr);
  if (withheld.length) withheldFinalGames.set(games, Object.freeze(withheld));
  return games;
}

// Box score / play-by-play in-memory cache.
// Final games (gameStatus === 3) never change — pinned indefinitely (up to LRU cap).
// Live games revalidated by Next's fetch cache TTL (30s / 60s).
// Cap prevents unbounded growth on long-running lambdas; LRU via Map insertion order.
const GAME_CACHE_MAX = 200;
const boxScoreCache = new Map<string, BoxScore>();
const pbpCache = new Map<string, { shots: ShotAction[]; final: boolean }>();

function lruSet<V>(cache: Map<string, V>, key: string, value: V): void {
  // Refresh insertion order so this entry is most-recently used.
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  // Evict oldest if over cap.
  while (cache.size > GAME_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

// Collapse concurrent fetches of the same gameId into one request (e.g. several
// followed teammates resolving to the same box score in one /api/follow-digest
// call). Mirrors the getPlayerIndex inflight-dedup pattern.
const boxScoreInflight = new Map<string, Promise<BoxScore | null>>();

export async function getBoxScore(gameId: string): Promise<BoxScore | null> {
  const cached = boxScoreCache.get(gameId);
  if (cached && cached.gameStatus === 3) return cached;
  const existing = boxScoreInflight.get(gameId);
  if (existing) return existing;
  const p = (async (): Promise<BoxScore | null> => {
    try {
      const res = await fetch(
        `${CDN_BASE}/liveData/boxscore/boxscore_${gameId}.json`,
        { headers: HEADERS, next: { revalidate: 30 }, signal: AbortSignal.timeout(8000) }
      );
      if (!res.ok) return cached ?? null;
      const data: unknown = await res.json();
      const game = data && typeof data === "object" && "game" in data ? data.game : null;
      if (!isValidBoxScore(game, gameId)) return cached ?? null;
      lruSet(boxScoreCache, gameId, game);
      return game;
    } catch {
      // Network, timeout and JSON failures must leave the schedule fallback
      // available instead of rejecting the game page's Promise.all.
      return cached ?? null;
    }
  })();
  boxScoreInflight.set(gameId, p);
  try {
    return await p;
  } finally {
    boxScoreInflight.delete(gameId);
  }
}

// Map raw PBP actions to the slim shot shape — shared with the game page,
// which already holds raw actions and derives shots instead of re-downloading.
export function extractShots(actions: Record<string, unknown>[]): ShotAction[] {
  return actions
    .filter((a) => a.shotResult)
    .map((a) => ({
      personId: a.personId,
      playerNameI: a.playerNameI,
      teamTricode: a.teamTricode,
      period: a.period,
      clock: a.clock,
      actionType: a.actionType,
      subType: a.subType,
      shotResult: a.shotResult,
      x: a.x,
      y: a.y,
      shotDistance: a.shotDistance,
      description: a.description,
    })) as ShotAction[];
}

// Collapse concurrent PBP fetches of the same gameId (player-shots fires
// batches of 5 that can overlap across requests). Mirrors boxScoreInflight.
const pbpInflight = new Map<string, Promise<PlayByPlaySnapshot>>();

// Get play-by-play (for shot chart).
// The PBP payload carries no gameStatus (its game object is just
// { gameId, actions }), so finality must come from the caller:
// /api/player-shots aggregates finished games only and passes final: true,
// which pins the cache entry and stretches the fetch revalidate to 24h
// (final PBP is immutable).
export async function getPlayByPlaySnapshot(
  gameId: string,
  opts?: { final?: boolean }
): Promise<PlayByPlaySnapshot> {
  const cached = pbpCache.get(gameId);
  if (cached?.final) return { shots: cached.shots, available: true, stale: false };
  const existing = pbpInflight.get(gameId);
  if (existing) return existing;
  const final = opts?.final === true;
  const unavailable = (): PlayByPlaySnapshot => ({ shots: cached?.shots ?? [], available: false, stale: !!cached?.shots.length });
  const p = (async (): Promise<PlayByPlaySnapshot> => {
    try {
      const signal = AbortSignal.timeout(8000);
      const res = await fetch(`${CDN_BASE}/liveData/playbyplay/playbyplay_${gameId}.json`, {
        headers: HEADERS, next: { revalidate: final ? 86400 : 60 }, signal,
      });
      if (!res.ok) return unavailable();
      const data: unknown = await res.json();
      if (signal.aborted) return unavailable();
      const normalized = normalizeGamePlayByPlay(data, gameId);
      // Blank/malformed/wrong-game feeds cannot establish successful loading.
      // A valid non-shot event feed can legitimately yield zero field goals.
      if (!normalized.actions.length ||
        normalized.scoringShots.filter(shot => shot.actionType !== "freethrow").length !== normalized.shots.length ||
        normalized.shots.some(shot => shot.shotDistance < 0 || !Number.isSafeInteger(shot.personId) || shot.personId <= 0)) return unavailable();
      const shots = normalized.shots;
      if (cached?.shots.length && !shots.length) return unavailable();
      lruSet(pbpCache, gameId, { shots, final: final && shots.length > 0 });
      return { shots, available: true, stale: false };
    } catch {
      return unavailable();
    }
  })();
  pbpInflight.set(gameId, p);
  try { return await p; }
  finally { pbpInflight.delete(gameId); }
}

// Compatibility accessor retains last-good arrays; consumers presenting
// completeness must use the availability-bearing accessor above.
export async function getPlayByPlay(gameId: string, opts?: { final?: boolean }): Promise<ShotAction[]> {
  return (await getPlayByPlaySnapshot(gameId, opts)).shots;
}

let bundledPlayerIndexSnapshot: PlayerIndexSnapshot | null = null;
/** Immediate dated index for identity search; never starts an upstream request. */
export function getBundledPlayerIndexSnapshot(): PlayerIndexSnapshot {
  if (!bundledPlayerIndexSnapshot) bundledPlayerIndexSnapshot = {
    players: mapPlayerIndexRows(archivePlayerIndex),
    provenance: { source: "bundled-archive", season: playerIndexSeason(archivePlayerIndex), stale: true, retrievedAt: null },
  };
  return bundledPlayerIndexSnapshot;
}
const PLAYER_INDEX_TTL = 6 * 60 * 60 * 1000;
const PLAYER_INDEX_RETRY = 15 * 60 * 1000;
let playerIndexCache: PlayerIndexSnapshot | null = null;
let playerIndexRetryAt = 0;
let playerIndexInflight: Promise<PlayerIndexSnapshot> | null = null;

export async function getPlayerIndexSnapshot(): Promise<PlayerIndexSnapshot> {
  if (playerIndexCache && Date.now() < playerIndexRetryAt) return playerIndexCache;
  if (playerIndexInflight) return playerIndexInflight;
  playerIndexInflight = fetchPlayerIndexSnapshot();
  try { return await playerIndexInflight; }
  finally { playerIndexInflight = null; }
}

/** Compatibility accessor for consumers that only need player identities/data. */
export async function getPlayerIndex(): Promise<PlayerInfo[]> {
  return (await getPlayerIndexSnapshot()).players;
}

// Keep nullable source cells unchanged for legacy consumers; these historical
// PlayerInfo assertions predate provenance metadata. Never manufacture zero stats.
function mapPlayerIndexRows(data: { resultSets?: { rowSet?: (string | number | null)[][] }[] }): PlayerInfo[] {
  const rs = data.resultSets?.[0];
  if (!rs?.rowSet) return [];
  return rs.rowSet.map((r) => ({
    personId: r[0] as number,
    lastName: r[1] as string,
    firstName: r[2] as string,
    slug: r[3] as string,
    teamId: r[4] as number,
    teamAbbr: r[9] as string,
    teamCity: r[7] as string,
    teamName: r[8] as string,
    jersey: r[10] as string,
    position: r[11] as string,
    height: r[12] as string,
    weight: r[13] as string,
    college: r[14] as string,
    country: r[15] as string,
    draftYear: r[16] as number | null,
    draftRound: r[17] as number | null,
    draftNumber: r[18] as number | null,
    fromYear: r[20] as string,
    toYear: r[21] as string,
    pts: r[22] as number,
    reb: r[23] as number,
    ast: r[24] as number,
  }));
}

function validPlayerIndexPayload(data: unknown): data is Parameters<typeof mapPlayerIndexRows>[0] & { parameters?: { Season?: unknown } } {
  if (!data || typeof data !== "object") return false;
  const sets = (data as { resultSets?: unknown }).resultSets;
  if (!Array.isArray(sets) || !sets[0] || typeof sets[0] !== "object") return false;
  const { headers, rowSet } = sets[0];
  const expected = archivePlayerIndex.resultSets[0].headers;
  if (!Array.isArray(headers) || !expected.every((h, i) => headers[i] === h)) return false;
  return Array.isArray(rowSet) && rowSet.length > 0 && rowSet.every((r: unknown) =>
    Array.isArray(r) && r.length >= expected.length &&
    Number.isSafeInteger(r[0]) && r[0] > 0 &&
    [1, 2, 3, 11, 12, 14, 15, 20, 21].every(i => typeof r[i] === "string") &&
    [7, 8, 9, 10, 13].every(i => r[i] === null || typeof r[i] === "string") &&
    [4, 16, 17, 18, 22, 23, 24].every(i => r[i] === null || (typeof r[i] === "number" && Number.isFinite(r[i])))
  );
}

function playerIndexSeason(data: { parameters?: { Season?: unknown } }): string | null {
  const season = data.parameters?.Season;
  return typeof season === "string" && /^\d{4}-\d{2}$/.test(season) ? season : null;
}

async function fetchPlayerIndexSnapshot(): Promise<PlayerIndexSnapshot> {
  try {
    const res = await fetch(`${CDN_BASE}/staticData/playerIndex.json`, {
      headers: HEADERS,
      // Bound framework caching too: a cached failed/invalid body must not defeat
      // the 15-minute recovery policy in this process.
      next: { revalidate: 900 },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error("Player index unavailable");
    const data: unknown = await res.json();
    if (!validPlayerIndexPayload(data)) throw new Error("Invalid player index");
    playerIndexCache = {
      players: mapPlayerIndexRows(data),
      provenance: { source: "nba-cdn", season: playerIndexSeason(data), stale: false, retrievedAt: new Date().toISOString() },
    };
    playerIndexRetryAt = Date.now() + PLAYER_INDEX_TTL;
  } catch {
    if (playerIndexCache) {
      playerIndexCache = { ...playerIndexCache, provenance: { ...playerIndexCache.provenance, stale: true } };
    } else {
      playerIndexCache = getBundledPlayerIndexSnapshot();
    }
    playerIndexRetryAt = Date.now() + PLAYER_INDEX_RETRY;
  }
  return playerIndexCache;
}

export async function getPlayerInfo(personId: number): Promise<PlayerInfo | null> {
  const players = await getPlayerIndex();
  return players.find((p) => p.personId === personId) || null;
}

// Compatibility exports for server callers; clients import nba-display directly.
export { getPlayerHeadshotUrl, formatDate, toBeijingTime, parseMinutes, getGameStatusDisplay } from "./nba-display";
