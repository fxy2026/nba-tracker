import { coverageFromOfficialSchedule, normalizeScheduleCoverage, validOfficialScheduleEnvelope, type CanonicalScheduleCoverage } from './schedule-coverage';
import observedFinalRecords from '@/data/observed-final-games.json';
import { observedFinalsToSchedule, mergeObservedFinalSchedule } from './observed-final-schedule';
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

const scoreboardSourceDates = new WeakMap<NbaGame[], string>();
export function getScoreboardSourceDate(games: NbaGame[]): string | null {
  return scoreboardSourceDates.get(games) ?? null;
}
// Get today's scoreboard (live data, refreshes frequently)
export async function getTodayScoreboard(): Promise<NbaGame[]> {
  const res = await fetch(
    `${CDN_BASE}/liveData/scoreboard/todaysScoreboard_00.json`,
    { headers: HEADERS, next: { revalidate: 30 }, signal: AbortSignal.timeout(8000) }
  );
  if (!res.ok) return [];
  const data = await res.json();
  const games: NbaGame[] = data.scoreboard?.games || [];
  // Filter out "if necessary" playoff games that are no longer needed.
  // These show up with ifNecessary=true, gameStatus=1, and gameStatusText="TBD"
  // even after the series is decided — they are ghost games and should not display.
  const filtered = games.filter((g) => !(g.ifNecessary === true && g.gameStatus === 1 && /tbd/i.test(g.gameStatusText || "")));
  // Only a schema-valid scoreboard with its own date can establish an empty
  // day. An HTTP failure, malformed body, or cache-load clock cannot do that.
  const sourceDate = data.scoreboard?.gameDate;
  if (Array.isArray(data.scoreboard?.games) && typeof sourceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(sourceDate)) scoreboardSourceDates.set(filtered, sourceDate);
  return filtered;
}

// Keep when the NBA bytes were observed separate from when a worker loaded
// them. A projected response can be served repeatedly by Next/CDN caches.
const SCHEDULE_TTL = 2 * 60 * 60 * 1000;
export const SCHEDULE_OBSERVED_AT_HEADER = "X-NBA-Schedule-Observed-At";
interface ScheduleFeed {
  seasonYear: string;
  dates: ScheduleDate[];
  coverage: CanonicalScheduleCoverage | null;
  observedAt: number | null;
}
let scheduleCache: (ScheduleFeed & { loadedAt: number; revision: number }) | null = null;
let scheduleRequestRevision = 0;
let scheduleInflight: Promise<ScheduleDate[]> | null = null;
let nextProjectionAttempt = 0;
const scheduleCoverage = new WeakMap<ScheduleDate[], Pick<ScheduleFeed, "coverage" | "observedAt">>();
const liveScheduleObservations = new WeakMap<ScheduleGame, number>();
type WithheldLiveGame = Readonly<Pick<ScheduleGame, "gameId" | "gameDateTimeUTC">>;
const noWithheldLiveGames: readonly WithheldLiveGame[] = Object.freeze([]);
const withheldLiveGames = new WeakMap<ScheduleDate[], readonly WithheldLiveGame[]>();
const scheduleViews = new WeakMap<ScheduleDate[], { dates: ScheduleDate[]; builtAt: number; expiresAt: number }>();

