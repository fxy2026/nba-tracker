import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTranslations } from "@/locales";
import type { NbaGame, ScheduleGame } from "./nba-contracts";

type Effect = { deps?: readonly unknown[]; setup: () => void | (() => void); cleanup?: () => void };
const mock = vi.hoisted(() => ({
  slots: [] as { value: unknown; deps?: readonly unknown[] }[],
  effects: [] as { index: number; effect: Effect; old?: Effect }[],
  index: 0, dirty: true, mounted: true,
  scoreboard: vi.fn<() => Promise<NbaGame[]>>(),
  sourceDate: vi.fn<(rows: NbaGame[]) => string | null>(),
  observedAt: vi.fn<(rows: NbaGame[], game: NbaGame) => number | null>(),
}));

vi.mock("react", async original => {
  const remember = (create: () => unknown, deps: readonly unknown[]) => {
    const i = mock.index++, prior = mock.slots[i];
    if (!prior || deps.length !== prior.deps?.length || deps.some((v, j) => !Object.is(v, prior.deps?.[j]))) {
      mock.slots[i] = { value: create(), deps };
    }
    return mock.slots[i].value;
  };
  return {
    ...await original<typeof import("react")>(),
    useMemo: remember,
    useCallback: (callback: unknown, deps: readonly unknown[]) => remember(() => callback, deps),
    useState: (initial: unknown) => {
      const i = mock.index++;
      mock.slots[i] ??= { value: typeof initial === "function" ? initial() : initial };
      return [mock.slots[i].value, (update: unknown) => {
        if (!mock.mounted) throw new Error("post-unmount setter");
        const current = mock.slots[i].value;
        const next = typeof update === "function" ? update(current) : update;
        if (!Object.is(current, next)) { mock.slots[i].value = next; mock.dirty = true; }
      }];
    },
    useRef: (value: unknown) => {
      const i = mock.index++;
      mock.slots[i] ??= { value: { current: value } };
      return mock.slots[i].value;
    },
    useEffect: (setup: Effect["setup"], deps?: readonly unknown[]) => {
      const i = mock.index++, old = mock.slots[i]?.value as Effect | undefined;
      if (!old || !deps || deps.length !== old.deps?.length || deps.some((v, j) => !Object.is(v, old.deps?.[j]))) {
        mock.effects.push({ index: i, effect: { deps, setup }, old });
      }
    },
  };
});
vi.mock("@/components/LocaleProvider", () => ({ useLocale: () => ({ locale:"en", t:getTranslations("en") }) }));
vi.mock("@/components/LiveScoreRefresher", () => ({ default: () => null }));
vi.mock("@/components/TodayStars", () => ({ default: () => null }));
vi.mock("@/components/GameCard", () => ({ default: () => null }));
vi.mock("@/components/EspnScoreboard", () => ({ default: () => null }));
vi.mock("@/components/ScoreTicker", () => ({ default: () => null }));

vi.mock("@/lib/api", () => ({
  getTodayScoreboard: mock.scoreboard,
  getScoreboardSourceDate: mock.sourceDate,
  getScoreboardLiveObservedAt: mock.observedAt,
}));
vi.mock("@/components/HomeClient", () => ({ default: () => null }));

import GamesList from "@/components/GamesList";
import HomeGames from "@/components/HomeGames";
import GameCard from "@/components/GameCard";
import ScoreTicker from "@/components/ScoreTicker";
import LiveScoreRefresher from "@/components/LiveScoreRefresher";
import EspnScoreboard from "@/components/EspnScoreboard";

