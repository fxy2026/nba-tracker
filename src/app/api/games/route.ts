import { NextRequest, NextResponse } from "next/server";
import { getGamesByDate, getTodayScoreboard, getFullSchedule, getRecorded2025SeasonSchedule, getScheduleCoverage, getScoreboardSourceDate, getScheduleLiveObservedAt, getScoreboardLiveObservedAt, getWithheldScheduleLiveGames, getWithheldScheduleFinals, formatDate, type NbaGame, type ScheduleDate, type ScheduleGame } from "@/lib/api";

import { getEspnDailyScoreboard, localDayUtcWindow } from "@/lib/espn-scoreboard-server";
import { currentSeason } from "@/lib/constants";
import { getPlannedFixtureView } from "@/lib/planned-fixtures-server";
import { validCalendarDate, validTimeZone } from "@/lib/planned-fixtures";
import { getScheduleDayView, type ScheduleNavigation } from "@/lib/schedule-navigation";
import { hasRecentLiveGame } from "@/lib/live-game-relevance";
import { isCredibleScoreboardFinal, isPrematureScheduleResult } from "@/lib/scoreboard-final";
import { canScoreboardConfirmDate, getKnownScoreboardFinalState, getKnownScoreboardTerminalIdentities, getScoreboardRowConflict, matchesWithheldScheduleLiveGame, wasPrematureScheduleFinal } from "@/lib/scoreboard-evidence";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { hasArchivedPartialSegment, remainingEspnGames, type ArchivedFinalIdentity } from "@/lib/partial-day-scoreboard";
import { validateObservedFinalGame } from "@/lib/observed-final-game";
import observedFinals from "@/data/observed-final-games.json";

const eastern = "America/New_York";
const liveWindowMs = 30_000;
type LiveObservation = { source: "schedule" | "scoreboard"; observedAt: number };
type GameIdentity = Pick<ScheduleGame, "gameId" | "gameDateTimeUTC">;
type Score = { game: ScheduleGame; live?: LiveObservation };
// A cached schedule object does not become a new observation as time passes.
const prematureScheduleFinals = new WeakSet<ScheduleGame>();
let recordedArchiveById: Map<string, ScheduleGame> | undefined;

function timestamp(value: string): number | null {
  if (typeof value !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? instant : null;
}
function sameTipoff(left: string, right: string) {
  const instant = timestamp(left);
  return instant !== null && instant === timestamp(right);
}
function isUsableLiveTime(observedAt: number | null, now: number): observedAt is number {
  return observedAt !== null && Number.isSafeInteger(observedAt) && observedAt > 0 &&
    observedAt <= now && now - observedAt < liveWindowMs;
}

// "YYYY-MM-DD" of a UTC instant in the given IANA timezone.
function dateInTz(utcIso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(utcIso));
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  const d = parts.find((p) => p.type === "day")!.value;
  return `${y}-${m}-${d}`;
}

function archivedGame(row: ScheduleGame) {
  if (!Object.hasOwn(observedFinals, row.gameId)) return null;
  const game = validateObservedFinalGame((observedFinals as Readonly<Record<string, unknown>>)[row.gameId])?.game;
  if (!game || game.nbaGameId !== row.gameId || game.gameCode !== row.gameCode ||
    !sameTipoff(row.gameDateTimeUTC, game.gameDateTimeUTC) || dateInTz(row.gameDateTimeUTC, eastern) !== game.gameDate ||
    game.away.teamId !== row.awayTeam.teamId || game.away.tricode !== row.awayTeam.teamTricode ||
    game.home.teamId !== row.homeTeam.teamId || game.home.tricode !== row.homeTeam.teamTricode) return null;
  return game;
}

function keepArchivedFinal(row: ScheduleGame): ScheduleGame {
  if (row.gameStatus === 3) return row;
  const archived = archivedGame(row);
  if (!archived) return row;
  // A live/preview response cannot undo independently verified final scores.
  return { ...row, gameStatus: 3, gameStatusText: "Final", gameLeaders: undefined, pointsLeaders: undefined,
    homeTeam: { ...row.homeTeam, score: archived.home.score, periods: undefined },
    awayTeam: { ...row.awayTeam, score: archived.away.score, periods: undefined } };
}

