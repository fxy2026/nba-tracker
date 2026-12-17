import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en';

type Effect = { run: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void };
type Hook =
  | { kind: 'state'; value: unknown; set: (value: unknown) => void }
  | { kind: 'ref'; value: { current: unknown } }
  | { kind: 'effect'; value: Effect }
  | { kind: 'callback'; fn: unknown; deps: readonly unknown[] };
const runtime = vi.hoisted(() => ({
  hooks: [] as Hook[], cursor: 0, effects: [] as { index: number; effect: Effect; old?: Effect }[],
  dirty: true,
}));

// Exercise the real picker handlers/effects, with persistent hook state and
// cleanup-before-setup ordering. DOM containment and scrolling are explicit
// fixtures; this does not claim browser layout or native focus integration.
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useId: () => 'compare-picker-test',
  useState: (initial: unknown) => {
    const index = runtime.cursor++;
    let slot = runtime.hooks[index];
    if (!slot) {
      const state: Extract<Hook, { kind: 'state' }> = {
        kind: 'state', value: typeof initial === 'function' ? initial() : initial,
        set(value) {
          const next = typeof value === 'function' ? value(state.value) : value;
          if (!Object.is(next, state.value)) { state.value = next; runtime.dirty = true; }
        },
      };
      runtime.hooks[index] = slot = state;
    }
    if (slot.kind !== 'state') throw new Error('Hook order changed');
    return [slot.value, slot.set];
  },
  useRef: (initial: unknown) => {
    const index = runtime.cursor++;
    runtime.hooks[index] ??= { kind: 'ref', value: { current: initial } };
    const slot = runtime.hooks[index];
    if (slot.kind !== 'ref') throw new Error('Hook order changed');
    return slot.value;
  },
  useCallback: (fn: unknown, deps: readonly unknown[]) => {
    const index = runtime.cursor++;
    const old = runtime.hooks[index];
    if (!old || old.kind !== 'callback' || deps.some((d, i) => !Object.is(d, old.deps[i]))) {
      runtime.hooks[index] = { kind: 'callback', fn, deps };
    }
    return (runtime.hooks[index] as Extract<Hook, { kind: 'callback' }>).fn;
  },
  useEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
  useLayoutEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
}));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/components/LocaleProvider', () => ({ useLocale: () => ({ locale: 'en', t: en }) }));
vi.mock('@/components/ToastProvider', () => ({ useToast: () => ({ toast: vi.fn() }) }));
import CompareClient, { type PlayerData } from '@/app/compare/CompareClient';

type BoxProps = {
  player: PlayerData | null; query: string; results: PlayerData[]; placeholder: string;
  isZh: boolean; compact?: boolean; searchPhase?: string; onRetry?: () => void;
  preferredPlayerId?: number | null; linkPhase?: string; linkSlot?: number; onLinkRetry?: () => void;
  earlyDraft?: string | null; onEarlyDraft?: (value: string) => void; acceptEarlyDraft?: boolean;
  onPick: (p: PlayerData) => void;
  onQuery: (q: string) => void; onClear?: () => void;
};
type Element = ReactElement<Record<string, unknown>>;
function nodes(node: ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node as Element, ...nodes(node.props.children)];
}

const curry: PlayerData = { personId: 201939, firstName: 'Stephen', lastName: 'Curry', teamAbbr: 'GSW', teamName: 'Warriors', teamCity: 'Golden State', jersey: '30', position: 'G', pts: 25, reb: 4, ast: 6 };
const season: PlayerData = { ...curry, iconicId: '201939-2015', isIconicSeason: true, season: '2015-16' };
const seth: PlayerData = { ...curry, personId: 203552, firstName: 'Seth' };
class Target { constructor(readonly inside: boolean) {} }
const inside = new Target(true);
const outside = new Target(false);
const contains = (target: unknown) => target instanceof Target && target.inside;
const scroll = vi.fn();
const focus = vi.fn();
let props: BoxProps;
let renderPicker: (props: BoxProps) => ReactNode;
let tree: ReactNode;
let listeners: Map<string, Set<(event: unknown) => void>>;
const inputDocument: { activeElement: unknown } = { activeElement: null };
const field = { value: "", focus, ownerDocument: inputDocument };

