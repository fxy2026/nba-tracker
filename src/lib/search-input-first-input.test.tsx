import { isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/locales/en";

type Effect = { run: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void };
type Pending = { index: number; effect: Effect; previous?: Effect };
const harness = vi.hoisted(() => ({
  index: 0, dirty: true, slots: [] as { value: unknown }[],
  layout: [] as Pending[], passive: [] as Pending[], push: vi.fn(),
}));

vi.mock("react", async original => {
  function queue(phase: Pending[], run: Effect["run"], deps?: Effect["deps"]) {
    const index = harness.index++, previous = harness.slots[index]?.value as Effect | undefined;
    if (!previous || !deps || deps.length !== previous.deps?.length || deps.some((v, i) => !Object.is(v, previous.deps?.[i]))) {
      phase.push({ index, effect: { run, deps }, previous });
    }
  }
  return {
    ...await original<typeof import("react")>(),
    useId: () => "first-player-input",
    useRef: (value: unknown) => (harness.slots[harness.index++] ??= { value: { current: value } }).value,
    useState: (value: unknown) => {
      const slot = harness.slots[harness.index++] ??= { value };
      return [slot.value, (next: unknown) => {
        const update = typeof next === "function" ? next(slot.value) : next;
        if (!Object.is(update, slot.value)) { slot.value = update; harness.dirty = true; }
      }];
    },
    useEffect: (run: Effect["run"], deps?: Effect["deps"]) => queue(harness.passive, run, deps),
    useLayoutEffect: (run: Effect["run"], deps?: Effect["deps"]) => queue(harness.layout, run, deps),
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: harness.push }) }));
vi.mock("@/components/LocaleProvider", () => ({ useLocale: () => ({ locale: "en", t: en }) }));
vi.mock("react-dom", () => ({ createPortal: (node: ReactNode) => node }));

import SearchInput from "@/components/SearchInput";

type Node = ReactElement<Record<string, unknown>>;
function elements(node: ReactNode): Node[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node as Node, ...elements(node.props.children)];
}

const request = vi.fn<(path: string) => Promise<Response>>();
const store = vi.fn();
let parameters: Parameters<typeof SearchInput>[0];
let tree: ReactNode;
let dom: { value: string; focus: () => void };
let focusedElement: typeof dom | null;
let hydrating: boolean;
let beforeFirstPassive: (() => void) | undefined;
let handoff: { composing: boolean; imeEnter: boolean; uncertainEnd: boolean } | null;
const field = () => elements(tree).find(node => node.type === "input")!;
const prop = (name: string) => field().props[name] as ((event: unknown) => void) | undefined;
const clear = () => elements(tree).find(node => node.props["aria-label"] === "Clear search");

function commit(effects: Pending[]) {
  for (const { previous } of effects) previous?.cleanup?.();
  for (const { index, effect } of effects) {
    const cleanup = effect.run();
    harness.slots[index] = { value: { ...effect, cleanup: cleanup || undefined } };
  }
}

