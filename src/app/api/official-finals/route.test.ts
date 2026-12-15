import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const date = "2026-12-14";
const start = Date.parse("2026-12-15T06:00:00.000Z");
const gameId = "0022600420";
const officialDay = `https://www.nba.com/games?date=${date}`;
const officialBox = `https://www.nba.com/game/mem-vs-det-${gameId}/box-score`;
const schema = (value: unknown) =>
  '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: value } }) + "</script>";

function side(home: boolean) {
  const periods = home ? [24, 25, 29, 22] : [22, 24, 27, 22];
  return {
    teamId: home ? 1610612765 : 1610612763, teamTricode: home ? "DET" : "MEM",
    score: home ? 100 : 95,
    periods: periods.map((score, i) => ({ period: i + 1, periodType: "REGULAR", score })),
    players: Array.from({ length: 5 }, (_, i) => ({
      personId: (home ? 990000 : 980000) + i, firstName: "Synthetic", familyName: "Player " + i,
      profileImage: "NOT_FOR_WIRE", notPlayingReason: "NOT_FOR_WIRE",
      statistics: { minutes: "48:00", points: home ? 20 : 19, reboundsTotal: 8, assists: 2,
        steals: 2, blocks: 1, turnovers: 2, foulsPersonal: 3, plusMinusPoints: home ? 5 : -5,
        fieldGoalsMade: 7, fieldGoalsAttempted: 12, threePointersMade: home ? 2 : 1, threePointersAttempted: 4,
        freeThrowsMade: 4, freeThrowsAttempted: 4 },
    })),
  };
}
function finalsCard() {
  return {
    gameId, leagueId: "00", gameStatus: 3, gameStatusText: "Final",
    seasonYear: "2026-27", seasonType: "Regular Season", period: 4,
    gameTimeUtc: "2026-12-15T01:30:00Z", gameTimeEastern: "2026-12-14T20:30:00Z",
    awayTeam: side(false), homeTeam: side(true),
  };
}
function updatedCard() {
  const card = finalsCard();
  card.homeTeam.score++;
  card.homeTeam.periods[3].score++;
  return card;
}
function dayHtml(key = date, cards: unknown[] = [finalsCard()]) {
  return schema({ hasError: false, selectedDate: key, unrelated: "NOT_FOR_WIRE",
    gameCardFeed: { modules: [{ cards: cards.map(cardData => ({ cardData })) }] } });
}
function boxHtml(homeTeam = side(true), awayTeam = side(false)) {
  return schema({ game: {
    gameId, gameCode: "20261214/MEMDET", gameStatus: 3, gameStatusText: "Final",
    gameEt: "2026-12-14T20:30:00Z", gameTimeUTC: "2026-12-15T01:30:00.000Z", period: 4,
    homeTeamId: homeTeam.teamId, awayTeamId: awayTeam.teamId, homeTeam, awayTeam,
  }, irrelevant: "NOT_FOR_WIRE" });
}
function source(url: string, html: string, status = 200) {
  const response = new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
const request = (query = `date=${date}`, method = "GET") =>
  new Request(`https://example.test/api/official-finals?${query}`, { method });
const gameRequest = () => request(`date=${date}&gameId=${gameId}`);
const checked = async (response: Response, status: number) => {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.json();
};
function normalFetch() {
  const read = vi.fn(async (input: string) => {
    if (input === officialDay) return source(input, dayHtml());
    if (input === officialBox) return source(input, boxHtml());
    throw new Error("Unexpected fetch: " + input);
  });
  vi.stubGlobal("fetch", read);
  return read;
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(start);
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected network request"); }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/official-player-registry");
});