function reset() { runtime.hooks = []; runtime.cursor = 0; runtime.effects = []; runtime.dirty = true; }
function flush() {
  for (let renders = 0; runtime.dirty; renders++) {
    if (renders > 30) throw new Error('Effects did not settle');
    runtime.dirty = false; runtime.cursor = 0; runtime.effects = [];
    tree = renderPicker(props);
    for (const node of nodes(tree)) {
      const ref = node.props.ref as { current: unknown } | ((value: unknown) => void) | undefined;
      const value = node.type === 'input' ? field
        : { contains, focus, scrollIntoView: scroll, querySelector: () => ({ scrollIntoView: scroll }) };
      if (typeof ref === 'function') ref(value);
      else if (ref) ref.current = value;
    }
    const effects = runtime.effects;
    for (const pending of effects) pending.old?.cleanup?.();
    for (const pending of effects) {
      const cleanup = pending.effect.run();
      runtime.hooks[pending.index] = { kind: 'effect', value: { ...pending.effect, cleanup: cleanup || undefined } };
    }
  }
}
function update(next: Partial<BoxProps>) { props = { ...props, ...next }; runtime.dirty = true; flush(); }
function input() { return nodes(tree).find(n => n.type === 'input')!; }
function options() { return nodes(tree).filter(n => n.type === 'button' && n.props.children !== 'Remove' && n.props.children !== '移除'); }
function call(node: Element, handler: string, event: unknown = {}) { (node.props[handler] as ((e: unknown) => void) | undefined)?.(event); flush(); }
function key(key: string, extra: Record<string, unknown> = {}) {
  const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn(), nativeEvent: { isComposing: false }, ...extra };
  call(input(), 'onKeyDown', event); return event;
}
function point(target: Target) {
  for (const listener of listeners.get('pointerdown') ?? []) listener({ target });
  flush();
}
function blur(target: Target | null) {
  const owner = nodes(tree).find(n => typeof n.props.onBlur === 'function') ?? input();
  call(owner, 'onBlur', { currentTarget: { contains }, relatedTarget: target });
}
function unmount() {
  for (const slot of runtime.hooks) if (slot.kind === 'effect') slot.value.cleanup?.();
}

beforeEach(() => {
  reset(); listeners = new Map(); scroll.mockClear(); focus.mockClear();
  field.value = "Curry"; inputDocument.activeElement = field;
  vi.stubGlobal('Node', Target);
  vi.stubGlobal('document', {
    addEventListener: (type: string, callback: (event: unknown) => void) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type)!.add(callback); },
    removeEventListener: (type: string, callback: (event: unknown) => void) => { listeners.get(type)?.delete(callback); },
  });
  const page = CompareClient();
  const box = nodes(page).find(n => typeof n.type === 'function' && n.type.name === 'PlayerSearchBox')!;
  renderPicker = box.type as (props: BoxProps) => ReactNode;
  reset();
  props = { player: null, query: 'Curry', results: [seth, curry, season], placeholder: 'Search player 1...', isZh: false, onPick: vi.fn(), onQuery: vi.fn() };
  flush();
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

