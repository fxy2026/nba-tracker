import { hasUniqueKeys, MAX_HTML_BYTES, nextDataScript } from "./nba-public-page";
import { offsetCalendarDate } from "./calendar-date";
import { currentSeason } from "./constants";
import { TEAM_META } from "./teams";

const NBA_GAMES = "https://www.nba.com/games";
const MAX_CARD_COUNT = 100;
const REGULAR_GAME_ID = /^002\d{7}$/;
const UTCTIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const ET_CLOCK = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
});

interface NbaPublicFinalSide {
  teamId: number;
  tricode: string;
  score: number;
  periodPoints: number[];
}
export interface NbaPublicFinal {
  nbaGameId: string;
  season: string;
  phase: "regular";
  /** NBA's Eastern schedule date, not the browser's local date. */
  gameDate: string;
  gameDateTimeUTC: string;
  home: NbaPublicFinalSide;
  away: NbaPublicFinalSide;
}
export interface NbaPublicFinalsContext {
  sourceUrl: string;
  date: string;
  observedAt: string;
}
export type NbaPublicFinalsResult =
  | { status: "invalid"; reason: "context" | "page-size" | "page-script" | "page-data"; complete: false }
  | { status: "ready" | "no-verified-finals"; complete: false; sourceUrl: string; selectedDate: string;
      observedAt: string; season: string; finals: NbaPublicFinal[]; rejectedRows: number; duplicateRows: number };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isoUtc(value: unknown): string | null {
  if (typeof value !== "string" || !UTCTIME.test(value) || !Number.isFinite(Date.parse(value))) return null;
  const normalized = new Date(value).toISOString();
  return normalized.replace(".000Z", "Z") === value.replace(".000Z", "Z") ? normalized : null;
}