describe("official finals GET through the reviewed transport and parsers", () => {
  it("returns only a checked ET day, then loads at most one box for the published ID", async () => {
    const read = normalFetch();
    const { GET } = await import("./route");
    const listing = await checked(await GET(request()), 200);
    expect(listing).toMatchObject({
      status: "ready", kind: "day", date, complete: false,
      source: { publisher: "NBA", url: officialDay, observedAt: new Date(start).toISOString() },
      finals: [{ nbaGameId: gameId, season: "2026-27", phase: "regular", gameDate: date, gameDateTimeUTC: "2026-12-15T01:30:00Z",
        home: { tricode: "DET", score: 100, periodPoints: [24, 25, 29, 22] }, away: { tricode: "MEM", score: 95 } }],
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(officialDay, {
      method: "GET", headers: { Accept: "text/html" }, credentials: "omit", redirect: "error", cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    const view = await checked(await GET(gameRequest()), 200);
    expect(view).toMatchObject({
      status: "ready", kind: "game", complete: false, date, source: listing.source, game: listing.finals[0],
      box: { status: "ready", source: { publisher: "NBA", url: officialBox, observedAt: new Date(start).toISOString() },
        game: { nbaGameId: gameId, home: { players: expect.any(Array) }, away: { players: expect.any(Array) } } },
    });
    expect(view.box.game.home.players).toHaveLength(5);
    expect(view.box.game.away.players).toHaveLength(5);
    expect(JSON.stringify({ listing, view })).not.toMatch(/NOT_FOR_WIRE|__NEXT_DATA__|sha256|espnEventId|notPlayingReason/);
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox]);
    expect(await checked(await GET(gameRequest()), 200)).toEqual(view);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    "", "date=", "date=2026-02-30", "date=2026-12-16", "date=2026-11-30",
    `date=${date}&date=${date}`, `date=${date}&gameId=${gameId}&gameId=${gameId}`,
    `date=${date}&url=https%3A%2F%2Fwww.nba.com`, `date=${date}&tz=UTC`, `date=${date}&espnEventId=401000000`,
    `date=${date}&gameId=`, `date=${date}&gameId=4023456789`, `date=${date}&gameId=0042600420`,
    `date=${date}&gameId=0022500420`, `date=${date}&gameId=0022600000`, "date=2026-12-14%26extra%3D1",
  ])("rejects ambiguous or ineligible input before source access: %s", async query => {
    const read = normalFetch();
    const { GET } = await import("./route");
    expect(await checked(await GET(request(query)), 400)).toEqual({ status: "invalid-request", complete: false });
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the New York cutoff for today and includes the exact preceding 14th date", async () => {
    const read = vi.fn(async (url: string) => source(url, dayHtml(new URL(url).searchParams.get("date")!, [])));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    vi.setSystemTime(Date.parse("2026-12-15T04:59:59.999Z"));
    await checked(await GET(request("date=2026-12-15")), 400);
    expect(await checked(await GET(request("date=2026-11-30")), 404)).toEqual({
      status: "unconfirmed", complete: false, date: "2026-11-30",
    });
    vi.setSystemTime(Date.parse("2026-12-15T05:00:00Z"));
    await checked(await GET(request("date=2026-11-30")), 400);
    await checked(await GET(request("date=2026-12-15")), 404);
    expect(read.mock.calls.map(([url]) => new URL(url).searchParams.get("date"))).toEqual(["2026-11-30", "2026-12-15"]);
  });

  it("rejects implicit HEAD and all unsupported methods without performing a read", async () => {
    const read = normalFetch();
    const { GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE } = await import("./route");
    for (const response of [HEAD(), OPTIONS(), POST(), PUT(), PATCH(), DELETE(), await GET(request(undefined, "HEAD"))]) {
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("GET");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["empty page", "conflicting ID", "unverified ID"])("does not query a box for %s", async reason => {
    const rows = reason === "empty page" ? [] : reason === "conflicting ID" ? [finalsCard(), updatedCard()] : [finalsCard()];
    const read = vi.fn(async (url: string) => source(url, dayHtml(date, rows)));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    const selected = reason === "unverified ID" ? "0022600421" : gameId;
    expect(await checked(await GET(request(`date=${date}&gameId=${selected}`)), 404)).toEqual({ status: "unconfirmed", complete: false, date });
    expect(read.mock.calls).toEqual([[officialDay, expect.any(Object)]]);
  });

  it("keeps the final if today's box disagrees on a verified fact", async () => {
    const read = vi.fn(async (url: string) => source(url, url === officialDay ? dayHtml(date, [updatedCard()]) : boxHtml()));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    expect(await checked(await GET(gameRequest()), 200)).toMatchObject({
      status: "ready", kind: "game", complete: false, game: { home: { score: 101 } }, box: { status: "unavailable" },
    });
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox]);
  });

  it("does not keep an error result, but gates repeated attempts without an extra retry", async () => {
    const read = vi.fn()
      .mockImplementationOnce(async () => source(officialDay, "not stored", 403))
      .mockImplementationOnce(async () => source(officialDay, dayHtml()));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    expect(await checked(await GET(request()), 503)).toEqual({ status: "unavailable", date, complete: false });
    expect(await checked(await GET(request()), 429)).toEqual({ status: "busy", date, complete: false });
    await vi.advanceTimersByTimeAsync(14_999);
    await checked(await GET(request()), 429);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await checked(await GET(request()), 200);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("a missing box can recover after the attempt gate without re-reading the day", async () => {
    const read = vi.fn()
      .mockImplementationOnce(async () => source(officialDay, dayHtml()))
      .mockImplementationOnce(async () => source(officialBox, "box unavailable", 403))
      .mockImplementationOnce(async () => source(officialBox, boxHtml()));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    const result = await checked(await GET(gameRequest()), 200);
    expect(result).toMatchObject({ status: "ready", kind: "game", box: { status: "unavailable" }, game: { nbaGameId: gameId } });
    expect(await checked(await GET(gameRequest()), 200)).toEqual(result);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await checked(await GET(gameRequest()), 200)).toMatchObject({ box: { status: "ready" }, source: result.source });
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox, officialBox]);
  });

  it("coalesces both the day and the single verified box for parallel readers", async () => {
    const dayStarted = Promise.withResolvers<void>(), boxStarted = Promise.withResolvers<void>();
    const day = Promise.withResolvers<Response>(), box = Promise.withResolvers<Response>();
    const read = vi.fn((url: string) => {
      if (url === officialDay) { dayStarted.resolve(); return day.promise; }
      if (url === officialBox) { boxStarted.resolve(); return box.promise; }
      throw new Error("Unexpected URL");
    });
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    const simultaneous = Promise.all([GET(request()), GET(gameRequest()), GET(gameRequest()), GET(gameRequest())]);
    await dayStarted.promise;
    expect(read).toHaveBeenCalledTimes(1);
    day.resolve(source(officialDay, dayHtml()));
    await boxStarted.promise;
    expect(read).toHaveBeenCalledTimes(2);
    box.resolve(source(officialBox, boxHtml()));
    const all = await Promise.all((await simultaneous).map(response => checked(response, 200)));
    expect(all[0]).toMatchObject({ kind: "day" });
    expect(all.slice(1).every(reply => reply.box.status === "ready")).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("bounds work across distinct dates, in flight and over a rolling interval", async () => {
    const pending = new Map<string, (response: Response) => void>();
    const read = vi.fn((url: string) => new Promise<Response>(resolve => { pending.set(url, resolve); }));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    const key = (i: number) => `2026-12-${String(i).padStart(2, "0")}`;
    const job = (i: number) => GET(request(`date=${key(i)}`));
    const release = () => {
      for (const [url, send] of pending) send(source(url, dayHtml(new URL(url).searchParams.get("date")!, [])));
      pending.clear();
    };
    const first = [14, 13, 12].map(job);
    await checked(await job(11), 429);
    expect(read).toHaveBeenCalledTimes(3);
    release();
    await Promise.all((await Promise.all(first)).map(item => checked(item, 404)));
    const second = [11, 10, 9].map(job);
    await checked(await job(8), 429);
    expect(read).toHaveBeenCalledTimes(6);
    release();
    await Promise.all((await Promise.all(second)).map(item => checked(item, 404)));
  });

  it("applies separate 45-second day and 60-second box deadlines without renewing a receipt", async () => {
    const read = normalFetch();
    const { GET } = await import("./route");
    const first = await checked(await GET(gameRequest()), 200);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(await checked(await GET(gameRequest()), 200)).toEqual(first);
    await vi.advanceTimersByTimeAsync(1);
    const refreshedDay = await checked(await GET(gameRequest()), 200);
    expect(refreshedDay.source.observedAt).toBe(new Date(start + 45_000).toISOString());
    expect(refreshedDay.box).toEqual(first.box);
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox, officialDay]);
    await vi.advanceTimersByTimeAsync(15_000);
    const refreshedBox = await checked(await GET(gameRequest()), 200);
    expect(refreshedBox.box.source.observedAt).toBe(new Date(start + 60_000).toISOString());
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox, officialDay, officialBox]);
  });

  it("does not let a pending box attach to a final corrected by a later day read", async () => {
    const boxStarted = Promise.withResolvers<void>(), box = Promise.withResolvers<Response>();
    const read = vi.fn()
      .mockImplementationOnce(async () => source(officialDay, dayHtml()))
      .mockImplementationOnce(() => { boxStarted.resolve(); return box.promise; })
      .mockImplementationOnce(async () => source(officialDay, dayHtml(date, [updatedCard()])));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    await checked(await GET(request()), 200);
    await vi.advanceTimersByTimeAsync(44_000);
    const pending = GET(gameRequest());
    await boxStarted.promise;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await checked(await GET(request()), 200)).toMatchObject({ finals: [{ home: { score: 101 } }] });
    box.resolve(source(officialBox, boxHtml()));
    expect(await checked(await pending, 200)).toMatchObject({
      status: "ready", kind: "game", complete: false, game: { home: { score: 101 } }, box: { status: "unavailable" },
    });
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox, officialDay]);
  });

  it("rejects an in-flight result after wall-clock rollback and keeps attempt admission bounded", async () => {
    const started = Promise.withResolvers<void>(), late = Promise.withResolvers<Response>();
    const read = vi.fn().mockImplementationOnce(() => { started.resolve(); return late.promise; })
      .mockImplementationOnce(async () => source(officialDay, dayHtml()));
    vi.stubGlobal("fetch", read);
    const { GET } = await import("./route");
    const pending = GET(request());
    await started.promise;
    vi.setSystemTime(start - 1);
    await checked(await GET(request()), 429);
    late.resolve(source(officialDay, dayHtml()));
    await checked(await pending, 503);
    await checked(await GET(request()), 429);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await checked(await GET(request()), 200);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("optional player profile identity in a verified game box", () => {
  const gameWithNames = () => {
    const home = side(true), away = side(false);
    Object.assign(home.players[0], { firstName: "Élodie", familyName: "Example" });
    Object.assign(home.players[1], { firstName: "Élodie", familyName: "Example" });
    return { home, away };
  };
  function serveBox(html: string) {
    const read = vi.fn(async (url: string) => source(url, url === officialDay ? dayHtml() : html));
    vi.stubGlobal("fetch", read);
    return read;
  }

  it("binds exact ID and original name, even for namesakes, without touching checked rows", async () => {
    const { home, away } = gameWithNames();
    const load = vi.fn(() => ({
      OFFICIAL_PLAYER_IDENTITIES: [
        { id: 990000, name: "Elodie Example" },
        { id: 990001, name: "Élodie Example" },
        { id: 990002, name: "Someone Else", aliases: ["Synthetic Player 2"] },
        { id: 990003, name: "Synthetic Player 3" },
        { id: 990003, name: "Synthetic Player 3" },
        { id: 990004, name: "" },
        { id: 17, name: "Synthetic Player 0" },
      ],
    }));
    vi.doMock("@/lib/official-player-registry", load);
    const read = serveBox(boxHtml(home, away));
    const { GET } = await import("./route");
    expect(load).not.toHaveBeenCalled();
    const view = await checked(await GET(gameRequest()), 200);
    expect(load).toHaveBeenCalledTimes(1);
    expect(view.box.playerProfileHints).toEqual([0, 1].map(i => ({
      nbaGameId: gameId, personId: 990000 + i, firstName: "Élodie", familyName: "Example",
    })));
    expect(view.box.game.home.players).toHaveLength(5);
    expect(view.box.game.away.players).toHaveLength(5);
    expect(view.box.game.home.players.map((row: { statistics: { points: number } }) => row.statistics.points)).toEqual([20, 20, 20, 20, 20]);
    expect(view.box.game.home.players[2]).toMatchObject({ firstName: "Synthetic", familyName: "Player 2" });
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox]);
  });

  it("uses the checked-in NBA identity, not a real roster read or a name-only guess", async () => {
    const { home, away } = gameWithNames();
    Object.assign(home.players[0], { personId: 201939, firstName: "Stephen", familyName: "Curry" });
    Object.assign(away.players[0], { firstName: "Stephen", familyName: "Curry" });
    const read = serveBox(boxHtml(home, away));
    const { GET } = await import("./route");
    const view = await checked(await GET(gameRequest()), 200);
    expect(view.box.playerProfileHints).toEqual([
      { nbaGameId: gameId, personId: 201939, firstName: "Stephen", familyName: "Curry" },
    ]);
    expect(view.box.game.away.players[0]).toMatchObject({ personId: 980000, firstName: "Stephen", familyName: "Curry" });
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox]);
  });

  it("returns the same legacy reply when the local module fails", async () => {
    const { home, away } = gameWithNames();
    const read = serveBox(boxHtml(home, away));
    const load = vi.fn(() => { throw new Error("fixture local module failure"); });
    vi.doMock("@/lib/official-player-registry", load);
    const { GET } = await import("./route");
    const view = await checked(await GET(gameRequest()), 200);
    expect(load).toHaveBeenCalledTimes(1);
    expect(view.box).not.toHaveProperty("playerProfileHints");
    expect(view.box.game.home.players).toHaveLength(5);
    expect(view.box.game.away.players).toHaveLength(5);
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay, officialBox]);
  });

  it.each(["missing name", "duplicate personId across both sides"])("never loads local identity for a parser-rejected box: %s", async reason => {
    const { home, away } = gameWithNames();
    if (reason === "missing name") home.players[0].firstName = "";
    else away.players[0].personId = home.players[0].personId;
    serveBox(boxHtml(home, away));
    const load = vi.fn(() => ({ OFFICIAL_PLAYER_IDENTITIES: [] }));
    vi.doMock("@/lib/official-player-registry", load);
    const { GET } = await import("./route");
    expect(await checked(await GET(gameRequest()), 200)).toMatchObject({ kind: "game", box: { status: "unavailable" } });
    expect(load).not.toHaveBeenCalled();
  });

  it("never starts identity for the day list, an unknown game, or another HTTP method", async () => {
    const read = normalFetch();
    const load = vi.fn(() => ({ OFFICIAL_PLAYER_IDENTITIES: [] }));
    vi.doMock("@/lib/official-player-registry", load);
    const { GET, HEAD } = await import("./route");
    expect(await checked(await GET(request()), 200)).toMatchObject({ kind: "day" });
    await checked(await GET(request(`date=${date}&gameId=0022600421`)), 404);
    expect(HEAD().status).toBe(405);
    await checked(await GET(request("date=invalid")), 400);
    expect(load).not.toHaveBeenCalled();
    expect(read.mock.calls.map(([url]) => url)).toEqual([officialDay]);
  });
});