function archiveEvidence(games: readonly ScheduleGame[]) {
  const savedFinals: ArchivedFinalIdentity[] = [];
  const archivedFinalIdentities: ArchivedFinalIdentity[] = [];
  const seen = new Set<string>(), ambiguous = new Set<string>();
  for (const row of games) {
    if (seen.has(row.gameId)) ambiguous.add(row.gameId);
    seen.add(row.gameId);
  }
  for (const row of games) {
    if (row.gameStatus !== 3 || ambiguous.has(row.gameId)) continue;
    const game = archivedGame(row);
    if (!game) continue;
    const identity: ArchivedFinalIdentity = {
      nbaGameId: game.nbaGameId, season: game.season, phase: game.phase, gameDateTimeUTC: game.gameDateTimeUTC,
      awayTeamId: game.away.teamId, homeTeamId: game.home.teamId,
    };
    // A score revision does not change the verified game identity. Only an
    // exact saved score can be described and retained as an archived final.
    archivedFinalIdentities.push(identity);
    if (game.away.score === row.awayTeam.score && game.home.score === row.homeTeam.score) savedFinals.push(identity);
  }
  return { savedFinals, archivedFinalIdentities };
}

function recentInScope(game: GameIdentity, date: string, zone: string, now: Date) {
  return hasRecentLiveGame([{ ...game, gameStatus: 2 }], now) && dateInTz(game.gameDateTimeUTC, zone) === date;
}

function validBoardRow(row: NbaGame) {
  return /^\d{10}$/.test(row.gameId) && timestamp(row.gameTimeUTC) !== null &&
    [1, 2, 3].includes(row.gameStatus) && Number.isSafeInteger(row.homeTeam?.teamId) &&
    Number.isSafeInteger(row.awayTeam?.teamId) && row.homeTeam.teamId !== row.awayTeam.teamId;
}

function sameScoreboardMatch(row: ScheduleGame, board: NbaGame) {
  return sameTipoff(row.gameDateTimeUTC, board.gameTimeUTC) &&
    row.homeTeam.teamId === board.homeTeam.teamId && row.awayTeam.teamId === board.awayTeam.teamId;
}

function isRecordedArchiveResult(row: ScheduleGame) {
  recordedArchiveById ??= new Map(getRecorded2025SeasonSchedule().flatMap(day => day.games.map(game => [game.gameId, game])));
  const saved = recordedArchiveById.get(row.gameId);
  return saved?.gameStatus === 3 && saved.gameCode === row.gameCode &&
    sameTipoff(saved.gameDateTimeUTC, row.gameDateTimeUTC) &&
    saved.homeTeam.teamId === row.homeTeam.teamId && saved.awayTeam.teamId === row.awayTeam.teamId &&
    saved.homeTeam.teamTricode === row.homeTeam.teamTricode && saved.awayTeam.teamTricode === row.awayTeam.teamTricode &&
    saved.homeTeam.score === row.homeTeam.score && saved.awayTeam.score === row.awayTeam.score;
}

function isPrematureScheduleFinal(row: ScheduleGame, board: NbaGame[], disputes: ReadonlySet<NbaGame>, now: number) {
  if (row.gameStatus !== 3) return false;
  if (prematureScheduleFinals.has(row)) return true;
  const tooEarly = wasPrematureScheduleFinal(row) || isPrematureScheduleResult(row, now);
  // A cache replay can arrive after regulation. Do not launder the same
  // prematurely captured outcome through the ordinary schedule fallback.
  const mirrorsRejected = [...disputes].some(candidate => candidate.gameId === row.gameId &&
    getScoreboardRowConflict(board, candidate) === "terminal-timing" &&
    sameScoreboardMatch(row, candidate) && row.homeTeam.score === candidate.homeTeam.score &&
    row.awayTeam.score === candidate.awayTeam.score);
  if ((tooEarly || mirrorsRejected) && !isRecordedArchiveResult(row)) {
    prematureScheduleFinals.add(row);
    return true;
  }
  return false;
}