function render() {
  for (let turns = 0; harness.dirty; turns++) {
    if (turns > 30) throw new Error("SearchInput did not settle");
    harness.dirty = false;
    harness.index = 0;
    harness.layout = [];
    harness.passive = [];
    tree = SearchInput(parameters);
    const input = field();
    (input.props.ref as { current: typeof dom }).current = dom;
    const formRef = form().props.ref as { current: unknown } | undefined;
    if (formRef) formRef.current = { dispatchEvent(event: CustomEvent) {
      if (handoff && event.type === "nba-search-attach") Object.assign(event.detail, handoff);
      return true;
    } };
    // React preserves the edited input at attachment, but subsequent controlled renders can overwrite it.
    if (!hydrating && typeof input.props.value === "string") dom.value = input.props.value;
    hydrating = false;
    commit(harness.layout);
    const interleave = beforeFirstPassive;
    beforeFirstPassive = undefined;
    interleave?.();
    commit(harness.passive);
  }
}
function mount(initialQuery: string, nativeValue: string, variant: "page" | "home" = "page") {
  parameters = { initialQuery, variant };
  dom = { value: nativeValue, focus: () => { focusedElement = dom; prop("onFocus")?.({}); } };
  focusedElement = initialQuery ? dom : null;
  hydrating = true;
  render();
}
function edit(value: string, nativeEvent = { isTrusted: true, inputType: "insertText", isComposing: false }) {
  dom.value = value;
  prop("onChange")?.({ target: dom, currentTarget: dom, nativeEvent });
  render();
}
function event(name: string, nativeEvent: Record<string, unknown> = {}, data?: string) {
  prop(name)?.({ target: dom, currentTarget: dom, nativeEvent, data });
  render();
}
async function waitForSuggestions() {
  await vi.advanceTimersByTimeAsync(400);
  render();
}
const queries = () => request.mock.calls.map(([path]) => new URL(path, "https://fixture.invalid").searchParams.get("q"));
const curry = { id: 201939, name: "Stephen Curry" };
const ok = () => ({ ok: true, json: async () => ({ data: [curry] }) }) as Response;
const form = () => elements(tree).find(node => node.type === "form")!;
const playerLinks = () => elements(tree).filter(node => node.props.role === "option").map(node => node.props.href);
const retry = () => elements(tree).find(node => node.type === "button" && node.props.children === "Try again");
function submitForm(trusted: boolean) {
  const preventDefault = vi.fn();
  (form().props.onSubmit as (event: unknown) => void)({ preventDefault, nativeEvent: { isTrusted: trusted } });
  render();
  return preventDefault;
}
function press(key: string, trusted = true, implicitSubmit = false, repeat = false) {
  const preventDefault = vi.fn();
  prop("onKeyDown")?.({ key, repeat, preventDefault, nativeEvent: { isTrusted: trusted } });
  render();
  if (implicitSubmit && !preventDefault.mock.calls.length) submitForm(trusted);
  return preventDefault;
}


beforeEach(() => {
  harness.slots = [];
  harness.dirty = true;
  beforeFirstPassive = undefined;
  handoff = null;
  harness.push.mockReset();
  request.mockReset().mockImplementation(() => new Promise(() => {}));
  store.mockReset();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: store });
  vi.stubGlobal("document", { body: {}, get activeElement() { return focusedElement; }, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  vi.stubGlobal("window", {});
});
afterEach(() => {
  for (const slot of harness.slots) (slot?.value as Effect | undefined)?.cleanup?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a search draft already in the field at attachment", () => {
  it("retains edited text, but focus alone does not send or save it", async () => {
    mount("", "库里", "home");
    expect(dom.value).toBe("库里");
    event("onFocus");
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
    expect(harness.push).not.toHaveBeenCalled();
    expect(clear()).toBeDefined();
  });

  it("does not send an older URL query when the user edited or cleared its pre-fill", async () => {
    mount("Celtics", "");
    await waitForSuggestions();
    expect(dom.value).toBe("");
    expect(queries()).toEqual([]);
    parameters = { ...parameters, initialQuery: "2544" };
    harness.dirty = true;
    render();
    await waitForSuggestions();
    expect(dom.value).toBe("2544");
    expect(queries()).toEqual(["2544"]);
  });

  it("does not submit a restored or ambiguous edit, but direct further typing restores the debounce", async () => {
    mount("Celtics", "201939");
    edit("库里", { isTrusted: true, inputType: "insertReplacementText", isComposing: false });
    await waitForSuggestions();
    expect(dom.value).toBe("库里");
    expect(queries()).toEqual([]);
    focusedElement = null;
    edit("库里 3");
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    dom.focus();
    edit("库里 30");
    await waitForSuggestions();
    expect(queries()).toEqual(["库里 30"]);
    expect(harness.push).not.toHaveBeenCalled();
  });

  it("does not suggest an intermediate IME value, but can suggest the committed characters", async () => {
    mount("", "库");
    dom.focus();
    event("onCompositionStart");
    edit("库l", { isTrusted: true, inputType: "insertCompositionText", isComposing: true });
    await waitForSuggestions();
    expect(dom.value).toBe("库l");
    expect(queries()).toEqual([]);
    dom.value = "库里";
    event("onCompositionEnd", { isTrusted: true }, "里");
    await waitForSuggestions();
    expect(queries()).toEqual(["库里"]);
  });

  it("does not restore the URL over an input React receives just before its first passive effects", async () => {
    beforeFirstPassive = () => {
      dom.focus();
      dom.value = "201939";
      const nativeEvent = { isTrusted: true, inputType: "insertText", isComposing: false };
      prop("onChange")?.({ target: dom, currentTarget: dom, nativeEvent });
    };
    mount("", "");
    await waitForSuggestions();
    expect(dom.value).toBe("201939");
    expect(queries()).toEqual(["201939"]);
  });

  it("preserves a native field edit not observed by React between attachment and passive effects", async () => {
    beforeFirstPassive = () => { dom.value = "201939"; };
    mount("Celtics", "Celtics");
    await waitForSuggestions();
    expect(dom.value).toBe("201939");
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
  });

  it("keeps the DOM value if React restores its input props during an unobserved attachment event", async () => {
    beforeFirstPassive = () => {
      dom.value = "201939";
      // React's captured change processing can restore a controlled value
      // before effects see the event. An uncontrolled field has no such value.
      const controlled = field().props.value;
      if (typeof controlled === "string") dom.value = controlled;
    };
    mount("", "");
    await waitForSuggestions();
    expect(dom.value).toBe("201939");
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
  });

  it("keeps an uncertain input event during attachment local even when the field is focused", async () => {
    beforeFirstPassive = () => {
      dom.focus();
      dom.value = "201939";
      const nativeEvent = { isTrusted: false, inputType: "insertText", isComposing: false };
      prop("onChange")?.({ target: dom, currentTarget: dom, nativeEvent });
    };
    mount("", "");
    await waitForSuggestions();
    expect(dom.value).toBe("201939");
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
  });

  it("explicit clear clears a held value without a request", async () => {
    mount("", "201939");
    expect(clear()).toBeDefined();
    (clear()?.props.onClick as (() => void))();
    render();
    await waitForSuggestions();
    expect(dom.value).toBe("");
    expect(queries()).toEqual([]);
  });

  it("still requests a nonempty URL pre-fill with no native edit", async () => {
    mount("201939", "201939");
    await waitForSuggestions();
    expect(queries()).toEqual(["201939"]);
  });
});

