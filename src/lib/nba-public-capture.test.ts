import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { capturePublicFinals } from "../../scripts/recovery/public-finals";

const day = "2026-12-14", id = "0022699999";
const dayUrl = "https://www.nba.com/games?date=" + day;
const boxUrl = "https://www.nba.com/game/nyk-vs-hou-" + id + "/box-score";
const at = "2026-12-15T06:00:00.000Z", tip = "2026-12-15T01:30:00Z", eastern = "2026-12-14T20:30:00Z";
const page = (value: object) => '<script type="application/json" id="__NEXT_DATA__">' +
  JSON.stringify({ props:{ pageProps:{ ...value, unrelated:"NO_SCRIPTS_OR_EXTRA_FIELDS" } } }) + '</script>';
function side(home: boolean) {
  const points = home ? [24,25,29,22] : [22,24,27,22];
  return {
    teamId:home ? 1610612745 : 1610612752, teamTricode:home ? "HOU" : "NYK", score:home ? 100 : 95,
    periods: points.map((score,i) => ({ period:i+1, periodType:"REGULAR", score })),
    players: Array.from({length:5},(_,i) => ({
      personId: (home ? 950100 : 950200) + i, firstName:"Test", familyName:"Player " + i,
      profileImage:"NO_SCRIPTS_OR_EXTRA_FIELDS",
      statistics:{
        minutes:"48:00", points:home ? 20 : 19, reboundsTotal:8, assists:2, steals:2, blocks:1, turnovers:2,
        foulsPersonal:3, plusMinusPoints:home ? 5 : -5, fieldGoalsMade:7, fieldGoalsAttempted:12,
        threePointersMade:home ? 2 : 1, threePointersAttempted:4, freeThrowsMade:4, freeThrowsAttempted:4,
      },
    })),
  };
}
const game = () => ({
  leagueId:"00", gameId:id, gameStatus:3, gameStatusText:"Final", period:4, seasonYear:"2026-27",
  seasonType:"Regular Season", gameTimeUtc:tip, gameTimeEastern:eastern, homeTeam:side(true), awayTeam:side(false),
});
const listing = (items: ReturnType<typeof game>[] = [game()]) => page({
  selectedDate:day, hasError:false, gameCardFeed:{ modules:[{ cards:items.map(cardData=>({ cardData })) }] },
});
const detail = () => page({ game:{
  ...game(), gameCode:"20261214/NYKHOU", gameTimeUTC:tip, gameEt:eastern,
  homeTeamId:1610612745, awayTeamId:1610612752,
} });
let dir: string, score: string, box: string;
const fetcher = vi.fn<typeof fetch>();
function source(slate:string | null = listing(), stats:string | null = detail()) {
  fetcher.mockImplementation(async input => {
    const body = input === dayUrl ? slate : input === boxUrl ? stats : null;
    const response = new Response(body, { status:body === null ? 403 : 200, headers:{ "Content-Type":"text/html" } });
    Object.defineProperty(response,"url",{value:input});
    return response;
  });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(),"nba-final-test-"));
  score = join(dir,id+".final.json"); box = join(dir,id+".box.json");
  vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(new Date(at));
  fetcher.mockReset(); vi.stubGlobal("fetch",fetcher);
  source();
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  rmSync(dir,{recursive:true,force:true});
});

