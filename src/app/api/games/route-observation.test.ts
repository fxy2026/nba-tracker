import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import projection from "@/data/schedule-projection-revision.json";
import type { NbaGame, ScheduleDate, ScheduleGame } from "@/lib/nba-contracts";
import { TEAM_META } from "@/lib/teams";

const now = Date.parse("2026-12-15T05:10:00Z");
const day = "2026-12-14", currentET = "2026-12-15";
const newYork = "America/New_York";
const observationHeader = "X-NBA-Schedule-Observed-At";
const team = (code: "LAL" | "BOS" | "HOU" | "NYK" | "BKN" | "GSW", score: number) => {
  const { teamId, city, name, tricode } = TEAM_META[code];
  return { teamId, teamTricode:tricode, teamName:name, teamCity:city, teamSlug:"", score, wins:0, losses:0, seed:0 };
};
const leagueGame: ScheduleGame = {
  gameId:"0022600241",gameCode:"20261214/LALBOS",gameStatus:2,gameStatusText:"Q3 3:10",
  gameDateTimeUTC:"2026-12-15T03:00:00Z",homeTeam:team("BOS",68),awayTeam:team("LAL",65),
};
const slate=(games:ScheduleGame[]=[]) => ({ gameDate:"12/14/2026 00:00:00", games });
const liveGame=(options:Partial<NbaGame>={}):NbaGame=>({
  ...leagueGame,gameTimeUTC:leagueGame.gameDateTimeUTC,gameEt:"2026-12-14T22:00:00",
  homeTeam:team("BOS",92),awayTeam:team("LAL",90),gameStatusText:"Q4 1:33",...options,
});
const req=(date=day,tz:string|null=newYork)=>new NextRequest("https://example.test/api/games?"+new URLSearchParams({date,...(tz ? {tz}: {})}));
const settings = {
  schedule: [] as ScheduleDate[],
  scheduleObservedAt: now - 30_000 as number | null,
  officialGames: [] as NbaGame[],
  officialDay: currentET as string | null,
  officialObservedAt: null as number | null,
  officialAge: "0" as string,
  officialDown: false,
    espnDown: false,
  espnDelayMs: 0,
  espnEvents: [] as unknown[],
};
const transport=vi.fn(async (input:string|URL) => {
  const url=new URL(input);
  if (url.pathname==="/api/schedule-slim") {
    const body={...projection,seasonYear:"2026",coverage:{season:"2026-27",source:"nba-schedule"},dates:settings.schedule,liveObservedAt:settings.scheduleObservedAt};
    return Response.json(body,{status:settings.scheduleObservedAt===null?503:200,headers:settings.scheduleObservedAt===null?{}:
      {[observationHeader]:String(settings.scheduleObservedAt)}});
  }
  if (url.pathname.endsWith("/scheduleLeagueV2.json")) return new Response(null,{status:403});
  if (url.pathname.endsWith("/todaysScoreboard_00.json")) return settings.officialDown ? new Response(null,{status:403}) :
    Response.json({scoreboard:{gameDate:settings.officialDay,games:settings.officialGames}}, {
      headers: settings.officialObservedAt === null ? {} : {Date:new Date(settings.officialObservedAt).toUTCString(),Age:settings.officialAge},
    });
  if (url.hostname==="site.api.espn.com") {
    if (settings.espnDelayMs) vi.setSystemTime(Date.now()+settings.espnDelayMs);
    return settings.espnDown ? new Response(null,{status:403}) : Response.json({events:settings.espnEvents});
  }
  throw new Error("Unexpected route-observation fixture URL");
});
const calls=(suffix:string)=>transport.mock.calls.filter(([url])=>String(url).includes(suffix));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({toFake:["Date"]});
  vi.setSystemTime(now);
  vi.stubEnv("NEXT_PUBLIC_SITE_URL","http://localhost");
  vi.stubGlobal("fetch",transport);
  vi.spyOn(console,"error").mockImplementation(()=>{});
  transport.mockClear();
  Object.assign(settings,{schedule:[slate([leagueGame])],scheduleObservedAt:now-30_000,
    officialGames:[],officialDay:currentET,officialObservedAt:null,officialAge:"0",officialDown:false,espnDown:false,espnDelayMs:0,espnEvents:[]});
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllEnvs();vi.unstubAllGlobals();vi.restoreAllMocks();});

