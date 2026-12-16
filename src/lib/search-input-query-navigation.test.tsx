import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/locales/en';
import zh from '@/locales/zh';

type Effect = { run: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void };
type Hook =
  | { kind: 'state'; value: unknown; set: (value: unknown) => void }
  | { kind: 'ref'; value: { current: unknown } }
  | { kind: 'effect'; value: Effect }
  | { kind: 'callback'; fn: unknown; deps: readonly unknown[] };
const runtime = vi.hoisted(() => ({
  hooks: [] as Hook[], cursor: 0, effects: [] as { index: number; effect: Effect; old?: Effect }[],
  dirty: true, mounted: true, lateSetters: 0, portals: [] as ReactNode[],
}));

// Execute the component's actual effects with React's commit ordering: all
// changed cleanups, then all setups, then a rerender. Refs and setters persist.
// This is an effect/handler fixture, not a substitute for the live browser repro.
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = runtime.cursor++;
    let slot = runtime.hooks[index];
    if (!slot) {
      const state: Extract<Hook, { kind: 'state' }> = {
        kind: 'state', value: typeof initial === 'function' ? initial() : initial,
        set(value) {
          if (!runtime.mounted) { runtime.lateSetters++; return; }
          const next = typeof value === 'function' ? value(state.value) : value;
          if (!Object.is(next, state.value)) { state.value = next; runtime.dirty = true; }
        },
      };
      runtime.hooks[index] = slot = state;
    }
    if (slot.kind !== 'state') throw new Error('Hook order changed');
    return [slot.value, slot.set];
  },
  useId: () => 'player-search-test',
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
  useLayoutEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
  useEffect: (run: Effect['run'], deps?: readonly unknown[]) => {
    const index = runtime.cursor++;
    const slot = runtime.hooks[index];
    const old = slot?.kind === 'effect' ? slot.value : undefined;
    if (!old || !deps || deps.length !== old.deps?.length || deps.some((d, i) => !Object.is(d, old.deps?.[i]))) {
      runtime.effects.push({ index, effect: { run, deps }, old });
    }
  },
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: (href: string) => { window.location.href = href; } }) }));
vi.mock('@/components/LocaleProvider', () => ({ useLocale: () => ({ locale, t: locale === 'zh' ? zh : en }) }));
vi.mock('react-dom', () => ({ createPortal: (node: ReactNode) => { runtime.portals.push(node); return node; } }));
import SearchInput from '@/components/SearchInput';

const curry = { id: 201939, name: 'Stephen Curry', aliases: [], sources: ['player-index'], href: '/player/201939', teamAbbr: 'GSW', teamLabel: 'Golden State Warriors', position: 'G', shotCoverage: null, indexProvenance: { source: 'bundled-archive', season: '2025-26', stale: true, retrievedAt: null } };
const lebron = { ...curry, id: 2544, name: 'LeBron James', href: '/player/2544' };
const jordan = { ...curry, id: 893, name: 'Michael Jordan', href: '/player/893', indexProvenance: null };
const archiveOnly = { ...curry, id: 767, name: 'Manute Bol', href: '/player/767', indexProvenance: null, shotCoverage: { firstSeason: '1996-97', lastSeason: '1996-97', datasetCount: 1 } };
type Row = typeof curry | typeof jordan | typeof archiveOnly;
let tree: ReactNode;
let locale: "en" | "zh";
let committedQuery: string;
let variant: "page" | "home";
let url: URL;
let history: string[];
let historyIndex: number;
let fetcher: ReturnType<typeof vi.fn>;
let storage: Map<string, string>;
let writeHistory: ReturnType<typeof vi.fn>;
const listeners = new Map<string, Set<(e: unknown) => void>>();
let pointerHit: unknown;
let nativeInput: { value: string; focus: () => void } | null;
let typingTarget: typeof nativeInput;

