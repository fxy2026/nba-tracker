import "server-only";
import { offsetCalendarDate } from "./calendar-date";
import { currentSeason } from "./constants";
import type { NbaPublicBox, NbaPublicBoxExpected } from "./nba-public-box";
import type { NbaPublicFinal } from "./nba-public-finals";
import { readNbaPublicBox, readNbaPublicDay } from "./nba-public-transport";
import type { OfficialFinalsResponse, OfficialFinalsSource } from "./official-finals-view";
import { createZonedCalendarDate } from "./zoned-calendar-date";

const easternDate = createZonedCalendarDate("America/New_York");
const DAY_TTL = 45_000;
const BOX_TTL = 60_000;
const READ_COOLDOWN = 15_000;
const MAX_CONCURRENT_READS = 3;
const MAX_STARTS_PER_COOLDOWN = 6;

type Query = Readonly<{ date: string; gameId: string | null }>;
type SourceReceipt = { url: string; observedAt: string };
type Evidence = { source: OfficialFinalsSource };
type Day = Evidence & { finals: NbaPublicFinal[] };
type Box = Evidence & { game: NbaPublicBox["game"] };
type Failure = { status: "unconfirmed" | "unavailable" | "busy" };
type Read<T> = { status: "ready"; value: T } | Failure;
type Tick = { wall: number; steady: number; epoch: number };
type Kept<T> = { value: T; wallDeadline: number; steadyDeadline: number };
type SourceCache<T> = {
  ttl: number;
  limit: number;
  successes: Map<string, Kept<T>>;
  pending: Map<string, { epoch: number; task: Promise<Read<T>> }>;
  nextAttempt: Map<string, number>;
};

function sourceCache<T>(ttl: number, limit: number): SourceCache<T> {
  return { ttl, limit, successes: new Map(), pending: new Map(), nextAttempt: new Map() };
}

const days = sourceCache<Day>(DAY_TTL, 15);
const boxes = sourceCache<Box>(BOX_TTL, 32);
let epoch = 0;
let lastWall = 0;
let active = 0;
const attempts: number[] = [];

function tick(): Tick {
  const wall = Date.now();
  if (wall < lastWall) {
    epoch++;
    days.successes.clear();
    boxes.successes.clear();
    // In-flight reads and request admission do not reset on a wall-clock jump.
    // Their results cannot cross the new epoch.
  }
  lastWall = wall;
  return { wall, steady: performance.now(), epoch };
}

const daySeason = (date: string) => currentSeason(new Date(date + "T12:00:00Z"));
function recentDate(date: string, now: number): boolean {
  try {
    if (offsetCalendarDate(date, 0) !== date) return false;
    const today = easternDate(new Date(now).toISOString());
    return date >= offsetCalendarDate(today, -14) && date <= today;
  } catch { return false; }
}

function gameForSeason(id: string, season: string): boolean {
  return /^002\d{7}$/.test(id) && id.slice(3, 5) === season.slice(2, 4) && Number(id.slice(5)) > 0;
}

/** Reject ambiguity and free-form lookup inputs before touching any source. */
export function parseOfficialFinalsQuery(params: URLSearchParams, now = Date.now()): Query | null {
  const dates = params.getAll("date"), ids = params.getAll("gameId");
  if (dates.length !== 1 || ids.length > 1 || params.size !== dates.length + ids.length) return null;
  const [date] = dates, gameId = ids[0] ?? null;
  if (!recentDate(date, now) || (gameId !== null && !gameForSeason(gameId, daySeason(date)))) return null;
  return { date, gameId };
}

function peek<T>(cache: SourceCache<T>, key: string, now: Tick): T | undefined {
  const kept = cache.successes.get(key);
  if (!kept) return undefined;
  if (now.wall >= kept.wallDeadline || now.steady >= kept.steadyDeadline) {
    cache.successes.delete(key);
    return undefined;
  }
  return kept.value;
}

function sourceReceipt(receipt: SourceReceipt, expected: string): OfficialFinalsSource | null {
  const observed = Date.parse(receipt.observedAt);
  if (receipt.url !== expected || !Number.isFinite(observed) || new Date(observed).toISOString() !== receipt.observedAt) return null;
  return { publisher: "NBA", url: receipt.url, observedAt: receipt.observedAt };
}

/** Readers share in-flight work and successes, not error results. The admission
 * state remembers when attempts began, independently of how they ended. */