describe("bounded one-day official final capture in an explicitly private directory", () => {
  it("archives normalized facts and provenance only, and fetches at most one confirmed box", async () => {
    const r = await capturePublicFinals([day,dir,id]);
    expect(r).toMatchObject({ status:"saved",added:2,unchanged:0,conflicts:0,complete:false });
    expect(fetcher.mock.calls.map(a=>a[0])).toEqual([dayUrl,boxUrl]);
    expect(readdirSync(dir).sort()).toEqual([id+".box.json",id+".final.json"]);
    for (const [file,url,html] of [[score,dayUrl,listing()],[box,boxUrl,detail()]]) {
      const text = readFileSync(file,"utf8");
      expect(text).not.toContain("NO_SCRIPTS_OR_EXTRA_FIELDS");
      expect(text).not.toContain("<script");
      expect(JSON.parse(text)).toMatchObject({schemaVersion:1,game:{nbaGameId:id,gameDate:day},
        source:{publisher:"NBA",url,observedAt:at,htmlSha256:createHash("sha256").update(html).digest("hex")}});
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(score,"utf8")).game.away.players).toBeUndefined();
    expect(JSON.parse(readFileSync(box,"utf8")).game.away.players).toHaveLength(5);
  });

  it("does not rewrite the first observation when page noise and fetch times change", async () => {
    await capturePublicFinals([day,dir,id]);
    const before = [score,box].map(file=>[readFileSync(file,"utf8"),statSync(file).ino]);
    vi.setSystemTime(new Date("2026-12-15T08:30:00Z"));
    source(" "+listing()," "+detail());
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"saved",unchanged:2,added:0});
    expect([score,box].map(file=>[readFileSync(file,"utf8"),statSync(file).ino])).toEqual(before);
  });

  it("matches reordered appearances by team and player ID, but rejects a stat change", async () => {
    await capturePublicFinals([day,dir,id]);
    const before = readFileSync(box);
    const swap = game();
    swap.homeTeam.players.reverse();
    swap.awayTeam.players.reverse();
    const body = () => page({ game:{
      ...swap, gameCode:"20261214/NYKHOU", gameTimeUTC:tip, gameEt:eastern,
      homeTeamId:1610612745, awayTeamId:1610612752,
    } });
    source(listing(),body());
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"saved",unchanged:2,conflicts:0});
    expect(readFileSync(box)).toEqual(before);
    swap.awayTeam.players[0].statistics.assists++;
    source(listing(),body());
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"conflict",unchanged:1,conflicts:1});
    expect(readFileSync(box)).toEqual(before);
  });

  it.each(["duplicate","wrong-side","unknown"])("rejects a %s appearance in an existing receipt", async defect => {
    await capturePublicFinals([day,dir,id]);
    const saved = JSON.parse(readFileSync(box,"utf8"));
    const {home,away} = saved.game;
    home.players[0] = defect === "duplicate" ? home.players[1] : defect === "wrong-side"
      ? away.players[1] : { ...home.players[0],personId:950777 };
    const before = JSON.stringify(saved,null,2)+"\n";
    writeFileSync(box,before);
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"conflict",conflicts:1,unchanged:1});
    expect(readFileSync(box,"utf8")).toEqual(before);
  });

  it.each(["final","box"])("rejects a %s receipt dated before regulation could have ended", async kind => {
    await capturePublicFinals([day,dir,id]);
    const file = kind === "box" ? box : score;
    const before = readFileSync(file,"utf8").replace(at,"2026-12-15T02:17:59.999Z");
    writeFileSync(file,before);
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"conflict",conflicts:1});
    expect(readFileSync(file,"utf8")).toBe(before);
  });

  it("never replaces a changed final or attaches a box to the conflicting identity", async () => {
    await capturePublicFinals([day,dir]);
    const before = readFileSync(score,"utf8"), changed = game();
    changed.awayTeam.periods[0].score++; changed.awayTeam.score++; source(listing([changed]));
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"conflict",conflicts:1,added:0});
    expect(readFileSync(score,"utf8")).toBe(before); expect(existsSync(box)).toBe(false);
    expect(fetcher.mock.calls.map(a=>a[0])).toEqual([dayUrl,dayUrl]);
  });

  it.each([null,"not html",listing([]),listing([{...game(),gameStatus:2}]),
    listing().replace('"gameStatus":3','"gameStatus":2,"gameStatus":3'),
    listing().replace('"gameStatus":3','"gameStatus":2,"game\\u0053tatus":3')])(
    "does not create records without an unambiguous official final (%#)", async value => {
      source(value);
      expect((await capturePublicFinals([day,dir,id])).status).not.toBe("saved");
      expect(readdirSync(dir)).toEqual([]); expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it.each([null,"not a box",detail().replace('"score":100','"score":101')])("keeps the confirmed result on box failure (%#)", async value => {
    source(listing(),value);
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"box-unavailable",added:1});
    expect(readdirSync(dir)).toEqual([id+".final.json"]);
  });

  it("does not let an unknown game ID choose a URL", async () => {
    expect(await capturePublicFinals([day,dir,"0022699998"])).toMatchObject({status:"box-unavailable",added:1});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid arguments, a public directory, a symlink or the repository before fetching", async () => {
    const alias = join(dir,"alias");symlinkSync(dir,alias);
    for (const args of [[day],[day,dir,"../file"],[day,dir,id,"x"],[day,alias],[day,process.cwd()],[day,"."],[day,dir,"0022599999"]]) {
      await expect(capturePublicFinals(args)).rejects.toThrow();
    }
    chmodSync(dir,0o755);await expect(capturePublicFinals([day,dir])).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["link","hardlink","invalid","public"])("does not follow or overwrite unsafe pre-existing records (%s)", async type => {
    const guard = join(dir,"unrelated");
    writeFileSync(guard,"untouched",{mode:0o600});
    if (type==="link") symlinkSync(guard,score);
    else if (type==="hardlink") linkSync(guard,score);
    else { writeFileSync(score,"malformed",{mode:0o600}); if (type==="public") chmodSync(score,0o644); }
    expect(await capturePublicFinals([day,dir,id])).toMatchObject({status:"conflict",conflicts:1,added:0});
    expect(readFileSync(guard,"utf8")).toBe("untouched");
    expect(readdirSync(dir).sort()).toEqual([id+".final.json","unrelated"]);
  });
});