const at = Date.parse("2026-12-15T14:00:00Z");
const date = "2026-12-15", ny = "America/New_York", sg = "Asia/Singapore";
const a = "0022600001", b = "0022600002", terminal = "0022600003", c = "0022600004";
const game = (gameId: string, gameStatus = 2): ScheduleGame => ({
  gameId, gameStatus, gameStatusText: gameStatus === 3 ? "Final" : "Q2 09:03", gameCode: "20261215/LALBOS",
  gameDateTimeUTC: "2026-12-15T13:00:00Z",
  awayTeam: { teamId: 1610612747, teamTricode: "LAL", teamName: "Lakers", teamCity: "Los Angeles", teamSlug: "lakers", score: 41 },
  homeTeam: { teamId: 1610612738, teamTricode: "BOS", teamName: "Celtics", teamCity: "Boston", teamSlug: "celtics", score: 39 },
});
const live = (observedAt: number, source = "scoreboard") => ({ source, observedAt });
const reply = (payload: object) => ({ok: true, json: async () => payload}) as Response;
const espn = (observedAt: number) => ({
  state: "ready", source: "espn", date, timeZone: ny, retrievedAtUTC: new Date(observedAt).toISOString(),
  games: [{source:"espn", eventId:"10001", key:"espn:10001", tipoffUTC:"2026-12-15T13:00:00Z",
    seasonYear: 2027, seasonType: 2, status:"live", statusText:"Q2 6:04", sourceUrl:null,
    away:{id:"13",name:"Los Angeles Lakers",abbreviation:"LAL",tricode:"LAL",score:41},
    home:{id:"2",name:"Boston Celtics",abbreviation:"BOS",tricode:"BOS",score:39}}],
});
const fetcher = vi.fn<typeof fetch>();
type Props = Parameters<typeof GamesList>[0];
let props: Props;
let tree: ReactNode;
let renders: string[][];
let visibilityState: DocumentVisibilityState;
const listeners = new Map<string, Set<() => void>>();
const add = (type: string, listener: () => void) => {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type)!.add(listener);
};
const remove = (type: string, listener: () => void) => listeners.get(type)?.delete(listener);
function nodes(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<{children?: ReactNode}>(node)) return [];
  return [node as ReactElement<Record<string, unknown>>, ...nodes(node.props.children)];
}
function renderOnly() {
  mock.dirty = false; mock.index = 0; mock.effects = [];
  tree = GamesList(props);
  renders.push(ticker());
}
function flush() {
  let rounds = 0;
  do {
    if (mock.dirty) renderOnly();
    const effects = mock.effects; mock.effects = [];
    for (const item of effects) item.old?.cleanup?.();
    for (const item of effects) {
      const cleanup = item.effect.setup();
      mock.slots[item.index] = { value: {...item.effect, cleanup: cleanup || undefined} };
    }
    if (++rounds > 30) throw new Error("component failed to settle");
  } while (mock.dirty || mock.effects.length);
}
async function settle() { for (let i = 0; i < 12; i++) { await Promise.resolve(); flush(); } }
function fire(event: string) { for (const listener of listeners.get(event) ?? []) listener(); flush(); }
function ticker() {
  const element = nodes(tree).find(n => n.type === ScoreTicker);
  return (element?.props.games as {gameId:string}[] | undefined)?.map(x => x.gameId) ?? [];
}
const card = (id: string) => nodes(tree).find(n => n.type === GameCard && (n.props.game as ScheduleGame).gameId === id);
const poller = () => nodes(tree).find(n => n.type === LiveScoreRefresher);
const refresh = () => (poller()?.props.onRefresh as (()=>void) | undefined)?.();

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(at);
  fetcher.mockReset(); listeners.clear(); renders = [];
  visibilityState = "visible";
  mock.slots = []; mock.effects = []; mock.index = 0; mock.dirty = true; mock.mounted = true;
  props = {selectedDate:date,timeZone:ny,isToday:true};
  vi.stubGlobal("fetch",fetcher);
  vi.stubGlobal("document", {get visibilityState(){return visibilityState;},addEventListener:add,removeEventListener:remove});
  vi.stubGlobal("window",{addEventListener:add,removeEventListener:remove});
});
afterEach(() => {
  for (const slot of mock.slots) (slot?.value as Effect | undefined)?.cleanup?.();
  mock.mounted = false;
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});