function chooseScores(rows: readonly ScheduleGame[], withheld: readonly GameIdentity[], board: NbaGame[],
  boardObservations: ReadonlyMap<NbaGame, number>, rejectedRows: ReadonlySet<NbaGame>, dispute: (row: NbaGame) => void,
  date: string, zone: string) {
  const now = new Date(), nowMs = now.getTime();
  const unresolved = new Map(withheld.map(game => [game.gameId, game]));
  const withheldById = new Map<string, GameIdentity[]>();
  for (const game of withheld) {
    const candidates = withheldById.get(game.gameId) ?? [];
    candidates.push(game);
    withheldById.set(game.gameId, candidates);
  }
  const scheduleById = new Map(rows.map(row => [row.gameId, row]));
  const scores = new Map<string, Score>();
  const disputedSchedule = new Map<string, string>();
  const remember = (game: GameIdentity) => {
    if (recentInScope(game, date, zone, now)) unresolved.set(game.gameId, { gameId: game.gameId, gameDateTimeUTC: game.gameDateTimeUTC });
  };
  for (const row of rows) {
    const game = keepArchivedFinal(row);
    const known = getKnownScoreboardFinalState(row);
    if (known === "nonfinal-after-final" || known === "conflicts-final" ||
        (known !== "matches-final" && isPrematureScheduleFinal(row, board, rejectedRows, nowMs))) {
      disputedSchedule.set(row.gameId, dateInTz(row.gameDateTimeUTC, eastern));
      const archive = archivedGame(game);
      if (game.gameStatus !== 3 || !archive || game.homeTeam.score !== archive.home.score ||
          game.awayTeam.score !== archive.away.score) {
        remember(row);
        continue;
      }
      // Only the independently saved exact result may survive a dispute. Its
      // existing archive metadata and no-store policy distinguish a fallback
      // from the live scoreboard's latest confirmed outcome.
    }
    if (game.gameStatus !== 2) {
      if (game.gameStatus === 3) unresolved.delete(game.gameId);
      scores.set(game.gameId, { game });
    } else {
      // The source clocks attach to the exact original objects and arrays.
      const observedAt = getScheduleLiveObservedAt(row);
      if (recentInScope(row, date, zone, now) && isUsableLiveTime(observedAt, nowMs)) {
        scores.set(row.gameId, { game: row, live: { source: "schedule", observedAt } });
        unresolved.delete(row.gameId);
      } else {
        remember(row);
      }
    }
  }
  const boardIds = new Set<string>();
  for (const live of board) {
    const { gameId, gameTimeUTC } = live;
    if (boardIds.has(gameId) || !validBoardRow(live) || dateInTz(gameTimeUTC, zone) !== date) continue;
    const original = scores.get(gameId);
    const conflict = getScoreboardRowConflict(board, live);
    if (conflict !== null || rejectedRows.has(live)) {
      if (conflict !== null) dispute(live);
      // A revision before a recorded terminal decision is not evidence that
      // this exact game is live again. Retain an independently verified final.
      if (conflict === "older-final" && original?.live && sameScoreboardMatch(original.game, live)) scores.delete(gameId);
      continue;
    }
    const waiting = unresolved.get(gameId);
    const hidden = withheldById.get(gameId);
    const scheduled = scheduleById.get(gameId);
    if ((hidden && (hidden.length !== 1 || !matchesWithheldScheduleLiveGame(hidden[0], live))) ||
      (waiting && !sameTipoff(waiting.gameDateTimeUTC, gameTimeUTC)) ||
      (scheduled && !sameScoreboardMatch(scheduled, live))) {
      dispute(live);
      continue;
    }
    boardIds.add(gameId);
    const base = original?.game;
    if ((base?.gameStatus === 3 && live.gameStatus !== 3) ||
      ((base?.gameStatus === 2 || waiting) && live.gameStatus === 1)) continue;
    const candidate = keepArchivedFinal({
      ...base,
      gameId, gameCode: base?.gameCode ?? live.gameCode, gameDateTimeUTC: base?.gameDateTimeUTC ?? gameTimeUTC,
      gameStatus: live.gameStatus, gameStatusText: live.gameStatusText,
      homeTeam: base ? { ...base.homeTeam, score: live.homeTeam.score, periods: live.homeTeam.periods } : { ...live.homeTeam, teamSlug: "" },
      awayTeam: base ? { ...base.awayTeam, score: live.awayTeam.score, periods: live.awayTeam.periods } : { ...live.awayTeam, teamSlug: "" },
      seriesText: base?.seriesText ?? live.seriesText, gameLeaders: live.gameLeaders,
    });
    if (candidate.gameStatus === 2) {
      const boardObservedAt = boardObservations.get(live) ?? null;
      if (!recentInScope(candidate, date, zone, now) || !isUsableLiveTime(boardObservedAt, nowMs)) {
        if (!original?.live) remember(candidate);
        continue;
      }
      if (original?.live && original.live.observedAt > boardObservedAt) continue;
      scores.set(gameId, { game: candidate, live: { source: "scoreboard", observedAt: boardObservedAt } });
    } else {
      scores.set(gameId, { game: candidate });
    }
    if (candidate.gameStatus !== 1) unresolved.delete(gameId);
    // A separately accepted scoreboard row can resolve the ordinary
    // schedule's dispute. An archive substituted for a nonfinal cannot.
    if (candidate.gameStatus === live.gameStatus && live.gameStatus !== 1) disputedSchedule.delete(gameId);
  }
  return { scores, unresolved, disputedSchedule };
}