function nodes(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node as ReactElement<Record<string, unknown>>, ...nodes(node.props.children)];
}
const input = () => nodes(tree).find(n => n.type === 'input')!;
const query = () => nativeInput?.value;
const links = () => nodes(tree).filter(n => typeof n.props.href === 'string');
const destinations = () => links().map(n => n.props.href);
const loading = () => nodes(tree).some(n => String(n.props.className).includes('animate-spin'));
function flush() {
  for (let renders = 0; runtime.dirty; renders++) {
    if (renders > 40) throw new Error('Effects did not settle');
    runtime.dirty = false; runtime.cursor = 0; runtime.effects = []; runtime.portals = [];
    tree = SearchInput({ initialQuery: committedQuery, variant });
    const field = input().props;
    if (!nativeInput) {
      const initial = field.defaultValue ?? field.value;
      nativeInput = { value: typeof initial === 'string' ? initial : '', focus: () => {} };
      (field.ref as { current: typeof nativeInput }).current = nativeInput;
    }
    // Commit controlled props in the older component, but let the same
    // mock node own its value when given an uncontrolled initial value.
    if (typeof field.value === 'string') nativeInput.value = field.value;
    const effects = runtime.effects;
    for (const pending of effects) pending.old?.cleanup?.();
    for (const pending of effects) {
      const cleanup = pending.effect.run();
      runtime.hooks[pending.index] = { kind: 'effect', value: { ...pending.effect, cleanup: cleanup || undefined } };
    }
  }
}
async function settle() { for (let i = 0; i < 10; i++) { await Promise.resolve(); flush(); } }
async function advance(ms = 250) { await vi.advanceTimersByTimeAsync(ms); await settle(); }
function moveTo(value: string) {
  url = new URL(value ? `/search?q=${encodeURIComponent(value)}` : '/search', 'https://example.test');
  committedQuery = value; runtime.dirty = true; flush();
}
function navigate(value: string) { history.splice(historyIndex + 1); history.push(value); historyIndex++; moveTo(value); }
function back() { expect(historyIndex).toBeGreaterThan(0); moveTo(history[--historyIndex]); }
function forward() { expect(historyIndex).toBeLessThan(history.length - 1); moveTo(history[++historyIndex]); }
function mount(value = '') { history = [value]; historyIndex = 0; moveTo(value); }
function type(value: string) {
  if (!nativeInput) throw new Error('Input is not mounted');
  nativeInput.value = value;
  // Model focus during typing without changing the separate outside-pointer fixture.
  typingTarget = nativeInput;
  try {
    (input().props.onChange as (e: unknown) => void)({
      target: nativeInput, currentTarget: nativeInput,
      nativeEvent: { isTrusted: true, inputType: 'insertText', isComposing: false },
    });
  } finally { typingTarget = null; }
  flush();
}
function clear() {
  const button = nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === 'Clear search')!;
  (button.props.onClick as () => void)(); flush();
}
function key(value: string, options: { shiftKey?: boolean; repeat?: boolean } = {}) { const preventDefault = vi.fn(); (input().props.onKeyDown as (e: unknown) => void)({ key: value, ...options, preventDefault }); flush(); return preventDefault; }
const retryButton = () => nodes(tree).find(n => n.type === 'button' && n.props.children === 'Try again');
function focusInputSpy() {
  const focus = vi.fn(() => (input().props.onFocus as () => void)());
  if (!nativeInput) throw new Error('Input is not mounted');
  nativeInput.focus = focus;
  return focus;
}
function retryClick() {
  const button = retryButton();
  expect(button).toBeDefined();
  (button!.props.onClick as () => void)();
  flush();
}
function response(rows: Row[]) { return { ok: true, json: async () => ({ data: rows }) }; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function signal(call = 0): AbortSignal { return fetcher.mock.calls[call][1].signal; }
function unmount() { if (!runtime.mounted) return; for (const slot of runtime.hooks) if (slot.kind === 'effect') slot.value.cleanup?.(); runtime.mounted = false; }
function replayEffects() {
  const effects = runtime.hooks.filter((h): h is Extract<Hook, { kind: 'effect' }> => h.kind === 'effect');
  for (const slot of effects) slot.value.cleanup?.();
  for (const slot of effects) slot.value.cleanup = slot.value.run() || undefined;
  flush();
}

beforeEach(() => {
  runtime.hooks = []; runtime.cursor = 0; runtime.effects = []; runtime.dirty = true; nativeInput = null; typingTarget = null;
  runtime.mounted = true; runtime.lateSetters = 0; committedQuery = ''; variant = 'page'; locale = 'en'; listeners.clear(); pointerHit = null;
  vi.useFakeTimers();
  storage = new Map();
  writeHistory = vi.fn();
  vi.stubGlobal('window', { location: { get href() { return url.href; }, set href(value: string) { url = new URL(value, url); } }, history: { replaceState: writeHistory, pushState: writeHistory } });
  vi.stubGlobal('document', { body: {}, get activeElement() { return typingTarget; }, elementFromPoint: () => pointerHit, addEventListener: (name: string, fn: (e: unknown) => void) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name)!.add(fn); }, removeEventListener: (name: string, fn: (e: unknown) => void) => listeners.get(name)?.delete(fn) });
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  fetcher = vi.fn(async (request: string) => response(new URL(request, 'https://example.test').searchParams.get('q') === 'Curry' ? [curry] : [lebron]));
  vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { unmount(); vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('SearchInput committed URL queries and local drafts', () => {
  it('adopts a same-route global search query after an empty initial page', async () => {
    mount(); expect(query()).toBe(''); expect(fetcher).not.toHaveBeenCalled();
    navigate('Curry'); expect(query()).toBe('Curry');
    await advance(); expect(destinations()).toEqual(['/player/201939']);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(writeHistory).not.toHaveBeenCalled();
  });
  it('restores Back and Forward queries and clears an absent query', async () => {
    mount(); navigate('Curry'); await advance(); navigate('James'); await advance();
    expect(destinations()).toEqual(['/player/2544']);
    back(); expect(query()).toBe('Curry'); expect(destinations()).toEqual([]); await advance();
    expect(destinations()).toEqual(['/player/201939']);
    back(); expect(query()).toBe(''); expect(destinations()).toEqual([]); await advance();
    forward(); expect(query()).toBe('Curry'); await advance();
    expect(destinations()).toEqual(['/player/201939']); expect(history).toEqual(['', 'Curry', 'James']);
    expect(writeHistory).not.toHaveBeenCalled();
  });
  it('keeps typing drafts across unrelated rerenders and debounces only the latest draft', async () => {
    mount('Curry'); await advance(); type('J'); await advance(100); type('Ja'); await advance(100); type('James');
    runtime.dirty = true; flush(); expect(query()).toBe('James'); expect(url.searchParams.get('q')).toBe('Curry');
    await advance(249); expect(fetcher).toHaveBeenCalledTimes(1); await advance(1);
    expect(destinations()).toEqual(['/player/2544']); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(writeHistory).not.toHaveBeenCalled();
  });
  it('restarts a lookup when an external URL commits the same text as the current draft', async () => {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementationOnce(() => pending.promise);
    mount(); type('Curry'); await advance(); navigate('Curry'); expect(signal().aborted).toBe(true);
    await advance(); expect(destinations()).toEqual(['/player/201939']); expect(fetcher).toHaveBeenCalledTimes(2);
    pending.resolve(response([lebron])); await settle(); expect(destinations()).toEqual(['/player/201939']);
  });
  it('collapses rapid external query changes before debounce into one current request', async () => {
    mount('Curry'); navigate('Jordan'); navigate('James'); await advance();
    expect(query()).toBe('James'); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain('q=James'); expect(destinations()).toEqual(['/player/2544']);
  });
  it('clears a draft without rewriting the URL or reviving the committed query', async () => {
    mount('Curry'); await advance(); clear(); runtime.dirty = true; flush(); await advance();
    expect(query()).toBe(''); expect(destinations()).toEqual([]); expect(url.searchParams.get('q')).toBe('Curry');
    expect(fetcher).toHaveBeenCalledTimes(1); expect(writeHistory).not.toHaveBeenCalled();
    navigate('James'); await advance(); back(); await advance(); expect(query()).toBe('Curry');
  });
});

describe('SearchInput stale responses and cancellation', () => {
  it('ignores a superseded fetch even if it resolves after abort', async () => {
    const old = deferred<ReturnType<typeof response>>(); fetcher.mockImplementationOnce(() => old.promise);
    mount('Curry'); await advance(); navigate('James'); expect(signal().aborted).toBe(true); await advance();
    old.resolve(response([curry])); await settle();
    expect(query()).toBe('James'); expect(destinations()).toEqual(['/player/2544']);
    expect(JSON.parse(storage.get('nba-search-history')!)).toEqual(['James']);
  });
  it('ignores an obsolete JSON body and cannot turn off the newer loading indicator', async () => {
    const oldBody = deferred<{ data: Row[] }>(); const current = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementationOnce(async () => ({ ok: true, json: () => oldBody.promise })).mockImplementationOnce(() => current.promise);
    mount('Curry'); await advance(); navigate('James'); await advance(); expect(loading()).toBe(true);
    oldBody.resolve({ data: [curry] }); await settle(); expect(loading()).toBe(true); expect(destinations()).toEqual([]);
    current.resolve(response([lebron])); await settle(); expect(loading()).toBe(false); expect(destinations()).toEqual(['/player/2544']);
  });
  it('clearing cancels an active body and never reopens results from its late completion', async () => {
    const body = deferred<{ data: Row[] }>(); fetcher.mockImplementationOnce(async () => ({ ok: true, json: () => body.promise }));
    mount('Curry'); await advance(); clear(); expect(signal().aborted).toBe(true);
    body.resolve({ data: [curry] }); await settle(); expect(query()).toBe(''); expect(destinations()).toEqual([]);
    expect(storage.has('nba-search-history')).toBe(false); expect(loading()).toBe(false);
  });
  it('drops below the search threshold without leaving a pending request', async () => {
    const old = deferred<ReturnType<typeof response>>(); fetcher.mockImplementationOnce(() => old.promise);
    mount('Curry'); await advance(); type('C'); expect(signal().aborted).toBe(true); await advance();
    old.resolve(response([curry])); await settle(); expect(query()).toBe('C'); expect(destinations()).toEqual([]); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('keeps the eight-second deadline active until JSON body completion', async () => {
    const body = deferred<{ data: Row[] }>(); fetcher.mockImplementationOnce(async () => ({ ok: true, json: () => body.promise }));
    mount('Curry'); await advance(); await advance(7999); expect(signal().aborted).toBe(false); expect(loading()).toBe(true);
    await advance(1); expect(signal().aborted).toBe(true); expect(loading()).toBe(false);
    body.resolve({ data: [curry] }); await settle(); expect(destinations()).toEqual([]); expect(storage.has('nba-search-history')).toBe(false);
  });
  it('cleans up deadline timers after successful, failed and aborted requests', async () => {
    mount('Curry'); await advance(); expect(vi.getTimerCount()).toBe(0);
    fetcher.mockResolvedValueOnce({ ok: false }); type('James'); await advance(); expect(vi.getTimerCount()).toBe(0); expect(loading()).toBe(false);
    fetcher.mockRejectedValueOnce(new Error('offline')); type('Jordan'); await advance(); expect(vi.getTimerCount()).toBe(0); expect(loading()).toBe(false);
    const old = deferred<ReturnType<typeof response>>(); fetcher.mockImplementationOnce(() => old.promise);
    type('Curry'); await advance(); clear(); expect(vi.getTimerCount()).toBe(0);
    old.resolve(response([curry])); await settle(); expect(destinations()).toEqual([]);
  });
  it('does not update state after unmount even when a body ignores its aborted signal', async () => {
    const body = deferred<{ data: Row[] }>(); fetcher.mockImplementationOnce(async () => ({ ok: true, json: () => body.promise }));
    mount('Curry'); await advance(); unmount(); expect(signal().aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
    body.resolve({ data: [curry] }); await settle(); expect(runtime.lateSetters).toBe(0); expect(storage.has('nba-search-history')).toBe(false);
  });
  it('supports StrictMode effect replay without duplicate requests or late state changes', async () => {
    mount('Curry'); replayEffects(); await advance(); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(destinations()).toEqual(['/player/201939']); unmount(); expect(vi.getTimerCount()).toBe(0); expect(runtime.lateSetters).toBe(0);
  });
});

describe('SearchInput existing result and history handlers', () => {
  it.each([
    [curry, '/player/201939'], [jordan, '/player/893'], [archiveOnly, '/player/767'],
  ] as const)('uses canonical click and Enter destinations %#', async (row, href) => {
    fetcher.mockResolvedValue(response([row])); mount('Curry'); await advance();
    expect(destinations()).toEqual([href]);
    (links()[0].props.onClick as () => void)(); flush(); expect(destinations()).toEqual([]);
    (input().props.onFocus as () => void)(); flush();
    key('ArrowDown'); expect(key('Enter')).toHaveBeenCalledTimes(1);
    expect(window.location.href).toBe(new URL(href, 'https://example.test').href);
  });
  it('history selection uses the same current-query request lifecycle', async () => {
    storage.set('nba-search-history', JSON.stringify(['Curry'])); mount();
    (input().props.onFocus as () => void)(); flush();
    const chip = nodes(tree).find(n => n.type === 'button' && n.props.children === 'Curry')!;
    const preventDefault = vi.fn(); (chip.props.onMouseDown as (e: unknown) => void)({ preventDefault }); flush();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    (chip.props.onClick as () => void)(); flush(); expect(query()).toBe('Curry'); await advance();
    expect(destinations()).toEqual(['/player/201939']);
  });
  it('valid empty results finish loading and show no-result content', async () => {
    fetcher.mockResolvedValue(response([])); mount('Unknown'); await advance();
    expect(loading()).toBe(false); expect(destinations()).toEqual([]);
    expect(nodes(tree).some(n => n.props.children === en.searchPage.noResults)).toBe(true);
  });
});


describe('homepage player search keyboard, disclosure and errors', () => {
  it('uses a bounded homepage endpoint and accepts a one-digit NBA ID', async () => {
    variant = 'home'; fetcher.mockResolvedValue(response([{ ...curry, id: 2, name: 'Small ID fixture' }])); mount();
    expect(input().props.autoFocus).toBe(false); type('2'); await advance();
    expect(fetcher.mock.calls[0][0]).toBe('/api/players/search?q=2&limit=8');
    expect(destinations()).toEqual(['/player/2']);
    expect(key('Enter')).toHaveBeenCalledTimes(1); expect(window.location.href).toContain('/player/2');
  });
  it('wraps arrow navigation, discloses the active option, and Escape preserves the query', async () => {
    fetcher.mockResolvedValue(response([curry, jordan])); mount('Curry'); await advance();
    key('ArrowUp'); expect(input().props['aria-activedescendant']).toBe('player-search-test-players-893');
    key('ArrowDown'); expect(input().props['aria-activedescendant']).toBe('player-search-test-players-201939');
    key('ArrowDown'); key('ArrowDown'); expect(input().props['aria-activedescendant']).toBe('player-search-test-players-201939');
    key('Escape'); expect(destinations()).toEqual([]); expect(query()).toBe('Curry'); expect(input().props['aria-expanded']).toBe(false);
    key('ArrowDown'); expect(destinations()).toEqual(['/player/201939', '/player/893']);
    expect(input().props['aria-activedescendant']).toBe('player-search-test-players-201939');
    key('Tab'); expect(destinations()).toEqual([]);
  });
  it('does not interpret an IME composition Enter as choosing a player', async () => {
    mount('Curry'); await advance(); key('ArrowDown');
    const preventDefault = vi.fn(); (input().props.onKeyDown as (event: unknown) => void)({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault }); flush();
    expect(preventDefault).not.toHaveBeenCalled(); expect(url.pathname).toBe('/search');
  });
  it('an Escape during loading stops late results from reopening the dropdown', async () => {
    const pending = deferred<ReturnType<typeof response>>(); fetcher.mockImplementationOnce(() => pending.promise);
    mount('Curry'); await advance(); key('Escape'); pending.resolve(response([curry])); await settle();
    expect(destinations()).toEqual([]); expect(query()).toBe('Curry');
    (input().props.onFocus as () => void)(); flush(); expect(destinations()).toEqual(['/player/201939']);
  });
  it('outside pointer or focus dismissal also prevents a pending request from reopening', async () => {
    const pending = deferred<ReturnType<typeof response>>(); fetcher.mockImplementationOnce(() => pending.promise);
    mount('Curry'); await advance();
    const root = nodes(tree).find(n => n.props['data-player-search'])!;
    (root.props.ref as { current: unknown }).current = { contains: () => false };
    for (const listener of listeners.get('pointerdown') ?? []) listener({ target: {} }); flush();
    pending.resolve(response([curry])); await settle(); expect(destinations()).toEqual([]);
    (input().props.onFocus as () => void)(); flush(); expect(destinations()).toEqual(['/player/201939']);
    for (const listener of listeners.get('focusin') ?? []) listener({ target: {} }); flush(); expect(destinations()).toEqual([]);
  });
  it('a no-match response is explicit, remains dismissible and reopens on focus', async () => {
    fetcher.mockResolvedValue(response([])); mount('Missing'); await advance();
    expect(nodes(tree).some(n => n.props.children === en.searchPage.noResults)).toBe(true);
    key('Escape'); (input().props.onFocus as () => void)(); flush();
    expect(nodes(tree).some(n => n.props.children === en.searchPage.noResults)).toBe(true);
  });
  it('network failures provide a retry without discarding the query', async () => {
    fetcher.mockRejectedValueOnce(new Error('offline')); mount('Curry'); await advance();
    expect(query()).toBe('Curry'); expect(nodes(tree).some(n => n.props.children === 'Search is temporarily unavailable')).toBe(true);
    const retry = nodes(tree).find(n => n.type === 'button' && n.props.children === 'Try again')!;
    (retry.props.onClick as () => void)(); flush(); await advance();
    expect(destinations()).toEqual(['/player/201939']); expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('malformed and invalid-identity responses are unavailable, never a misleading no-match', async () => {
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ data: [{ id: -1, name: 'Invalid' }] }) });
    mount('Curry'); await advance(); expect(destinations()).toEqual([]);
    expect(nodes(tree).some(n => n.props.children === 'Search is temporarily unavailable')).toBe(true);
    expect(nodes(tree).some(n => n.props.children === en.searchPage.noResults)).toBe(false);
  });
  it('corrupt browser history is ignored and no history is read into server state', async () => {
    storage.set('nba-search-history', JSON.stringify({ bad: true })); mount();
    (input().props.onFocus as () => void)(); flush(); expect(query()).toBe('');
    expect(nodes(tree).some(n => n.props.children === 'Start with a name or player ID')).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('deduplicates repeated IDs without merging distinct namesakes', async () => {
    fetcher.mockResolvedValue(response([curry, curry, { ...curry, id: 111 }])); mount('Curry'); await advance();
    expect(destinations()).toEqual(['/player/201939', '/player/111']);
  });
  it('form submission keeps the dedicated search page for a query without a selected player', async () => {
    variant = 'home'; mount(); type('Michael Jordan');
    const form = nodes(tree).find(n => n.type === 'form')!; const preventDefault = vi.fn();
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault, nativeEvent: { isTrusted: true } }); flush();
    expect(preventDefault).toHaveBeenCalledTimes(1); expect(url.pathname).toBe('/search'); expect(url.searchParams.get('q')).toBe('Michael Jordan');
  });
});


describe('SearchInput keyboard error recovery', () => {
  it.each(['page', 'home'] as const)('keeps a real retry after Clear in the %s keyboard order', async entry => {
    variant = entry;
    fetcher.mockResolvedValueOnce({ ok: false });
    mount(); type('Curry'); await advance();
    expect(retryButton()).toBeDefined();
    expect(key('Tab')).not.toHaveBeenCalled();
    expect(retryButton()).toBeDefined(); // Native Tab moves to Clear before retry.
    const buttons = nodes(tree).filter(n => n.type === 'button');
    const clear = buttons.findIndex(button => button.props['aria-label'] === 'Clear search');
    const retry = buttons.indexOf(retryButton()!);
    expect(clear).toBeGreaterThanOrEqual(0); expect(retry).toBeGreaterThan(clear);
    expect(retryButton()!.props.type).toBe('button');
    expect(runtime.portals.some(node => nodes(node).includes(retryButton()!))).toBe(false);
    expect(key('Tab', { shiftKey: true })).not.toHaveBeenCalled();
    expect(retryButton()).toBeUndefined(); // Leaving backward still dismisses.
  });

  it('retries the original query on Enter instead of navigating and ignores a repeated Enter', async () => {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => pending.promise);
    mount('Curry'); await advance(); const focus = focusInputSpy();
    const before = url.href;
    expect(key('Enter')).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(retryButton()?.props['aria-disabled']).toBe(true);
    expect(loading()).toBe(true);
    expect(key('Enter', { repeat: true })).toHaveBeenCalledTimes(1);
    const form = nodes(tree).find(n => n.type === 'form')!;
    (form.props.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn(), nativeEvent: { isTrusted: true } }); flush();
    expect(url.href).toBe(before);
    await advance();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/players/search?q=Curry&limit=30', '/api/players/search?q=Curry&limit=30',
    ]);
    pending.resolve(response([curry])); await settle();
    expect(key('Enter', { repeat: true })).toHaveBeenCalledTimes(1);
    expect(url.href).toBe(before);
    key('ArrowDown'); expect(input().props['aria-activedescendant']).toBe('player-search-test-players-201939');
    expect(key('Enter')).toHaveBeenCalledTimes(1); expect(url.pathname).toBe('/player/201939');
  });

  it('focuses the input only once on rapid activation and permits another retry after failure', async () => {
    fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: false });
    mount('Curry'); await advance(); const focus = focusInputSpy();
    const click = retryButton()!.props.onClick as () => void;
    click(); click(); flush();
    expect(focus).toHaveBeenCalledTimes(1); expect(retryButton()?.props['aria-disabled']).toBe(true);
    await advance();
    expect(fetcher).toHaveBeenCalledTimes(2); expect(retryButton()).toBeDefined();
    retryClick(); await advance();
    expect(fetcher).toHaveBeenCalledTimes(3); expect(destinations()).toEqual(['/player/201939']);
  });


  it('keeps the same disabled retry target through the double-touch debounce gap and the request', async () => {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => pending.promise);
    mount('201939'); await advance();
    const before = retryButton()!;
    const buttonBefore = nodes(tree).indexOf(before);
    const clearBefore = nodes(tree).findIndex(n => n.props['aria-label'] === 'Clear search');
    expect(clearBefore).toBeGreaterThan(-1);
    retryClick();
    const staysInPlace = () => {
      const button = retryButton()!;
      expect(button).toBeDefined();
      expect(button.props).toMatchObject({ type: 'button', className: before.props.className,
        children: before.props.children, 'aria-disabled': true });
      expect(nodes(tree).indexOf(button)).toBe(buttonBefore);
      expect(runtime.portals.some(node => nodes(node).includes(button))).toBe(false);
      expect(query()).toBe('201939');
    };
    await advance(80); staysInPlace();
    // Even a dispatched click on this aria-disabled button must not queue a second request.
    (before.props.onClick as () => void)(); flush();
    await advance(169); staysInPlace(); expect(fetcher).toHaveBeenCalledTimes(1);
    await advance(1); staysInPlace();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/players/search?q=201939&limit=30', '/api/players/search?q=201939&limit=30',
    ]);
    expect(url.searchParams.get('q')).toBe('201939');
    pending.resolve(response([curry])); await settle();
    expect(retryButton()).toBeUndefined(); expect(destinations()).toEqual(['/player/201939']);
  });

  it('allows editing in the debounce gap without sending the cancelled retry', async () => {
    fetcher.mockResolvedValueOnce({ ok: false });
    mount('201939'); await advance();
    retryClick(); await advance(80);
    expect(retryButton()?.props['aria-disabled']).toBe(true);
    type('James'); expect(query()).toBe('James'); expect(retryButton()).toBeUndefined();
    await advance();
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
      '/api/players/search?q=201939&limit=30', '/api/players/search?q=James&limit=30',
    ]);
    expect(destinations()).toEqual(['/player/2544']);
  });


  it.each(['touch', 'mouse'] as const)('prevents focus moving to the outer main on repeating the retry %s press', async pointerType => {
    fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(response([curry]));
    mount('201939'); await advance(); const focus = focusInputSpy();
    const retryTarget = {};
    const outsideMain = {};
    const wrapper = nodes(tree).find(n => n.props['data-player-search'])!;
    (wrapper.props.ref as { current: unknown }).current = { contains: (target: unknown) => target === retryTarget };
    const pointerDown = (button: ReactElement<Record<string, unknown>>, buttonNumber = 0) => {
      const preventDefault = vi.fn();
      for (const listener of listeners.get('pointerdown') ?? []) listener({ target: retryTarget });
      (button.props.onPointerDown as ((event: unknown) => void) | undefined)?.({ pointerType, button: buttonNumber, preventDefault });
      // Model the browser's default focus step: under a native disabled
      // control this falls back to the focusable <main> outside the search.
      if (!preventDefault.mock.calls.length) {
        for (const listener of listeners.get('focusin') ?? []) listener({ target: button.props.disabled ? outsideMain : retryTarget });
      }
      flush();
      return preventDefault;
    };
    const ready = retryButton()!;
    expect(pointerDown(ready)).not.toHaveBeenCalled();
    expect(ready.props.tabIndex).toBeUndefined();
    retryClick(); await advance(80);
    const busy = retryButton()!;
    expect(pointerDown(busy)).toHaveBeenCalledTimes(1);
    expect(pointerDown(busy, 2)).not.toHaveBeenCalled();
    expect(retryButton()).toBeDefined();
    expect(busy.props['aria-disabled']).toBe(true);
    expect(busy.props.tabIndex).toBe(-1);
    expect(busy.props.disabled).not.toBe(true);
    (busy.props.onClick as () => void)(); flush(); await advance(170);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(query()).toBe('201939'); expect(focus).toHaveBeenCalledTimes(1);
    expect(destinations()).toEqual(['/player/201939']);
    key('ArrowDown'); expect(input().props['aria-activedescendant']).toBe('player-search-test-players-201939');
  });

  it.each(['pointerdown', 'focusin'])('still leaves a real outside %s alone during retry', async name => {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => pending.promise);
    mount('Curry'); await advance(); const focus = focusInputSpy();
    retryClick(); await advance(80);
    (nodes(tree).find(n => n.props['data-player-search'])!.props.ref as { current: unknown }).current = { contains: () => false };
    const preventDefault = vi.fn();
    for (const listener of listeners.get(name) ?? []) listener({ target: {}, preventDefault });
    flush(); await advance(170); pending.resolve(response([curry])); await settle();
    expect(preventDefault).not.toHaveBeenCalled(); expect(focus).toHaveBeenCalledTimes(1);
    expect(retryButton()).toBeUndefined(); expect(destinations()).toEqual([]); expect(query()).toBe('Curry');
  });


  it.each(['touch', 'mouse'] as const)('waits for the actual outside shortcut click during a %s press', async pointerType => {
    fetcher.mockResolvedValueOnce({ ok: false });
    mount('Curry'); await advance();
    const wrapper = nodes(tree).find(n => n.props['data-player-search'])!;
    (wrapper.props.ref as { current: unknown }).current = { contains: () => false };
    const errorPanel = nodes(tree).find(n => n.props['aria-busy'] !== undefined)!;
    const nativePanel = errorPanel.props.ref as { current: unknown } | undefined;
    if (nativePanel) nativePanel.current = {};
    const text = {};
    const shortcut = { contains: (target: unknown) => target === text };
    const preventDefault = vi.fn();
    const fire = (event: string, target: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener({ target, preventDefault, button: 0, pointerType, pointerId: 42 });
      flush();
    };
    fire('pointerdown', text);
    expect(retryButton()).toBeDefined();
    fire('focusin', shortcut);
    expect(retryButton()).toBeDefined();
    fire('pointerup', text);
    expect(retryButton()).toBeDefined();
    fire('click', shortcut);
    expect(retryButton()).toBeUndefined();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(query()).toBe('Curry'); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['pointercancel', 'keydown', 'separate focus'] as const)('does not keep an outside focus pending after %s', async end => {
    fetcher.mockResolvedValueOnce({ ok: false });
    mount('Curry'); await advance();
    const wrapper = nodes(tree).find(n => n.props['data-player-search'])!;
    (wrapper.props.ref as { current: unknown }).current = { contains: () => false };
    const errorPanel = nodes(tree).find(n => n.props['aria-busy'] !== undefined)!;
    const nativePanel = errorPanel.props.ref as { current: unknown } | undefined;
    if (nativePanel) nativePanel.current = {};
    const shortcut = { contains: () => false };
    const focusTarget = end === 'separate focus' ? { contains: () => false } : shortcut;
    const fire = (event: string, target: unknown) => {
      for (const listener of listeners.get(event) ?? []) listener({ target, button: 0, pointerType: 'touch', pointerId: 42 });
      flush();
    };
    fire('pointerdown', shortcut);
    expect(retryButton()).toBeDefined();
    if (end !== 'separate focus') fire(end, shortcut);
    fire('focusin', focusTarget);
    expect(retryButton()).toBeUndefined();
    expect(query()).toBe('Curry'); expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('releases the retry guard at a timed-out attempt and discards its late body', async () => {
    const oldBody = deferred<{ data: Row[] }>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: () => oldBody.promise });
    mount('Curry'); await advance();
    retryClick(); await advance(); await advance(8000);
    expect(signal(1).aborted).toBe(true); expect(retryButton()).toBeDefined();
    retryClick(); await advance();
    oldBody.resolve({ data: [lebron] }); await settle();
    expect(fetcher).toHaveBeenCalledTimes(3); expect(destinations()).toEqual(['/player/201939']);
  });

  it.each(['clear', 'type', 'navigation'] as const)('cancels a retry before stale data can replace %s', async edit => {
    const oldBody = deferred<{ data: Row[] }>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, json: () => oldBody.promise });
    mount('Curry'); await advance(); retryClick(); await advance();
    if (edit === 'clear') clear(); else if (edit === 'type') type('James'); else navigate('James');
    expect(signal(1).aborted).toBe(true);
    await advance();
    oldBody.resolve({ data: [curry] }); await settle();
    expect(query()).toBe(edit === 'clear' ? '' : 'James');
    expect(destinations()).toEqual(edit === 'clear' ? [] : ['/player/2544']);
    expect(loading()).toBe(false); expect(fetcher).toHaveBeenCalledTimes(edit === 'clear' ? 2 : 3);
  });

  it.each(['retry', 'clear'] as const)('closes the error on Escape from %s without submitting or losing the draft', async control => {
    fetcher.mockResolvedValueOnce({ ok: false });
    mount('Curry'); await advance(); const focus = focusInputSpy();
    const button = control === 'retry' ? retryButton()! : nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === 'Clear search')!;
    const preventDefault = vi.fn();
    expect(button.props.onKeyDown).toBeTypeOf('function');
    (button.props.onKeyDown as (e: unknown) => void)({ key: 'Escape', preventDefault }); flush();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1); expect(retryButton()).toBeUndefined();
    expect(query()).toBe('Curry'); expect(fetcher).toHaveBeenCalledTimes(1);
  });
});