describe("submission intent and restored field changes", () => {
  it.each(["page", "home"] as const)("keeps a held %s draft local for dispatchEvent and requestSubmit, but allows trusted Enter", async variant => {
    mount("", "201939", variant);
    dom.focus();
    expect(submitForm(false)).toHaveBeenCalled();
    expect(submitForm(true)).toHaveBeenCalled();
    expect(harness.push).not.toHaveBeenCalled();
    expect(queries()).toEqual([]);
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=201939"]]);
    expect(store).not.toHaveBeenCalled();
  });

  it("does not request or save a post-attachment replacement event; trusted paste and undo still work", async () => {
    request.mockResolvedValue(ok());
    mount("", "");
    dom.focus();
    edit("2544", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
    edit("Curry", { isTrusted: true, inputType: "insertFromPaste", isComposing: false });
    await waitForSuggestions();
    expect(queries()).toEqual(["Curry"]);
    edit("201939", { isTrusted: true, inputType: "historyUndo", isComposing: false });
    await waitForSuggestions();
    expect(queries()).toEqual(["Curry", "201939"]);
  });

  it.each([true, false])("does not open the old suggestion after silent restore (selected: %s)", async selected => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    expect(playerLinks()).toEqual(["/player/201939"]);
    if (selected) press("ArrowDown");
    dom.value = "2544";
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=2544"]]);
    expect(playerLinks()).toEqual([]);
  });

  it("cancels the old suggestion and does not submit after a silent restore to an empty field", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    expect(playerLinks()).toEqual(["/player/201939"]);
    dom.value = "";
    press("Enter", true, true);
    expect(playerLinks()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
  });

  it("abandons a retry in the debounce interval if the field silently changes", async () => {
    request.mockRejectedValueOnce(new Error("fixture failure"));
    mount("Curry", "Curry");
    await waitForSuggestions();
    const click = retry()?.props.onClick as (() => void);
    click();
    render();
    expect(retry()?.props["aria-disabled"]).toBe(true);
    dom.value = "2544";
    await waitForSuggestions();
    expect(retry()).toBeUndefined();
    expect(queries()).toEqual(["Curry"]);
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=2544"]]);
    expect(store).not.toHaveBeenCalled();
  });

  it("discards a pending result and its history entry if the field silently changes during the request", async () => {
    let finish!: (value: Response) => void;
    request.mockResolvedValueOnce({ ok: false } as Response)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    mount("Curry", "Curry");
    await waitForSuggestions();
    (retry()?.props.onClick as (() => void))();
    render();
    await waitForSuggestions();
    expect(queries()).toEqual(["Curry", "Curry"]);
    dom.value = "2544";
    finish(ok());
    await waitForSuggestions();
    expect(playerLinks()).toEqual([]);
    expect(retry()).toBeUndefined();
    expect(store).not.toHaveBeenCalled();
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=2544"]]);
  });

  it("confirms an unchanged normalized URL in place, once", async () => {
    mount("201939", "201939 ");
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    press("Enter", true, true);
    press("Enter", true, true);
    await waitForSuggestions();
    expect(harness.push).not.toHaveBeenCalled();
    expect(dom.value).toBe("201939 ");
    expect(queries()).toEqual(["201939"]);
  });

  it.each(["page", "home"] as const)("provides in-repository GET submission before %s attaches", variant => {
    mount("", "", variant);
    expect(form().props.action).toBe("/search");
    expect(form().props.method).toBe("get");
    expect(field().props.name).toBe("q");
    expect(elements(tree).some(node => node.type === "button" && node.props.type === "submit")).toBe(true);
  });
});

