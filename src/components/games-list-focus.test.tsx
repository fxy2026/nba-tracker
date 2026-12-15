import { afterEach, describe, expect, it, vi } from "vitest";
import * as GamesList from "./GamesList";

type GridProps = { scope: string; arrangement: string; pendingLinks?: ReadonlySet<string>; children: null };
type Grid = {
  render: () => { props: {
    ref: { current: unknown };
    onPointerDownCapture: (event: unknown) => void;
    onWheelCapture: (event: unknown) => void;
  } };
  getSnapshotBeforeUpdate: (previous: GridProps) => unknown;
  componentDidUpdate: (previous: GridProps, oldState: unknown, snapshot: unknown) => void;
};

function rectangle(top: number, bottom: number, width = 345) {
  return { top, bottom, left: 15, right: 15 + width, width, height: bottom - top };
}

function fixture({
  before = rectangle(481, 634), after = rectangle(691, 844), nav = rectangle(755, 812),
  current = true, keyboard = true, oldHit = true, switched = false, covered = false,
  pointer = false, wheel = false, unchanged = false, otherScope = false, sameCard = true, pending = false, alreadyPending = false, unrelatedPending = false,
  topBar = rectangle(0, 0, 0),
}: {
  before?: ReturnType<typeof rectangle>; after?: ReturnType<typeof rectangle>; nav?: ReturnType<typeof rectangle>;
  current?: boolean; keyboard?: boolean; oldHit?: boolean; switched?: boolean; covered?: boolean;
  pointer?: boolean; wheel?: boolean; unchanged?: boolean; otherScope?: boolean; sameCard?: boolean;
  pending?: boolean; alreadyPending?: boolean; unrelatedPending?: boolean; topBar?: ReturnType<typeof rectangle>;
} = {}) {
  const scroll = vi.fn();
  let updating = false;
  const measuring = vi.fn(() => updating ? after : before);
  const href = () => "/game/0022600001";
  const link = {
    getAttribute: href, matches: () => keyboard, getBoundingClientRect: measuring,
    isConnected: true, parentElement: {} as object,
  };
  const game = {
    contains: (el: unknown) => el === link,
    querySelector: () => link,
    parentElement: {} as object,
  };
  link.parentElement = game;
  const focusOutside = { ...link, parentElement: null };
  const doc = {
    activeElement: current ? link : focusOutside, visibilityState: "visible", hasFocus: () => true,
    elementFromPoint: () => oldHit ? link : focusOutside,
    querySelector: vi.fn((selector: string) => ({ getBoundingClientRect: () =>
      selector.includes("Mobile navigation") ? nav : topBar })),
  };
  const element = { ownerDocument: doc, contains: (el: unknown) => current && (el === link || el === game) };
  game.parentElement = element;
  vi.stubGlobal("window", { innerHeight: 812, innerWidth: 375, scrollBy: scroll,
    getComputedStyle: () => ({ outlineWidth: "3px", outlineOffset: "3px" }) });
  const previous = { scope: "today", arrangement: "a,b,c", pendingLinks: alreadyPending ? new Set([href()]) : undefined, children: null };
  const Candidate = (GamesList as unknown as { GameFocusGrid?: new(props: GridProps) => Grid }).GameFocusGrid;
  if (!Candidate) return { scroll, measuring, doc };
  const grid = new Candidate({
    ...previous, pendingLinks: pending ? new Set([unrelatedPending ? "/game/0022600002" : href()]) : undefined,
    arrangement: unchanged ? previous.arrangement : "b,a,c", scope: otherScope ? "tomorrow" : "today",
  });
  const { ref, onPointerDownCapture, onWheelCapture } = grid.render().props;
  ref.current = element;
  if (pointer) onPointerDownCapture({ nativeEvent: { isTrusted: true } });
  if (wheel) onWheelCapture({ nativeEvent: { isTrusted: true } });
  const snapshot = grid.getSnapshotBeforeUpdate(previous);
  updating = true;
  if (switched) doc.activeElement = focusOutside;
  if (!sameCard) link.parentElement = { ...game };
  if (covered) doc.visibilityState = "hidden";
  grid.componentDidUpdate(previous, {}, snapshot);
  return { scroll, measuring, doc };
}