// Read-only identity/time only, for consumers deciding whether to use a
// secondary source alongside other known games. Never returns old scores.
export function getWithheldScheduleLiveGames(dates: ScheduleDate[]): readonly WithheldLiveGame[] {
  return withheldLiveGames.get(dates) ?? noWithheldLiveGames;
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
  const { seasonYear, dates, coverage, observedAt } = scheduleCache!;
  return { seasonYear, dates, coverage, observedAt };
}
function commitSchedule(data: ScheduleDate[], seasonYear: string, coverage: CanonicalScheduleCoverage | null,
  observedAt: number | null, revision: number, fromRaw = false): ScheduleFeed {
  const prior = scheduleCache;
  // Neither an older request, an older season, nor the same old observation
  // arriving from another worker can renew or displace newer evidence. Two
  // actual downloads in the same millisecond can still advance by revision.
  if (!prior || (coverage && observedAt !== null && revision >= prior.revision &&
      (prior.observedAt === null || observedAt > prior.observedAt || (fromRaw && observedAt === prior.observedAt)) &&
      (!prior.coverage || coverage.season >= prior.coverage.season))) {
    scheduleCache = { dates: data, seasonYear, coverage, observedAt, loadedAt: Date.now(), revision };
    scheduleCoverage.set(data, { coverage, observedAt });
    scheduleViews.delete(data);
    // The merging contract only carries finals from the baked archive for
    // this season. A different season (or a synthetic ID) cannot borrow the
    // source observation time of the newly covered league schedule.
    if (coverage && observedAt !== null) {
      for (const { games } of data) for (const game of games) {
        if (game.gameStatus === 2 && /^00[1-6]\d{7}$/.test(game.gameId) &&
            game.gameId.slice(3, 5) === coverage.season.slice(2, 4)) liveScheduleObservations.set(game, observedAt);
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

function observedScheduleView(dates: ScheduleDate[]): ScheduleDate[] {
  const now = Date.now();
  const cached = scheduleViews.get(dates);
  if (cached && now >= cached.builtAt && now < cached.expiresAt) return cached.dates;

  let expiresAt = Infinity;
  const withheld: WithheldLiveGame[] = [];
  const readable = dates.flatMap(day => {
    const games = day.games.filter(game => {
      if (game.gameStatus !== 2) return true;
      const observedAt = liveScheduleObservations.get(game);
      if (observedAt !== undefined && scheduleFreshSeconds(observedAt)) {
        expiresAt = Math.min(expiresAt, observedAt + SCHEDULE_TTL);
        return true;
      }
      // After a wall-clock rollback, a future observation becomes readable
      // at its original timestamp. Do not memoize that temporary hiding.
      if (observedAt !== undefined && observedAt > now) expiresAt = Math.min(expiresAt, observedAt);
      withheld.push(Object.freeze({ gameId: game.gameId, gameDateTimeUTC: game.gameDateTimeUTC }));
      return false;
    });
    if (games.length === day.games.length) return [day]; // includes real empty-day evidence
    return games.length ? [{ ...day, games }] : []; // suppression did not observe an empty day
  });

  // If the stale live record formerly occupied an independently verified
  // final's ID, removing it must not remove that final along with it.
  const view = withheld.length ? mergeObservedFinalSchedule(readable, OBSERVED_FINAL_DATES) : dates;
  if (withheld.length) {
    const source = scheduleCoverage.get(dates);
    const coveredYear = source?.coverage?.season.slice(2, 4);
    if (source && coveredYear && scheduleFreshSeconds(source.observedAt) &&
        withheld.every(game => game.gameId.slice(3, 5) !== coveredYear)) {
      scheduleCoverage.set(view, source);
    }
    const present = new Set(view.flatMap(day => day.games.map(game => game.gameId)));
    withheldLiveGames.set(view, Object.freeze(withheld.filter(game => !present.has(game.gameId))));
  }
  scheduleViews.set(dates, { dates: view, builtAt: now, expiresAt });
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
function retainReadableSchedule(season: string, gameDates: unknown, revision: number, fromRaw: boolean): ScheduleFeed {
  const prior = archiveFallbackFeed();
  if (prior.observedAt !== null || revision < scheduleCache!.revision ||
      !validOfficialScheduleEnvelope({ leagueSchedule: { seasonYear: season, gameDates } })) return prior;
  const days = gameDates as RawScheduleDate[];
  const seen = new Set(prior.dates.flatMap(day => day.games.map(game => game.gameId)));
  const counts = new Map<string, number>();
  for (const { games } of days) for (const { gameId } of games) counts.set(gameId, (counts.get(gameId) ?? 0) + 1);
  const extra: ScheduleDate[] = [];
  const observedAt = Date.now();
  for (const day of days) {
    const [month, date, year] = day.gameDate.slice(0, 10).split("/");
    const games: ScheduleGame[] = [];
    for (const game of day.games) {
      if (seen.has(game.gameId) || counts.get(game.gameId) !== 1 || (!fromRaw && game.gameStatus === 2)) continue;
      // +00:00 and Z identify the same instant. Validate on a copy without
      // converting the saved value into new season-coverage evidence.
      const utc = typeof game.gameDateTimeUTC === "string" ? game.gameDateTimeUTC.replace(/\+00:00$/, "Z") : "";
      const instant = Date.parse(utc);
      if (!Number.isFinite(instant) || new Date(instant).toISOString().replace(".000Z", "Z") !== utc.replace(".000Z", "Z")) continue;
      if (game.gameCode !== `${year}${month}${date}/${game.awayTeam.teamTricode}${game.homeTeam.teamTricode}`) continue;
      const single = { ...day, games: [{ ...game, gameDateTimeUTC: utc }] };
      if (!coverageFromOfficialSchedule({ leagueSchedule: { seasonYear: season, gameDates: [single] } })) continue;
      const row = projectScheduleGame({ ...game, gameLeaders: undefined, pointsLeaders: undefined });
      if (fromRaw && row.gameStatus === 2) liveScheduleObservations.set(row, observedAt);
      games.push(row);
    }
    if (games.length) extra.push({ gameDate: day.gameDate, games });
  }
  if (!extra.length) return prior;
  const dates = mergeObservedFinalSchedule(prior.dates, extra);
  scheduleCache = { ...scheduleCache!, dates, revision, seasonYear: [prior.seasonYear, season.slice(0, 4)].sort()[1] };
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
let rawFeedInflight: Promise<ScheduleFeed> | null = null;
let nextRawAttempt = 0;
function refreshRawSchedule(): Promise<ScheduleFeed> {
  if (rawFeedInflight) return rawFeedInflight;
  const now = Date.now();
  if (now < nextRawAttempt) return Promise.resolve(archiveFallbackFeed());
  nextRawAttempt = now + SCHEDULE_TTL;
  rawFeedInflight = getRawScheduleDates()
    .catch((err) => {
      console.error("schedule fetch error:", err);
      return archiveFallbackFeed();
    })
    .finally(() => { rawFeedInflight = null; });
  return rawFeedInflight;
}

export async function getCachedScheduleFeed(): Promise<ScheduleFeed> {
  if (scheduleCache && scheduleFreshSeconds(scheduleCache.observedAt)) return readScheduleCache();
  return refreshRawSchedule();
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

// Direct download of the 11MB scheduleLeagueV2 feed, projected down to the
// declared ScheduleGame fields immediately after parse. cache: "no-store" is
// intentional — an 11MB body exceeds the data-cache entry limit, so the old
// revalidate hint never cached anything and only misled readers. Used ONLY
// by /api/schedule-slim and as the fallback when that route fails.
export async function getRawScheduleDates(): Promise<ScheduleFeed> {
  const revision = ++scheduleRequestRevision;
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
    const data = await res.json();
    controller.signal.throwIfAborted();
    const coverage = coverageFromOfficialSchedule(data);
    // A partial fill (e.g. equivalent UTC offsets) can supply known games,
    // but only canonical season coverage proves empty days or freshness.
    if (!coverage) {
      return retainReadableSchedule(data?.leagueSchedule?.seasonYear, data?.leagueSchedule?.gameDates, revision, true);
    }
    const rawDates: RawScheduleDate[] = data.leagueSchedule.gameDates;
    const dates = mergeWithArchive(projectScheduleDates(rawDates), coverage.season);
    return commitSchedule(dates, coverage.season.slice(0, 4), coverage, Date.now(), revision, true);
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
  return filtered;
}

// Prefer the shared slim projection. Cached HTTP replies carry the original
// NBA observation; stale data can backstop a cold worker but cannot renew it.
type SlimScheduleRead = { dates: ScheduleDate[] } | { unclocked: ScheduleDate[]; season: string; revision: number };
async function fetchSlimRouteOnce(): Promise<SlimScheduleRead | null> {
  const revision = ++scheduleRequestRevision;
  try {
    const { schema, revision: projectionRevision } = scheduleProjection;
    const signal = AbortSignal.timeout(8000);
    const res = await fetch(`${internalBaseUrl()}/api/schedule-slim?schema=${schema}&revision=${projectionRevision}`, { next: { revalidate: 7200 }, signal });
    if (!res.ok && res.status !== 503) return null;
    const stamp = res.headers?.get(SCHEDULE_OBSERVED_AT_HEADER) ?? null;
    const body = (await res.json()) as { schema?: number; revision?: string; seasonYear?: string; dates?: ScheduleDate[]; coverage?: unknown };
    if (signal.aborted || body.schema !== schema || body.revision !== projectionRevision || !Array.isArray(body.dates)) return null;
    const coverage = normalizeScheduleCoverage(body.coverage);
    if (!body.seasonYear || !/^20\d{2}$/.test(body.seasonYear) ||
        (body.coverage != null && coverage?.season.slice(0, 4) !== body.seasonYear)) return null;
    if (stamp === null) {
      const season = coverage?.season ?? `${body.seasonYear}-${String((Number(body.seasonYear) + 1) % 100).padStart(2, "0")}`;
      return { unclocked: body.dates, season, revision };
    }
    const observedAt = /^\d+$/.test(stamp) ? Number(stamp) : NaN;
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > Date.now() || !coverage ||
        !coverageFromOfficialSchedule({ leagueSchedule: { seasonYear: coverage.season, gameDates: body.dates } })) return null;
    const fresh = scheduleFreshSeconds(observedAt) > 0;
    // A non-success response cannot advance freshness, even if mislabelled.
    if (!res.ok && fresh) return null;
    const accepted = commitSchedule(mergeObservedFinalSchedule(body.dates, OBSERVED_FINAL_DATES), body.seasonYear, coverage, observedAt, revision);
    return fresh && scheduleFreshSeconds(accepted.observedAt) ? { dates: accepted.dates } : null;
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
    const raw = await refreshRawSchedule();
    if (scheduleFreshSeconds(raw.observedAt)) nextProjectionAttempt = 0;
    return projected && "unclocked" in projected && raw.observedAt === null
      ? retainReadableSchedule(projected.season, projected.unclocked, projected.revision, false).dates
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

  for (const gd of schedule) {
    if (gd.gameDate.startsWith(scheduleDate)) {
      // Filter out unplayed "if necessary" playoff games (ghost games from
      // series that ended early — they remain on the schedule as TBD placeholders).
      return gd.games.filter((g) => !(g.ifNecessary === true && g.gameStatus === 1 && /tbd/i.test(g.gameStatusText || "")));
    }
  }
  return [];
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