describe("home score presentation ages independently of polling", () => {
  it("ages out only the expired row at the exact boundary, then leaves the poller and final", async () => {
    fetcher.mockResolvedValue(reply({data:[game(a),game(b),game(terminal,3)],
      liveObservations:{[a]:live(at-20_000,"schedule"),[b]:live(at-5_000)}}));
    flush(); await settle();
    expect(ticker()).toEqual([a,b]);
    await vi.advanceTimersByTimeAsync(9_999); await settle(); expect(ticker()).toEqual([a,b]);
    await vi.advanceTimersByTimeAsync(1); await settle(); expect(ticker()).toEqual([b]);
    expect(card(a)?.props.stale).toBe(true); expect(card(a)?.props.observedAt).toBe(at-20_000);
    expect(card(b)?.props.stale).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000); await settle(); expect(ticker()).toEqual([]);
    expect(card(terminal)?.props.stale).toBeUndefined();
    expect(poller()?.props.hasLiveGames).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps an expired row out through other games' updates, additions, and removals", async () => {
    fetcher
      .mockResolvedValueOnce(reply({data:[game(a),game(b)],liveObservations:{[a]:live(at-20_000),[b]:live(at-5_000)}}))
      .mockResolvedValueOnce(reply({data:[game(a),game(b),game(c)],liveObservations:{[a]:live(at-20_000),[b]:live(at+10_000),[c]:live(at+10_000)}}))
      .mockResolvedValueOnce(reply({data:[game(a),game(c)],liveObservations:{[c]:live(at+11_000)}}))
      .mockResolvedValueOnce(reply({data:[game(a),game(c)],liveObservations:{[a]:live(at+12_000),[c]:live(at+11_000)}}));
    flush(); await settle(); expect(ticker()).toEqual([a,b]);
    await vi.advanceTimersByTimeAsync(10_000); await settle(); expect(ticker()).toEqual([b]);
    refresh(); await settle(); expect(ticker()).toEqual([b,c]);
    expect(card(a)?.props.stale).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    refresh(); await settle(); expect(ticker()).toEqual([c]);
    expect(card(a)?.props.stale).toBe(true);
    expect(poller()?.props.hasLiveGames).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    refresh(); await settle();
    expect(ticker()).toEqual([a,c]);
    expect(card(a)?.props.stale).toBe(false);
  });

  it("does not claim live before hydration from an aged server seed", async () => {
    // The candidate API carries the source observation alongside the existing server seed.
    props = {...props, readyToFetch:false, initialGames:[game(a)],
      initialLiveObservations:{[a]:{source:"scoreboard",observedAt:at-30_000}}};
    renderOnly(); expect(ticker()).toEqual([]);
    expect(card(a)?.props.stale).toBe(true);
    props = {...props,readyToFetch:true}; mock.dirty=true; flush(); await settle();
    expect(ticker()).toEqual([]); expect(poller()?.props.hasLiveGames).toBe(true);
  });

  it("rejects missing, non-original, malformed or future observations instead of using response/retrieval time", async () => {
    fetcher.mockResolvedValue(reply({data:[game(a),game(b),game(terminal)], espn:espn(at),espnSupplemental:true,
      liveObservations:{[b]:live(at+1),[terminal]:live(at,"espn")}}));
    flush(); await settle(); expect(ticker()).toEqual([]);
    for(const id of [a,b,terminal]) {
      expect(card(id)?.props.stale).toBe(true);
      expect(card(id)?.props.observedAt).toBeUndefined();
    }
  });

  it("rechecks an expired hidden tab before a held refresh can finish", async () => {
    fetcher.mockResolvedValueOnce(reply({data:[game(a)],liveObservations:{[a]:live(at)}}))
      .mockReturnValueOnce(new Promise(() => {}));
    flush(); await settle(); expect(ticker()).toEqual([a]);
    visibilityState="hidden";fire("visibilitychange");
    vi.setSystemTime(at+35_000);
    visibilityState="visible";fire("visibilitychange"); refresh(); await settle();
    expect(ticker()).toEqual([]); expect(card(a)?.props.observedAt).toBe(at);
    expect(poller()?.props.hasLiveGames).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not revive an expired stamp on repeated success, but accepts a genuinely newer observation", async () => {
    const same=reply({data:[game(a)],liveObservations:{[a]:live(at)}});
    fetcher.mockResolvedValueOnce(same).mockResolvedValueOnce(same)
      .mockResolvedValueOnce(reply({data:[game(a)],liveObservations:{[a]:live(at+5_000)}}));
    flush();await settle();
    await vi.advanceTimersByTimeAsync(30_000);await settle(); expect(ticker()).toEqual([]);
    vi.setSystemTime(at+12_000);fire("focus");
    refresh();await settle();expect(ticker()).toEqual([]);
    refresh();await settle();expect(ticker()).toEqual([a]);
  });

  it("keeps revalidation when the last displayable live row is withheld and stops on confirmation", async () => {
    fetcher.mockResolvedValueOnce(reply({data:[game(terminal,3)],retryLive:true}))
      .mockResolvedValueOnce(reply({data:[game(terminal,3)]}));
    flush();await settle();expect(ticker()).toEqual([]);
    expect(poller()?.props.hasLiveGames).toBe(true);
    refresh();await settle();expect(poller()?.props.hasLiveGames).toBe(false);
  });

  it("ages the ESPN fallback from its own retrieval time without lending it to NBA", async () => {
    fetcher.mockResolvedValue(reply({data:[game(a),game(terminal,3)],espn:espn(at),espnSupplemental:true}));
    flush();await settle();expect(ticker()).toEqual([]);
    const provider = () => nodes(tree).find(n => n.type === EspnScoreboard);
    expect(provider()?.props.stale).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);await settle();expect(provider()?.props.stale).toBe(true);
    expect(poller()?.props.hasLiveGames).toBe(true);
  });

  it("never carries a prior date/timezone's observation or retry signal into another scope", async () => {
    let deliver!: (res:Response)=>void;
    fetcher.mockResolvedValueOnce(reply({data:[game(a)],liveObservations:{[a]:live(at)},retryLive:true}))
      .mockReturnValueOnce(new Promise(resolve=>{deliver=resolve;}))
      .mockResolvedValueOnce(reply({data:[game(terminal,3)]}));
    flush();await settle();expect(ticker()).toEqual([a]);
    refresh();await settle();
    props={...props,timeZone:sg};mock.dirty=true;flush();await settle();
    deliver(reply({data:[game(a)],liveObservations:{[a]:live(at)},retryLive:true}));
    await settle();expect(ticker()).toEqual([]);expect(card(a)).toBeUndefined();
    expect(poller()?.props.hasLiveGames).toBe(false);
  });
});