describe('Compare picker dismissal and keyboard interaction', () => {
  it('Escape closes suggestions and preserves the draft until focus reopens them', () => {
    expect(options()).toHaveLength(3);
    key('Escape');
    expect(options()).toHaveLength(0);
    expect(input().props.value).toBe('Curry');
    expect(props.onQuery).not.toHaveBeenCalled();
    update({ results: [curry, season] });
    expect(options()).toHaveLength(0);
    call(input(), 'onFocus');
    expect(options()).toHaveLength(2);
  });

  it('outside pointer clicks dismiss but inside clicks keep suggestions usable', () => {
    point(inside); expect(options()).toHaveLength(3);
    point(outside); expect(options()).toHaveLength(0);
    expect(props.onPick).not.toHaveBeenCalled();
  });

  it('outside dismissal during a pending search also suppresses its late results', () => {
    update({ results: [] }); point(outside); update({ results: [curry] });
    expect(options()).toHaveLength(0);
    call(input(), 'onFocus'); expect(options()).toHaveLength(1);
  });

  it('Escape during a pending search suppresses late results until the input is clicked', () => {
    update({ results: [] }); key('Escape'); update({ results: [curry] });
    expect(options()).toHaveLength(0);
    call(input(), 'onClick'); expect(options()).toHaveLength(1);
  });

  it('Tab and focus leaving the picker dismiss without preventing normal navigation', () => {
    const tab = key('Tab'); expect(tab.preventDefault).not.toHaveBeenCalled();
    expect(options()).toHaveLength(0);
    call(input(), 'onFocus'); blur(inside); expect(options()).toHaveLength(3);
    blur(outside); expect(options()).toHaveLength(0);
    call(input(), 'onFocus'); blur(null); expect(options()).toHaveLength(0);
  });

  it('ArrowDown and Enter select the full highlighted iconic-season record', () => {
    key('ArrowDown'); key('ArrowDown'); key('ArrowDown');
    const enter = key('Enter');
    expect(enter.preventDefault).toHaveBeenCalled();
    expect(props.onPick).toHaveBeenCalledExactlyOnceWith(season);
    expect(options()).toHaveLength(0);
  });

  it('up/down wrap, reopen after Escape, and scroll the highlighted result into view', () => {
    key('ArrowUp'); expect(options()[2].props['aria-selected']).toBe(true);
    key('ArrowDown'); expect(options()[0].props['aria-selected']).toBe(true);
    key('ArrowUp'); expect(options()[2].props['aria-selected']).toBe(true);
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    key('Escape'); key('ArrowDown'); expect(options()[0].props['aria-selected']).toBe(true);
  });

  it('Enter alone and IME composition never pick a player or dismiss the popup', () => {
    const enter = key('Enter'); expect(enter.preventDefault).not.toHaveBeenCalled();
    key('ArrowDown'); key('Enter', { nativeEvent: { isComposing: true } });
    key('Escape', { nativeEvent: { isComposing: true } });
    key('Enter', { keyCode: 229 });
    expect(props.onPick).not.toHaveBeenCalled(); expect(options()).toHaveLength(3);
  });

  it('query and result changes reset the active selection instead of selecting stale rows', () => {
    key('ArrowDown');
    update({ query: 'James', results: [] }); key('Enter');
    update({ results: [season] }); key('Enter');
    expect(props.onPick).not.toHaveBeenCalled();
    key('ArrowDown'); update({ results: [curry] }); key('Enter');
    expect(props.onPick).not.toHaveBeenCalled();
    expect(input().props['aria-activedescendant']).toBeUndefined();
  });

  it('provides named combobox/listbox semantics and distinct career/season option identities', () => {
    expect(input().props.role).toBe('combobox');
    expect(input().props['aria-label']).toBe(props.placeholder);
    expect(input().props['aria-expanded']).toBe(true);
    const list = nodes(tree).find(n => n.props.role === 'listbox')!;
    expect(input().props['aria-controls']).toBe(list.props.id);
    expect(options().every(n => n.props.role === 'option' && n.props.tabIndex === -1)).toBe(true);
    expect(new Set(options().map(n => n.key)).size).toBe(3);
    expect(new Set(options().map(n => n.props.id)).size).toBe(3);
    key('ArrowDown'); expect(input().props['aria-activedescendant']).toBe(options()[0].props.id);
    key('Escape'); expect(input().props['aria-expanded']).toBe(false);
    expect(input().props['aria-activedescendant']).toBeUndefined();
  });

  it.each([false, true])('mouse selection remains available for compact=%s', compact => {
    update({ compact });
    const mouse = { preventDefault: vi.fn() };
    call(options()[2], 'onMouseDown', mouse);
    expect(mouse.preventDefault).toHaveBeenCalled();
    call(options()[2], 'onClick');
    expect(props.onPick).toHaveBeenCalledExactlyOnceWith(season);
    expect(options()).toHaveLength(0);
  });

  it('keeps new preset drafts discoverable after dismissing a previous query', () => {
    key('Escape'); update({ query: 'Jordan', results: [curry] });
    expect(options()).toHaveLength(1);
  });

  it('editing the draft reopens its suggestions and clears the old highlight', () => {
    key('ArrowDown'); key('Escape');
    call(input(), 'onChange', { target: { value: 'Curry' } });
    expect(props.onQuery).toHaveBeenCalledExactlyOnceWith('Curry');
    expect(options()).toHaveLength(3);
    expect(input().props['aria-activedescendant']).toBeUndefined();
  });

  it('hides short queries and selected players, and cleans up outside listeners', () => {
    update({ query: 'C' }); expect(options()).toHaveLength(0);
    update({ query: 'Curry', player: curry }); expect(options()).toHaveLength(0);
    unmount(); expect(listeners.get('pointerdown')?.size ?? 0).toBe(0);
  });
});

it.each(["en", "zh"])("reports a failure and only retries a matching draft explicitly (%s)", locale => {
  const onRetry = vi.fn();
  update({ results: [], searchPhase: "error", onRetry, isZh: locale === "zh" });
  const retry = nodes(tree).find(n => n.type === "button" && n.props.children === (locale === "zh" ? "重试搜索" : "Retry search"));
  expect(retry?.props.className).toContain("min-h-11");
  expect(nodes(tree).some(n => n.props.role === "status")).toBe(true);
  key("Enter", { nativeEvent: { isComposing: true } });
  expect(onRetry).not.toHaveBeenCalled();
  key("Enter");
  expect(onRetry).toHaveBeenCalledOnce();
  expect(props.onPick).not.toHaveBeenCalled();
  update({ searchPhase: "loading" });
  key("Escape");
  update({ searchPhase: "error" });
  expect(nodes(tree).some(n => n.type === "button")).toBe(false);
  call(input(), "onFocus");
  call(nodes(tree).find(n => n.type === "button")!, "onClick");
  expect(onRetry).toHaveBeenCalledTimes(2);
  expect(focus).toHaveBeenCalled();
  update({ searchPhase: "empty" });
  key("Enter");
  expect(onRetry).toHaveBeenCalledTimes(2);
});

it("allows forward Tab from an error input into its retry control without showing a late result after blur", () => {
  update({ results: [], searchPhase: "error", onRetry: vi.fn() });
  key("Tab", { shiftKey: false });
  expect(nodes(tree).some(n => n.type === "button")).toBe(true);
  blur(outside);
  update({ searchPhase: "ready", results: [curry] });
  expect(input().props["aria-expanded"]).toBe(false);
});