afterEach(() => vi.unstubAllGlobals());

describe("focus visibility across NBA score group changes", () => {
  it("scrolls only far enough to uncover a previously visible keyboard-focused card at expiry", () => {
    const { scroll } = fixture();
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 95, behavior: "instant" });
  });

  it("covers the lower edge of a finish movement without re-focusing any element", () => {
    const { scroll } = fixture({ after: rectangle(691, 876) });
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: 127, behavior: "instant" });
  });

  it.each([
    ["the user already scrolled away", { before: rectangle(-329, -176), after: rectangle(-158, -5) }],
    ["the focus was already covered", { before: rectangle(692, 845), after: rectangle(720, 873) }],
    ["the focus was behind a sticky surface", { oldHit: false }],
    ["the focus was elsewhere", { current: false }],
    ["focus moved to a different control at commit", { switched: true }],
    ["the card was replaced", { sameCard: false }],
    ["the original focus was not keyboard-visible", { keyboard: false }],
    ["a new wheel gesture intervened", { wheel: true }],
    ["there was a pointer or touch press", { pointer: true }],
    ["the scope changed", { otherScope: true }],
    ["the tab was hidden", { covered: true }],
    ["there is no visible mobile navigation", { nav: rectangle(0, 0, 0) }],
    ["the moved focus remains visible", { after: rectangle(510, 663) }],
  ] as const)("does not scroll if %s", (_reason, options) => {
    expect(fixture(options).scroll).not.toHaveBeenCalled();
  });

  it("does not read layout on a score-only render with the same card grouping and order", () => {
    const { measuring, doc, scroll } = fixture({ unchanged: true });
    expect(measuring).not.toHaveBeenCalled();
    expect(doc.querySelector).not.toHaveBeenCalled();
    expect(scroll).not.toHaveBeenCalled();
  });
});


describe("desktop viewport protection for a newly pending final", () => {
  const scenario = {
    nav: rectangle(0, 0, 0), unchanged: true, pending: true,
    before: rectangle(627, 811), after: rectangle(627, 844),
  };

  it("keeps the same link and takes the smallest step even when only its old outline was already clipped", () => {
    expect(fixture(scenario).scroll).toHaveBeenCalledExactlyOnceWith({ top: 38, behavior: "instant" });
  });

  it("allows native Tab's subpixel rounding at the old viewport edge", () => {
    expect(fixture({ ...scenario, before: rectangle(627.83, 812.83), after: rectangle(627.83, 845.83) }).scroll)
      .toHaveBeenCalledExactlyOnceWith({ top: 40, behavior: "instant" });
  });

  it("covers a focus ring newly clipped without clipping the body", () => {
    expect(fixture({ ...scenario, before: rectangle(598, 779), after: rectangle(598, 810) }).scroll)
      .toHaveBeenCalledExactlyOnceWith({ top: 4, behavior: "instant" });
  });

  it.each([
    ["the prior link body was already below the viewport", { before: rectangle(630, 814) }],
    ["the user already scrolled past the link", { before: rectangle(-62, 122), after: rectangle(-62, 155) }],
    ["the link remains fully visible", { after: rectangle(627, 801) }],
    ["there is no actual height growth", { after: rectangle(660, 844) }],
    ["it is a different game that became pending", { unrelatedPending: true }],
    ["the same game was already pending", { alreadyPending: true }],
    ["the scope switched", { otherScope: true }],
    ["focus moved", { switched: true }],
    ["the game was replaced", { sameCard: false }],
    ["a mouse or touch press intervened", { pointer: true }],
    ["a wheel scroll intervened", { wheel: true }],
    ["the tab is hidden", { covered: true }],
    ["an overlay hides the target", { oldHit: false }],
    ["compensation would put its top behind a sticky bar", {
      before: rectangle(200, 811), after: rectangle(200, 848), topBar: rectangle(0, 160, 375),
    }],
  ] as const)("does not scroll if %s", (_reason, options) => {
    expect(fixture({ ...scenario, ...options }).scroll).not.toHaveBeenCalled();
  });
});