describe("source time wins over response order in the same day view", () => {
  const row = (id: string, score: number, status = 2): ScheduleGame => ({
    ...game(id, status), homeTeam: { ...game(id).homeTeam, score },
  });
  const displayed = (id = a) => card(id)?.props.game as ScheduleGame | undefined;
  const push = async (body: object) => {
    fetcher.mockResolvedValueOnce(reply(body));
    refresh();
    await settle();
  };
  async function start() {
    fetcher.mockResolvedValueOnce(reply({ data: [row(a, 64)], liveObservations: { [a]: live(at) } }));
    flush(); await settle();
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(ticker()).toEqual([a]);
  }

  it("keeps still-verified rows LIVE on every render during new responses, but not after expiry", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2_000);
    for (const stamp of [at, at + 1_000]) {
      renders.length = 0;
      await push({ data: [row(a, 64), row(b, 49)], liveObservations: { [a]: live(stamp), [b]: live(at + 2_000) } });
      expect(renders.length).toBeGreaterThan(0);
      expect(renders.every(ids => ids.includes(a))).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(29_000); await settle();
    expect(ticker()).toEqual([b]);
    renders.length = 0;
    await push({ data: [row(a, 64), row(b, 51)], liveObservations: { [a]: live(at), [b]: live(at + 31_000) } });
    expect(renders.every(ids => !ids.includes(a) && ids.includes(b))).toBe(true);
  });

  it("does not replay 39 after 64, but accepts another game's update and a newer downward correction", async () => {
    fetcher.mockResolvedValueOnce(reply({ data: [row(a, 39)], liveObservations: { [a]: live(at - 5_000) } }));
    flush(); await settle();
    expect(displayed()?.homeTeam.score).toBe(39);
    await push({ data: [row(a, 64), row(b, 42)], liveObservations: { [a]: live(at), [b]: live(at) } });
    expect(displayed()?.homeTeam.score).toBe(64);
    await vi.advanceTimersByTimeAsync(10_000);
    await push({ data: [row(a, 39), row(b, 44)],
      liveObservations: { [a]: live(at - 5_000, "schedule"), [b]: live(at + 10_000) } });
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(displayed(b)?.homeTeam.score).toBe(44);
    expect(card(a)?.props.observedAt).toBe(at);
    expect(ticker()).toEqual([a, b]);
    await push({ data: [row(a, 61)], liveObservations: { [a]: live(at + 5_000, "schedule") } });
    expect(displayed()?.homeTeam.score).toBe(61);
    expect(card(a)?.props.observedAt).toBe(at + 5_000);
  });

  it("never moves the original expiry on an equal-time contradiction or older repeat", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(29_999);
    await push({ data: [row(a, 30)], liveObservations: { [a]: live(at, "schedule") } });
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(ticker()).toEqual([a]);
    await vi.advanceTimersByTimeAsync(1); await settle();
    expect(ticker()).toEqual([]);
    await push({ data: [row(a, 39)], liveObservations: { [a]: live(at - 1) } });
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(card(a)?.props.stale).toBe(true);
    expect(ticker()).toEqual([]);
  });

  it("keeps a server observation ordered but never lends a proof to an unclocked or future row", async () => {
    props = { ...props, initialGames: [row(a, 64)], initialLiveObservations: { [a]: { source: "scoreboard", observedAt: at } } };
    flush(); await settle();
    await push({ data: [row(a, 39)], liveObservations: { [a]: live(at - 1) } });
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(card(a)?.props.observedAt).toBe(at);
    for (const liveObservations of [{}, { [a]: live(at + 30_000) }]) {
      await push({ data: [row(a, 39)], liveObservations });
      expect(ticker()).toEqual([]);
      expect(displayed()?.homeTeam.score).toBe(64);
      expect(card(a)?.props.stale).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await push({ data: [row(a, 66)], liveObservations: { [a]: live(at + 1_000) } });
    expect(ticker()).toEqual([a]);
    expect(displayed()?.homeTeam.score).toBe(66);
  });

  it("never puts a withheld row back on its own or renews it from a replay", async () => {
    await start();
    await push({ data: [row(b, 44)], liveObservations: { [b]: live(at) } });
    expect(displayed()).toBeUndefined();
    expect(ticker()).toEqual([b]);
    await push({ data: [row(a, 39)], liveObservations: { [a]: live(at - 1) } });
    expect(ticker()).toEqual([]);
    expect(displayed()?.homeTeam.score).toBe(64);
    expect(card(a)?.props.stale).toBe(true);
  });

  it("does not revive a recently failed refresh on older evidence", async () => {
    await start();
    fetcher.mockRejectedValueOnce(new Error("offline")); refresh(); await settle();
    expect(ticker()).toEqual([]);
    await push({ data: [row(a, 39)], liveObservations: { [a]: live(at - 1) } });
    expect(ticker()).toEqual([]);
    expect(displayed()?.homeTeam.score).toBe(64);
  });

  it("does not demote a confirmed final or revert a corrected final to archived points", async () => {
    await start();
    await push({ data: [row(a, 105, 3)], archivedFinalGameIds: [a] });
    await push({ data: [row(a, 106, 3)] });
    expect(displayed()?.homeTeam.score).toBe(106);
    await push({ data: [row(a, 105, 3)], archivedFinalGameIds: [a] });
    expect(displayed()?.homeTeam.score).toBe(106);
    await push({ data: [row(a, 64)], liveObservations: { [a]: live(at) } });
    expect(displayed()?.gameStatus).toBe(3);
    expect(displayed()?.homeTeam.score).toBe(106);
    expect(ticker()).toEqual([]);
    expect(poller()?.props.hasLiveGames).toBe(false);
  });

  it("scopes ordering to the same teams, absolute tipoff and date/zone", async () => {
    await start();
    const shifted = { ...row(a, 39), gameDateTimeUTC: "2026-12-15T08:00:00-05:00" };
    await push({ data: [shifted], liveObservations: { [a]: live(at - 5_000) } });
    expect(displayed()?.homeTeam.score).toBe(64);
    const another = { ...row(a, 44), homeTeam: { ...game(a).homeTeam, teamId: 1610612745, teamTricode: "HOU", score: 44 } };
    await push({ data: [another], liveObservations: { [a]: live(at - 5_000) } });
    expect(displayed()?.homeTeam.score).toBe(44);
    expect(card(a)?.props.observedAt).toBe(at - 5_000);
    const changed = { ...another, gameDateTimeUTC: "2026-12-15T14:00:00Z" };
    await push({ data: [changed], liveObservations: { [a]: live(at - 9_000) } });
    expect(card(a)?.props.observedAt).toBe(at - 9_000);
    fetcher.mockResolvedValueOnce(reply({ data: [changed], liveObservations: { [a]: live(at - 12_000) } }));
    props = { ...props, timeZone: sg }; mock.dirty = true; flush(); await settle();
    expect(card(a)?.props.observedAt).toBe(at - 12_000);
  });
});