describe("a visible suggestion is bound to the search that rendered it", () => {
  const option = () => elements(tree).find(node => node.props.role === "option");
  function movePlayerLink() {
    (option()?.props.onPointerMove as ((event: unknown) => void))({ pointerType: "mouse" });
  }
  function clickPlayerLink() {
    const preventDefault = vi.fn();
    (option()?.props.onClick as ((event: unknown) => void))({ preventDefault });
    return preventDefault;
  }

  it("blocks an old link after a mousemove and click in the same batch", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    press("ArrowDown");
    dom.value = "2544";
    movePlayerLink();
    const prevented = clickPlayerLink();
    render();
    expect(prevented).toHaveBeenCalledTimes(1);
    expect(playerLinks()).toEqual([]);
  });

  it("does not remove the old hit target during a separate move, and blocks the later click", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    dom.value = "2544";
    movePlayerLink();
    render();
    expect(playerLinks()).toEqual(["/player/201939"]);
    const prevented = clickPlayerLink();
    render();
    expect(prevented).toHaveBeenCalledTimes(1);
    expect(playerLinks()).toEqual([]);
    expect(dom.value).toBe("2544");
  });

  it("does not block a mouse selection whose visible query still matches", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    movePlayerLink();
    render();
    expect(field().props["aria-activedescendant"]).toBe("first-player-input-players-201939");
    const prevented = clickPlayerLink();
    render();
    expect(prevented).not.toHaveBeenCalled();
    expect(playerLinks()).toEqual([]);
  });

  it("blocks a stale touch click even without a preceding mousemove", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry", "home");
    await waitForSuggestions();
    dom.value = "2544";
    const prevented = clickPlayerLink();
    render();
    expect(prevented).toHaveBeenCalledTimes(1);
    expect(playerLinks()).toEqual([]);
  });

  it("blocks a stale middle click without blocking a valid native middle click", async () => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    const auxClick = option()?.props.onAuxClick as ((event: unknown) => void) | undefined;
    const valid = vi.fn();
    auxClick?.({ button: 1, preventDefault: valid });
    expect(valid).not.toHaveBeenCalled();
    expect(playerLinks()).toEqual(["/player/201939"]);
    dom.value = "2544";
    const stale = vi.fn();
    auxClick?.({ button: 1, preventDefault: stale });
    render();
    expect(stale).toHaveBeenCalledTimes(1);
    expect(playerLinks()).toEqual([]);
    expect(dom.value).toBe("2544");
  });

  it.each(["onContextMenu", "onDragStart"])("blocks a stale %s default without displacing the hit target", async handler => {
    request.mockResolvedValue(ok());
    mount("Curry", "Curry");
    await waitForSuggestions();
    const event = option()?.props[handler] as ((event: unknown) => void) | undefined;
    const valid = vi.fn();
    event?.({ preventDefault: valid });
    expect(valid).not.toHaveBeenCalled();
    dom.value = "2544";
    const stale = vi.fn();
    event?.({ preventDefault: stale });
    render();
    expect(stale).toHaveBeenCalledTimes(1);
    expect(playerLinks()).toEqual(["/player/201939"]);
  });

  it("does not announce empty suggestions from a focus event during attachment", async () => {
    beforeFirstPassive = () => { dom.focus(); };
    mount("Curry", "Curry");
    expect(elements(tree).find(node => node.props["aria-live"] === "polite")?.props.children).not.toContain("0 players");
    expect(queries()).toEqual([]);
  });
});