describe('SearchInput preserves native shortcut activation while a retry settles', () => {
  async function settlingDuringPress() {
    const pending = deferred<ReturnType<typeof response>>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => pending.promise);
    mount('201939'); await advance(); retryClick(); await advance();
    const wrapper = nodes(tree).find(n => n.props['data-player-search'])!;
    (wrapper.props.ref as { current: unknown }).current = { contains: () => false };
    (nodes(tree).find(n => n.props['aria-busy'] !== undefined)!.props.ref as { current: unknown }).current = {};
    const shortcut = { contains: (target: unknown) => target === shortcut };
    const other = { contains: () => false };
    const preventDefault = vi.fn();
    pointerHit = shortcut;
    const fire = (event: string, target: unknown = shortcut) => {
      for (const listener of listeners.get(event) ?? []) listener({
        target, button: 0, pointerType: 'touch', pointerId: 42, clientX: 50, clientY: 230, preventDefault,
      });
      flush();
    };
    fire('pointerdown');
    fire('focusin');
    pending.resolve(response([curry])); await settle();
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)?.props['aria-hidden']).toBe(true);
    expect(destinations()).toEqual([]);
    return { fire, other, preventDefault };
  }

  it('keeps space through release on the same target, and dismisses only after the real click', async () => {
    const { fire, preventDefault } = await settlingDuringPress();
    fire('pointerup');
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeDefined();
    fire('click');
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeUndefined();
    expect(destinations()).toEqual([]); expect(query()).toBe('201939');
    expect(fetcher).toHaveBeenCalledTimes(2); expect(preventDefault).not.toHaveBeenCalled();
  });

  it.each(['pointercancel', 'drag release', 'dragstart', 'contextmenu', 'keydown', 'new pointer'] as const)(
    'releases the reserved space on %s even when no click arrives', async end => {
      const { fire, other, preventDefault } = await settlingDuringPress();
      if (end === 'drag release') { pointerHit = other; fire('pointerup'); }
      else if (end === 'new pointer') fire('pointerdown', null);
      else fire(end);
      expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeUndefined();
      expect(destinations()).toEqual(['/player/201939']);
      expect(fetcher).toHaveBeenCalledTimes(2); expect(preventDefault).not.toHaveBeenCalled();
    },
  );


  it.each(['success', 'failure'] as const)('keeps an already-pressed retry inert when it settles with %s', async outcome => {
    const pending = deferred<{ ok: boolean } | ReturnType<typeof response>>();
    fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => pending.promise);
    mount('201939'); await advance(); retryClick(); await advance();
    const button = retryButton()!;
    const retryTarget = { contains: (target: unknown) => target === retryTarget };
    const retryRef = button.props.ref as { current: unknown } | undefined;
    if (retryRef) retryRef.current = retryTarget;
    (nodes(tree).find(n => n.props['data-player-search'])!.props.ref as { current: unknown }).current = retryTarget;
    (nodes(tree).find(n => n.props['aria-busy'] !== undefined)!.props.ref as { current: unknown }).current = {};
    pointerHit = retryTarget;
    const event = {
      target: retryTarget, pointerId: 5, button: 0, pointerType: 'touch',
      defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
    };
    const fire = (name: string) => {
      for (const listener of listeners.get(name) ?? []) listener(event);
      flush();
    };
    fire('pointerdown');
    pending.resolve(outcome === 'success' ? response([curry]) : { ok: false });
    await settle();
    expect(retryButton()?.props['aria-disabled']).toBe(true);
    expect(destinations()).toEqual([]);
    fire('pointerup');
    const onClick = retryButton()!.props.onClick as (e: unknown) => void;
    fire('click');
    expect(event.defaultPrevented).toBe(true);
    onClick(event); flush(); await advance();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(destinations()).toEqual(outcome === 'success' ? ['/player/201939'] : []);
    expect(retryButton()?.props['aria-disabled']).toBeUndefined();
  });

  it.each(['touchend', 'touchcancel'] as const)('releases a multi-touch hold at final %s without waiting for a click', async end => {
    const { fire, other } = await settlingDuringPress();
    const fireTouch = (event: string, count: number) => {
      for (const listener of listeners.get(event) ?? []) listener({ touches: Array(count).fill(other) });
      flush();
    };
    fireTouch('touchstart', 2);
    fire('pointerup');
    fireTouch(end, 1);
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeDefined();
    fireTouch(end, 0);
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeUndefined();
    expect(destinations()).toEqual(['/player/201939']);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['edit', 'clear'] as const)('does not carry the reserved space or accepted old results into %s', async action => {
    const { preventDefault } = await settlingDuringPress();
    if (action === 'edit') type('James'); else clear();
    expect(nodes(tree).find(n => n.props['aria-busy'] !== undefined)).toBeUndefined();
    expect(destinations()).toEqual([]);
    await advance();
    expect(destinations()).toEqual(action === 'edit' ? ['/player/2544'] : []);
    expect(fetcher).toHaveBeenCalledTimes(action === 'edit' ? 3 : 2);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});

it('Safari IME Enter keyCode229 does not select or submit a player', async () => {
  mount('Curry'); await advance(); key('ArrowDown');
  const preventDefault = vi.fn();
  (input().props.onKeyDown as (event: unknown) => void)({ key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false, keyCode: 229 }, preventDefault }); flush();
  expect(preventDefault).not.toHaveBeenCalled(); expect(url.pathname).toBe('/search');
});
it.each(['pointerdown', 'focusin'])('portaled results retain the search on internal %s, while outside dismissal still works', async eventName => {
  mount('Curry'); await advance();
  const root = nodes(tree).find(n => n.props['data-player-search'])!;
  const popup = nodes(tree).find(n => n.props['data-player-search-popup'])!;
  const target = {};
  (root.props.ref as { current: unknown }).current = { contains: () => false };
  (popup.props.ref as { current: unknown }).current = { contains: (node: unknown) => node === target };
  for (const listener of listeners.get(eventName) ?? []) listener({ target }); flush();
  expect(destinations()).toContain('/player/201939');
  for (const listener of listeners.get(eventName) ?? []) listener({ target: {} }); flush();
  expect(destinations()).toEqual([]);
});

