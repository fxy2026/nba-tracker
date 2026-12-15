import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readNbaPublicDay, readNbaPublicPage, type PublicSource } from './nba-public-transport';

const date = "2026-12-14";
const day = { kind: "day", date } as const;
const box = { kind: "box", date, nbaGameId: "0022699983", away: "NYK", home: "HOU" } as const;
const dayUrl = "https://www.nba.com/games?date=2026-12-14";
const boxUrl = "https://www.nba.com/game/nyk-vs-hou-0022699983/box-score";
const html = '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({
  props: { pageProps: { selectedDate: date, hasError: false, gameCardFeed: { modules: [{ cards: [] }] } } },
}) + '</script>';
const at = "2026-12-15T06:45:00.000Z";
function response(body: BodyInit | null = html, url = dayUrl, init: ResponseInit = {}) {
  const value = new Response(body, { headers: { 'Content-Type':'text/html; charset=utf-8' }, ...init });
  Object.defineProperty(value, 'url', { value:url });
  return value;
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(at)); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("official public final transport", () => {
  it.each([[day,dayUrl],[box,boxUrl]] as const)("only requests the fixed, uncredentialed source for %s", async (source,url) => {
    const read = vi.fn(async () => response(html, url));
    vi.stubGlobal("fetch", read);
    const receipt = await readNbaPublicPage(source);
    expect(read).toHaveBeenCalledExactlyOnceWith(url, {
      method:"GET", headers:{ Accept:"text/html" }, credentials:"omit", redirect:"error", cache:"no-store", signal:expect.any(AbortSignal),
    });
    expect(receipt).toEqual({ html, source: { url, observedAt:at, sha256:createHash('sha256').update(html).digest('hex') } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never exposes raw markup or an empty date as authoritative coverage", async () => {
    vi.stubGlobal("fetch", async () => response());
    const result = await readNbaPublicDay(date);
    expect(result).toMatchObject({ status:"no-verified-finals", complete:false, finals:[], source:{ url:dayUrl, observedAt:at } });
    expect(JSON.stringify(result)).not.toContain("__NEXT_DATA__");
  });

  it.each([
    { ...day, date:"2026-02-30" }, { ...day, date:"2026-12-14&x=1" },
    { ...day, date:"2026-12-16" }, { ...day, date:"2024-12-14" },
    { ...box, nbaGameId:"0022699983?" }, { ...box, nbaGameId:"0022599983" },
    { ...box, nbaGameId:"0042699983" }, { ...box, nbaGameId:"0022600000" },
    { ...box, away:"HOU" }, { ...box, away:"AAA" }, { ...box, home:"../NYK" },
  ])("rejects malformed or out-of-scope inputs before fetching: %j", async source => {
    const read = vi.fn(); vi.stubGlobal("fetch",read);
    expect(await readNbaPublicPage(source as PublicSource)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    () => response("blocked",dayUrl,{status:403}), () => response("",dayUrl,{status:503}),
    () => response(html,boxUrl), () => response(html,"https://example.invalid/"),
    () => response(html,dayUrl,{headers:{"Content-Type":"application/json"}}),
    () => response(html,dayUrl,{headers:{"Content-Type":"text/html","Content-Length":"2097153"}}),
    () => response(html,dayUrl,{headers:{"Content-Type":"text/html","Age":"86401"}}),
    () => response(new Uint8Array([0xff])), () => response(null),
    () => response(new Uint8Array(2097153)), () => response(""),
    () => { throw Error('no body should be logged'); },
  ])("does not retry or cache rejected responses %#", async make => {
    const read = vi.fn(async () => make()); vi.stubGlobal("fetch",read);
    expect(await readNbaPublicPage(day)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels an unfinished body without keeping a timer", async () => {
    const cancel=vi.fn();
    vi.stubGlobal("fetch",async()=>response(new ReadableStream({ cancel })));
    const pending=readNbaPublicPage(day);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("ignores a late noncooperative connection and cancels its body", async () => {
    const cancel=vi.fn();
    let release!: (r:Response)=>void;
    vi.stubGlobal("fetch",()=>new Promise<Response>(resolve=>{release=resolve;}));
    const pending=readNbaPublicPage(day);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBeNull();
    release(response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