describe("composition and the native search form handoff", () => {
  function activateSearch(physical = false, focused = false) {
    const button = elements(tree).find(node => node.type === "button" && node.props.type === "submit")!;
    const preventDefault = vi.fn();
    (button.props.onClick as ((event: unknown) => void))({
      nativeEvent: { isTrusted: true }, detail: physical ? 1 : 0, preventDefault,
      currentTarget: { matches: () => focused },
    });
    render();
    return preventDefault;
  }

  it.each(["home", "page"] as const)("ships a static scoped composition guard on the %s form before hydration", variant => {
    mount("", "", variant);
    const descendants = elements(form()).slice(1);
    const scripts = descendants.filter(node => node.type === "script");
    expect(scripts).toHaveLength(1);
    expect(descendants[0]).toBe(scripts[0]);
    expect((scripts[0].props.dangerouslySetInnerHTML as { __html: string }).__html).toContain("nba-search-attach");
  });

  it("does not let a pre-attachment composition implicitly activate the search button", async () => {
    handoff = { composing: true, imeEnter: false, uncertainEnd: false };
    mount("", "库li", "home");
    dom.focus();
    press("Enter", true, true);
    activateSearch();
    await waitForSuggestions();
    expect(harness.push).not.toHaveBeenCalled();
    expect(queries()).toEqual([]);
  });

  it("blocks an implicit activation in the same composing Enter stroke after compositionend, then allows a new Enter", async () => {
    mount("", "库li");
    dom.focus();
    event("onCompositionStart", { isTrusted: true });
    press("Enter", true, true);
    dom.value = "库里";
    event("onCompositionEnd", { isTrusted: true }, "里");
    activateSearch();
    expect(harness.push).not.toHaveBeenCalled();
    prop("onKeyUp")?.({ key: "Enter", nativeEvent: { isTrusted: true } });
    render();
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93%E9%87%8C"]]);
  });

  it("does not query or write history for the auto-repeat of the same composition Enter", async () => {
    request.mockResolvedValue(ok());
    mount("", "库li");
    dom.focus();
    event("onCompositionStart", { isTrusted: true });
    expect(press("Enter", true, true)).not.toHaveBeenCalled();
    dom.value = "库里";
    event("onCompositionEnd", { isTrusted: true }, "里");
    expect(press("Enter", true, true, true)).toHaveBeenCalled();
    await waitForSuggestions();
    expect(dom.value).toBe("库里");
    expect(queries()).toEqual([]);
    expect(store).not.toHaveBeenCalled();
    expect(harness.push).not.toHaveBeenCalled();
    prop("onKeyUp")?.({ key: "Enter", nativeEvent: { isTrusted: true } });
    render();
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93%E9%87%8C"]]);
  });

  it("does not implicitly activate a focused submit button through repeated Enter across attachment", async () => {
    handoff = { composing: false, imeEnter: true, uncertainEnd: false };
    mount("", "库里", "home");
    const preventDefault = vi.fn();
    const down = form().props.onKeyDownCapture as ((event: unknown) => void) | undefined;
    down?.({ key: "Enter", repeat: true, target: {}, nativeEvent: { isTrusted: true }, preventDefault });
    if (!preventDefault.mock.calls.length) activateSearch(false, true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(harness.push).not.toHaveBeenCalled();
    expect(queries()).toEqual([]);
    activateSearch(true);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93%E9%87%8C"]]);
  });

  it("does not leave a composing Enter latch after switching focus", async () => {
    handoff = { composing: false, imeEnter: true, uncertainEnd: false };
    mount("", "库里");
    const blur = form().props.onBlurCapture as ((event: unknown) => void) | undefined;
    blur?.({ nativeEvent: { isTrusted: true } });
    activateSearch(false);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93%E9%87%8C"]]);
    expect(queries()).toEqual([]);
  });

  it("does not let an untrusted compositionend unlock a partial word on its own", async () => {
    mount("", "库li");
    dom.focus();
    event("onCompositionStart", { isTrusted: true });
    event("onCompositionEnd", { isTrusted: false }, "li");
    activateSearch();
    await waitForSuggestions();
    expect(harness.push).not.toHaveBeenCalled();
    expect(queries()).toEqual([]);
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93li"]]);
  });
});

describe("feedback for an unconfirmed search draft", () => {
  const message = "Not searched yet. Press Enter or tap the search icon.";
  const hint = () => elements(tree).find(node => node.type === "p" && node.props.children === message);
  const visibleHint = () => Boolean(hint() && (hint()?.props.style as { visibility?: string } | undefined)?.visibility !== "hidden");
  const live = () => elements(tree).find(node => node.props["aria-live"] === "polite")?.props.children;

  it("explains that a focused retained draft is unsent without echoing it or starting a request", async () => {
    mount("", "Stephen Curry", "home");
    expect(visibleHint()).toBe(false);
    dom.focus(); render();
    expect(visibleHint()).toBe(true);
    expect(live()).toContain(message);
    expect(live()).not.toContain("Stephen Curry");
    submitForm(true);
    await waitForSuggestions();
    expect(visibleHint()).toBe(true);
    expect(queries()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();

    focusedElement = null;
    event("onBlur");
    expect(visibleHint()).toBe(false);
    expect(hint()).toBeDefined();
    expect(live()).not.toContain(message);
    dom.focus(); render();
    expect(visibleHint()).toBe(true);
    const submitButton = elements(form()).find(node => node.type === "button" && node.props.type === "submit")!;
    (submitButton.props.onClick as (event: unknown) => void)({ detail: 1, preventDefault: vi.fn(), nativeEvent: { isTrusted: true } });
    render();
    expect(harness.push.mock.calls).toEqual([["/search?q=Stephen%20Curry"]]);
    expect(visibleHint()).toBe(false);
    dom.focus(); render();
    expect(visibleHint()).toBe(false);
  });

  it("waits for the actual release after an IME confirmation, not a synthetic release or repeat", async () => {
    handoff = { composing: true, imeEnter: true, uncertainEnd: false };
    mount("", "库li", "home");
    dom.focus(); render();
    expect(visibleHint()).toBe(false);
    dom.value = "库里";
    event("onCompositionEnd", { isTrusted: true }, "里");
    expect(visibleHint()).toBe(false);
    press("Enter", true, true, true);
    // Key is a React event property; the trust flag belongs to nativeEvent.
    prop("onKeyUp")?.({ key: "Enter", nativeEvent: { isTrusted: false } });
    render();
    expect(visibleHint()).toBe(false);
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    prop("onKeyUp")?.({ key: "Enter", nativeEvent: { isTrusted: true } });
    render();
    expect(visibleHint()).toBe(true);
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=%E5%BA%93%E9%87%8C"]]);
    expect(visibleHint()).toBe(false);
  });

  it("leaves no draft notice for short input, continued editing, clearing or another URL", async () => {
    mount("", "C", "home");
    dom.focus(); render();
    expect(visibleHint()).toBe(false);
    edit("Curry");
    await waitForSuggestions();
    expect(queries()).toEqual(["Curry"]);
    expect(visibleHint()).toBe(false);

    edit("Celtics", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    expect(visibleHint()).toBe(true);
    (clear()?.props.onClick as (() => void) | undefined)?.();
    render();
    expect(visibleHint()).toBe(false);
    expect(dom.value).toBe("");

    edit("Lakers", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    expect(visibleHint()).toBe(true);
    parameters = { ...parameters, initialQuery: "2544" };
    harness.dirty = true; render();
    expect(visibleHint()).toBe(false);
    expect(dom.value).toBe("2544");
  });
});

describe("physical composing-key signals before a composition event", () => {
  const message = "Not searched yet. Press Enter or tap the search icon.";
  const visible = () => elements(tree).some(node => node.type === "p" && node.props.children === message &&
    (node.props.style as { visibility?: string } | undefined)?.visibility !== "hidden");
  const announced = () => (elements(tree).find(node => node.props["aria-live"] === "polite")?.props.children as unknown[]).includes(message);
  function send(type: "onKeyDown" | "onKeyUp", key: string | undefined, code: string | undefined, keyCode: number, trust: boolean, isComposing: boolean, repeat = false) {
    const preventDefault = vi.fn();
    if (type === "onKeyUp") {
      const capture = vi.mocked(document.addEventListener).mock.calls.findLast(([name]) => name === "keyup")?.[1];
      if (typeof capture === "function") capture({ key, code, keyCode, isTrusted: trust, isComposing } as globalThis.KeyboardEvent);
    }
    prop(type)?.({ key, code, keyCode, repeat, preventDefault, nativeEvent: { keyCode, isTrusted: trust, isComposing } });
    render();
    return preventDefault;
  }

  it.each(["page", "home"] as const)("waits for the matching trusted Process-key release before prompting on %s", async variant => {
    mount("", "Curry", variant);
    dom.focus(); render();
    expect(visible()).toBe(true);
    expect(announced()).toBe(true);
    send("onKeyDown", "Process", "KeyA", 229, true, false);
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);
    send("onKeyUp", "Shift", "ShiftLeft", 16, true, false);
    send("onKeyUp", "a", "KeyA", 65, false, false);
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);
    send("onKeyUp", "a", "KeyA", 65, true, false);
    expect(visible()).toBe(true);
    expect(announced()).toBe(true);
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=Curry"]]);
  });

  it.each(["page", "home"] as const)("requires both the release and any actual composition to finish on %s", async variant => {
    mount("", "Curry", variant);
    dom.focus(); render();
    send("onKeyDown", "a", "KeyA", 65, true, true);
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);
    send("onKeyUp", "a", "KeyA", 65, true, true);
    expect(visible()).toBe(false);
    event("onCompositionStart", { isTrusted: true });
    event("onCompositionEnd", { isTrusted: false });
    expect(visible()).toBe(false);
    event("onCompositionEnd", { isTrusted: true });
    expect(visible()).toBe(true);

    send("onKeyDown", "Process", "KeyA", 229, true, true);
    event("onCompositionStart", { isTrusted: true });
    event("onCompositionEnd", { isTrusted: true });
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);
    send("onKeyUp", "a", "KeyA", 65, true, false);
    expect(visible()).toBe(true);
    expect(announced()).toBe(true);
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });
  it.each([
    ["page", "Unidentified", "", 229, false],
    ["home", "Unidentified", "", 229, false],
    ["page", "Unidentified", "Unidentified", 229, true],
    ["home", "Unidentified", "Unidentified", 229, true],
    ["page", undefined, undefined, 65, true],
    ["home", undefined, undefined, 65, true],
  ] as const)("waits for a trusted anonymous composing-key release on %s (%s / %s / %s / %s)", async (variant, key, code, keyCode, composing) => {
    mount("", "Curry", variant);
    dom.focus(); render();
    expect(visible()).toBe(true);
    const down = send("onKeyDown", key, code, keyCode, true, composing);
    expect(down).not.toHaveBeenCalled();
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);

    send("onKeyUp", "Shift", "ShiftLeft", 16, true, false);
    send("onKeyUp", "Process", "KeyA", 229, true, false);
    send("onKeyUp", key, code, 0, true, false);
    send("onKeyUp", key, code, 229, false, false);
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);

    event("onCompositionStart", { isTrusted: true });
    if (!composing) {
      event("onCompositionEnd", { isTrusted: true });
      expect(visible()).toBe(false);
      send("onKeyUp", key, code, 229, true, false);
    } else {
      send("onKeyUp", key, code, keyCode, true, true);
      event("onCompositionEnd", { isTrusted: false });
      expect(visible()).toBe(false);
      event("onCompositionEnd", { isTrusted: true });
    }
    expect(visible()).toBe(true);
    expect(announced()).toBe(true);
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(harness.push).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  it("does not carry unpaired anonymous signals across real Clear, confirmation or a replaced URL", () => {
    mount("", "Curry", "page");
    dom.focus(); render();
    send("onKeyDown", "Unidentified", "", 229, true, false);
    expect(visible()).toBe(false);
    (clear()?.props.onClick as (() => void) | undefined)?.(); render();
    edit("Lakers", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    expect(visible()).toBe(true);

    send("onKeyDown", "Unidentified", "", 229, true, false);
    press("Enter", true, true);
    expect(harness.push.mock.calls).toEqual([["/search?q=Lakers"]]);
    expect(visible()).toBe(false);
    edit("Celtics", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    dom.focus(); render();
    expect(visible()).toBe(true);

    send("onKeyDown", "Unidentified", "", 229, true, false);
    parameters = { ...parameters, initialQuery: "2544" };
    harness.dirty = true; render();
    edit("Jordan", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    expect(visible()).toBe(true);
  });

  it("waits for both anonymous signals without counting auto-repeat as a second press", () => {
    mount("", "Curry", "home");
    dom.focus(); render();
    send("onKeyDown", "Unidentified", "", 229, true, false);
    send("onKeyDown", "Unidentified", "", 229, true, false, true);
    send("onKeyDown", "Unidentified", "", 229, true, false);
    expect(visible()).toBe(false);
    send("onKeyUp", "Unidentified", "", 229, true, false);
    expect(visible()).toBe(false);
    send("onKeyUp", "Unidentified", "", 229, true, false);
    expect(visible()).toBe(true);
    expect(harness.push).not.toHaveBeenCalled();
  });

  it.each([
    ["page", "named", "clear"],
    ["home", "mixed", "clear"],
    ["page", "mixed", "submit"],
    ["home", "named", "submit"],
    ["page", "named", "edit"],
    ["home", "mixed", "edit"],
    ["page", "mixed", "url"],
    ["home", "named", "unmount"],
  ] as const)("retires a %s draft with %s signals on %s, not on blur or unrelated release", async (variant, signals, action) => {
    mount("", "Curry", variant);
    dom.focus(); render();
    send("onKeyDown", "Process", "KeyA", 229, true, false);
    if (signals === "mixed") send("onKeyDown", "Unidentified", "", 229, true, false);
    const listeners = () => vi.mocked(document.addEventListener).mock.calls.filter(([name]) => name === "keyup");
    expect(listeners()).toHaveLength(1);
    const registration = listeners()[0];
    const removed = () => vi.mocked(document.removeEventListener).mock.calls.some(([type, handler]) => type === "keyup" && handler === registration[1]);
    expect(visible()).toBe(false);
    focusedElement = null; event("onBlur", { isTrusted: true });
    send("onKeyUp", "Shift", "ShiftLeft", 16, true, false);
    send("onKeyUp", "a", "KeyA", 65, false, false);
    dom.focus(); render();
    expect(visible()).toBe(false);
    expect(announced()).toBe(false);
    expect(removed()).toBe(false);

    if (action === "clear") {
      (clear()?.props.onClick as (() => void) | undefined)?.();
      render();
      expect(dom.value).toBe("");
    } else if (action === "submit") {
      press("Enter", true, true);
      expect(harness.push.mock.calls).toEqual([["/search?q=Curry"]]);
    } else if (action === "edit") {
      edit("Curry edited");
    } else if (action === "url") {
      parameters = { ...parameters, initialQuery: "2544" };
      harness.dirty = true; render();
      expect(dom.value).toBe("2544");
    } else {
      for (const slot of harness.slots) (slot?.value as Effect | undefined)?.cleanup?.();
      harness.slots = []; harness.dirty = true;
      mount("", "Timberwolves", variant);
    }
    expect(removed()).toBe(true);
    edit("Timberwolves", { isTrusted: false, inputType: "insertReplacementText", isComposing: false });
    dom.focus(); render();
    expect(visible()).toBe(true);
    expect(announced()).toBe(true);
    expect(listeners()).toHaveLength(1);
    await waitForSuggestions();
    expect(queries()).toEqual([]);
    expect(harness.push.mock.calls).toHaveLength(action === "submit" ? 1 : 0);
    expect(store).not.toHaveBeenCalled();
  });

});