async function load<T extends Evidence>(
  cache: SourceCache<T>, key: string, read: () => Promise<Read<T>>,
): Promise<Read<T>> {
  const start = tick();
  const cached = peek(cache, key, start);
  if (cached) return { status: "ready", value: cached };
  const pending = cache.pending.get(key);
  if (pending) return pending.epoch === start.epoch ? pending.task : { status: "busy" };
  for (const [id, expires] of cache.nextAttempt) if (expires <= start.steady) cache.nextAttempt.delete(id);
  while (attempts.length && start.steady - attempts[0] >= READ_COOLDOWN) attempts.shift();
  if (cache.nextAttempt.has(key) || active >= MAX_CONCURRENT_READS || attempts.length >= MAX_STARTS_PER_COOLDOWN) {
    return { status: "busy" };
  }

  cache.nextAttempt.set(key, start.steady + READ_COOLDOWN);
  attempts.push(start.steady);
  active++;
  // Start on a microtask so even a synchronous throw in a reader cannot
  // outlive or remove its not-yet-registered in-flight entry.
  const task = Promise.resolve().then(async (): Promise<Read<T>> => {
    try {
      if (start.epoch !== tick().epoch) return { status: "unavailable" };
      const readout = await read();
      const end = tick();
      if (start.epoch !== end.epoch) return { status: "unavailable" };
      if (readout.status !== "ready") return readout;
      const observed = Date.parse(readout.value.source.observedAt);
      if (!Number.isFinite(observed) || observed < start.wall || observed > end.wall) return { status: "unavailable" };
      cache.successes.set(key, { value: readout.value, wallDeadline: observed + cache.ttl, steadyDeadline: end.steady + cache.ttl });
      while (cache.successes.size > cache.limit) {
        const oldest = cache.successes.keys().next().value;
        if (oldest === undefined) break;
        cache.successes.delete(oldest);
      }
      return readout;
    } catch {
      tick();
      return { status: "unavailable" };
    } finally {
      active--;
      cache.pending.delete(key);
    }
  });
  cache.pending.set(key, { epoch: start.epoch, task });
  return task;
}

function identity(game: NbaPublicBoxExpected): string {
  const side = (team: NbaPublicBoxExpected["home"]) => [team.teamId, team.tricode, team.score, team.periodPoints];
  return JSON.stringify([game.nbaGameId, game.season, game.phase, game.gameDate, Date.parse(game.gameDateTimeUTC), side(game.home), side(game.away)]);
}

async function loadDay(date: string): Promise<Read<Day>> {
  return load<Day>(days, date, async () => {
    const result = await readNbaPublicDay(date);
    if (!result || result.selectedDate !== date || result.complete !== false) return { status: "unavailable" };
    if (result.status !== "ready" || !result.finals.length) return { status: "unconfirmed" };
    const source = sourceReceipt(result.source, `https://www.nba.com/games?date=${date}`);
    if (!source) return { status: "unavailable" };
    return { status: "ready", value: { finals: result.finals, source } };
  });
}

function uniqueGame(day: Day, date: string, id: string): NbaPublicFinal | undefined {
  const matches = day.finals.filter(game => game.nbaGameId === id);
  const game = matches[0];
  return matches.length === 1 && game.gameDate === date && game.phase === "regular" &&
    game.season === daySeason(date) && Number.isFinite(Date.parse(game.gameDateTimeUTC)) ? game : undefined;
}

async function loadBox(game: NbaPublicFinal, key: string): Promise<Read<Box>> {
  return load<Box>(boxes, key, async () => {
    const box = await readNbaPublicBox(game);
    if (!box || box.source.publisher !== "NBA" || identity(box.game) !== key) return { status: "unavailable" };
    const url = `https://www.nba.com/game/${game.away.tricode.toLowerCase()}-vs-${game.home.tricode.toLowerCase()}-${game.nbaGameId}/box-score`;
    const source = sourceReceipt(box.source, url);
    return source ? { status: "ready", value: { game: box.game, source } } : { status: "unavailable" };
  });
}

/** One day, optionally one independently corroborated box. Never a bulk read. */
export async function readOfficialFinals({ date, gameId }: Query): Promise<OfficialFinalsResponse> {
  const start = tick();
  const invalid = { status: "invalid-request", complete: false } as const;
  if (!recentDate(date, start.wall) || (gameId !== null && !gameForSeason(gameId, daySeason(date)))) return invalid;
  const base = { date, complete: false } as const;
  const result = await loadDay(date);
  const afterDay = tick();
  if (!recentDate(date, afterDay.wall)) return invalid;
  if (start.epoch !== afterDay.epoch) return { ...base, status: "unavailable" };
  if (result.status !== "ready") return { ...base, status: result.status };

  const day = peek(days, date, afterDay);
  if (!day) return { ...base, status: "unavailable" };
  if (gameId === null) return { ...base, status: "ready", kind: "day", finals: day.finals, source: day.source };
  const game = uniqueGame(day, date, gameId);
  if (!game) return { ...base, status: "unconfirmed" };

  const key = identity(game);
  const box = await loadBox(game, key);
  const end = tick();
  if (!recentDate(date, end.wall)) return invalid;
  if (start.epoch !== end.epoch) return { ...base, status: "unavailable" };
  // A concurrent verified reread can change the final that authorized the
  // table request. Never attach that old table to a new or unverified game.
  const current = peek(days, date, end);
  const latest = current ? uniqueGame(current, date, gameId) : game;
  if (!latest) return { ...base, status: "unconfirmed" };
  const table = current && box.status === "ready" && identity(latest) === key ? peek(boxes, key, end) : undefined;
  return {
    ...base, status: "ready", kind: "game", game: latest, source: (current ?? day).source,
    box: table ? { status: "ready", ...table } : { status: "unavailable" },
  };
}