it("keeps the draft's feedback layout mounted when a pointer leaves and a response arrives", () => {
  const space = () => nodes(tree).find(n => Object.hasOwn(n.props, "data-compare-draft-feedback"));
  update({ results: [], searchPhase: "error", onRetry: vi.fn() });
  expect(space()?.type).toBe("div");
  point(outside);
  expect(space()?.type).toBe("div");
  expect(nodes(tree).some(n => n.type === "button")).toBe(false);
  update({ searchPhase: "ready", results: [curry] });
  expect(space()?.type).toBe("div");
  expect(input().props["aria-expanded"]).toBe(false);
});

it("positions the results from the input grid row instead of the draft status space", () => {
  const list = nodes(tree).find(n => n.props.role === "listbox");
  expect(list?.props.style).toMatchObject({ gridRow: "1 / 2", gridColumn: "1 / 2" });
  expect(nodes(tree).some(n => Object.hasOwn(n.props, "data-compare-draft-feedback"))).toBe(true);
});

it.each(["zh", "en"])("labels the link-only retry without exposing an identifier in %s", locale => {
  const onLinkRetry = vi.fn();
  update({ results: [], query: "", linkPhase: "error", linkSlot: 3, onLinkRetry, isZh: locale === "zh" });
  const retry = nodes(tree).find(n => n.type === "button" && n.props["aria-label"] ===
    (locale === "zh" ? "重试载入第 3 位球员" : "Retry loading player 3"));
  expect(retry?.props.className).toContain("min-h-11");
  key("Enter", { nativeEvent: { isComposing: true } });
  expect(onLinkRetry).not.toHaveBeenCalled();
  key("Enter");
  expect(onLinkRetry).toHaveBeenCalledOnce();
  expect(focus).toHaveBeenCalled();
  expect(props.onPick).not.toHaveBeenCalled();
  update({ linkPhase: "loading" });
  key("Enter");
  expect(onLinkRetry).toHaveBeenCalledOnce();
});

it("retains a live description node across link lookup and leaves the same editable input in place", () => {
  const onLinkRetry = vi.fn();
  const status = () => nodes(tree).find(n => n.props.role === "status" && String(n.props.id).endsWith("-link-status"));
  const slot = () => input().props.id ?? input().props["aria-label"];
  update({ results: [], query: "", linkPhase: "loading", linkSlot: 2, onLinkRetry });
  const description = input().props["aria-describedby"];
  const original = slot();
  expect(status()?.props.id).toBe(description);
  key("Enter");
  expect(onLinkRetry).not.toHaveBeenCalled();

  update({ linkPhase: "error" });
  expect(status()?.props.id).toBe(description);
  expect(status()?.props.children).toContain("Player 2");
  expect(slot()).toBe(original);
  key("Enter");
  expect(onLinkRetry).toHaveBeenCalledOnce();

  update({ linkPhase: "idle", player: curry });
  expect(status()?.props.id).toBe(description);
  expect(status()?.props.children).toBe("");
  expect(input().props["aria-describedby"]).toBeUndefined();
  expect(input().props.value).toBe("Stephen Curry");
  expect(slot()).toBe(original);
  key("Enter");
  expect(onLinkRetry).toHaveBeenCalledOnce();
});

it.each(["zh", "en"])("exposes third-slot retry and explicit removal as distinct actions (%s)", locale => {
  const onLinkRetry = vi.fn(), onClear = vi.fn();
  const button = (name: string) => nodes(tree).find(n => n.type === "button" && n.props["aria-label"] === name);
  const retryName = locale === "zh" ? "重试载入第 3 位球员" : "Retry loading player 3";
  const removeName = locale === "zh" ? "移除第三人" : "Remove third player";
  update({ results: [], compact: true, query: "", linkPhase: "error", linkSlot: 3, onLinkRetry, onClear, isZh: locale === "zh" });
  expect(button(removeName)).toBeUndefined();
  call(button(retryName)!, "onClick");
  expect(onLinkRetry).toHaveBeenCalledOnce();
  expect(onClear).not.toHaveBeenCalled();
  update({ linkPhase: "idle", player: curry });
  expect(button(retryName)).toBeUndefined();
  expect(input().props.value).toBe("Stephen Curry");
  call(button(removeName)!, "onClick");
  expect(onClear).toHaveBeenCalledOnce();
  expect(onLinkRetry).toHaveBeenCalledOnce();
});