describe("day route with a withheld live schedule row",()=>{
  it.each([newYork,"US/Eastern",null])("checks the official scoreboard for a withheld same-day game across ET midnight (%s)",async tz=>{
    // This score is terminal, so no newly proposed live-clock accessor is
    // needed to prove the old route skips a legitimate official update.
    settings.officialGames=[liveGame({gameStatus:3,gameStatusText:"Final"})];
    const {getFullSchedule,getWithheldScheduleLiveGames}=await import("@/lib/api");
    const schedule=await getFullSchedule();
    expect(schedule.flatMap(day=>day.games).some(game=>game.gameId===leagueGame.gameId)).toBe(false);
    expect(getWithheldScheduleLiveGames(schedule)).toEqual([{gameId:leagueGame.gameId,gameDateTimeUTC:leagueGame.gameDateTimeUTC}]);
    const {GET}=await import("./route");
    const response=await GET(req(day,tz));
    expect(response.status).toBe(200);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect((await response.json()).data).toMatchObject([{gameId:leagueGame.gameId,gameStatus:3,homeTeam:{score:92}}]);
    expect(calls("site.api.espn.com")).toHaveLength(0);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  it("never lets a scoreboard LIVE row roll back a confirmed schedule final",async()=>{
    settings.schedule=[slate([{...leagueGame, gameStatus:3, gameStatusText:"Final",homeTeam:team("BOS",102),awayTeam:team("LAL",96)}])];
    settings.officialGames=[liveGame()];
    const {GET}=await import("./route");
    const response=await GET(req(currentET,"Asia/Singapore"));
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect((await response.json()).data).toMatchObject([{gameId:leagueGame.gameId,gameStatus:3,gameStatusText:"Final",homeTeam:{score:102}}]);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it("returns a short-lived unknown instead of caching an empty day while a scoped withheld game remains",async()=>{
    settings.officialDown=true;
    settings.espnDown=true;
    const {GET}=await import("./route");
    const response=await GET(req(day,null));
    expect(response.status).toBe(200);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
    expect(await response.json()).toMatchObject({data:[],retryLive:true});
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });

  it("does not use an unresolved neighboring date to start NBA or ESPN requests",async()=>{
    const {GET}=await import("./route");
    const response=await GET(req("2026-12-13",null));
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("retryLive");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(0);
    expect(calls("site.api.espn.com")).toHaveLength(0);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  it("keeps a verified independently archived final when a fresh schedule snapshot conflicts with it",async()=>{
    const {OFFICIAL_RECOVERY_SCHEDULE_URL,projectOfficialRecoverySchedule}=await import("@/lib/recovery-official-schedule");
    const saved={...leagueGame,gameStatus:3,gameStatusText:"Final",homeTeam:team("BOS",105),awayTeam:team("LAL",98)};
    const source={url:OFFICIAL_RECOVERY_SCHEDULE_URL,sha256:"1".repeat(64),observedAt:new Date(now-1000).toISOString()} as const;
    const archived=projectOfficialRecoverySchedule({leagueSchedule:{seasonYear:"2026-27",gameDates:[slate([saved])]}},{
      expectedSeason:"2026-27",now:source.observedAt,source,
    });
    if(archived.status!=="ready") throw new Error("Invalid independent final fixture");
    vi.doMock("@/data/observed-final-games.json",()=>({default:{[leagueGame.gameId]:{version:1,source,game:archived.games[0]}}}));
    settings.scheduleObservedAt=now-1000;
    settings.officialDown=true;
    try {
      const {GET}=await import("./route");
      const response=await GET(req());
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data:[{gameId:leagueGame.gameId,gameStatus:3,homeTeam:{score:105},awayTeam:{score:98}}],
        archivedFinalGameIds:[leagueGame.gameId],
      });
    } finally {
      vi.doUnmock("@/data/observed-final-games.json");
    }
  });
});

describe("winning NBA observation and day response caching",()=>{
  it.each([
    ["valid with one second remaining",now-29_000,"0",true],
    ["missing HTTP observation",null,"0",false],
    ["exact cutoff",now-30_000,"0",false],
    ["future HTTP observation",now+1_000,"0",false],
    ["explicitly expired HTTP response",now,"30",false],
  ] as const)("cannot use an HTTP 200 to renew a scoreboard observation: %s",async(_case,observedAt,age,visible)=>{
    settings.officialGames=[liveGame()];
    settings.officialObservedAt=observedAt;
    settings.officialAge=age;
    const {GET}=await import("./route");
    const response=await GET(req(day,null));
    expect(response.status).toBe(200);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    const body=await response.json();
    if (visible) {
      expect(body).toMatchObject({
        data:[{gameId:leagueGame.gameId,gameStatus:2,homeTeam:{score:92}}],
        liveObservations:{[leagueGame.gameId]:{source:"scoreboard",observedAt}},
      });
      expect(body).not.toHaveProperty("retryLive");
      expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=1");
    } else {
      expect(body).toMatchObject({data:[],retryLive:true});
      expect(body).not.toHaveProperty("liveObservations");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it.each(["schedule","scoreboard"] as const)("uses the actual winning observation for %s with both sources",async source=>{
    settings.scheduleObservedAt = now - (source==="schedule" ? 1_000 : 10_000);
    settings.officialObservedAt = now - (source==="scoreboard" ? 1_000 : 10_000);
    settings.officialGames=[liveGame()];
    const {GET}=await import("./route");
    const response=await GET(req(day,null));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data:[{gameId:leagueGame.gameId,gameStatus:2,homeTeam:{score:source==="schedule"?68:92}}],
      liveObservations:{[leagueGame.gameId]:{source,observedAt:now-1_000}},
    });
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=29");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  it("uses no-store with 999ms left and no stale LIVE at the exact cutoff",async()=>{
    settings.officialGames=[liveGame()];
    settings.officialObservedAt=now-29_000;
    const {GET}=await import("./route");
    vi.setSystemTime(now+1);
    const first=await GET(req(day,null));
    expect(await first.json()).toMatchObject({
      data:[{gameId:leagueGame.gameId,gameStatus:2}],
      liveObservations:{[leagueGame.gameId]:{source:"scoreboard",observedAt:now-29_000}},
    });
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    vi.setSystemTime(now+1_000);
    const next=await GET(req(day,null));
    const result=await next.json();
    expect(result).toMatchObject({data:[],retryLive:true});
    expect(result).not.toHaveProperty("liveObservations");
    expect(next.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(2);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  it("rejects a late replacement with the same game ID but a different tipoff",async()=>{
    settings.officialGames=[liveGame({gameTimeUTC:"2026-12-15T03:01:00Z",gameStatus:3,gameStatusText:"Final"})];
    const {GET}=await import("./route");
    const response=await GET(req(day,null));
    expect(await response.json()).toMatchObject({data:[],retryLive:true});
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
  });
});

describe("absence of valid NBA live evidence is not proof of an empty day",()=>{
  it("does not let an otherwise dated but malformed official row prove the day empty",async()=>{
    settings.officialGames=[liveGame({gameTimeUTC:"invalid"})];
    settings.officialObservedAt=now;
    settings.espnDown=true;
    const {GET}=await import("./route");
    const response=await GET(req(currentET,null));
    expect(await response.json()).toMatchObject({data:[],espn:{state:"unavailable"}});
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(1);
  });

  it("keeps a verified historical empty day cacheable without NBA or ESPN lookup",async()=>{
    const earlier = {...leagueGame,gameId:"0022600240",gameCode:"20261213/LALBOS",gameStatus:3,gameStatusText:"Final",
      gameDateTimeUTC:"2026-12-14T03:00:00Z"};
    settings.schedule=[{gameDate:"12/13/2026 00:00:00",games:[earlier]},slate()];
    const {GET}=await import("./route");
    const response=await GET(req());
    const result=await response.json();
    expect(result.data).toEqual([]);
    expect(result).not.toHaveProperty("espn");
    expect(result).not.toHaveProperty("retryLive");
    expect(response.headers.get("Cache-Control")).toBe("public, s-maxage=3600, stale-while-revalidate=86400");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(0);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it("checks the NBA deadline again after independently supplementing another ET date",async()=>{
    const {OFFICIAL_RECOVERY_SCHEDULE_URL,projectOfficialRecoverySchedule}=await import("@/lib/recovery-official-schedule");
    const saved={...leagueGame,gameStatus:3,gameStatusText:"Final",homeTeam:team("BOS",105),awayTeam:team("LAL",98)};
    const source={url:OFFICIAL_RECOVERY_SCHEDULE_URL,sha256:"2".repeat(64),observedAt:new Date(now-1000).toISOString()} as const;
    const archived=projectOfficialRecoverySchedule({leagueSchedule:{seasonYear:"2026-27",gameDates:[slate([saved])]}},{
      expectedSeason:"2026-27",now:source.observedAt,source,
    });
    if(archived.status!=="ready") throw new Error("Invalid independent final fixture");
    vi.doMock("@/data/observed-final-games.json",()=>({default:{[leagueGame.gameId]:{version:1,source,game:archived.games[0]}}}));
    const laterId="0022600242", laterTipoff="2026-12-15T05:05:00Z";
    const later={...leagueGame,gameId:laterId,gameCode:"20261215/LALBOS",gameDateTimeUTC:laterTipoff};
    settings.schedule=[slate([saved]),{gameDate:"12/15/2026 00:00:00",games:[later]}];
    settings.scheduleObservedAt=settings.officialObservedAt=now-29_000;
    settings.officialGames=[liveGame({...later,gameTimeUTC:laterTipoff,homeTeam:team("BOS",92),awayTeam:team("LAL",90)})];
    settings.espnDelayMs=1_000;
    try{
      const {GET}=await import("./route");
      const response=await GET(req(currentET,"Asia/Singapore"));
      const result=await response.json();
      expect(result).toMatchObject({
        data:[{gameId:leagueGame.gameId,gameStatus:3,homeTeam:{score:105}}],
        archivedFinalGameIds:[leagueGame.gameId],espnSupplemental:true,espn:{state:"ready"},retryLive:true,
      });
      expect(result).not.toHaveProperty("liveObservations");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
      expect(calls("site.api.espn.com").map(([url])=>new URL(url).searchParams.get("dates"))).toEqual(["20261214"]);
    }finally{
      vi.doUnmock("@/data/observed-final-games.json");
    }
  });
});

describe("independent scoreboard clocks at the day route",()=>{
  it("holds only the expired game when another game changes, then uses both exact source clocks when it returns",async()=>{
    const second={
      ...leagueGame,gameId:"0022600242",gameCode:"20261214/NYKHOU",gameDateTimeUTC:"2026-12-15T03:20:00Z",
      homeTeam:team("HOU",62),
      awayTeam:team("NYK",56),
    };
    const boardSecond=liveGame({
      ...second,gameTimeUTC:second.gameDateTimeUTC,homeTeam:second.homeTeam,awayTeam:second.awayTeam,
    });
    const b31={...boardSecond,gameStatusText:"Q3 8:17",homeTeam:{...boardSecond.homeTeam,score:64}};
    const a32=liveGame({gameStatusText:"Q4 1:18",homeTeam:team("BOS",94)});
    settings.schedule=[slate([leagueGame,second])];
    settings.officialGames=[liveGame(),boardSecond];
    settings.officialObservedAt=now;
    const {GET}=await import("./route");
    const first=await GET(req(day,null));
    const initial=await first.json();
    expect(initial).toMatchObject({
      data:[{gameId:leagueGame.gameId,gameStatus:2},{gameId:second.gameId,gameStatus:2}],
      liveObservations:{
        [leagueGame.gameId]:{source:"scoreboard",observedAt:now},
        [second.gameId]:{source:"scoreboard",observedAt:now},
      },
    });

    vi.setSystemTime(now+31_000);
    settings.officialGames=[liveGame(),b31];
    settings.officialObservedAt=now+31_000;
    const mixed=await GET(req(day,null));
    const mixedBody=await mixed.json();
    expect(mixedBody.data).toMatchObject([{gameId:second.gameId,gameStatus:2,homeTeam:{score:64}}]);
    expect(mixedBody.liveObservations).toEqual({[second.gameId]:{source:"scoreboard",observedAt:now+31_000}});
    expect(mixedBody.retryLive).toBe(true);
    expect(mixed.headers.get("Cache-Control")).toBe("no-store");

    vi.setSystemTime(now+32_000);
    settings.officialGames=[a32,b31];
    settings.officialObservedAt=now+32_000;
    const resolved=await GET(req(day,null));
    const recovered=await resolved.json();
    expect(recovered).toMatchObject({
      data:[{gameId:leagueGame.gameId,gameStatus:2,homeTeam:{score:94}},{gameId:second.gameId,gameStatus:2,homeTeam:{score:64}}],
      liveObservations:{
        [leagueGame.gameId]:{source:"scoreboard",observedAt:now+32_000},
        [second.gameId]:{source:"scoreboard",observedAt:now+31_000},
      },
    });
    expect(recovered).not.toHaveProperty("retryLive");
    expect(resolved.headers.get("Cache-Control")).toBe("public, s-maxage=29");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(3);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });
});

describe("rejects false terminal rows without treating a local segment as confirmed empty",()=>{
  const officialDispute=(patch:Partial<NbaGame>={}):NbaGame=>liveGame({
    gameStatus:3,gameStatusText:"Q2 4:48",homeTeam:team("BOS",39),awayTeam:team("LAL",39),...patch,
  });
  const officialGood={...leagueGame,gameStatus:3,gameStatusText:"Final",homeTeam:team("BOS",105),awayTeam:team("LAL",98)};
  const currentTipoff="2026-12-15T05:05:00Z";
  const todayGood={...officialGood,gameId:"0022600351",gameCode:"20261215/LALBOS",gameDateTimeUTC:currentTipoff};
  const todayDispute=officialDispute({gameId:todayGood.gameId,gameCode:todayGood.gameCode,gameTimeUTC:currentTipoff});

  it.each([-1000, 0])("uses the board's completion, not the slower schedule response, at the regulation edge (%ims)", async offset => {
    const edge = Date.parse(currentTipoff) + 48 * 60_000;
    vi.setSystemTime(edge + offset);
    settings.officialObservedAt = Date.now();
    settings.officialGames = [liveGame({ ...todayGood, gameTimeUTC: currentTipoff })];
    settings.schedule = [];
    settings.espnDown = true;
    const resume = Promise.withResolvers<void>();
    const decoded = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const path = new URL(input).pathname;
      if (path === "/api/schedule-slim") await resume.promise;
      const response = await transport(input);
      if (path.endsWith("/todaysScoreboard_00.json")) {
        const json = response.json.bind(response);
        response.json = async () => {
          const result = await json();
          decoded.resolve();
          return result;
        };
      }
      return response;
    });
    const { GET } = await import("./route");
    const pending = GET(req(currentET));
    await decoded.promise;
    await new Promise<void>(setImmediate);
    vi.setSystemTime(edge + 1_000);
    resume.resolve();
    const response = await pending;
    expect(response.status).toBe(200);
    const body = await response.json();
    if (offset === 0) {
      expect(body.data).toMatchObject([{ gameId: todayGood.gameId, gameStatus: 3, homeTeam: { score: 105 } }]);
    } else {
      expect(body.data).toEqual([]);
      expect(body.planned.state).not.toBe("canonical");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  function doubleOvertime() {
    const periods = (scores: number[]) => scores.map((score, i) => ({
      period: i + 1, periodType: i < 4 ? "REGULAR" : "OVERTIME", score,
    }));
    return { ...todayGood, gameStatusText: "Final/2OT",
      homeTeam: { ...team("BOS", 124), periods: periods([26, 26, 26, 26, 8, 12]) },
      awayTeam: { ...team("LAL", 119), periods: periods([22, 26, 30, 26, 8, 7]) } };
  }

  it.each(["date", "age", "both"] as const)(
    "keeps the accepted double overtime and its original clock when the next raw recap is older (%s)", async bound => {
      const tipoff = Date.parse(currentTipoff);
      const first = tipoff + 59 * 60_000;
      vi.setSystemTime(first);
      const confirmed = doubleOvertime();
      const recap = { ...todayGood, homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) };
      const wrap = (row: ScheduleGame, headers: Record<string, string>) => Response.json({
        leagueSchedule: { seasonYear: "2026-27", gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] },
      }, { headers });
      const stamp = (minutes: number) => new Date(tipoff + minutes * 60_000).toUTCString();
      const raw = vi.fn()
        .mockResolvedValueOnce(wrap(confirmed, { Date: stamp(58), Age: "60" }))
        .mockResolvedValueOnce(wrap(recap, {
          ...(bound === "age" ? {} : { Date: stamp(49) }),
          ...(bound === "date" ? {} : { Age: "600" }),
        }))
        .mockResolvedValueOnce(wrap(recap, { Date: stamp(60), Age: "0" }));
      vi.stubGlobal("fetch", raw);
      const { GET: slim } = await import("@/app/api/schedule-slim/route");
      const { getRawScheduleDates } = await import("@/lib/api");
      const relay = () => slim(new Request("https://example.test/api/schedule-slim"));
      const original = await relay();
      expect(original.headers.get(observationHeader)).toBe(String(first));
      vi.setSystemTime(first + 4_000);
      const late = await getRawScheduleDates();
      const wire = await relay();
      const data = await wire.clone().json();
      const picked = (dates: ScheduleDate[]) => dates.flatMap(day => day.games.filter(row => row.gameId === todayGood.gameId));
      expect(picked(late.dates)).toMatchObject([confirmed]);
      expect(picked(data.dates)).toMatchObject([confirmed]);
      expect(wire.headers.get(observationHeader)).toBe(String(first));
      expect(data).not.toHaveProperty("rawOriginFloor");
      expect(raw).toHaveBeenCalledTimes(2);
      vi.setSystemTime(tipoff + 60 * 60_000);
      const correction = await getRawScheduleDates();
      expect(picked(correction.dates)).toMatchObject([recap]);
      expect(raw).toHaveBeenCalledTimes(3);

      // Read the second relay after resetting the module cache, with no shared
      // in-memory ordering evidence or live scoreboard fallback.
      vi.resetModules();
      settings.officialDown = settings.espnDown = true;
      vi.stubGlobal("fetch", async (input: string | URL) =>
        new URL(input).pathname === "/api/schedule-slim" ? wire : transport(input));
      const { GET } = await import("./route");
      const result = await GET(req(currentET));
      expect((await result.json()).data).toMatchObject([confirmed]);
      expect(calls("/scheduleLeagueV2.json")).toHaveLength(0);
    },
  );

  it.each(["raw-no-date", "cold-slim", "expired-slim", "changed-tipoff", "changed-teams", "corrected"] as const)(
    "binds proven overtime to the game, never to a receipt clock or another game (%s)", async path => {
      const tipoff = Date.parse(currentTipoff), first = tipoff + 59 * 60_000;
      const confirmed = doubleOvertime();
      const summary = { ...todayGood, homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) };
      if (path === "changed-tipoff") summary.gameDateTimeUTC = new Date(tipoff - 60_000).toISOString();
      if (path === "changed-teams") {
        summary.gameCode = "20261215/NYKHOU";
        summary.homeTeam = team("HOU", 121);
        summary.awayTeam = team("NYK", 117);
      }
      const stale = path === "cold-slim" || path === "raw-no-date" || path === "expired-slim";
      const calendar = (row: ScheduleGame, source?: number) => Response.json({
        leagueSchedule: { seasonYear: "2026-27", gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] },
      }, { headers: source == null ? {} : { Date: new Date(source).toUTCString(), Age: String((Date.now() - source) / 1000) } });
      const relay = async () => (await import("@/app/api/schedule-slim/route")).GET(new Request("https://example.test/api/schedule-slim"));
      vi.setSystemTime(first);
      const original = vi.fn(async () => calendar(confirmed, path === "raw-no-date" ? undefined : tipoff + 58 * 60_000));
      vi.stubGlobal("fetch", original);
      const initial = await relay();
      expect(initial.status).toBe(200);
      expect(original).toHaveBeenCalledTimes(1);

      async function read(wire: Response) {
        vi.resetModules();
        settings.officialDown = settings.espnDown = true;
        vi.stubGlobal("fetch", async (input: string | URL) =>
          new URL(input).pathname === "/api/schedule-slim" ? wire : transport(input));
        const { GET } = await import("./route");
        const response = await GET(req(currentET));
        expect(response.status).toBe(200);
        return (await response.json()).data;
      }
      if (path !== "raw-no-date") expect(await read(initial)).toMatchObject([confirmed]);
      const expired = path === "expired-slim";
      vi.setSystemTime(first + (expired ? 2 * 60 * 60_000 + 1_000 : 60_000));
      const origin = tipoff + (path === "corrected" ? 60 : 49) * 60_000;
      const refresh = vi.fn(async (input: string | URL) => {
        expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
        return calendar(summary, origin);
      });
      vi.stubGlobal("fetch", refresh);
      if (!expired) await (await import("@/lib/api")).getRawScheduleDates();
      const replacement = await relay();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(replacement.status).toBe(expired ? 503 : 200);
      if (expired) expect(replacement.headers.get("Cache-Control")).toBe("no-store");
      expect(replacement.headers.get(observationHeader)).toBe(String(stale ? first : Date.now()));
      const projected = await replacement.clone().json();
      expect(projected).not.toHaveProperty("overtimeFloors");
      expect(projected.dates.flatMap((d: ScheduleDate) => d.games.filter(g => g.gameId === confirmed.gameId)))
        .toMatchObject([stale ? confirmed : summary]);
      expect(await read(replacement)).toMatchObject([stale ? confirmed : summary]);
    },
  );

  it.each(["schedule-first", "board-first", "board-first-age", "valid-later"] as const)(
    "keeps a verified overtime ahead of a stripped scoreboard recap (%s)", async path => {
      const tipoff = Date.parse(currentTipoff);
      vi.setSystemTime(tipoff + 61 * 60_000);
      const confirmed = doubleOvertime();
      settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [confirmed] }];
      settings.scheduleObservedAt = tipoff + 59 * 60_000;
      settings.espnDown = true;
      settings.officialGames = [liveGame({ ...todayGood, gameTimeUTC: currentTipoff,
        homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) })];
      settings.officialObservedAt = tipoff + (path === "valid-later" ? 60 : 49) * 60_000;
      if (path === "board-first-age") {
        settings.officialAge = String((Date.now() - settings.officialObservedAt) / 1000);
        vi.stubGlobal("fetch", async (input: string | URL) => {
          const response = await transport(input);
          if (new URL(input).pathname.endsWith("/todaysScoreboard_00.json")) response.headers.delete("Date");
          return response;
        });
      }
      const { GET } = await import("./route");
      if (!path.startsWith("board-first")) await (await import("@/lib/api")).getFullSchedule();
      else {
        const { getTodayScoreboard } = await import("@/lib/api");
        await getTodayScoreboard();
      }
      const response = await GET(req(currentET));
      const body = await response.json();
      if (path === "valid-later") {
        expect(body.data).toMatchObject([{ homeTeam: { score: 121 }, awayTeam: { score: 117 } }]);
      } else {
        expect(body.data).toMatchObject([confirmed]);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    },
  );

  it.each([49 * 60_000, 58 * 60_000 - 1])(
    "drops an earlier headerless terminal when periods arrive afterwards (%ims)", async elapsed => {
      const tipoff = Date.parse(currentTipoff), confirmed = doubleOvertime();
      vi.setSystemTime(tipoff + elapsed);
      settings.espnDown = true;
      settings.officialGames = [liveGame({ ...todayGood, gameTimeUTC: currentTipoff,
        homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) })];
      const { getTodayScoreboard } = await import("@/lib/api");
      expect(await getTodayScoreboard()).toMatchObject([{ homeTeam: { score: 121 } }]);

      vi.setSystemTime(tipoff + 61 * 60_000);
      settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [confirmed] }];
      settings.scheduleObservedAt = tipoff + 59 * 60_000;
      settings.officialDown = true;
      const { GET } = await import("./route");
      const warm = await (await GET(req(currentET))).json();
      expect(warm.data).toMatchObject([confirmed]);
      expect(warm.retryLive).toBeUndefined();

      settings.officialDown = false;
      settings.officialGames = [liveGame({ ...confirmed, gameTimeUTC: currentTipoff })];
      settings.officialObservedAt = Date.now();
      expect((await (await GET(req(currentET))).json()).data).toMatchObject([confirmed]);
    },
  );

  it.each(["old", "old-raw", "skew-raw", "corrected-raw", "corrected", "rescheduled"] as const)(
    "retains only the physical limit through a missing game on a full slate (%s)", async path => {
      const tipoff = Date.parse(currentTipoff), first = tipoff + 59 * 60_000, interval = 2 * 60 * 60_000 + 1000;
      const confirmed = doubleOvertime();
      settings.officialDown = settings.espnDown = true;
      vi.setSystemTime(first);
      settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [confirmed] }];
      settings.scheduleObservedAt = first;
      const { GET } = await import("./route");
      expect((await (await GET(req(currentET))).json()).data).toMatchObject([confirmed]);
      const other = { ...todayGood, gameId: "0022600352", gameCode: "20261215/NYKHOU",
        homeTeam: team("HOU", 106), awayTeam: team("NYK", 104) };
      const summary = { ...todayGood, homeTeam: team("BOS", 121), awayTeam: team("LAL", 117),
        ...(path === "rescheduled" ? { gameDateTimeUTC: new Date(tipoff - 60_000).toISOString() } : {}) };
      const relay = async (row: ScheduleGame, source: number) => {
        const fetcher = vi.fn(async (input: string | URL) => {
          expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
          return Response.json({ leagueSchedule: { seasonYear: "2026-27",
            gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] } },
          { headers: { Date: new Date(source).toUTCString(), Age: String((Date.now() - source) / 1000) } });
        });
        vi.stubGlobal("fetch", fetcher);
        const slim = await import("@/app/api/schedule-slim/route");
        const response = await slim.GET(new Request("https://example.test/api/schedule-slim"));
        expect(fetcher).toHaveBeenCalledTimes(1);
        return response;
      };
      vi.setSystemTime(first + interval);
      const incomplete = await relay(other, tipoff + 48 * 60_000);
      expect(incomplete.status).toBe(200);
      const days: ScheduleDate[] = (await incomplete.json()).dates;
      expect(days.flatMap(d => d.games.filter(g => [other.gameId, todayGood.gameId].includes(g.gameId)))).toMatchObject([other]);
      vi.setSystemTime(first + interval * 2);
      const result = await relay(summary, tipoff + (path === "corrected" ? 60 : 49) * 60_000);
      const stale = path === "old" || path.endsWith("-raw");
      expect(result.status).toBe(stale ? 503 : 200);
      expect(result.headers.get(observationHeader)).toBe(String(stale ? first + interval : Date.now()));
      if (stale) {
        expect(result.headers.get("Cache-Control")).toBe("no-store");
        const omitted = await result.clone().json();
        expect(omitted.prematureFinalGames).toEqual([{
          gameId: todayGood.gameId, gameDateTimeUTC: currentTipoff, gameDate: "12/15/2026 00:00:00",
          homeTeamId: confirmed.homeTeam.teamId, awayTeamId: confirmed.awayTeam.teamId, overtimeCount: 2,
        }]);
      }
      vi.resetModules();
      if (path === "skew-raw") vi.setSystemTime(Date.now() - 2000);
      const direct = path.endsWith("-raw");
      let count = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") return result;
        if (direct && pathname.endsWith("/scheduleLeagueV2.json")) {
          count++;
          const source = tipoff + (path === "corrected-raw" ? 60 : 49) * 60_000;
          return Response.json({ leagueSchedule: { seasonYear: "2026-27",
            gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [summary, other] }] } },
          { headers: { Date: new Date(source).toUTCString(), Age: String((Date.now() - source) / 1000) } });
        }
        return transport(input);
      });
      const cold = await (await import("./route")).GET(req(currentET));
      const games: ScheduleGame[] = (await cold.json()).data;
      expect(count).toBe(direct ? 1 : 0);
      expect(games.filter(g => g.gameId === todayGood.gameId)).toMatchObject(stale && path !== "corrected-raw" ? [] : [summary]);
      if (direct) expect(games.filter(g => g.gameId === other.gameId)).toMatchObject([other]);
      if (path === "old-raw" || path === "skew-raw") expect(cold.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it.each(["old", "same-offset", "missing-clock", "new", "rescheduled", "different-team", "unavailable",
    "producer-ahead", "producer-ahead-new", "producer-ahead-down"] as const)(
    "preserves a negative through a projection without usable freshness (%s)", async path => {
      const tipoff = Date.parse(currentTipoff), early = tipoff + 49 * 60_000;
      const ahead = path.startsWith("producer-ahead");
      const original = { ...doubleOvertime(), gameDateTimeUTC: ahead ? currentTipoff : currentTipoff.replace("Z", "+00:00") };
      const raw = (row: ScheduleGame, at?: number) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
        gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] } },
      { headers: at === undefined ? {} : { Date: new Date(at).toUTCString(), Age: String((Date.now() - at) / 1000) } });
      vi.setSystemTime(tipoff + 62 * 60_000);
      vi.stubGlobal("fetch", async () => raw(original, early));
      const projection = await (await import("@/app/api/schedule-slim/route")).GET(new Request("https://example.test/api/schedule-slim"));
      expect(projection.headers.get(observationHeader)).toBe(ahead ? String(Date.now()) : null);
      if (!ahead) expect(projection.status).toBe(503);
      if (ahead) vi.setSystemTime(Date.now() - 2000);
      expect((await projection.clone().json()).prematureFinalGames).toMatchObject([{ gameId: original.gameId, overtimeCount: 2 }]);
      vi.resetModules();
      settings.officialDown = settings.espnDown = true;
      const recap = { ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) };
      if (path === "same-offset") recap.gameDateTimeUTC = original.gameDateTimeUTC;
      if (path === "rescheduled") recap.gameDateTimeUTC = new Date(tipoff - 60_000).toISOString();
      if (path === "different-team") Object.assign(recap, { gameCode: "20261215/NYKHOU", homeTeam: team("HOU", 124), awayTeam: team("NYK", 119) });
      let count = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") return projection;
        if (pathname.endsWith("/scheduleLeagueV2.json")) {
          count++;
          if (path === "unavailable" || path === "producer-ahead-down") return new Response(null, { status: 403 });
          return raw(recap, path.endsWith("new") ? tipoff + 60 * 60_000 : path === "missing-clock" ? undefined : early);
        }
        return transport(input);
      });
      const cold = await (await import("./route")).GET(req(currentET));
      const games: ScheduleGame[] = (await cold.json()).data;
      expect(count).toBe(1);
      const valid = ["new", "rescheduled", "different-team", "producer-ahead-new"].includes(path);
      expect(games.filter(row => row.gameId === recap.gameId)).toMatchObject(valid ? [recap] : []);
      if (!valid) expect(cold.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it.each(["old", "new", "unavailable", "skew-old", "skew-new", "skew-unavailable", "skew-detailed"] as const)(
    "keeps the original overtime bound even after a legitimate stripped correction (%s)", async path => {
      const tipoff = Date.parse(currentTipoff), interval = 2 * 60 * 60_000 + 1000;
      const first = tipoff + 59 * 60_000, second = first + interval;
      const detailed = doubleOvertime();
      const stripped = { ...todayGood, homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) };
      const old = { ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) };
      const raw = (row: ScheduleGame, at: number) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
        gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] } },
      { headers: { Date: new Date(at).toUTCString(), Age: String((Date.now() - at) / 1000) } });
      const project = async (at: number, row: ScheduleGame, minutes: number) => {
        vi.setSystemTime(at);
        vi.stubGlobal("fetch", async () => raw(row, tipoff + minutes * 60_000));
        return (await import("@/app/api/schedule-slim/route")).GET(new Request("https://example.test/api/schedule-slim"));
      };
      expect((await project(first, detailed, 59)).status).toBe(200);
      const lastValid = path === "skew-detailed" ? detailed : stripped;
      expect((await project(second, lastValid, 60)).status).toBe(200);
      const wire = await project(second + interval, old, 49);
      expect(wire.status).toBe(503);
      expect(wire.headers.get(observationHeader)).toBe(String(second));
      const snapshot = await wire.clone().json();
      const retained = snapshot.dates as ScheduleDate[];
      expect(retained.flatMap(day => day.games.filter(row => row.gameId === stripped.gameId))).toMatchObject([lastValid]);
      expect(snapshot).not.toHaveProperty("prematureFinalGames");
      expect(snapshot).not.toHaveProperty("overtimeFloors");
      expect(snapshot.overtimeLimits).toEqual(lastValid === detailed ? undefined : [{
        gameDate: "12/15/2026 00:00:00", gameId: stripped.gameId, gameDateTimeUTC: currentTipoff,
        homeTeamId: stripped.homeTeam.teamId, awayTeamId: stripped.awayTeam.teamId, overtimeCount: 2,
      }]);
      if (path.startsWith("skew-")) vi.setSystemTime(Date.now() - 2000);
      vi.resetModules();
      settings.officialDown = settings.espnDown = true;
      let count = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") return wire;
        if (pathname.endsWith("/scheduleLeagueV2.json")) {
          count++;
          return path.endsWith("unavailable") ? new Response(null, { status: 403 })
            : raw(old, tipoff + (path.endsWith("new") ? 61 : 49) * 60_000);
        }
        return transport(input);
      });
      const cold = await (await import("./route")).GET(req(currentET));
      const games: ScheduleGame[] = (await cold.json()).data;
      expect(count).toBe(1);
      expect(games.filter(row => row.gameId === stripped.gameId)).toMatchObject([path.endsWith("new") ? old : lastValid]);
      if (!path.endsWith("new")) {
        const feed = await (await import("@/lib/api")).getFullSchedule();
        expect((await import("@/lib/api")).getScheduleCoverage(feed)).toBeNull();
      }
    },
  );

  it.each(["detailed", "corrected"] as const)(
    "does not turn a positive %s result into permission to accept an older raw recap", async kind => {
      const tipoff = Date.parse(currentTipoff), first = tipoff + 59 * 60_000;
      const published = first + 2 * 60 * 60_000 + 1000;
      const initial = doubleOvertime();
      const changed = { ...todayGood, homeTeam: team("BOS", 121), awayTeam: team("LAL", 117) };
      const raw = (row: ScheduleGame, minutes: number) => {
        const at = tipoff + minutes * 60_000;
        return Response.json({ leagueSchedule: { seasonYear: "2026-27",
          gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] } },
        { headers: { Date: new Date(at).toUTCString(), Age: String((Date.now() - at) / 1000) } });
      };
      const project = async (at: number, row: ScheduleGame, minutes: number) => {
        vi.setSystemTime(at);
        vi.stubGlobal("fetch", async () => raw(row, minutes));
        return (await import("@/app/api/schedule-slim/route")).GET(new Request("https://example.test/api/schedule-slim"));
      };
      expect((await project(first, initial, 59)).status).toBe(200);
      const confirmed = kind === "corrected" ? changed : initial;
      const wire = await project(published, confirmed, 60);
      expect(wire.status).toBe(200);
      expect(wire.headers.get(observationHeader)).toBe(String(published));
      const snapshot = await wire.json();
      expect(snapshot.overtimeLimits?.[0]?.overtimeCount).toBe(kind === "corrected" ? 2 : undefined);
      const old = { ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) };
      for (const clock of ["current", "ahead", "missing", "bad"] as const) {
        for (const source of [49, 61]) {
          vi.resetModules();
          vi.setSystemTime(published - (clock === "ahead" ? 2000 : 0));
          settings.officialDown = settings.espnDown = true;
          const headers = new Headers();
          if (clock !== "missing") headers.set(observationHeader, clock === "bad" ? "not-a-clock" : String(published));
          let direct = 0;
          vi.stubGlobal("fetch", async (input: string | URL) => {
            const pathname = new URL(input).pathname;
            if (pathname === "/api/schedule-slim") return Response.json(snapshot, { headers });
            if (pathname.endsWith("/scheduleLeagueV2.json")) { direct++; return raw(old, source); }
            return transport(input);
          });
          const result = await (await import("./route")).GET(req(currentET, newYork));
          const games: ScheduleGame[] = (await result.json()).data;
          const rows = games.filter(row => row.gameId === old.gameId);
          expect(direct).toBe(clock === "current" ? 0 : 1);
          if (clock === "current") expect(rows).toMatchObject([confirmed]);
          else if (source === 61) expect(rows).toMatchObject([old]);
          else {
            // The invalid projection clock cannot authenticate a score.
            expect(rows, clock).toEqual([]);
            expect(result.headers.get("Cache-Control")).toBe("no-store");
          }
        }
      }
    },
  );

  it.each(["joins", "cached", "corrected", "partial", "offset", "other"] as const)(
    "checks a raw reader against a late exact projection before publishing the day (%s)", async path => {
      const tipoff = Date.parse(currentTipoff);
      vi.setSystemTime(tipoff + 65 * 60_000);
      const raw = (row: ScheduleGame, minutes: number) => {
        const at = tipoff + minutes * 60_000;
        return Response.json({ leagueSchedule: { seasonYear: "2026-27",
          gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] } },
        { headers: { Date: new Date(at).toUTCString(), Age: String((Date.now() - at) / 1000) } });
      };
      const offset = currentTipoff.replace("Z", "+00:00");
      const slim = () => new Request("https://example.test/api/schedule-slim");
      vi.stubGlobal("fetch", async () => raw({ ...doubleOvertime(), gameDateTimeUTC: offset }, 49));
      const negative = await (await import("@/app/api/schedule-slim/route")).GET(slim());
      expect(negative.status).toBe(503);
      expect((await negative.clone().json()).prematureFinalGames).toMatchObject([{ gameId: todayGood.gameId, overtimeCount: 2 }]);
      vi.resetModules();
      const game = { ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) };
      if (path === "partial") game.gameDateTimeUTC = offset;
      if (path === "offset") game.gameDateTimeUTC = new Date(tipoff - 60_000).toISOString();
      if (path === "other") Object.assign(game, { gameCode: "20261215/NYKHOU", homeTeam: team("HOU", 124), awayTeam: team("NYK", 119) });
      const rawStart = Promise.withResolvers<void>(), rawEnd = Promise.withResolvers<void>();
      const slimStart = Promise.withResolvers<void>(), slimEnd = Promise.withResolvers<void>();
      let reads = 0;
      settings.officialDown = settings.espnDown = true;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") {
          slimStart.resolve(); await slimEnd.promise;
          return negative;
        }
        if (pathname.endsWith("/scheduleLeagueV2.json")) {
          reads++; rawStart.resolve(); await rawEnd.promise;
          return raw(game, path === "corrected" ? 61 : 49);
        }
        return transport(input);
      });
      const background = (await import("@/app/api/schedule-slim/route")).GET(slim());
      await rawStart.promise;
      const { GET } = await import("./route");
      const dayRead = GET(req(currentET, newYork));
      await slimStart.promise;
      if (path === "joins") {
        slimEnd.resolve();
        for (let i = 0; i < 3; i++) await new Promise<void>(setImmediate);
      }
      rawEnd.resolve();
      await background;
      slimEnd.resolve();
      const first = await dayRead;
      for (const response of [first, await GET(req(currentET, newYork))]) {
        const games: ScheduleGame[] = (await response.json()).data;
        const keep = path === "corrected" || path === "offset" || path === "other";
        expect(games.filter(row => row.gameId === game.gameId)).toMatchObject(keep ? [game] : []);
        if (!keep) expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
      expect(reads).toBe(1);
    },
  );

  it.each(["replay", "stripped", "unavailable", "ordered", "aged", "partial"] as const)(
    "does not discard the original confirmed overtime when an undated raw replay arrives (%s)", async path => {
      const at = Date.parse(currentTipoff) + 59 * 60_000;
      const verified = doubleOvertime();
      const calendar = (row: ScheduleGame, headers?: HeadersInit) => Response.json({
        leagueSchedule: { seasonYear: "2026-27", gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [row] }] },
      }, { headers });
      const slim = () => new Request("https://example.test/api/schedule-slim");
      vi.setSystemTime(at);
      vi.stubGlobal("fetch", async () => calendar(verified, { Date: new Date(at).toUTCString() }));
      const { GET: read } = await import("@/app/api/schedule-slim/route");
      expect((await read(slim())).status).toBe(200);
      vi.setSystemTime(at + 2 * 60 * 60_000 + 1000);
      vi.stubGlobal("fetch", async () => new Response(null, { status: 403 }));
      const expired = await read(slim());
      expect(expired.status).toBe(503);
      expect(expired.headers.get(observationHeader)).toBe(String(at));
      const body = await expired.clone().json();
      expect(body.prematureFinalGames).toBeUndefined();
      expect(body.overtimeLimits).toBeUndefined();
      vi.resetModules();
      settings.officialDown = settings.espnDown = true;
      let count = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") return expired;
        if (pathname.endsWith("/scheduleLeagueV2.json")) {
          count++;
          if (path === "unavailable") return new Response(null, { status: 403 });
          if (path === "aged") return calendar(verified, { Age: "0" });
          if (path === "ordered") return calendar(verified, { Date: new Date(at + 120_000).toUTCString() });
          if (path === "stripped") return calendar({ ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) });
          if (path === "partial") return calendar({ ...verified, gameDateTimeUTC: currentTipoff.replace("Z", "+00:00") });
          return calendar(verified);
        }
        return transport(input);
      });
      const { GET } = await import("./route");
      const result = await GET(req(currentET, newYork));
      const games: ScheduleGame[] = (await result.json()).data;
      expect(games.filter(row => row.gameId === verified.gameId)).toMatchObject([verified]);
      const cold = await (await import("@/app/api/schedule-slim/route")).GET(slim());
      expect(cold.status).toBe(path === "ordered" ? 200 : 503);
      expect(cold.headers.get(observationHeader)).toBe(String(path === "ordered" ? Date.now() : at));
      expect(count).toBe(1);
    },
  );

  it.each([
    ["dated", "live"], ["dated", "final"], ["undated", "live"], ["undated", "final"],
    ["stripped", "final"], ["failed", "final"], ["unchanged", "live"], ["bad-clock", "live"],
    ["aged-live", "live"], ["impossible", "final"],
    ["game-clock", "live"], ["same-second", "live"], ["halftime", "live"], ["dated-replay", "live"],
    ["stripped-replay", "final"], ["duplicate", "final"], ["rescheduled", "scheduled"], ["new-game", "scheduled"],
    ["omitted", "scheduled"],
  ] as const)("uses a neighboring %s raw update without relabeling a confirmed double overtime (%s)", async (mode, nextStatus) => {
    const tipoff = Date.parse(currentTipoff), at = tipoff + 59 * 60_000;
    const received = at + 2 * 60 * 60_000 + 1000;
    const confirmed = doubleOvertime();
    const alreadyLive = mode === "game-clock" || mode === "same-second" || mode === "halftime" || mode === "dated-replay";
    const neighbor = { ...todayGood, gameId: "0022600358", gameCode: "20261215/NYKHOU",
      gameDateTimeUTC: new Date(at + (alreadyLive ? -5 : mode === "impossible" ? 115 : nextStatus === "scheduled" ? 180 : 5) * 60_000).toISOString(),
      gameStatus: alreadyLive ? 2 : 1, gameStatusText: alreadyLive ? "Q2 4:45" : "Scheduled",
      homeTeam: team("HOU", alreadyLive ? 42 : 0), awayTeam: team("NYK", alreadyLive ? 39 : 0) };
    const update = nextStatus === "scheduled" ? { ...neighbor,
      gameDateTimeUTC: mode === "rescheduled" ? new Date(at + 4 * 60 * 60_000).toISOString() : neighbor.gameDateTimeUTC,
    } : { ...neighbor, gameStatus: nextStatus === "live" ? 2 : 3,
      gameStatusText: nextStatus === "live" ? (mode === "same-second" ? neighbor.gameStatusText : mode === "halftime" ? "Halftime" : "Q2 4:00") : "Final",
      homeTeam: team("HOU", nextStatus === "live" ? (mode === "same-second" ? 43 : 42) : 112),
      awayTeam: team("NYK", nextStatus === "live" ? 39 : 103),
    };
    const original = mode === "new-game" ? [confirmed] : [confirmed, neighbor];
    const withoutPeriods = { ...todayGood, homeTeam: team("BOS", 124), awayTeam: team("LAL", 119) };
    const conflicting = { ...todayGood, gameCode: "20261215/NYKHOU", homeTeam: team("HOU", 137), awayTeam: team("NYK", 133) };
    const refreshed = mode === "unchanged" || mode === "dated-replay" ? original : [
      ...(mode === "duplicate" ? [conflicting] : []),
      mode === "stripped" || mode === "stripped-replay" ? withoutPeriods : confirmed,
      ...(mode === "omitted" ? [] : [mode === "stripped-replay" ? neighbor : update]),
    ];
    const raw = (games: ScheduleGame[], headers?: HeadersInit) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
      gameDates: [{ gameDate: "12/15/2026 00:00:00", games }] } }, { headers });
    const initialHeaders = { Date: new Date(at).toUTCString(), Age: "0" };
    const freshHeaders: HeadersInit | undefined = mode === "dated" || mode === "dated-replay" ? { Date: new Date(received).toUTCString(), Age: "0" }
      : mode === "bad-clock" ? { Date: new Date(received).toUTCString(), Age: "bad age" }
      : mode === "aged-live" ? { Age: "31" } : undefined;
    const failure = () => new Response(null, { status: 403 });
    const reply = () => mode === "failed" ? failure() : raw(refreshed, freshHeaders);
    const slim = () => new Request("https://example.test/api/schedule-slim");
    vi.setSystemTime(at);
    vi.stubGlobal("fetch", async () => raw(original, initialHeaders));
    const { GET: read } = await import("@/app/api/schedule-slim/route");
    expect((await read(slim())).status).toBe(200);
    vi.setSystemTime(received);
    vi.stubGlobal("fetch", reply);
    const projected = await read(slim());
    const saved = await projected.clone().json();
    const changed = mode !== "failed" && mode !== "unchanged" && mode !== "stripped-replay";
    const suppress = mode === "bad-clock" || mode === "aged-live" || mode === "impossible";
    const expectedNeighbor = changed && mode !== "dated-replay" ? update : neighbor;
    const picked = (dates: ScheduleDate[], gameId: string) => dates.flatMap(day => day.games.filter(row => row.gameId === gameId));
    expect(projected.status).toBe(changed ? 200 : 503);
    expect(projected.headers.get(observationHeader)).toBe(String(changed ? received : at));
    if (!changed) expect(projected.headers.get("Cache-Control")).toBe("no-store");
    expect(picked(saved.dates, confirmed.gameId)).toMatchObject([confirmed]);
    expect(picked(saved.dates, neighbor.gameId)).toMatchObject(mode === "impossible" || mode === "omitted" ? [] : [expectedNeighbor]);
    if (mode === "bad-clock" || mode === "aged-live") expect(saved.liveObservedAt).toBeNull();
    vi.resetModules();
    settings.officialDown = settings.espnDown = true;
    let rawReads = 0;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const pathname = new URL(input).pathname;
      if (pathname === "/api/schedule-slim") return projected;
      if (pathname.endsWith("/scheduleLeagueV2.json")) { rawReads++; return reply(); }
      return transport(input);
    });
    const response = await (await import("./route")).GET(req(currentET, newYork));
    const body = await response.json();
    expect(body.data.find((row: ScheduleGame) => row.gameId === confirmed.gameId)).toMatchObject(confirmed);
    const shownNeighbor = body.data.find((row: ScheduleGame) => row.gameId === neighbor.gameId);
    if (mode === "omitted") expect(shownNeighbor).toBeUndefined();
    else if (suppress || (!changed && alreadyLive)) {
      expect(shownNeighbor).toBeUndefined();
      if (mode === "bad-clock" || mode === "aged-live") expect(body.retryLive).toBe(true);
      expect(body).not.toHaveProperty("liveObservations");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    } else expect(shownNeighbor).toMatchObject(expectedNeighbor);
    expect(rawReads).toBe(changed ? 0 : 1);
    if (changed && nextStatus === "live" && !suppress) expect(body.liveObservations[neighbor.gameId]).toEqual({ source: "schedule", observedAt: received });
  });

  it.each(["hide", "show", "relayed", "stronger", "no-clock", "tentative", "definite"] as const)(
    "keeps each game's own evidence when the next undated slate changes (%s)", async mode => {
      const tip = Date.parse("2027-04-25T17:00:00Z"), first = tip + 59 * 60_000;
      const game = { ...doubleOvertime(), gameId: "0042601251", gameCode: "20270425/LALBOS",
        gameDateTimeUTC: new Date(tip).toISOString() };
      const neighbor = { ...todayGood, gameId: "0042601241", gameCode: "20270425/NYKHOU",
        gameDateTimeUTC: new Date(tip + 5 * 3600_000).toISOString(), gameStatus: 1, gameStatusText: "TBD",
        homeTeam: team("HOU", 0), awayTeam: team("NYK", 0) };
      const gameDate = "04/25/2027 00:00:00";
      const testNavigation = mode === "tentative" || mode === "definite";
      const flagOnly = testNavigation || mode === "hide" || mode === "show";
      const marker = { gameId: game.gameId, gameDateTimeUTC: game.gameDateTimeUTC.replace("Z", "+00:00"), gameDate,
        homeTeamId: game.homeTeam.teamId, awayTeamId: game.awayTeam.teamId, overtimeCount: mode === "stronger" ? 3 : 2 };
      const { getRawScheduleDates, getGamesByDate } = await import("@/lib/api");
      for (const next of [false, true]) {
        vi.setSystemTime(first + (next ? 7201_000 : 0));
        const other = { ...neighbor, ifNecessary: next ? mode === "hide" || mode === "tentative" : mode === "show" || mode === "definite",
          gameStatusText: testNavigation || (!flagOnly && next) ? "Scheduled" : "TBD" };
        const headers = next || mode === "no-clock" ? undefined : { Date: new Date(first).toUTCString() };
        vi.stubGlobal("fetch", async () => Response.json({ leagueSchedule: { seasonYear: "2026-27",
          gameDates: [{ gameDate, games: [game, other] }] } }, { headers }));
        await getRawScheduleDates({ rejected: next && !flagOnly ? [marker] : [], positive: [] });
        const visible = await getGamesByDate("2027-04-25");
        if (testNavigation) {
          settings.officialDown = settings.espnDown = true;
          vi.stubGlobal("fetch", transport);
          const empty = await (await import("./route")).GET(req("2027-04-24", newYork));
          expect((await empty.json()).navigation.nextScheduledDate).toBe(other.ifNecessary ? null : "2027-04-25");
        }
        expect(visible.filter(row => row.gameId === neighbor.gameId)).toMatchObject(other.ifNecessary && !testNavigation ? [] : [other]);
        const rejected = next && (mode === "stronger" || mode === "no-clock");
        expect(visible.filter(row => row.gameId === game.gameId)).toMatchObject(rejected ? [] : [game]);
      }
    },
  );

  const replayModes = ["missing", "explicit", "space", "case", "type", "flag-on", "flag-off", "padded", "tenths"];
  it.each([...replayModes, "hide", "show", "both-live", "score", "clock", "dated", "aged"])(
    "does not give an unchanged live row a neighboring fixture's undated clock (%s)", async mode => {
      const tip = Date.parse("2027-04-25T17:00:00Z"), first = tip + 60 * 60_000, later = first + 7201_000;
      const box = { ...doubleOvertime(), gameId: "0042601251", gameCode: "20270425/LALBOS",
        gameDateTimeUTC: new Date(tip).toISOString() };
      const ongoing = { ...todayGood, gameId: "0042601242", gameCode: "20270425/GSWBKN",
        gameDateTimeUTC: new Date(first - 20 * 60_000).toISOString(), gameStatus: 2, gameStatusText: "Q2 2:15",
        ifNecessary: mode === "flag-off",
        homeTeam: team("BKN", 42), awayTeam: team("GSW", 39) };
      const fixture = { ...todayGood, gameId: "0042601241", gameCode: "20270425/NYKHOU",
        gameDateTimeUTC: new Date(first + (mode === "both-live" ? 90 : 240) * 60_000).toISOString(),
        gameStatus: 1, gameStatusText: "TBD", homeTeam: team("HOU", 0), awayTeam: team("NYK", 0) };
      const standby = mode === "show" ? { ...fixture, ifNecessary: true }
        : mode === "missing" ? { ...fixture, ifNecessary: false } : fixture;
      const updated = mode === "hide" || mode === "aged" ? { ...fixture, ifNecessary: true }
        : mode === "explicit" ? { ...fixture, ifNecessary: false }
        : mode === "both-live" ? { ...fixture, gameStatus: 2, gameStatusText: "Q1 3:59",
          homeTeam: team("HOU", 21), awayTeam: team("NYK", 14) } : fixture;
      const statuses: Record<string, string> = {
        space: "  Q2   2:15 ", case: "q2 2:15", padded: "Q2 02:15", tenths: "Q2 2:15.0", clock: "Q2 1:45",
      };
      const live = { ...ongoing, ifNecessary: mode === "flag-on", gameStatusText: statuses[mode] ?? ongoing.gameStatusText,
        homeTeam: { ...ongoing.homeTeam, score: mode === "type" ? "42" : mode === "score" ? 43 : 42 } };
      const raw = (original: boolean) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
        gameDates: [{ gameDate: "04/25/2027 00:00:00", games: [box, original ? standby : updated, original ? ongoing : live] }] } },
        { headers: original || mode === "dated" ? { Date: new Date(original ? first : later).toUTCString(), Age: "0" }
          : mode === "aged" ? { Age: "7200" } : undefined });
      const slim = () => new Request("https://example.test/api/schedule-slim");
      const { GET: read } = await import("@/app/api/schedule-slim/route");
      vi.setSystemTime(first);
      vi.stubGlobal("fetch", async () => raw(true));
      expect((await read(slim())).status).toBe(200);
      vi.setSystemTime(later);
      vi.stubGlobal("fetch", async () => raw(false));
      const wire = await read(slim());
      const replay = replayModes.includes(mode);
      expect(wire.status).toBe(replay ? 503 : 200);
      expect(wire.headers.get(observationHeader)).toBe(String(replay ? first : later));
      const show = mode === "score" || mode === "clock" || mode === "dated";
      const { getGamesByDate } = await import("@/lib/api");
      expect((await getGamesByDate("2027-04-25")).some(g => g.gameId === ongoing.gameId)).toBe(show);
      vi.resetModules();
      settings.officialDown = settings.espnDown = true;
      let rawReads = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const path = new URL(input).pathname;
        if (path === "/api/schedule-slim") return wire;
        if (path.endsWith("/scheduleLeagueV2.json")) { rawReads++; return raw(false); }
        return transport(input);
      });
      const response = await (await import("./route")).GET(req("2027-04-25", newYork));
      const body = await response.json(), pick = (id: string) => body.data.filter((g: ScheduleGame) => g.gameId === id);
      expect(rawReads).toBe(replay ? 1 : 0);
      expect(pick(box.gameId)).toMatchObject([box]);
      expect(pick(fixture.gameId)).toHaveLength(mode === "hide" || mode === "aged" ? 0 : 1);
      expect(pick(ongoing.gameId)).toMatchObject(show ? [live] : []);
      if (mode === "both-live") {
        expect(pick(fixture.gameId)).toMatchObject([updated]);
        expect(body.liveObservations).toEqual({ [fixture.gameId]: { source: "schedule", observedAt: later } });
      }
      if (!show) {
        expect(body.retryLive).toBe(true);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    },
  );

  it.each(["none", "age", "invalid", "dated"] as const)("allows a valid game to return after a raw-slate omission with %s clock", async clock => {
    const tipoff = Date.parse(currentTipoff), at = tipoff + 59 * 60_000, interval = 2 * 60 * 60_000 + 1000;
    const confirmed = doubleOvertime();
    const neighbor = { ...todayGood, gameId: "0022600358", gameCode: "20261215/NYKHOU",
      homeTeam: team("HOU", 112), awayTeam: team("NYK", 103) };
    const raw = (games: ScheduleGame[], headers?: HeadersInit) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
      gameDates: [{ gameDate: "12/15/2026 00:00:00", games }] } }, { headers });
    const skim = () => new Request("https://example.test/api/schedule-slim");
    const dated = (stamp: number) => ({ Date: new Date(stamp).toUTCString(), Age: "0" });
    const picked = (dates: ScheduleDate[]) => dates.flatMap(day => day.games.filter(row => row.gameId === confirmed.gameId));
    vi.setSystemTime(at);
    vi.stubGlobal("fetch", async () => raw([confirmed, neighbor], dated(at)));
    const { GET: read } = await import("@/app/api/schedule-slim/route");
    const original = await read(skim());
    expect(picked((await original.json()).dates)).toMatchObject([confirmed]);
    vi.setSystemTime(at + interval);
    vi.stubGlobal("fetch", async () => raw([neighbor], dated(at + interval)));
    const omitted = await read(skim());
    expect(omitted.status).toBe(200);
    expect(picked((await omitted.json()).dates)).toEqual([]);
    const received = at + 2 * interval;
    vi.setSystemTime(received);
    const headers: HeadersInit | undefined = clock === "dated" ? dated(received) : clock === "age" ? { Age: "0" } : clock === "invalid" ? { Date: "bad date" } : undefined;
    vi.stubGlobal("fetch", async () => raw([confirmed, neighbor], headers));
    const recovery = await read(skim());
    expect(recovery.status).toBe(200);
    expect(recovery.headers.get(observationHeader)).toBe(String(received));
    expect(picked((await recovery.clone().json()).dates)).toMatchObject([confirmed]);
    vi.resetModules();
    settings.officialDown = settings.espnDown = true;
    vi.stubGlobal("fetch", async (input: string | URL) =>
      new URL(input).pathname === "/api/schedule-slim" ? recovery : transport(input));
    const result = await (await import("./route")).GET(req(currentET, newYork));
    expect((await result.json()).data).toEqual(expect.arrayContaining([expect.objectContaining({ gameId: confirmed.gameId, gameStatus: 3 })]));
    expect(calls("/scheduleLeagueV2.json")).toHaveLength(0);
  });

  it.each(["absent", "replay", "advanced", "dated"] as const)("only clocks a live frame with independent evidence in a mixed reply (%s)", async mode => {
    const seenAgain = mode !== "absent";
    const tipoff = Date.parse(currentTipoff), at = tipoff + 59 * 60_000;
    const receive = at + 2 * 60 * 60_000 + 1000;
    const confirmed = doubleOvertime();
    const waiting = { ...todayGood, gameId: "0022600358", gameCode: "20261215/NYKHOU", gameStatus: 1,
      gameStatusText: "Scheduled", gameDateTimeUTC: new Date(at + 60_000).toISOString(),
      homeTeam: team("HOU", 0), awayTeam: team("NYK", 0) };
    const previousLive = { ...leagueGame, gameId: "0022600359", gameCode: "20261215/LALBOS",
      gameDateTimeUTC: new Date(at - 12 * 60_000).toISOString() };
    const update = { ...waiting, gameStatus: 3, gameStatusText: "Final", homeTeam: team("HOU", 112), awayTeam: team("NYK", 103) };
    const raw = (games: ScheduleGame[], headers?: HeadersInit) => Response.json({ leagueSchedule: { seasonYear: "2026-27",
      gameDates: [{ gameDate: "12/15/2026 00:00:00", games }] } }, { headers });
    const request = () => new Request("https://example.test/api/schedule-slim");
    vi.setSystemTime(at);
    vi.stubGlobal("fetch", async () => raw([confirmed, waiting, previousLive], { Date: new Date(at).toUTCString() }));
    const { GET: project } = await import("@/app/api/schedule-slim/route");
    const prior = await project(request());
    expect((await prior.json()).dates.flatMap((date: ScheduleDate) => date.games)
      .find((row: ScheduleGame) => row.gameId === previousLive.gameId)).toMatchObject(previousLive);
    vi.setSystemTime(receive);
    const current = mode === "advanced" ? { ...previousLive, gameStatusText: "Q3 2:40" } : previousLive;
    const fresh = mode === "advanced" || mode === "dated";
    vi.stubGlobal("fetch", async () => raw([confirmed, update, ...(seenAgain ? [current] : [])],
      mode === "dated" ? { Date: new Date(receive).toUTCString() } : undefined));
    const wire = await project(request());
    expect(wire.status).toBe(200);
    const incoming = await wire.clone().json();
    const dates: ScheduleDate[] = incoming.dates.filter((date: ScheduleDate) => date.gameDate === "12/15/2026 00:00:00");
    expect(dates.flatMap(date => date.games).map(row => row.gameId)).toEqual([
      confirmed.gameId, update.gameId, ...(seenAgain ? [previousLive.gameId] : []),
    ]);
    vi.resetModules();
    settings.officialDown = settings.espnDown = true;
    vi.stubGlobal("fetch", async (input: string | URL) =>
      new URL(input).pathname === "/api/schedule-slim" ? wire : transport(input));
    const response = await (await import("./route")).GET(req(currentET, newYork));
    const body = await response.json();
    expect(body.data).toMatchObject([confirmed, update, ...(fresh ? [current] : [])]);
    if (fresh) expect(body.liveObservations).toEqual({ [current.gameId]: { source: "schedule", observedAt: receive } });
    else expect(body).not.toHaveProperty("liveObservations");
    if (mode === "replay") {
      expect(incoming.liveObservedAt).toBeNull();
      expect(body.retryLive).toBe(true);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calls("/scheduleLeagueV2.json")).toHaveLength(0);
  });

  it.each(["unique", "contradictory", "different-opponent", "different-tipoff"] as const)(
    "does not infer extra periods from an ambiguous positive projection (%s)", async path => {
      const tipoff = Date.parse(currentTipoff), published = tipoff + 65 * 60_000;
      const periods = (scores: number[]) => scores.map((score, i) => ({ score, period: i + 1, periodType: "REGULAR" }));
      const regulation = { ...todayGood,
        homeTeam: { ...team("BOS", 124), periods: periods([31, 30, 31, 32]) },
        awayTeam: { ...team("LAL", 119), periods: periods([29, 29, 30, 31]) } };
      const alternate = { ...regulation };
      if (path === "different-opponent") Object.assign(alternate, { gameCode: "20261215/NYKHOU", homeTeam: team("HOU", 124), awayTeam: team("NYK", 119) });
      if (path === "different-tipoff") alternate.gameDateTimeUTC = new Date(tipoff - 60_000).toISOString();
      const detailed = doubleOvertime();
      const raw = (games: ScheduleGame[], minutes: number) => {
        const at = tipoff + minutes * 60_000;
        return Response.json({ leagueSchedule: { seasonYear: "2026-27",
          gameDates: [{ gameDate: "12/15/2026 00:00:00", games }] } },
        { headers: { Date: new Date(at).toUTCString(), Age: String((Date.now() - at) / 1000) } });
      };
      vi.setSystemTime(published);
      vi.stubGlobal("fetch", async () => raw(path === "unique" ? [detailed] : [alternate, detailed], 61));
      const wire = await (await import("@/app/api/schedule-slim/route")).GET(new Request("https://example.test/api/schedule-slim"));
      expect(wire.status).toBe(200);
      vi.resetModules(); vi.setSystemTime(published - 2000);
      settings.officialDown = settings.espnDown = true;
      let count = 0;
      vi.stubGlobal("fetch", async (input: string | URL) => {
        const pathname = new URL(input).pathname;
        if (pathname === "/api/schedule-slim") return wire;
        if (pathname.endsWith("/scheduleLeagueV2.json")) { count++; return raw([regulation], 49); }
        return transport(input);
      });
      const result = await (await import("./route")).GET(req(currentET, newYork));
      const games: ScheduleGame[] = (await result.json()).data;
      expect(count).toBe(1);
      expect(games.filter(row => row.gameId === regulation.gameId)).toMatchObject(path === "unique" ? [] : [regulation]);
      if (path === "unique") expect(result.headers.get("Cache-Control")).toBe("no-store");
    },
  );

  it.each(["regular", "overtime", "pregame", "corrected", "unrelated"] as const)(
    "does not reseed a nonfinal after a known independent schedule final (%s)", async path => {
      const tipoff = Date.parse(currentTipoff);
      vi.setSystemTime(tipoff + 61 * 60_000);
      const confirmed = path === "regular" ? todayGood : doubleOvertime();
      settings.espnDown = settings.officialDown = true;
      settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [confirmed] }];
      settings.scheduleObservedAt = Date.now() - 1000;
      const { GET } = await import("./route");
      expect((await (await GET(req(currentET))).json()).data).toMatchObject([confirmed]);

      settings.officialDown = false;
      settings.officialObservedAt = Date.now();
      const candidate = liveGame({ gameCode: todayGood.gameCode, gameId: path === "unrelated" ? "0022600354" : confirmed.gameId,
        gameTimeUTC: currentTipoff, homeTeam: team("BOS", 110), awayTeam: team("LAL", 109),
        ...(path === "pregame" ? { gameStatus: 1, gameStatusText: "7:00 PM ET" } : {}),
        ...(path === "corrected" ? { gameStatus: 3, gameStatusText: "Final" } : {}) });
      settings.officialGames = [candidate];
      const noZone = await (await GET(req(currentET, null))).json();
      const { default: HomeGames } = await import("@/components/HomeGames");
      const seed = (await HomeGames({ initialDate: currentET, initialIsToday: true })).props;
      if (path === "unrelated" || path === "corrected") {
        expect(noZone.data).toMatchObject([{ gameId: candidate.gameId, gameStatus: candidate.gameStatus, homeTeam: { score: 110 } }]);
        expect(seed.initialGames).toMatchObject([{ gameId: candidate.gameId, gameStatus: candidate.gameStatus }]);
      } else {
        expect(noZone.data).toMatchObject([confirmed]);
        expect(noZone.liveObservations).toBeUndefined();
        expect(seed.initialGames).toBeUndefined();
        expect(seed.initialLiveObservations).toBeUndefined();
        expect((await (await GET(req(currentET))).json()).data).toMatchObject([confirmed]);
      }
    },
  );

  it.each([49 * 60, 58 * 60 - 1, 58 * 60])("checks an actual double-overtime projection in a cold day route (%is)", async elapsed => {
    const at = Date.parse(currentTipoff) + elapsed * 1000;
    vi.setSystemTime(at);
    const final = doubleOvertime();
    const raw = vi.fn(async (input: string | URL) => {
      expect(new URL(input).pathname).toMatch(/scheduleLeagueV2[.]json$/);
      return Response.json({ leagueSchedule: { seasonYear: "2026-27",
        gameDates: [{ gameDate: "12/15/2026 00:00:00", games: [final] }] } },
        { headers: { Date: new Date(at).toUTCString(), Age: "0" } });
    });
    vi.stubGlobal("fetch", raw);
    const { GET: slim } = await import("@/app/api/schedule-slim/route");
    const relay = await slim(new Request("https://example.test/api/schedule-slim"));
    expect(raw).toHaveBeenCalledTimes(1);
    expect(relay.status).toBe(200);
    const payload = await relay.clone().json();
    const rows = payload.dates.flatMap((d: ScheduleDate) => d.games.filter(g => g.gameId === final.gameId));
    vi.resetModules();
    settings.officialDown = settings.espnDown = true;
    vi.stubGlobal("fetch", async (input: string | URL) =>
      new URL(input).pathname === "/api/schedule-slim" ? relay : transport(input));
    const { GET } = await import("./route");
    const response = await GET(req(currentET));
    expect(response.status).toBe(200);
    const body = await response.json();
    if (elapsed === 58 * 60) {
      expect(rows).toMatchObject([final]);
      expect(body.data).toMatchObject([{ gameId: final.gameId, gameStatus: 3, homeTeam: { score: 124 } }]);
    } else {
      expect(rows).toEqual([]);
      expect(payload.prematureFinalGames).toEqual([{ gameId: final.gameId, gameDateTimeUTC: currentTipoff,
        homeTeamId: final.homeTeam.teamId, awayTeamId: final.awayTeam.teamId, gameDate: "12/15/2026 00:00:00", overtimeCount: 2 }]);
      expect(body.data).toEqual([]);
      expect(body.planned.state).not.toBe("canonical");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calls("/scheduleLeagueV2.json")).toHaveLength(0);
  });

  it("does not let a tomorrow-dated board block the next correctly dated game on the same worker", async () => {
    const game = liveGame({ gameId: todayGood.gameId, gameCode: todayGood.gameCode, gameTimeUTC: currentTipoff });
    settings.officialDay = "2026-12-16";
    settings.officialGames = [game];
    settings.officialObservedAt = now;
    settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [{ ...game, gameDateTimeUTC: currentTipoff }] }];
    settings.espnDown = true;
    const { GET } = await import("./route");
    const first = await GET(req(currentET, null));
    expect((await first.json()).data).toEqual([]);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    settings.officialDay = currentET;
    settings.officialGames = [{ ...game, homeTeam: team("BOS",94) }];
    vi.setSystemTime(now + 1000);
    settings.officialObservedAt = Date.now();
    const next = await GET(req(currentET, null));
    expect(await next.json()).toMatchObject({
      data: [{ gameId: game.gameId, gameStatus: 2, homeTeam: { score: 94 } }],
      liveObservations: { [game.gameId]: { source: "scoreboard", observedAt: Date.now() } },
    });
    expect(next.headers.get("Cache-Control")).toBe("public, s-maxage=30");
  });

  it.each(["pre-tipoff", "wrong team"])("does not display a %s live observation through the day route or first paint", async reason => {
    const game = liveGame({ gameId: todayGood.gameId, gameCode: todayGood.gameCode, gameTimeUTC: new Date(now - 3_000).toISOString() });
    if (reason === "wrong team") game.homeTeam = { ...game.homeTeam, teamTricode: "NYK" };
    settings.officialGames = [game];
    settings.officialObservedAt = reason === "pre-tipoff" ? now - 5_000 : now;
    settings.schedule = [];
    settings.espnDown = true;
    const { GET } = await import("./route");
    const response = await GET(req(currentET, null));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.liveObservations).toBeUndefined();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    vi.doMock("@/components/HomeClient", () => ({ default: () => null }));
    try {
      const { default: HomeGames } = await import("@/components/HomeGames");
      const seed = (await HomeGames({ initialDate: currentET, initialIsToday: true })).props;
      expect(seed.initialGames).toBeUndefined();
      expect(seed.initialLiveObservations).toBeUndefined();
    } finally {
      vi.doUnmock("@/components/HomeClient");
    }
  });

  it.each(["wrong-code", "live-label", "contradictory-periods", "too-early", "valid-correction"] as const)(
    "distinguishes an invalid board from a timing conflict with an independent schedule (%s)", async reason => {
      const tipoff = Date.parse(currentTipoff);
      vi.setSystemTime(tipoff + (reason === "live-label" ? 125 : 90) * 60_000);
      settings.scheduleObservedAt = Date.now();
      settings.schedule = [{ gameDate: "12/15/2026 00:00:00", games: [todayGood] }];
      settings.espnDown = true;
      const board = liveGame({ ...todayGood, gameTimeUTC: currentTipoff });
      if (reason === "wrong-code") board.homeTeam = { ...team("BOS", 105), teamTricode: "NYK" };
      if (reason === "live-label") board.gameStatusText = "Q4 0:43";
      if (reason === "contradictory-periods") {
        board.gameStatusText = "Final/2OT";
        board.homeTeam = { ...board.homeTeam, periods: [{ period: 6, periodType: "OVERTIME", score: 9 }] };
      }
      if (reason === "valid-correction") board.homeTeam = team("BOS", 104);
      settings.officialObservedAt = reason === "too-early" ? tipoff + 47 * 60_000 : Date.now();
      settings.officialGames = [board];
      const { GET } = await import("./route");
      const response = await GET(req(currentET));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.liveObservations).toBeUndefined();
      if (reason === "too-early") {
        expect(body.data).toEqual([]);
        expect(body.retryLive).toBe(true);
      } else {
        expect(body.data).toMatchObject([{ gameId: todayGood.gameId, gameStatus: 3, gameStatusText: "Final",
          homeTeam: { teamTricode: "BOS", score: reason === "valid-correction" ? 104 : 105 },
          awayTeam: { teamTricode: "LAL", score: 98 } }]);
        expect(body.retryLive).toBeUndefined();
        expect(calls("site.api.espn.com")).toHaveLength(0);
      }
      if (reason !== "valid-correction") expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
      expect(calls("/api/schedule-slim")).toHaveLength(1);
    },
  );

  it("leaves a verified final unchanged and keeps another valid official terminal in a zoned response",async()=>{
    vi.setSystemTime(Date.parse("2026-12-15T06:10:00Z"));
    const distinct=liveGame({gameId:"0022600352",gameCode:"20261215/NYKHOU",gameTimeUTC:currentTipoff,
      gameStatus:3,gameStatusText:"Final/2OT",homeTeam:team("HOU",124),awayTeam:team("NYK",119)});
    settings.schedule=[slate([officialGood])];
    settings.officialGames=[officialDispute(),distinct];
    const {GET}=await import("./route");
    const result=await GET(req(currentET,"Asia/Singapore"));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({data:[
      {gameId:officialGood.gameId,gameStatus:3,gameStatusText:"Final",homeTeam:{score:105},awayTeam:{score:98}},
      {gameId:distinct.gameId,gameStatus:3,gameStatusText:"Final/2OT",homeTeam:{score:124},awayTeam:{score:119}},
    ]});
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it.each([now, now + 60 * 60_000])("does not legitimize a schedule observed just after tipoff on first receipt at %i", async received => {
    vi.setSystemTime(received);
    settings.schedule=[{gameDate:"12/15/2026 00:00:00",games:[todayGood]}];
    settings.officialGames=[todayDispute];
    settings.espnDown=true;
    const {GET}=await import("./route");
    const result=await GET(req(currentET,null));
    const body=await result.json();
    expect(body.data).toEqual([]);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/api/schedule-slim")).toHaveLength(1);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
  });

  it.each(["date", "age", "both", "valid"])("honors a raw schedule's first provable time (%s)",async source=>{
    const received=now+60*60_000;
    vi.setSystemTime(received);
    const early=now-30_000;
    const headers=new Headers();
    if (source!=="age") headers.set("Date",new Date(source==="valid" ? received : early).toUTCString());
    if (source==="age" || source==="both") headers.set("Age",String((received-early)/1000));
    const raw={leagueSchedule:{seasonYear:"2026-27",gameDates:[{gameDate:"12/15/2026 00:00:00",games:[todayGood]}]}};
    const calendar=vi.fn(async (input:string|URL)=>{
      const path=new URL(input).pathname;
      if (path.endsWith("/scheduleLeagueV2.json")) return Response.json(raw,{headers});
      if (path==="/api/schedule-slim" || path.endsWith("/todaysScoreboard_00.json")) return new Response(null,{status:403});
      if (new URL(input).hostname==="site.api.espn.com") return new Response(null,{status:403});
      throw new Error("Unexpected calendar fixture URL");
    });
    vi.stubGlobal("fetch",calendar);
    const {GET}=await import("./route");
    const result=await GET(req(currentET,newYork));
    const body=await result.json();
    if (source==="valid") expect(body.data).toMatchObject([{gameId:todayGood.gameId,gameStatus:3,homeTeam:{score:105},awayTeam:{score:98}}]);
    else {
      expect(body.data).toEqual([]);
      expect(result.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(calendar.mock.calls.filter(([url])=>String(url).includes("/scheduleLeagueV2.json"))).toHaveLength(1);
  });

  it.each([newYork, "Asia/Shanghai", null])("retains a separate final but never shares a disputed slate (%s)", async zone => {
    const valid={...officialGood,gameId:"0022600352",gameCode:"20261215/NYKHOU",
      gameDateTimeUTC:"2026-12-15T05:00:00Z",homeTeam:team("HOU",124),awayTeam:team("NYK",119)};
    const current={gameDate:"12/15/2026 00:00:00",games:[valid]};
    const received=zone===null ? Date.parse("2026-12-17T12:00:00Z") : now+60*60_000;
    vi.setSystemTime(received);
    const fetcher=vi.fn(async(input:string|URL)=>{
      const url=new URL(input);
      if (url.pathname==="/api/schedule-slim") return Response.json({
        ...projection,seasonYear:"2026",coverage:{season:"2026-27",source:"nba-schedule"},dates:[current],
        prematureFinalGames:[{gameId:todayGood.gameId,gameDateTimeUTC:todayGood.gameDateTimeUTC,
          homeTeamId:todayGood.homeTeam.teamId,awayTeamId:todayGood.awayTeam.teamId,gameDate:current.gameDate}],
      }, {headers:{[observationHeader]:String(received)}});
      return new Response(null,{status:403});
    });
    vi.stubGlobal("fetch",fetcher);
    const {GET}=await import("./route");
    const result=await GET(req(currentET,zone));
    const body=await result.json();
    expect(body.data).toMatchObject([{gameId:valid.gameId,gameStatus:3,homeTeam:{score:124},awayTeam:{score:119}}]);
    expect(body).not.toHaveProperty("retryLive");
    expect(body).not.toHaveProperty("prematureFinalGames");
    expect(fetcher.mock.calls.filter(([url])=>String(url).includes("todaysScoreboard_00.json"))).toHaveLength(zone===null ? 0 : 1);
    expect(fetcher).toHaveBeenCalledTimes(zone===null ? 1 : 2);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
  });

  it("keeps a rejected raw origin bound across a projection and a fresh worker", async () => {
    const received=now+60*60_000;
    vi.setSystemTime(received);
    const day={gameDate:"12/15/2026 00:00:00",games:[todayGood]};
    const raw={leagueSchedule:{seasonYear:"2026-27",gameDates:[day]}};
    const producer=vi.fn(async () => Response.json(raw,{headers:{Age:"3630"}}));
    vi.stubGlobal("fetch",producer);
    const api=await import("@/lib/api");
    const {observedAt,...feed}=await api.getCachedScheduleFeed();
    expect(producer).toHaveBeenCalledTimes(1);
    expect(observedAt).toBe(received);
    vi.resetModules();
    const consumer=vi.fn(async (input:string|URL)=>{
      if (new URL(input).pathname==="/api/schedule-slim") {
        return Response.json({...feed,...projection},{headers:{[observationHeader]:String(observedAt)}});
      }
      return new Response(null,{status:403});
    });
    vi.stubGlobal("fetch",consumer);
    const {GET}=await import("./route");
    const response=await GET(req(currentET,newYork));
    expect((await response.json()).data).toEqual([]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(consumer.mock.calls.filter(([url])=>String(url).includes("scheduleLeagueV2"))).toHaveLength(0);
  });

  it("checks its existing schedule rather than taking an unzoned current false final as authoritative",async()=>{
    // Keep this a genuine positive: the projection as well as its receipt
    // must be late enough for the scheduled regulation game to have ended.
    vi.setSystemTime(now+60*60_000);
    settings.scheduleObservedAt=Date.now()-30_000;
    settings.schedule=[{gameDate:"12/15/2026 00:00:00",games:[todayGood]}];
    settings.officialGames=[todayDispute];
    const {GET}=await import("./route");
    const result=await GET(req(currentET,null));
    const body=await result.json();
    expect(body.data).toMatchObject([{gameId:todayGood.gameId,gameStatus:3,gameStatusText:"Final",homeTeam:{score:105},awayTeam:{score:98}}]);
    expect(body).not.toHaveProperty("retryLive");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/api/schedule-slim")).toHaveLength(1);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it.each([currentTipoff,"not a tipoff"])("does not serve a certified empty date for a rejected terminal (%s)",async disputedTime=>{
    settings.schedule=[slate([officialGood]),{gameDate:"12/15/2026 00:00:00",games:[]}];
    settings.officialGames=[{...todayDispute,gameTimeUTC:disputedTime}];
    settings.espnDown=true;
    const {GET}=await import("./route");
    const result=await GET(req(currentET,newYork));
    const body=await result.json();
    expect(body).toMatchObject({data:[],espn:{state:"unavailable"}});
    expect(body).not.toHaveProperty("retryLive");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/api/schedule-slim")).toHaveLength(1);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com").map(([url])=>new URL(url).searchParams.get("dates"))).toEqual(["20261215"]);
  });

  it("keeps a future tipoff scheduled, even if the board already claims a score and Final",async()=>{
    const futureTipoff="2026-12-15T05:11:00Z";
    const scheduled={...todayGood,gameStatus:1,gameStatusText:"Scheduled",gameDateTimeUTC:futureTipoff,
      homeTeam:team("BOS",0),awayTeam:team("LAL",0)};
    settings.schedule=[{gameDate:"12/15/2026 00:00:00",games:[scheduled]}];
    settings.officialGames=[liveGame({gameId:scheduled.gameId,gameCode:scheduled.gameCode,gameTimeUTC:futureTipoff,
      gameStatus:3,gameStatusText:"Final",homeTeam:team("BOS",105),awayTeam:team("LAL",98)})];
    const {GET}=await import("./route");
    const result=await GET(req(currentET,null));
    const body=await result.json();
    expect(body.data).toMatchObject([{gameId:scheduled.gameId,gameStatus:1,gameStatusText:"Scheduled",homeTeam:{score:0},awayTeam:{score:0}}]);
    expect(body).not.toHaveProperty("retryLive");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(calls("/api/schedule-slim")).toHaveLength(1);
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });

  it("does not treat a rejected out-of-scope game as a new poll or cache hole for another date",async()=>{
    settings.scheduleObservedAt=now-1000;
    settings.officialGames=[todayDispute];
    const {GET}=await import("./route");
    const result=await GET(req(day,newYork));
    const body=await result.json();
    expect(body).toMatchObject({
      data:[{gameId:leagueGame.gameId,gameStatus:2,homeTeam:{score:68}}],
      liveObservations:{[leagueGame.gameId]:{source:"schedule",observedAt:now-1000}},
    });
    expect(body).not.toHaveProperty("retryLive");
    expect(result.headers.get("Cache-Control")).toBe("public, s-maxage=29");
    expect(calls("/todaysScoreboard_00.json")).toHaveLength(1);
    expect(calls("site.api.espn.com")).toHaveLength(0);
  });
});

function espnLeagueEvent(id: string, state: "live" | "final" = "live") {
  return {
    id, date: leagueGame.gameDateTimeUTC, season: {year: 2027, type: 2},
    status: {type: {name: state === "final" ? "STATUS_FINAL" : "STATUS_IN_PROGRESS",
      state: state === "final" ? "post" : "in", completed: state === "final", shortDetail: state === "final" ? "Final" : "Q2 6:04"}},
    competitions: [{id, competitors: [
      {id:"13",homeAway:"away",score:"41",team:{id:"13",displayName:"Lakers",abbreviation:"LAL"}},
      {id:"2",homeAway:"home",score:"39",team:{id:"2",displayName:"Celtics",abbreviation:"BOS"}},
    ]}],
  };
}

async function primeCorrectedTerminal() {
  settings.officialDay=day;
  settings.scheduleObservedAt=now;
  const result=liveGame({gameStatus:3,gameStatusText:"Final",homeTeam:team("BOS",105),awayTeam:team("LAL",98)});
  settings.officialGames=[result];
  settings.officialObservedAt=now-8_000;
  const {GET}=await import("./route");
  expect(await (await GET(req())).json()).toMatchObject({data:[{gameId:leagueGame.gameId,gameStatus:3,homeTeam:{score:105}}]});
  settings.officialGames=[{...result,homeTeam:team("BOS",106)}];
  settings.officialObservedAt=now-4_000;
  const corrected=await (await GET(req())).json();
  expect(corrected).toMatchObject({data:[{gameId:leagueGame.gameId,gameStatus:3,homeTeam:{score:106}}]});
  expect(corrected).not.toHaveProperty("archivedFinalGameIds");
  settings.officialDown=true;
  return GET;
}

describe("an independently bound terminal does not reappear as an ESPN live score", () => {
  it.each([0,35_000])("withholds the exact obsolete ESPN live row at %s ms without confirming an empty day",async delay=>{
    const GET=await primeCorrectedTerminal();
    const {getFullSchedule,getWithheldScheduleLiveGames}=await import("@/lib/api");
    vi.setSystemTime(now+delay);
    const projection=await getFullSchedule();
    expect(projection.some(date=>date.games.some(game=>game.gameId===leagueGame.gameId))).toBe(delay===0);
    expect(getWithheldScheduleLiveGames(projection).some(game=>game.gameId===leagueGame.gameId)).toBe(delay>0);
    settings.espnEvents=[espnLeagueEvent("90001")];
    const response=await GET(req());
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const result=await response.json();
    expect(result).toMatchObject({data:[],espn:{state:"unavailable",games:[]}});
    expect(result).not.toHaveProperty("archivedFinalGameIds");
    expect(result).not.toHaveProperty("archivedFinalIdentities");
    expect(result.planned.state).not.toBe("canonical");
    expect(calls("site.api.espn.com")).toHaveLength(1);
    expect(calls("/api/schedule-slim")).toHaveLength(1);
  });

  it("retains a different official tipoff, season, phase and team role alongside the suppressed exact live event",async()=>{
    const GET=await primeCorrectedTerminal();
    const wrongTime={...espnLeagueEvent("90002"),date:"2026-12-15T03:01:00Z"};
    const wrongSeason={...espnLeagueEvent("90003"),season:{year:2026,type:2}};
    const wrongPhase={...espnLeagueEvent("90004"),season:{year:2027,type:3}};
    const wrongTeam=espnLeagueEvent("90005");
    wrongTeam.competitions[0].competitors[0]={id:"10",homeAway:"away",score:"41",team:{id:"10",displayName:"Rockets",abbreviation:"HOU"}};
    settings.espnEvents=[espnLeagueEvent("90001"),wrongTime,wrongSeason,wrongPhase,wrongTeam];
    const result=await (await GET(req())).json();
    expect(result).toMatchObject({data:[],espn:{state:"ready"}});
    expect(result.espn.games.map((game:{eventId:string})=>game.eventId).sort()).toEqual(["90002","90003","90004","90005"]);
  });

  it.each(["ambiguous","final"] as const)("does not suppress %s independent provider rows",async mode=>{
    const GET=await primeCorrectedTerminal();
    settings.espnEvents=mode==="ambiguous"?[espnLeagueEvent("90001"),espnLeagueEvent("90002")]:[espnLeagueEvent("90001","final")];
    const result=await (await GET(req())).json();
    expect(result).toMatchObject({data:[],espn:{state:"ready"}});
    expect(result.espn.games).toHaveLength(mode==="ambiguous"?2:1);
    expect(result).not.toHaveProperty("archivedFinalIdentities");
  });
});