describe("SearchInput delayed response headers", () => {
  const slow = (text: string) => {
    const visible = nodes(runtime.portals).some(n => Array.isArray(n.props.children) && n.props.children.includes(text));
    const announced = nodes(tree).some(n => n.props["aria-live"] === "polite" &&
      Array.isArray(n.props.children) && n.props.children.includes(text));
    return { visible, announced };
  };

  it.each([["page", "en", "This is taking longer than usual…"], ["home", "zh", "响应较慢，仍在等待…"]] as const)(
    "keeps one request alive and announces slow headers in the %s %s search",
    async (mode, language, message) => {
      variant = mode; locale = language;
      const headers = deferred<ReturnType<typeof response>>();
      fetcher.mockImplementationOnce(() => headers.promise);
      mount("Curry"); await advance(); await advance(7999);
      expect(slow(message)).toEqual({ visible: false, announced: false });
      await advance(1);
      expect(slow(message)).toEqual({ visible: true, announced: true });
      expect(signal().aborted).toBe(false);
      await advance(9250); headers.resolve(response([curry])); await settle();
      expect(destinations()).toEqual(["/player/201939"]);
      expect(slow(message)).toEqual({ visible: false, announced: false });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds the total from dispatch even when a late body has not had eight seconds", async () => {
    const headers = deferred<{ ok: true; json: () => Promise<{ data: Row[] }> }>();
    const body = deferred<{ data: Row[] }>();
    fetcher.mockImplementationOnce(() => headers.promise);
    mount("Curry"); await advance(); await advance(17250);
    headers.resolve({ ok: true, json: () => body.promise }); await settle();
    await advance(4749); expect(signal().aborted).toBe(false); expect(loading()).toBe(true);
    await advance(1); expect(signal().aborted).toBe(true);
    expect(loading()).toBe(false); expect(retryButton()).toBeDefined();
    body.resolve({ data: [curry] }); await settle();
    expect(destinations()).toEqual([]); expect(storage.has("nba-search-history")).toBe(false);
    expect(vi.getTimerCount()).toBe(0); expect(fetcher).toHaveBeenCalledOnce();
  });

  it("keeps an eight-second body limit when headers arrive during the grace period", async () => {
    const headers = deferred<{ ok: true; json: () => Promise<{ data: Row[] }> }>();
    const body = deferred<{ data: Row[] }>();
    fetcher.mockImplementationOnce(() => headers.promise);
    mount("Curry"); await advance(); await advance(9400);
    headers.resolve({ ok: true, json: () => body.promise }); await settle();
    await advance(7999); expect(signal().aborted).toBe(false);
    await advance(1); expect(signal().aborted).toBe(true);
    expect(retryButton()).toBeDefined(); body.resolve({ data: [curry] }); await settle();
    expect(destinations()).toEqual([]); expect(vi.getTimerCount()).toBe(0);
  });

  it("retries immediately after a late non-success status, without a second request until activated", async () => {
    const headers = deferred<{ ok: false }>();
    fetcher.mockImplementationOnce(() => headers.promise);
    mount("Curry"); await advance(); await advance(9400);
    expect(retryButton()).toBeUndefined();
    headers.resolve({ ok: false }); await settle();
    expect(loading()).toBe(false); expect(vi.getTimerCount()).toBe(0);
    expect(fetcher).toHaveBeenCalledOnce();
    retryClick(); await advance(); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(destinations()).toEqual(["/player/201939"]);
  });

  it.each(["escape", "clear", "edit", "navigation", "unmount"] as const)("cancels slow headers on %s without saving or showing the late outcome", async action => {
    const headers = deferred<ReturnType<typeof response>>();
    fetcher.mockImplementationOnce(() => headers.promise);
    mount("Curry"); await advance(); await advance(8000);
    expect(slow("This is taking longer than usual…").visible).toBe(true);
    if (action === "escape") { key("Escape"); expect(query()).toBe("Curry"); }
    else if (action === "clear") clear();
    else if (action === "edit") type("James");
    else if (action === "navigation") navigate("James");
    else unmount();
    expect(signal().aborted).toBe(true);
    headers.resolve(response([curry])); await settle();
    expect(storage.has("nba-search-history")).toBe(false);
    expect(destinations()).not.toContain("/player/201939");
    if (action === "edit" || action === "navigation") {
      await advance(); expect(destinations()).toEqual(["/player/2544"]);
      expect(fetcher).toHaveBeenCalledTimes(2);
    } else expect(fetcher).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(runtime.lateSetters).toBe(0);
  });
});

it("keeps an explicit retry in-place, names the slow wait, and times out silent headers at 22 seconds", async () => {
  const headers = deferred<ReturnType<typeof response>>();
  fetcher.mockResolvedValueOnce({ ok: false }).mockImplementationOnce(() => headers.promise);
  mount("Curry"); await advance(); retryClick(); await advance();
  await advance(8_000);
  expect(nodes(tree).find(n => n.type === "strong" && n.props.children === "This is taking longer than usual…")).toBeDefined();
  expect(retryButton()?.props["aria-disabled"]).toBe(true);
  retryClick();
  await advance(13_999); expect(signal(1).aborted).toBe(false);
  await advance(1); expect(signal(1).aborted).toBe(true);
  expect(retryButton()?.props["aria-disabled"]).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(2);
  headers.resolve(response([curry])); await settle();
  expect(destinations()).toEqual([]); expect(vi.getTimerCount()).toBe(0);
});
