import { parseNbaPublicBox, type NbaPublicBoxExpected } from "./nba-public-box";
import { createHash } from "node:crypto";
import { offsetCalendarDate } from "./calendar-date";
import { currentSeason } from "./constants";
import { parseNbaPublicFinals } from "./nba-public-finals";
import { MAX_HTML_BYTES } from "./nba-public-page";
import { TEAM_META } from "./teams";
import { createZonedCalendarDate } from "./zoned-calendar-date";

const easternDate = createZonedCalendarDate("America/New_York");
const DEADLINE_MS = 8000;

export type PublicSource =
  | { kind: "day"; date: string }
  | { kind: "box"; date: string; nbaGameId: string; away: string; home: string };

function sourceUrl(source: PublicSource, now: number): string | null {
  const { date } = source;
  const today = easternDate(new Date(now).toISOString());
  if (typeof date !== "string" || date < offsetCalendarDate(today, -14) || date > today) return null;
  try { offsetCalendarDate(date, 0); } catch { return null; }
  if (source.kind === "day") return `https://www.nba.com/games?date=${date}`;
  const { nbaGameId, home, away } = source;
  const season = currentSeason(new Date(`${date}T12:00:00Z`));
  if (source.kind !== "box" || typeof nbaGameId !== "string" || !/^002\d{7}$/.test(nbaGameId) ||
      nbaGameId.slice(3, 5) !== season.slice(2, 4) || !Number(nbaGameId.slice(5)) ||
      typeof home !== "string" || typeof away !== "string" || home === away ||
      !Object.hasOwn(TEAM_META, home) || !Object.hasOwn(TEAM_META, away)) return null;
  return `https://www.nba.com/game/${away.toLowerCase()}-vs-${home.toLowerCase()}-${nbaGameId}/box-score`;
}

/** Server-side only. No caller-supplied URL, credentials, redirects, retries,
 * or raw HTML in an application cache. Deadlines cover the entire body. */
export async function readNbaPublicPage(input: PublicSource) {
  const start = Date.now();
  const url = sourceUrl(input, start);
  if (!url) return null;
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const cancel = () => { void reader?.cancel().catch(() => {}); };
  const deadline = new Promise<null>(resolve => {
    controller.signal.addEventListener("abort", () => { cancel(); resolve(null); }, { once: true });
  });
  const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
  const expired = () => controller.signal.aborted || Date.now() < start || Date.now() - start >= DEADLINE_MS;

  async function read(url: string) {
    const response = await fetch(url, {
      method: "GET", headers: { Accept: "text/html" }, credentials: "omit",
      redirect: "error", cache: "no-store", signal: controller.signal,
    });
    const length = response.headers.get("content-length"), age = response.headers.get("age");
    if (expired() || response.status !== 200 || response.redirected || response.url !== url ||
      response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/html" ||
      (age !== null && (!/^\d+$/.test(age) || Number(age) > 86400)) ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_HTML_BYTES))) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.body) return null;
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (expired()) return null;
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_HTML_BYTES) return null;
      if (value.byteLength) chunks.push(value);
    }
    if (!bytes) return null;
    const raw = Buffer.concat(chunks, bytes);
    const html = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const sha256 = createHash("sha256").update(raw).digest("hex");
    return expired() ? null : { html, source: { url, observedAt: new Date().toISOString(), sha256 } };
  }

  try {
    return await Promise.race([read(url), deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    cancel();
    reader?.releaseLock();
  }
}

export async function readNbaPublicDay(date: string) {
  const page = await readNbaPublicPage({ kind: "day", date });
  if (!page) return null;
  const result = parseNbaPublicFinals(page.html, {
    date, sourceUrl: page.source.url, observedAt: page.source.observedAt,
  });
  if (result.status === "invalid") return null;
  const { status, finals, complete, season, selectedDate, rejectedRows, duplicateRows } = result;
  return { status, finals, complete, season, selectedDate, rejectedRows, duplicateRows, source: page.source };
}

/** Identity and the official date must come from a verified schedule, never a query-string pairing. */
export async function readNbaPublicBox(expected: NbaPublicBoxExpected) {
  const page = await readNbaPublicPage({
    kind: "box", date: expected.gameDate, nbaGameId: expected.nbaGameId,
    away: expected.away.tricode, home: expected.home.tricode,
  });
  if (!page) return null;
  const box = parseNbaPublicBox(page.html, { expected, sourceUrl: page.source.url, observedAt: page.source.observedAt });
  return box?.source.htmlSha256 === page.source.sha256 ? box : null;
}