describe("the HomeGames server seed forwards the original scoreboard clock", () => {
  const seed = {...game(a), gameTimeUTC: game(a).gameDateTimeUTC, gameEt: "2026-12-15T08:00:00"} as NbaGame;

  beforeEach(() => {
    mock.scoreboard.mockReset();
    mock.sourceDate.mockReset().mockReturnValue(date);
    mock.observedAt.mockReset();
  });

  it("reads each live row from the original batch, never lending another game's observation", async () => {
    const newer = {...seed,gameId:b};
    const other = {...seed,gameId:c};
    const rows = [seed, newer, {...seed,gameId:terminal,gameStatus:3,gameStatusText:"Final"}, other];
    mock.scoreboard.mockResolvedValue(rows);
    mock.observedAt.mockImplementation((original, row) => {
      if (original !== rows) return null;
      if (row === newer) return at;
      return row === other ? at - 2_000 : null;
    });
    const tree = await HomeGames({initialDate:date,initialIsToday:true});
    expect(tree.props.initialLiveObservations).toEqual({
      [b]:{source:"scoreboard",observedAt:at},
      [c]:{source:"scoreboard",observedAt:at-2_000},
    });
    expect(tree.props.initialGames?.map((row: ScheduleGame)=>row.gameId)).toEqual([a,b,terminal,c]);
    expect(mock.observedAt).toHaveBeenCalledTimes(3);
    for (const [index, row] of [seed, newer, other].entries()) {
      expect(mock.observedAt.mock.calls[index]?.[0]).toBe(rows);
      expect(mock.observedAt.mock.calls[index]?.[1]).toBe(row);
    }
    mock.sourceDate.mockReturnValue("2026-12-14");
    const wrongDay = await HomeGames({initialDate:date,initialIsToday:true});
    expect(wrongDay.props.initialGames).toBeUndefined();
    expect(wrongDay.props.initialLiveObservations).toBeUndefined();
    expect(mock.observedAt).toHaveBeenCalledTimes(3);
  });

  it("keeps last known scores but does not invent a clock for a same-day seed", async () => {
    mock.scoreboard.mockResolvedValue([seed]);
    mock.observedAt.mockReturnValue(null);
    const tree = await HomeGames({initialDate:date,initialIsToday:true});
    expect(tree.props.initialGames?.[0]?.awayTeam.score).toBe(41);
    expect(tree.props.initialLiveObservations).toBeUndefined();
  });
});