export async function GET(request: NextRequest) {
  const date = request.nextUrl.searchParams.get("date");
  const tzParam = request.nextUrl.searchParams.get("tz");
  if (!date || !validCalendarDate(date) || request.nextUrl.searchParams.getAll("date").length !== 1 || request.nextUrl.searchParams.getAll("tz").length > 1) {
    return NextResponse.json({ error: "date required (YYYY-MM-DD)" }, { status: 400 });
  }

  if (tzParam !== null && !validTimeZone(tzParam)) return NextResponse.json({ error: "Invalid timezone" }, { status: 400 });
  const tz = tzParam;

  try {
    const now = new Date();
    const zone = tz ?? eastern;
    const etToday = formatDate(now);
    const etYesterday = offsetCalendarDate(etToday, -1);
    const localToday = tz ? dateInTz(now.toISOString(), zone) : etToday;
    const isToday = date === localToday;

    let schedule: ScheduleDate[] = [];
    let inScope: ScheduleGame[] = [];
    let withheld: readonly GameIdentity[] = [];
    let navigation: ScheduleNavigation | undefined;
    let board: NbaGame[] = [];
    let scoreboardDate: string | null = null;
    const boardObservations = new Map<NbaGame, number>();
    const rejectedRows = new Set<NbaGame>();
    const disputedEtDays = new Set<string>();
    let boardCanConfirmDate = false;
    let etDatesInScope: string[] | undefined;
    const getEtDatesInScope = () => etDatesInScope ??= localDayUtcWindow(date, zone).datesET;
    const scopedWithheld = () => getWithheldScheduleLiveGames(schedule).filter(game => recentInScope(game, date, zone, now));
    const readBoard = () => getTodayScoreboard().catch(() => []);
    const dispute = (game: NbaGame) => {
      rejectedRows.add(game);
      if (timestamp(game.gameTimeUTC) !== null) {
        if (dateInTz(game.gameTimeUTC, zone) === date) disputedEtDays.add(dateInTz(game.gameTimeUTC, eastern));
      } else if (scoreboardDate && getEtDatesInScope().includes(scoreboardDate)) {
        disputedEtDays.add(scoreboardDate);
      }
    };
    const recordBoard = (live: NbaGame[]) => {
      scoreboardDate = getScoreboardSourceDate(live);
      if (scoreboardDate === etToday || scoreboardDate === etYesterday) {
        const readAt = new Date().getTime();
        boardCanConfirmDate = canScoreboardConfirmDate(live, scoreboardDate);
        // Capture each clock on the original batch and original row, before
        // filtering by zone or copying into a public score.
        for (const game of live) {
          if (getScoreboardRowConflict(live, game) !== null || !validBoardRow(game) ||
            (game.gameStatus === 3 && !isCredibleScoreboardFinal(game, readAt))) {
            dispute(game);
            continue;
          }
          if (game.gameStatus !== 2) continue;
          const observedAt = getScoreboardLiveObservedAt(live, game);
          if (observedAt !== null) boardObservations.set(game, observedAt);
        }
        board = live;
      }
    };

    if (tz || date === etYesterday) {
      // Start independent applicable reads together. A withheld row only
      // authorizes one official lookup for this selected day and time zone.
      let pending = isToday || date === etToday ? readBoard() : null;
      schedule = await getFullSchedule();
      const view = getScheduleDayView(schedule, date, zone);
      inScope = view.games;
      if (tz) navigation = view.navigation;
      withheld = scopedWithheld();
      if (!pending && (hasRecentLiveGame(inScope, now) || withheld.length > 0)) pending = readBoard();
      if (pending) recordBoard(await pending);
    } else if (isToday) {
      // The unzoned matching scoreboard stays a fast path for proven data;
      // an expired or disputed row may instead have schedule evidence.
      recordBoard(await readBoard());
      if (scoreboardDate !== etToday || !boardCanConfirmDate || disputedEtDays.size > 0 ||
          board.some(game => game.gameStatus === 2 && !boardObservations.has(game))) {
        if (scoreboardDate !== etToday) board = [];
        schedule = await getFullSchedule().catch(() => []);
        inScope = getScheduleDayView(schedule, date, zone).games;
        withheld = scopedWithheld();
      }
    } else {
      inScope = await getGamesByDate(date);
    }

    // A withheld terminal is not evidence of a LIVE game: never start a
    // scoreboard lookup or timer for it. Do not cache an incomplete day
    // as complete, even when an independently archived score is available.
    const earlyFinals = getWithheldScheduleFinals(tz || date === etYesterday || isToday ? schedule : inScope)
      .filter(game => dateInTz(game.gameDateTimeUTC, zone) === date);
    for (const game of earlyFinals) disputedEtDays.add(dateInTz(game.gameDateTimeUTC, eastern));
    const coverage = getScheduleCoverage(schedule);
    const initialScheduleDecisions = inScope.map(getKnownScoreboardFinalState);
    let { scores, unresolved, disputedSchedule } = chooseScores(inScope, withheld, board, boardObservations, rejectedRows, dispute, date, zone);
    const dateDisputed = (key: string) => disputedEtDays.has(key) || [...disputedSchedule.values()].includes(key);
    let games = Array.from(scores.values(), value => value.game);
    const heldEtDays = () => new Set(Array.from(unresolved.values(), game => dateInTz(game.gameDateTimeUTC, eastern)));
    const pendingEtDays = heldEtDays();
    const canonicalDatesET: string[] = [];
    if (scoreboardDate === etToday && boardCanConfirmDate && !pendingEtDays.has(etToday) && !dateDisputed(etToday)) {
      canonicalDatesET.push(etToday);
    }
    let canonicalDayAvailable = canonicalDatesET.includes(date) &&
      new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone === eastern;

    let { savedFinals, archivedFinalIdentities } = archiveEvidence(games);
    const season = currentSeason();
    const checkSupplement = tz !== null && !canonicalDayAvailable && savedFinals.some(game => game.season === season);
    // An entire local day is covered only when every intersecting ET day is
    // established. Season metadata alone does not fill a gap in a partial slate.
    const matchingSeasonCoverage = coverage?.season === currentSeason(new Date(`${date}T12:00:00Z`));
    const requiredDates = ((games.length === 0 && matchingSeasonCoverage) || checkSupplement)
      ? getEtDatesInScope() : [];
    if (requiredDates.length > 0) {
      if (matchingSeasonCoverage) {
        for (const day of schedule) {
          if (day.games.length !== 0) continue;
          const [month, dayOfMonth, year] = day.gameDate.slice(0, 10).split("/");
          const emptyDate = `${year}-${month}-${dayOfMonth}`;
          if (requiredDates.includes(emptyDate) && !pendingEtDays.has(emptyDate) &&
              !dateDisputed(emptyDate) && !canonicalDatesET.includes(emptyDate)) canonicalDatesET.push(emptyDate);
        }
      }
      canonicalDayAvailable ||= requiredDates.length > 0 && requiredDates.every(key => canonicalDatesET.includes(key));
    }

    // Keep provider-native IDs out of `data`: existing detail, ticker, and
    // box-score consumers treat those IDs as NBA identities.
    const espnSupplemental = checkSupplement && !canonicalDayAvailable &&
      hasArchivedPartialSegment(games, savedFinals, season, requiredDates, canonicalDatesET);
    const fallback = (espnSupplemental || (games.length === 0 && (tz || isToday))) && !canonicalDayAvailable
      ? await getEspnDailyScoreboard(date, zone, canonicalDatesET, request.signal)
      : undefined;
    // A concurrent request can establish a later final while awaiting ESPN.
    // Recheck the original evidence before serializing; do not reuse a stale
    // resolution or make a second provider request.
    if (board.some(row => !rejectedRows.has(row) && getScoreboardRowConflict(board, row) !== null) ||
        inScope.some((row, index) => getKnownScoreboardFinalState(row) !== initialScheduleDecisions[index])) {
      ({ scores, unresolved, disputedSchedule } = chooseScores(inScope, withheld, board, boardObservations, rejectedRows, dispute, date, zone));
      ({ savedFinals, archivedFinalIdentities } = archiveEvidence(Array.from(scores.values(), value => value.game)));
    }
    let espn = fallback;
    let espnDisputed = false;
    if (fallback?.state === "ready") {
      let eligible = fallback.games;
      if (eligible.some(game => game.status === "live")) {
        // Keep all competing references to the scoped IDs. An ambiguous
        // matchup or ESPN duplicate is not evidence to hide either event.
        const scopedIds = new Set([...inScope, ...withheld, ...earlyFinals].map(game => game.gameId));
        const references = schedule.flatMap(day => day.games.filter(game => scopedIds.has(game.gameId)));
        const knownTerminalIdentities = getKnownScoreboardTerminalIdentities([...references, ...withheld, ...earlyFinals]);
        if (knownTerminalIdentities.length) {
          const unmatched = new Set(remainingEspnGames(eligible, knownTerminalIdentities));
          eligible = eligible.filter(game => game.status !== "live" || unmatched.has(game));
          espnDisputed = eligible.length !== fallback.games.length;
        }
      }
      // A filtered result is not an authoritative empty ESPN day. Preserve
      // unrelated games and the independent archival augmentation separately.
      const remaining = espnSupplemental ? remainingEspnGames(eligible, archivedFinalIdentities) : eligible;
      espn = { ...fallback, state: espnDisputed && remaining.length === 0 ? "unavailable" : "ready", games: remaining };
    }
    const hasDispute = disputedEtDays.size > 0 || disputedSchedule.size > 0 || espnDisputed;
    if (hasDispute) {
      for (let i = canonicalDatesET.length - 1; i >= 0; i--) {
        if (dateDisputed(canonicalDatesET[i])) canonicalDatesET.splice(i, 1);
      }
      canonicalDayAvailable = false;
    }

    // An independent ESPN read can take the winning NBA observation over
    // its original cutoff. Recheck just before serializing, not on receipt of
    // either HTTP response. Never send those old NBA scores with a new clock.
    const responseTime = new Date();
    const responseAt = responseTime.getTime();
    const liveObservations: Record<string, LiveObservation> = {};
    for (const [id, { game, live }] of scores) {
      if (!live) continue;
      if (isUsableLiveTime(live.observedAt, responseAt)) liveObservations[id] = live;
      else {
        scores.delete(id);
        if (recentInScope(game, date, zone, responseTime)) {
          unresolved.set(id, { gameId: id, gameDateTimeUTC: game.gameDateTimeUTC });
        }
      }
    }
    games = Array.from(scores.values(), value => value.game);
    if (unresolved.size > 0) {
      const missing = heldEtDays();
      for (let i = canonicalDatesET.length - 1; i >= 0; i--) if (missing.has(canonicalDatesET[i])) canonicalDatesET.splice(i, 1);
      canonicalDayAvailable = false;
    }
    const retryLive = unresolved.size > 0;
    const observations = Object.values(liveObservations);
    const seconds = observations.length ? Math.floor(Math.min(...observations.map(({ observedAt }) => observedAt + liveWindowMs - responseAt)) / 1000) : 0;
    const unknownEmptyDay = games.length === 0 && !canonicalDayAvailable && espn?.state !== "ready";
    const incompleteDeclaredDay = board.length > 0 && !boardCanConfirmDate &&
      scoreboardDate !== null && getEtDatesInScope().includes(scoreboardDate);
    const cacheControl = retryLive || hasDispute || incompleteDeclaredDay || unknownEmptyDay || espn?.state === "unavailable" ? "no-store"
      : observations.length > 0 ? (seconds > 0 ? `public, s-maxage=${seconds}` : "no-store")
      : isToday || espn?.games.some(game => game.status === "live")
      ? "public, s-maxage=30, stale-while-revalidate=120"
      : date < localToday
      ? "public, s-maxage=3600, stale-while-revalidate=86400"
      : "public, s-maxage=300, stale-while-revalidate=3600";

    return NextResponse.json(
      {
        data: games,
        ...(observations.length ? { liveObservations } : {}),
        ...(retryLive ? { retryLive } : {}),
        ...(savedFinals.length ? { archivedFinalGameIds: savedFinals.map(game => game.nbaGameId) } : {}),
        ...(archivedFinalIdentities.length ? { archivedFinalIdentities } : {}),
        ...(espn ? { espn } : {}),
        ...(espnSupplemental ? { espnSupplemental } : {}),
        ...(games.length === 0 && navigation ? {
          navigation: hasDispute && navigation.latestFinalDate === date ? { ...navigation, latestFinalDate: null } : navigation,
        } : {}),
        ...(games.length === 0 && tz ? {
          planned: getPlannedFixtureView({ mode: "day", date, timeZone: tz }, hasDispute ? [] : schedule,
            hasDispute ? null : coverage, canonicalDayAvailable, canonicalDatesET),
        } : {}),
      },
      { headers: { "Cache-Control": cacheControl } }
    );
  } catch {
    return NextResponse.json(
      { error: "Failed to fetch games" },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