it.each(["zh", "en"])("offers a labeled slow linked-slot recovery independently of draft search in %s", locale => {
  const onLinkRetry = vi.fn();
  const onRetry = vi.fn();
  update({ results: [], query: "", linkPhase: "slow", linkSlot: 2, onLinkRetry, onRetry, isZh: locale === "zh" });
  const status = nodes(tree).find(n => n.props.id === input().props["aria-describedby"]);
  expect(status?.props.children).toBe(locale === "zh" ? "仍在载入第 2 位球员…" : "Still loading player 2…");
  const retry = nodes(tree).find(n => n.type === "button" && n.props["aria-label"] ===
    (locale === "zh" ? "重试载入第 2 位球员" : "Retry loading player 2"))!;
  expect(retry).toBeDefined();
  expect(key("Enter", { repeat: true }).preventDefault).not.toHaveBeenCalled();
  expect(key("Enter", { nativeEvent: { isComposing: true } }).preventDefault).not.toHaveBeenCalled();
  expect(key("Enter", { keyCode: 229 }).preventDefault).not.toHaveBeenCalled();
  expect(onLinkRetry).not.toHaveBeenCalled();
  const held = { key: "Enter", repeat: true, nativeEvent: { isComposing: false }, preventDefault: vi.fn() };
  call(retry, "onKeyDown", held);
  expect(held.preventDefault).toHaveBeenCalledOnce();
  expect(key("Enter").preventDefault).toHaveBeenCalledOnce();
  expect(onLinkRetry).toHaveBeenCalledOnce();
  expect(onRetry).not.toHaveBeenCalled();
});

it.each([
  { top: 331, bottom: 375, scroll: 6 },
  { top: 64, bottom: 108, scroll: -6 },
  { top: 200, bottom: 244, scroll: 0 },
  { top: 269, bottom: 313, footerTop: 310, scroll: 9 },
  { top: 331, bottom: 375, moved: true, scroll: 0 },
  { top: 331, bottom: 375, pointer: true, scroll: 0 },
  { top: 331, bottom: 375, input: "wheel", scroll: 0 },
  { top: 331, bottom: 375, input: "touchmove", scroll: 0 },
  { top: 331, bottom: 375, input: "keydown", key: "PageUp", scroll: 0 },
  { top: 331, bottom: 375, input: "keydown", key: "Tab", scroll: 6 },
  { top: 331, bottom: 375, input: "wheel", synthetic: true, scroll: 6 },
  { top: 331, bottom: 375, input: "wheel", refocus: true, scroll: 6 },
])("keeps linked retry focus clear without undoing reading input: %j", ({
  top, bottom, footerTop, moved, pointer, input, key, synthetic, refocus, scroll: delta,
}) => {
  update({ results: [], query: "", linkPhase: "slow", linkSlot: 2, onLinkRetry: vi.fn() });
  const button = nodes(tree).find(n => n.type === "button" && n.props["aria-label"] === "Retry loading player 2")!;
  const frames: (() => void)[] = [];
  const reading = new Map<string, (event: unknown) => void>();
  const scrollBy = vi.fn();
  const doc = {
    activeElement: null as object | null,
    addEventListener: (type: string, cb: (event: unknown) => void) => reading.set(type, cb),
    removeEventListener: (type: string) => reading.delete(type),
    defaultView: {
      visualViewport: { offsetTop: 0, height: 375 },
      getComputedStyle: () => ({ outlineWidth: "3px", outlineOffset: "3px" }),
      requestAnimationFrame: (fn: () => void) => frames.push(fn), scrollBy,
    },
    querySelector(selector: string) {
      if (selector.includes("Main navigation")) return { getBoundingClientRect: () => ({ left: 0, right: 667, top: 0, bottom: 64 }) };
      if (footerTop !== undefined) return { getBoundingClientRect: () => ({ left: 0, right: 667, top: footerTop, bottom: 375 }) };
      return null;
    },
  };
  const target = {
    ownerDocument: doc, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    matches: (selector: string) => selector === ":focus-visible" && !pointer,
    getBoundingClientRect: () => ({ top, bottom, left: 600, width: 44, height: 44 }),
  };
  doc.activeElement = target;
  call(button, "onFocus", { currentTarget: target });
  expect(scrollBy).not.toHaveBeenCalled();
  if (moved) doc.activeElement = null;
  if (input) reading.get(input)?.({ type: input, key, isTrusted: !synthetic, deltaX: 0, deltaY: -200 });
  if (refocus) {
    call(button, "onBlur", { currentTarget: target });
    expect(reading.size).toBe(0);
    call(button, "onFocus", { currentTarget: target });
  }
  frames.forEach(callback => callback());
  if (delta) expect(scrollBy).toHaveBeenCalledExactlyOnceWith({ top: delta, behavior: "instant" });
  else expect(scrollBy).not.toHaveBeenCalled();
  call(button, "onBlur", { currentTarget: target });
  expect(reading.size).toBe(0);
});

it("keeps stacked suggestions in the draft space without reducing the side-by-side list", () => {
  const list = nodes(tree).find(n => n.props.role === "listbox")!;
  const classes = String(list.props.className).split(/\s+/);
  expect(classes).toContain("max-h-20");
  expect(classes).toContain("md:max-h-48");
  expect(list.props.style).toMatchObject({ gridRow: "1 / 2", overflowY: "auto" });
  expect(options()).toHaveLength(3);
});

