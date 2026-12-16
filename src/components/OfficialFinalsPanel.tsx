import { Component, createContext, useContext, useEffect, useEffectEvent, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { offsetCalendarDate } from "@/lib/calendar-date";
import { createZonedCalendarDate } from "@/lib/zoned-calendar-date";
import { subscribeToOfficialCardReturn, takeOfficialCardReturn } from "./official-card-return";
import type { EspnScoreGame, EspnScoreboardView } from "@/lib/espn-scoreboard";

type LookupFeedback = "loading" | "error" | "unverified" | "found";
type Lookup = {
  date: string; game: EspnScoreGame; trigger: HTMLButtonElement;
  isReading: () => boolean; canFocus: () => boolean; abandonFocus: () => void; isBusy: () => boolean; setBusy: (value: boolean) => void; report: (phase: LookupFeedback) => void;
};
const CardLookupContext = createContext<{ view: EspnScoreboardView; lookup: Lookup | null } | null>(null);
export const useOfficialCardLookup = () => useContext(CardLookupContext);

type ReadingAnchor = { card: HTMLElement; top: number; edge?: "bottom" };
export function restoreLookupReading(anchor: ReadingAnchor, host: Window) {
  if (!anchor.card.isConnected) return;
  const rect = anchor.card.getBoundingClientRect();
  const shift = (anchor.edge === "bottom" ? rect.bottom : rect.top) - anchor.top;
  if (Number.isFinite(shift) && Math.abs(shift) >= 1) host.scrollBy({ top: shift, behavior: "instant" });
}

/** Preserve a visible card, or, once entirely beyond this section, the
 * section's trailing edge. Never scroll the user away from the page start. */
export function captureLookupReading(section: HTMLElement, scrollY: number, top: number, bottom: number): ReadingAnchor | null {
  if (scrollY <= 1) return null;
  const middle = (top + bottom) / 2;
  const readable = 72;
  let best: ReadingAnchor | null = null, distance = Infinity, lastCardBottom = -Infinity;
  for (const card of section.querySelectorAll<HTMLElement>("article")) {
    const rect = card.getBoundingClientRect();
    if (!rect.width || rect.bottom <= rect.top) continue;
    lastCardBottom = Math.max(lastCardBottom, rect.bottom);
    if (Math.min(rect.bottom, bottom) - Math.max(rect.top, top) < Math.min(readable, (rect.bottom - rect.top) / 2)) continue;
    const delta = Math.abs((rect.top + rect.bottom) / 2 - middle);
    if (delta < distance) { best = { card, top: rect.top }; distance = delta; }
  }
  if (best) return best;
  const sectionEnd = section.getBoundingClientRect().bottom;
  return Number.isFinite(lastCardBottom) && lastCardBottom <= top + readable
    ? { card: section, top: sectionEnd, edge: "bottom" } : null;
}

type ReadingBoundaryProps = { lookup?: Lookup | null; change: string; children: ReactNode };
/** Snapshot around this lookup's own DOM commit, not an earlier scroll event.
 * Measuring again after layout accounts for any browser scroll anchoring. */
class LookupReadingBoundary extends Component<ReadingBoundaryProps, object, ReadingAnchor | null> {
  getSnapshotBeforeUpdate(previous: ReadingBoundaryProps): ReadingAnchor | null {
    const { lookup, change } = this.props;
    if (!lookup || lookup !== previous.lookup || change === previous.change ||
        change === "closed" || change === "busy" || change === "loading" || !lookup.isReading() ||
        !lookup.trigger.isConnected) return null;
    const doc = lookup.trigger.ownerDocument, host = doc.defaultView;
    const section = lookup.trigger.closest("section");
    if (!host || !section) return null;
    const css = host.getComputedStyle(doc.documentElement);
    const viewportTop = host.visualViewport?.offsetTop ?? 0;
    const top = viewportTop + (parseFloat(css.scrollPaddingTop) || 0);
    const bottom = viewportTop + (host.visualViewport?.height ?? host.innerHeight) - (parseFloat(css.scrollPaddingBottom) || 0);
    return captureLookupReading(section, host.scrollY, top, bottom);
  }
  componentDidUpdate(_props: ReadingBoundaryProps, _state: object, anchor: ReadingAnchor | null) {
    const host = anchor?.card.ownerDocument.defaultView;
    if (anchor && host) restoreLookupReading(anchor, host);
  }
  render() { return this.props.children; }
}

type DisclosureProps = {
  label: string; context: string; failure: string; zh: boolean;
  external?: Lookup | null; clearLookup?: () => void; boxSummary?: ReactNode;
  load: (signal: AbortSignal, reload: () => void) => Promise<ReactNode>;
};
type Content = { state: "closed" | "busy" | "error" } | { state: "ready"; rows: ReactNode };

/** The only request entry point is an explicit user action. The parent keys
 * each disclosure by its calendar scope, not by its place in the list. */
export function OfficialDisclosure({ label, context, failure, zh, load, external, clearLookup, boxSummary }: DisclosureProps) {
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef<AbortController | null>(null);
  const cardOwned = useRef(false);
  const [content, setContent] = useState<Content>({ state: "closed" });
  const open = content.state !== "closed";
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function close() {
    clearLookup?.();
    pending.current?.abort();
    pending.current = null;
    setContent({ state: "closed" });
    button.current?.focus();
  }
  function reload() {
    button.current?.focus();
    void request();
  }
  async function request(fromCard = false) {
    if (pending.current) return;
    const controller = new AbortController();
    cardOwned.current = fromCard;
    pending.current = controller;
    setContent({ state: "busy" });
    const deadline = setTimeout(() => {
      if (pending.current !== controller) return;
      pending.current = null;
      controller.abort();
      setContent({ state: "error" });
    }, 22000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const rows = await load(controller.signal, reload);
      if (pending.current === controller) setContent(rows ? { state: "ready", rows } : { state: "error" });
    } catch {
      if (pending.current === controller) setContent({ state: "error" });
    } finally {
      clearTimeout(deadline);
      if (pending.current === controller) pending.current = null;
    }
  }

  const followLookup = useEffectEvent((selection: Lookup | null | undefined) => {
    if (selection) {
      if (pending.current) selection.setBusy(true);
      else if (content.state === "closed" || content.state === "error") {
        selection.setBusy(true);
        void request(true);
      }
    } else if (cardOwned.current && pending.current) {
      pending.current.abort();
      pending.current = null;
      setContent({ state: "closed" });
    }
  });
  useEffect(() => { followLookup(external); }, [external]);
  const finish = useEffectEvent((state: Content["state"]) => {
    if (state !== "busy") external?.setBusy(false);
    if (state === "error") external?.report("error");
  });
  useEffect(() => { finish(content.state); }, [content.state]);

  const trigger = <button ref={button} type="button" data-official-box-trigger={Boolean(boxSummary) || undefined} aria-expanded={open} aria-controls={id}
    className="scroll-mt-20 scroll-mb-2 flex min-h-11 w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg px-2 py-2 text-left text-sm font-semibold text-accent hover:bg-bg-hover"
    onClick={() => open ? close() : void request()}>
    <span>{label}</span>
    <span className="flex items-center gap-2 text-xs font-medium text-text-secondary">{context}<span aria-hidden="true">{open ? "−" : "+"}</span></span>
  </button>;
  return <LookupReadingBoundary lookup={external} change={content.state}><div className="min-w-0" onKeyDown={event => {
    if (open && event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    {boxSummary ? <div data-official-box-summary>{boxSummary}{trigger}</div> : trigger}
    <div id={id} hidden={!open}>
      <span role="status" className={content.state === "ready" ? "sr-only" : "block px-2 text-xs text-text-secondary"}>
        {content.state === "busy" ? (zh ? "正在核实 NBA 官方记录…" : "Checking NBA records…")
          : content.state === "error" ? failure : content.state === "ready" ? (zh ? "已载入" : "Loaded") + " · " + context : ""}
      </span>
      {content.state === "error" && <button type="button" className="scroll-mt-20 scroll-mb-2 min-h-11 px-2 text-sm text-accent underline underline-offset-4"
        onClick={reload}>
        {zh ? "重试" : "Try again"}<span className="sr-only"> · {context}</span>
      </button>}
      {content.state === "ready" && content.rows}
    </div>
  </div></LookupReadingBoundary>;
}

const et = createZonedCalendarDate("America/New_York");
const easternToday = () => et(new Date().toISOString());
const serverDate = () => null;
function watchDate(refresh: () => void) {
  const timer = window.setInterval(refresh, 60000);
  window.addEventListener("focus", refresh);
  window.addEventListener("pageshow", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", refresh);
    window.removeEventListener("pageshow", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}
function inWindow(date: string, today: string) {
  return date >= offsetCalendarDate(today, -14) && date <= today;
}

export const canReadOfficialDate = (date: string) => inWindow(date, easternToday());

export async function fetchOfficial(query: URLSearchParams, signal: AbortSignal): Promise<unknown> {
  // Keyboard activation can race the first date tick after ET midnight.
  if (!canReadOfficialDate(query.get("date") ?? "")) return null;
  const response = await fetch("/api/official-finals?" + query, { signal, cache: "no-store", redirect: "error", credentials: "omit" });
  if (!response.ok || response.redirected) return null;
  return response.json();
}

/** A local day can straddle two NBA dates. ESPN identifies the date window
 * only; neither an event ID nor a pairing is sent to the official reader. */
function easternCardDate(view: EspnScoreboardView, game: EspnScoreGame, current: string | null) {
  const seen = Date.parse(view.retrievedAtUTC), time = Date.parse(game.tipoffUTC);
  if (view.state !== "ready" || game.status !== "final" || game.seasonType !== 2 || !Number.isFinite(seen) ||
      !Number.isFinite(time) || time > seen || createZonedCalendarDate(view.timeZone)(game.tipoffUTC) !== view.date) return null;
  const day = et(game.tipoffUTC);
  return inWindow(day, et(view.retrievedAtUTC)) && (!current || inWindow(day, current)) ? day : null;
}
export type OfficialCardAction = (game: EspnScoreGame) => ReactNode;

// A revealed day can shift the card that started a lookup. Bring back only
// the original focused control if it or its attached explanation is obscured.
export function revealOfficialLookupFeedback(trigger: HTMLButtonElement) {
  const doc = trigger.ownerDocument, view = doc.defaultView;
  const message = trigger.nextElementSibling;
  if (!view || doc.activeElement !== trigger || !trigger.isConnected ||
      !message?.hasAttribute("data-official-card-feedback")) return;
  const padding = view.getComputedStyle(doc.documentElement);
  const offset = view.visualViewport?.offsetTop ?? 0;
  const top = offset + (parseFloat(padding.scrollPaddingTop) || 0);
  const bottom = offset + (view.visualViewport?.height ?? view.innerHeight) - (parseFloat(padding.scrollPaddingBottom) || 0);
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || rect.top < top || rect.bottom > bottom) return false;
    const x = rect.left + rect.width / 2;
    return element.contains(doc.elementFromPoint(x, rect.top + Math.min(1, rect.height / 2))) &&
      element.contains(doc.elementFromPoint(x, rect.bottom - Math.min(1, rect.height / 2)));
  };
  if (!visible(trigger) || !visible(message)) {
    trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }
}

// A scroll alone may be browser anchoring after content insertion. Require
// recent trusted scroll input and actual movement of this page's viewport.
export function watchOfficialLookupReading(host: Window) {
  let mayFocus = true, active = true, reading = false;
  let lastY = host.scrollY, scrollbar = false;
  let input: { y: number; until: number } | undefined;
  const options = { passive: true };
  function stop() {
    if (!active) return;
    active = false;
    host.removeEventListener("wheel", onWheel);
    host.removeEventListener("touchmove", onTouch);
    host.removeEventListener("keydown", onKey);
    host.removeEventListener("scroll", onScroll);
    host.removeEventListener("pointerdown", onPointerDown);
    host.removeEventListener("pointerup", clearScrollbar);
    host.removeEventListener("pointercancel", clearScrollbar);
  }
  function abandonFocus() { mayFocus = false; stop(); }
  function scrollAway() { reading = true; abandonFocus(); }
  function record(event: Event) {
    if (!event.isTrusted || event.defaultPrevented) return;
    const now = host.performance.now();
    input = { y: input && now < input.until ? input.y : host.scrollY, until: now + 250 };
  }
  function onWheel(event: WheelEvent) {
    if (!event.isTrusted || event.defaultPrevented || !event.deltaY || event.ctrlKey || event.shiftKey) return;
    // Chromium can apply a compositor scroll before delivering its wheel event.
    const delta = host.scrollY - lastY;
    if (Math.abs(delta) >= 4 && Math.sign(event.deltaY) === Math.sign(delta)) scrollAway();
    else record(event);
  }
  function clearScrollbar() { scrollbar = false; }
  function onPointerDown(event: PointerEvent) {
    clearScrollbar();
    if (!event.isTrusted || event.defaultPrevented || event.pointerType !== "mouse" || event.button !== 0) return;
    const root = host.document.documentElement;
    // Match the classic vertical scrollbar gutter, not a generic content click.
    scrollbar = host.innerWidth > root.clientWidth &&
      event.clientX >= root.clientWidth && event.clientX < host.innerWidth &&
      event.clientY >= 0 && event.clientY < root.clientHeight;
  }
  function onTouch(event: TouchEvent) {
    if (event.touches.length === 1) record(event);
  }
  function onKey(event: KeyboardEvent) {
    if (event.altKey || event.metaKey || event.ctrlKey ||
        !["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
    const target = event.target;
    if (typeof Element !== "undefined" && target instanceof Element && (target.closest("input,textarea,select,[contenteditable]:not([contenteditable=false])") ||
        (event.key === " " && target.closest("button,[role=button],a[href]")))) return;
    record(event);
  }
  function onScroll() {
    const nextY = host.scrollY;
    if ((scrollbar && nextY !== lastY) ||
        (input && host.performance.now() < input.until && Math.abs(nextY - input.y) >= 4)) scrollAway();
    lastY = nextY;
  }
  host.addEventListener("wheel", onWheel, options);
  host.addEventListener("touchmove", onTouch, options);
  host.addEventListener("keydown", onKey, options);
  host.addEventListener("scroll", onScroll, options);
  host.addEventListener("pointerdown", onPointerDown, options);
  host.addEventListener("pointerup", clearScrollbar, options);
  host.addEventListener("pointercancel", clearScrollbar, options);
  return { isReading: () => reading, canFocus: () => mayFocus, abandonFocus, stop };
}

export default function OfficialFinalsPanel({ view, zh, children }: {
  view: EspnScoreboardView; zh: boolean; children?: (lookup: OfficialCardAction) => ReactNode;
}) {
  const current = useSyncExternalStore(watchDate, easternToday, serverDate);
  const returnScope = useId();
  const restore = useEffectEvent(() => {
    if (!current) return;
    const key = takeOfficialCardReturn(view, canReadOfficialDate);
    const game = key ? view.games.find(row => row.key === key) : null;
    if (!game || !easternCardDate(view, game, current)) return;
    const trigger = document.getElementById(returnScope + key);
    const card = trigger?.closest("article");
    const focused = document.activeElement;
    if (!(trigger instanceof HTMLButtonElement) || !card || card.closest("[hidden],[inert]") ||
        (focused !== document.body && focused !== trigger)) return;
    card.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    trigger.focus({ preventScroll: true });
  });
  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      // Let browser/Next finish normal history scroll restoration first.
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore); });
    };
    const unsubscribe = subscribeToOfficialCardReturn(schedule);
    schedule();
    return () => { unsubscribe(); cancelAnimationFrame(frame); };
  }, [current, view]);
  const [selection, setSelection] = useState<Lookup | null>(null);
  const [feedback, setFeedback] = useState<{ intent: Lookup; phase: LookupFeedback } | null>(null);
  const dates = [...new Set(view.games.map(game => easternCardDate(view, game, current))
    .filter((date): date is string => date !== null))].sort();
  const lookup = selection && view.games.includes(selection.game) && dates.includes(selection.date) ? selection : null;
  useEffect(() => () => lookup?.abandonFocus(), [lookup]);
  useEffect(() => {
    if (lookup && feedback?.intent === lookup && (feedback.phase === "unverified" || feedback.phase === "error") &&
        lookup.canFocus() && canReadOfficialDate(lookup.date)) revealOfficialLookupFeedback(lookup.trigger);
  }, [feedback, lookup]);
  const label = zh ? "在站内查看 NBA 官方终场比分" : "View final scores from NBA.com";
  const action: OfficialCardAction = game => {
    const date = easternCardDate(view, game, current);
    if (!date || !game.home.tricode || !game.away.tricode || game.home.tricode === game.away.tricode) return null;
    const text = zh ? "查找本站技术统计" : "Find box score";
    const selected = lookup?.game === game ? lookup : null;
    return <><button id={returnScope + game.key} type="button" className="mt-2 me-8 inline-flex min-h-[44px] items-center rounded-md border border-accent/40 bg-accent/10 px-2 text-sm font-semibold text-accent hover:bg-accent/20 scroll-mt-[calc(5rem+env(safe-area-inset-top,0px))] sm:scroll-mb-[8px]"
      aria-label={`${text} · ${game.away.name} · ${game.home.name}`}
      onBlur={() => selected?.abandonFocus()}
      onKeyDown={event => { if (event.key === "Escape" && selected) setSelection(null); }}
      onClick={event => {
        if (!canReadOfficialDate(date)) return;
        const trigger = event.currentTarget;
        if (selected?.isBusy()) { setSelection(null); return; }
        trigger.focus({ preventScroll: true });
        const reading = watchOfficialLookupReading(window);
        let busy = false;
        const intent: Lookup = { date, game, trigger,
          isReading: reading.isReading, canFocus: reading.canFocus, abandonFocus: reading.abandonFocus,
          isBusy: () => busy, setBusy: value => { busy = value; },
          report: phase => {
            if (phase !== "loading") reading.stop();
            setFeedback(previous => previous?.intent === intent ? { intent, phase } : previous);
          },
        };
        setFeedback({ intent, phase: "loading" });
        setSelection(intent);
      }}>{text}</button>
      {selected && feedback?.intent === selected && <span role="status" data-official-card-feedback className="block text-xs text-text-secondary">
        {feedback.phase === "loading" ? (zh ? "查找中…" : "Looking up…")
          : feedback.phase === "error" ? (zh ? "查找失败，可再按一次重试。" : "Lookup failed. Press again to retry.")
          : feedback.phase === "unverified" ? (zh ? "暂无法核对此场，上方可查看已核实终场。" : "This game could not be verified. Confirmed finals are above.")
          : (zh ? "已找到场次，请主动打开本场技术统计。" : "Game found. Open its box score to view statistics.")}
      </span>}
    </>;
  };
  return <CardLookupContext.Provider value={{ view, lookup }}>
    {dates.length > 0 && <div className="mb-4 space-y-1 rounded-xl border border-border bg-bg-card p-1">
      {dates.map(date => <OfficialDisclosure key={[view.date, view.timeZone, date, zh].join(":")}
        label={label} zh={zh} context={zh ? "美东 " + date : date + " ET"}
        external={lookup?.date === date ? lookup : null}
        clearLookup={() => setSelection(previous => previous?.date === date ? null : previous)}
        failure={zh ? "暂时无法确认 NBA 官方终场。" : "NBA final scores could not be confirmed."}
        load={async (signal, reload) => {
          const [rows, value] = await Promise.all([
            import("./OfficialFinalsRows"), fetchOfficial(new URLSearchParams({ date }), signal),
          ]);
          return rows.officialDay(value, date, view.timeZone, zh, reload);
        }} />)}
    </div>}
    <LookupReadingBoundary lookup={lookup} change={feedback?.intent === lookup ? feedback.phase : "closed"}>
      {children?.(action)}
    </LookupReadingBoundary>
  </CardLookupContext.Provider>;
}