function easternWallTime(iso: string): string {
  const fields = Object.fromEntries(ET_CLOCK.formatToParts(new Date(iso)).map(p => [p.type, p.value]));
  // NBA embeds an Eastern wall clock with a Z suffix. It is not a second UTC instant.
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:${fields.second}.${fields.fractionalSecond}Z`;
}

function cardsFromPage(payload: string, date: string): unknown[] | null {
  try {
    const page = object(object(object(JSON.parse(payload))?.props)?.pageProps);
    if (!page || !hasUniqueKeys(payload) || page.hasError !== false || page.selectedDate !== date) return null;
    const modules = object(page.gameCardFeed)?.modules;
    if (!Array.isArray(modules) || modules.length > MAX_CARD_COUNT) return null;
    const result: unknown[] = [];
    for (const item of modules) {
      const cards = object(item)?.cards;
      if (!Array.isArray(cards) || cards.length + result.length > MAX_CARD_COUNT) return null;
      for (const card of cards) result.push(object(card)?.cardData);
    }
    return result;
  } catch { return null; }
}

function side(raw: unknown, finalPeriod: number): NbaPublicFinalSide | null {
  const team = object(raw);
  if (!team || typeof team.teamTricode !== "string" || !Object.hasOwn(TEAM_META, team.teamTricode)) return null;
  const id = TEAM_META[team.teamTricode].teamId;
  if (team.teamId !== id || typeof team.score !== "number" || !Number.isSafeInteger(team.score) ||
    team.score < 0 || team.score > 400 || !Array.isArray(team.periods) || team.periods.length !== finalPeriod) return null;
  const points: number[] = [];
  for (const [index, rawPeriod] of team.periods.entries()) {
    const period = object(rawPeriod);
    if (!period || period.period !== index + 1 || typeof period.score !== "number" ||
      !Number.isSafeInteger(period.score) || period.score < 0 || period.score > 400) return null;
    points.push(period.score);
  }
  if (points.reduce((sum, score) => sum + score, 0) !== team.score) return null;
  return { teamId:id, tricode:team.teamTricode, score:team.score, periodPoints:points };
}

function cardId(row: Record<string, unknown> | null): string | null {
  const id = row?.gameId;
  return typeof id === "string" && REGULAR_GAME_ID.test(id) && Number(id.slice(5)) > 0 ? id : null;
}

function finalFromRow(row: Record<string, unknown>, id: string, season: string, date: string, observedAt: string): NbaPublicFinal | null {
  if (row.leagueId !== "00" || row.gameStatus !== 3 || row.seasonType !== "Regular Season" ||
    row.seasonYear !== season || id.slice(3, 5) !== season.slice(2, 4)) return null;
  const period = row.period;
  if (typeof period !== "number" || !Number.isSafeInteger(period) || period < 4 || period > 20) return null;
  const overtime = period - 4;
  const otLabel = overtime === 1 ? "Final/OT" : `Final/${overtime}OT`;
  if (row.gameStatusText !== "Final" && (!overtime || row.gameStatusText !== otLabel)) return null;
  const tipoff = isoUtc(row.gameTimeUtc);
  if (tipoff === null || Date.parse(observedAt) - Date.parse(tipoff) < (48 + overtime * 5) * 60_000) return null;
  const eastern = easternWallTime(tipoff);
  if (eastern.slice(0, 10) !== date || isoUtc(row.gameTimeEastern) !== eastern) return null;

  const home = side(row.homeTeam, period), away = side(row.awayTeam, period);
  if (!home || !away || home.teamId === away.teamId || home.score === away.score) return null;
  let homeTotal = 0, awayTotal = 0;
  for (let i = 0; i < period-1; i++) {
    homeTotal += home.periodPoints[i];
    awayTotal += away.periodPoints[i];
    if (i >= 3 && homeTotal !== awayTotal) return null;
  }
  return { nbaGameId:id, season, phase:"regular", gameDate:date, gameDateTimeUTC:tipoff.replace(".000Z","Z"), home, away };
}

type Group = { count: number; final: NbaPublicFinal | null; conflict: boolean };

/** Validates the agreed public-page schema, not the network provenance of bytes.
 * Even a fully parsed set of finals does not establish an entire day's coverage. */
export function parseNbaPublicFinals(html: string, context: NbaPublicFinalsContext): NbaPublicFinalsResult {
  if (!context || context.sourceUrl !== `${NBA_GAMES}?date=${context.date}`)
    return { status:"invalid",reason:"context",complete:false };
  try { offsetCalendarDate(context.date, 0); }
  catch { return { status:"invalid",reason:"context",complete:false }; }
  const observedAt = isoUtc(context.observedAt);
  if (!observedAt) return { status:"invalid",reason:"context",complete:false };
  if (typeof html !== "string" || html.length > MAX_HTML_BYTES || Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES)
    return { status:"invalid",reason:"page-size",complete:false };
  const payload = nextDataScript(html);
  if (payload === null) return { status:"invalid",reason:"page-script",complete:false };
  const cards = cardsFromPage(payload, context.date);
  if (cards === null) return { status:"invalid",reason:"page-data",complete:false };

  const season = currentSeason(new Date(`${context.date}T12:00:00Z`));
  const byId = new Map<string, Group>();
  for (const card of cards) {
    const row = object(card), id = cardId(row);
    if (!row || !id) continue;
    const final = finalFromRow(row, id, season, context.date, observedAt);
    const existing = byId.get(id);
    if (!existing) byId.set(id, {count:1, final, conflict:!final});
    else {
      existing.count++;
      if (!final || !existing.final || JSON.stringify(existing.final) !== JSON.stringify(final)) existing.conflict = true;
    }
  }

  // Different NBA IDs cannot claim the same team at the same instant.
  const simultaneous: Map<string, Group[]> = new Map();
  for (const group of byId.values()) {
    if (!group.final) continue;
    const game = group.final;
    for (const team of [game.home, game.away]) {
      const key = `${game.gameDateTimeUTC}:${team.teamId}`;
      const owners = simultaneous.get(key) ?? [];
      owners.push(group);
      simultaneous.set(key, owners);
    }
  }
  for (const owners of simultaneous.values()) if (owners.length > 1) for (const group of owners) group.conflict = true;

  const finals: NbaPublicFinal[] = [];
  let duplicateRows = 0;
  for (const group of byId.values()) {
    if (!group.conflict && group.final) {
      finals.push(group.final);
      duplicateRows += group.count-1;
    }
  }
  finals.sort((a,b) => a.gameDateTimeUTC.localeCompare(b.gameDateTimeUTC) || a.nbaGameId.localeCompare(b.nbaGameId));
  return {
    status:finals.length ? "ready" : "no-verified-finals", complete:false,
    sourceUrl:context.sourceUrl, selectedDate:context.date, observedAt, season, finals,
    rejectedRows:cards.length-finals.length-duplicateRows, duplicateRows,
  };
}