function mountNativeComparison(value: string) {
  reset();
  field.value = value;
  const onQuery = vi.fn((query: string) => { props = { ...props, query, earlyDraft: null }; runtime.dirty = true; });
  const onEarlyDraft = vi.fn((earlyDraft: string) => { props = { ...props, earlyDraft }; runtime.dirty = true; });
  props = { ...props, query: "", results: [], onQuery, onEarlyDraft, acceptEarlyDraft: true, linkSlot: 1 };
  flush();
  update({ acceptEarlyDraft: false });
  return { onQuery, onEarlyDraft };
}
function freshNative(extra: Record<string, unknown> = {}) {
  return { timeStamp: new Event("input").timeStamp + 1, isTrusted: true, ...extra };
}

it("does not make live early comparison fields controlled during attachment", () => {
  const { onQuery, onEarlyDraft } = mountNativeComparison("2015 LeBron");
  expect(input().props).not.toHaveProperty("value");
  expect(input().props.defaultValue).toBe("2015 LeBron");
  expect(onEarlyDraft).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
  expect(onQuery).not.toHaveBeenCalled();
  expect(key("Tab", { nativeEvent: freshNative() }).preventDefault).not.toHaveBeenCalled();
  expect(onQuery).not.toHaveBeenCalled();
  key("Enter", { nativeEvent: freshNative(), repeat: true });
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  call(input(), "onCompositionEnd", { nativeEvent: freshNative({ isTrusted: false }) });
  key("Enter", { nativeEvent: freshNative({ isComposing: true }), code: "Enter" });
  key("Enter", { nativeEvent: freshNative(), code: "Enter" });
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onKeyUp", { key: "Enter", nativeEvent: freshNative({ isComposing: true }) });
  key("Enter", { nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onKeyUp", { key: "Enter", nativeEvent: freshNative() });
  key("Enter", { nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
});

it("holds an uncertain native replacement and only a genuine editing event releases it", () => {
  const { onQuery } = mountNativeComparison("2017 Harden");
  field.value = "Unexpected";
  call(input(), "onChange", { target: field, nativeEvent: freshNative({ isTrusted: false, inputType: "insertText" }) });
  expect(field.value).toBe("2017 Harden");
  field.value = "Harden";
  call(input(), "onChange", { target: field, nativeEvent: freshNative({ inputType: "insertReplacementText" }) });
  expect(onQuery).not.toHaveBeenCalled();
  expect(input().props.defaultValue).toBe("Harden");
  field.value = "Harden Jr";
  call(input(), "onChange", { target: field, nativeEvent: freshNative({ inputType: "insertText" }) });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith("Harden Jr");
});

it("keeps a single early character without a confirmation action or a search", () => {
  const { onQuery } = mountNativeComparison("詹");
  expect(input().props.defaultValue).toBe("詹");
  expect(nodes(tree).some(n => n.props["aria-label"] === "Search draft for player 1")).toBe(false);
  key("Enter", { nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
});

it.each([
  { locale: "zh", slot: 1, phrase: "搜索草稿", label: "搜索草稿（第 1 栏）" },
  { locale: "zh", slot: 2, phrase: "搜索草稿", label: "搜索草稿（第 2 栏）" },
  { locale: "en", slot: 1, phrase: "Search draft", label: "Search draft for player 1" },
  { locale: "en", slot: 2, phrase: "Search draft", label: "Search draft for player 2" },
])("uses the visible confirmation label for $locale slot $slot", ({ locale, slot, phrase, label }) => {
  const word = slot === 1 ? "2015 LeBron" : "2017 Harden";
  const { onQuery } = mountNativeComparison(word);
  update({ isZh: locale === "zh", linkSlot: slot });
  const button = nodes(tree).find(n => n.type === "button" && n.props.children === phrase)!;
  expect(button).toBeDefined();
  expect(button.props["aria-label"]).toContain(phrase);
  expect(button.props["aria-label"]).toBe(label);
  expect(onQuery).not.toHaveBeenCalled();
  call(button, "onClick", { nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith(word);
});

it.each([{ key: " ", code: "Space" }, { key: "2", code: "Digit2" }])(
  "accepts the first independent Enter after a trusted $code IME selection and release",
  ({ key: selected, code }) => {
    const { onQuery } = mountNativeComparison("2015 LeBron");
    call(input(), "onCompositionStart", { nativeEvent: freshNative() });
    key("Process", { code: "KeyH", nativeEvent: freshNative({ isComposing: true }) });
    call(input(), "onKeyUp", { key: "Process", code: "KeyH", nativeEvent: freshNative({ isComposing: true }) });
    key(selected, { code, nativeEvent: freshNative({ isComposing: true }) });
    call(input(), "onCompositionEnd", { nativeEvent: freshNative() });
    call(input(), "onKeyUp", { key: selected, code, nativeEvent: freshNative() });
    expect(onQuery).not.toHaveBeenCalled();
    expect(key("Enter", { code: "Enter", nativeEvent: freshNative() }).preventDefault).toHaveBeenCalledOnce();
    expect(onQuery).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
  },
);

it("protects the composing Enter and repeats until its own trustworthy non-composing release", () => {
  const { onQuery } = mountNativeComparison("2015 LeBron");
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key("Enter", { code: "Enter", keyCode: 229, nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onCompositionEnd", { nativeEvent: freshNative() });
  call(input(), "onKeyUp", { key: "Shift", code: "ShiftLeft", nativeEvent: freshNative() });
  call(input(), "onKeyUp", { key: "Enter", code: "Enter", nativeEvent: freshNative({ isTrusted: false }) });
  key("Enter", { code: "Enter", repeat: true, nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() }); // same physical cycle, no trusted release
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onKeyUp", { key: "Enter", code: "Enter", nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
});

it("does not use a synthetic composition end or an unrelated release to authorize an early draft", () => {
  const { onQuery } = mountNativeComparison("2015 LeBron");
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key(" ", { code: "Space", nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onKeyUp", { key: "Space", code: "Space", nativeEvent: freshNative({ isTrusted: false }) });
  call(input(), "onCompositionEnd", { nativeEvent: freshNative({ isTrusted: false }) });
  call(input(), "onKeyUp", { key: "Shift", code: "ShiftRight", nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
});

it("can deliberately confirm on the first independent Enter after leaving and refocusing", () => {
  const { onQuery } = mountNativeComparison("2015 LeBron");
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key("2", { code: "Digit2", nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onBlur", { nativeEvent: freshNative() });
  call(input(), "onFocus", { nativeEvent: freshNative() });
  key("Enter", { code: "Enter", repeat: true, nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onKeyUp", { key: "Enter", code: "Enter", nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
});

it("keeps an anonymous IME key guarded until a distinct trusted key cycle", () => {
  const { onQuery } = mountNativeComparison("2015 LeBron");
  key("Process", { code: "Unidentified", keyCode: 229, nativeEvent: freshNative() });
  call(input(), "onCompositionEnd", { nativeEvent: freshNative({ isTrusted: false }) });
  call(input(), "onKeyUp", { key: "Shift", code: "ShiftLeft", nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onKeyUp", { key: "Enter", code: "Enter", nativeEvent: freshNative() });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith("2015 LeBron");
});

it("reserves the same feedback space for an early draft, its request, and the populated list", () => {
  mountNativeComparison("Jordan");
  const area = () => nodes(tree).find(n => Object.hasOwn(n.props, "data-compare-draft-feedback"));
  const before = area()?.props.className;
  expect(area()?.type).toBe("div");
  expect(before).toContain("col-span-full");
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(area()?.props.className).toBe(before);
  update({ searchPhase: "ready", results: [curry, seth, season] });
  expect(area()?.props.className).toBe(before);
  expect(options()).toHaveLength(3);
});

it.each([
  { selected: " ", code: "Space", slot: 1 },
  { selected: "2", code: "Digit2", slot: 2 },
])("allows the next Enter when $code lifts while composing before a trusted composition end", ({ selected, code, slot }) => {
  const draft = slot === 1 ? "2015 LeBron" : "2017 Harden";
  const { onQuery } = mountNativeComparison(draft);
  update({ linkSlot: slot });
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key(selected, { code, nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onKeyUp", { key: selected, code, nativeEvent: freshNative({ isComposing: true }) });
  expect(onQuery).not.toHaveBeenCalled();
  call(input(), "onCompositionEnd", { nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).toHaveBeenCalledExactlyOnceWith(draft);
});

it.each([
  { selected: "a", code: "KeyA", beforeEnd: false, ctrlKey: false },
  { selected: "a", code: "KeyA", beforeEnd: true, ctrlKey: false },
  { selected: " ", code: "Space", beforeEnd: false, ctrlKey: true },
  { selected: "2", code: "Digit2", beforeEnd: true, ctrlKey: true },
])("does not treat $code with ctrl=$ctrlKey as a definite selection (release first=$beforeEnd)", ({ selected, code, beforeEnd, ctrlKey }) => {
  const { onQuery } = mountNativeComparison("2017 Harden");
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key(selected, { code, ctrlKey, nativeEvent: freshNative({ isComposing: true }) });
  const end = () => call(input(), "onCompositionEnd", { nativeEvent: freshNative() });
  if (!beforeEnd) end();
  call(input(), "onKeyUp", { key: selected, code, nativeEvent: freshNative({ isComposing: beforeEnd }) });
  if (beforeEnd) end();
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
});

it("does not let a matched early selection release stand in for a trustworthy composition end", () => {
  const { onQuery } = mountNativeComparison("2015 LeBron");
  call(input(), "onCompositionStart", { nativeEvent: freshNative() });
  key(" ", { code: "Space", nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onKeyUp", { key: " ", code: "Space", nativeEvent: freshNative({ isComposing: true }) });
  call(input(), "onCompositionEnd", { nativeEvent: freshNative({ isTrusted: false }) });
  key("Enter", { code: "Enter", nativeEvent: freshNative() });
  expect(onQuery).not.toHaveBeenCalled();
});

it("reserves desktop overlay height in the draft feedback before the list arrives", () => {
  const feedback = () => nodes(tree).find(n => Object.hasOwn(n.props, "data-compare-draft-feedback"));
  update({ results: [], searchPhase: "loading" });
  expect(feedback()?.props.className).toContain("md:min-h-48");
  const before = feedback()?.props.className;
  update({ searchPhase: "ready", results: [curry, seth, season] });
  expect(feedback()?.props.className).toBe(before);
  expect(nodes(tree).find(n => n.props.role === "listbox")?.props.className).toContain("md:max-h-48");
  update({ results: [], searchPhase: "error", onRetry: vi.fn() });
  expect(feedback()?.props.className).toBe(before);
  update({ query: "", results: [] });
  expect(feedback()).toBeUndefined();
});

it.each([
  { detail: 0, trusted: true, focused: true, bottom: 510, delta: 56 },
  { detail: 0, trusted: true, focused: true, bottom: 440, delta: 0 },
  { detail: 1, trusted: true, focused: true, bottom: 510, delta: 0 },
  { detail: 0, trusted: false, focused: true, bottom: 510, delta: 0 },
  { detail: 0, trusted: true, focused: false, bottom: 510, delta: 0 },
])("only reveals the newly clipped keyboard-activated preset ($detail, $trusted, $focused, $bottom)", ({ detail, trusted, focused, bottom, delta }) => {
  const scrollBy = vi.fn();
  const view = {
    innerHeight: 460, scrollBy,
    getComputedStyle: () => ({ outlineWidth: "3px", outlineOffset: "3px" }),
  };
  const doc = { defaultView: view, activeElement: null as unknown, querySelector: () => null };
  // It starts fully visible, then the synchronous preset feedback commit shifts it.
  let edge = 400;
  const target = {
    ownerDocument: doc, matches: () => true,
    getBoundingClientRect: () => ({ left: 72, width: 120, top: edge - 30, bottom: edge, height: 30 }),
  };
  doc.activeElement = target;
  reset();
  vi.stubGlobal("window", { location: { search: "" } });
  renderPicker = () => {
    const page = CompareClient();
    edge = nodes(page).some(n => n.props.query === "Gilgeous") ? bottom : 400;
    return page;
  };
  flush();
  const preset = nodes(tree).find(n => n.type === "button" && n.props.children === "Luka vs SGA")!;
  expect(preset).toBeDefined();
  if (!focused) doc.activeElement = field;
  call(preset, "onClick", { currentTarget: target, detail, isTrusted: trusted });
  expect(scrollBy.mock.calls).toEqual(delta ? [[{ top: delta, behavior: "instant" }]] : []);
  expect(doc.activeElement).toBe(focused ? target : field);
});

it('prioritizes only the requested plain ID, with the same option used for highlight and selection', () => {
  const source = [seth, season, curry];
  update({ results: source, preferredPlayerId: curry.personId });
  const order = () => options().map(option => option.props.id);
  expect(order()).toEqual(['compare-picker-test-201939', 'compare-picker-test-203552', 'compare-picker-test-201939-2015']);
  expect(source).toEqual([seth, season, curry]);
  key('ArrowDown');
  expect(input().props['aria-activedescendant']).toBe(order()[0]);
  key('Enter');
  expect(props.onPick).toHaveBeenCalledExactlyOnceWith(curry);
});

it('never promotes a season or fabricates the preferred plain ID when absent', () => {
  update({ results: [seth, season], preferredPlayerId: curry.personId });
  expect(options().map(option => option.props.id)).toEqual(['compare-picker-test-203552', 'compare-picker-test-201939-2015']);
  key('ArrowDown'); key('Enter');
  expect(props.onPick).toHaveBeenCalledExactlyOnceWith(seth);
});

it('invalidates a highlighted row when intent changes even if the result array is unchanged', () => {
  const sameRows = [seth, curry, season];
  update({ results: sameRows, preferredPlayerId: curry.personId });
  key('ArrowDown');
  expect(input().props['aria-activedescendant']).toBe('compare-picker-test-201939');
  update({ results: sameRows, preferredPlayerId: null });
  expect(input().props['aria-activedescendant']).toBeUndefined();
  key('Enter');
  expect(props.onPick).not.toHaveBeenCalled();
  key('ArrowDown'); key('Enter');
  expect(props.onPick).toHaveBeenCalledExactlyOnceWith(seth);
});
