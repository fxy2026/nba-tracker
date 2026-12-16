"use client";

import { useState, useEffect, useLayoutEffect, useRef, useId, type ChangeEvent, type CompositionEvent, type KeyboardEvent } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { Search, X, UserRound, ArrowUpRight, LoaderCircle } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { playerIndexLabel } from "@/lib/player-index-provenance";
import type { PlayerIdentity } from "@/lib/player-identity";
import { canSearchPlayers, isPlayerSearchResult, playerNameMatch } from "@/lib/player-search-ui";
import { positionSelectPopup, type SelectPopupPosition } from "./ui/select-behavior";
import styles from "./player-search.module.css";

type ErrorPressKind = "outside" | "retry";
type ErrorPress = { kind: ErrorPressKind; target: Node; pointerId: number; multiTouch: boolean };

function finishPress(ref: { current: ErrorPress | null }, setHeld: (value: ErrorPressKind | null) => void) {
  if (!ref.current) return;
  ref.current = null;
  setHeld(null);
}

const SEARCH_HISTORY_KEY = "nba-search-history";
const MAX_HISTORY = 5;
const SEARCH_ATTACH_EVENT = "nba-search-attach";
const SEARCH_SLOW_HEADERS_MS = 8_000;
const SEARCH_BODY_MAX_MS = 8_000;
const SEARCH_TOTAL_MAX_MS = 22_000;
type SearchComposition = { composing: boolean; imeEnter: boolean; uncertainEnd: boolean };

// A parser-time guard, before this form's first interactive control. Keep
// this literal fixed; React takes over and removes its local listeners.
const EARLY_SEARCH_IME = `(() => {
  const form = document.currentScript?.closest("form");
  if (!form || typeof form.requestSubmit !== "function") return;
  let composing = false, imeEnter = false, uncertainEnd = false, submitting = false;
  const enter = e => e.key === "Enter" || e.code === "Enter" || e.code === "NumpadEnter" || e.keyCode === 13;
  const start = e => {
    if (e.isTrusted) { composing = true; uncertainEnd = false; }
  };
  const end = e => {
    if (e.isTrusted) { composing = false; uncertainEnd = false; }
    else if (composing) uncertainEnd = true;
  };
  const input = e => {
    if (!e.isTrusted) return;
    if (e.isComposing) composing = true;
    else if (uncertainEnd) { composing = false; uncertainEnd = false; }
  };
  const down = e => {
    if (!e.isTrusted || !enter(e)) return;
    const composingKey = e.isComposing || e.keyCode === 229;
    if (e.repeat) {
      imeEnter = true;
      if (!composingKey) e.preventDefault();
      return;
    }
    if (uncertainEnd && !composingKey) {
      composing = false; uncertainEnd = false;
    }
    imeEnter = composing || composingKey;
  };
  const up = e => { if (e.isTrusted && enter(e)) imeEnter = false; };
  const blur = e => { if (e.isTrusted) imeEnter = false; };
  const submit = e => {
    const confirmed = submitting;
    submitting = false;
    if (!confirmed || composing || imeEnter) e.preventDefault();
  };
  const click = e => {
    const button = e.target?.closest?.('button[type="submit"]');
    if (button?.form !== form || e.defaultPrevented) return;
    e.preventDefault();
    if (!e.isTrusted) return;
    if ((e.detail > 0 || button.matches(":focus")) && (!composing || uncertainEnd)) {
      composing = false; uncertainEnd = false; imeEnter = false;
    }
    if (composing || imeEnter || submitting) return;
    submitting = true;
    try { form.requestSubmit(button); }
    finally { submitting = false; }
  };
  const transfer = e => {
    if (!e.detail || typeof e.detail !== "object") return;
    e.detail.composing = composing;
    e.detail.imeEnter = imeEnter;
    e.detail.uncertainEnd = uncertainEnd;
    for (const [type, listener] of listeners) form.removeEventListener(type, listener, true);
  };
  const listeners = [
    ["compositionstart", start], ["compositionend", end], ["input", input],
    ["keydown", down], ["keyup", up], ["focusout", blur], ["click", click], ["submit", submit],
    ["nba-search-attach", transfer]
  ];
  for (const [type, listener] of listeners) form.addEventListener(type, listener, true);
})();`;

function isEnterKey(event: KeyboardEvent<HTMLElement>) {
  return event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter" || event.keyCode === 13;
}

function isCompositionKey(event: KeyboardEvent<HTMLElement>) {
  return Boolean(event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229);
}

const anonymousDraftKey = Symbol("anonymous draft key signal");

type DraftImeKeys = Map<string | typeof anonymousDraftKey, number>;

function clearDraftKeySignals(keys: DraftImeKeys, unwatch: (() => void) | null, setPending?: (pending: boolean) => void) {
  keys.clear();
  unwatch?.();
  setPending?.(false);
}

function draftKeyIdentity(event: { code?: string; key?: string }) {
  if (event.code && event.code !== "Unidentified") return `code:${event.code}`;
  return event.key && event.key !== "Unidentified" ? `key:${event.key}` : null;
}

const DIRECT_EDITS = new Set([
  "insertText", "insertFromPaste", "insertFromDrop", "deleteByCut", "deleteByDrag",
  "deleteContentBackward", "deleteContentForward", "deleteWordBackward", "deleteWordForward",
  "deleteSoftLineBackward", "deleteSoftLineForward", "deleteHardLineBackward", "deleteHardLineForward",
  "historyUndo", "historyRedo",
]);

function getSearchHistory(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 100).slice(0, MAX_HISTORY) : [];
  } catch { return []; }
}
function saveSearchHistory(query: string) {
  try {
    const history = getSearchHistory().filter((item) => item !== query);
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify([query, ...history].slice(0, MAX_HISTORY)));
  } catch { /* Storage is optional. */ }
}

interface SearchInputProps {
  initialQuery?: string;
  variant?: "page" | "home";
  autoFocus?: boolean;
}

function ResultName({ name, query }: { name: string; query: string }) {
  const match = playerNameMatch(name, query);
  return <span className={styles.name}>{match ? <>{name.slice(0, match.start)}<mark>{name.slice(match.start, match.end)}</mark>{name.slice(match.end)}</> : name}</span>;
}

export default function SearchInput({ initialQuery = "", variant = "page", autoFocus = variant === "page" }: SearchInputProps) {
  const { t, locale } = useLocale();
  const router = useRouter();
  const isZh = locale === "zh";
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<PlayerIdentity[]>([]);
  const [loading, setLoading] = useState(false);
  const [showDropdown, setShowDropdown] = useState(false);
  const [focused, setFocused] = useState(false);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [popupPosition, setPopupPosition] = useState<SelectPopupPosition | null>(null);
  const [heldErrorPress, setHeldErrorPress] = useState<ErrorPressKind | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [draftFieldFocused, setDraftFieldFocused] = useState(false);
  const [draftKeyBlocked, setDraftKeyBlocked] = useState(false);
  const [draftKeySignalPending, setDraftKeySignalPending] = useState(false);
  const [draftConfirmed, setDraftConfirmed] = useState(false);
  const [slowHeaders, setSlowHeaders] = useState(false);
  const id = useId();
  const listId = `${id}-players`;
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const errorPanelRef = useRef<HTMLDivElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const errorPressRef = useRef<ErrorPress | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const committedUrlQuery = useRef(initialQuery);
  const knownFieldValue = useRef(initialQuery);
  const finishAttachment = useRef<(() => void) | null>(null);
  const attachmentComplete = useRef(false);
  const heldDraft = useRef(false);
  const composing = useRef(false);
  const imeEnter = useRef(false);
  const uncertainCompositionEnd = useRef(false);
  // Only presentation: a Process/229 signal can race before compositionstart.
  // Zero means released but still composing; anonymous positive counts are
  // outstanding signals, not inferred identities.
  const draftImeKeys = useRef<DraftImeKeys>(new Map());
  const unwatchDraftImeKeys = useRef<(() => void) | null>(null);
  const retryInProgress = useRef(false);
  // Dismissing while a request is pending must not let its result reopen the menu.
  const allowOpen = useRef(Boolean(initialQuery));
  const limit = variant === "home" ? 8 : 30;
  const hasDraft = draft !== null;
  const inputValue = draft ?? query;
  const validQuery = canSearchPlayers(query);
  const draftHint = isZh ? "还没搜索。按回车或点放大镜。" : "Not searched yet. Press Enter or tap the search icon.";
  const keepDraftHintSpace = !draftConfirmed && hasDraft && canSearchPlayers(draft);
  const showDraftHint = keepDraftHintSpace && focused && draftFieldFocused && !draftKeyBlocked && !draftKeySignalPending;
  const resultMenu = !hasDraft && showDropdown && validQuery;
  const helpMenu = !hasDraft && focused && !showDropdown && !validQuery;
  const showErrorPanel = resultMenu && (error || heldErrorPress !== null);
  const settledErrorPanel = showErrorPanel && !error;
  const hiddenErrorSpace = settledErrorPanel && heldErrorPress === "outside";
  const showRetry = resultMenu && error && !loading && heldErrorPress !== "retry";
  const popupOpen = (resultMenu && !showErrorPanel) || helpMenu;

  useLayoutEffect(() => {
    const imeKeys = draftImeKeys.current;
    const existing: SearchComposition = { composing: false, imeEnter: false, uncertainEnd: false };
    formRef.current?.dispatchEvent(new CustomEvent(SEARCH_ATTACH_EVENT, { detail: existing }));
    if (existing.composing || existing.imeEnter || existing.uncertainEnd) {
      composing.current = existing.composing;
      imeEnter.current = existing.imeEnter;
      uncertainCompositionEnd.current = existing.uncertainEnd;
    }
    function preserveUnobservedInput() {
      const value = inputRef.current?.value;
      if (typeof value !== "string" || value === knownFieldValue.current) return;
      // HTML can accept input before React sees an edit, including between
      // layout and the first passive effects. Treat it as unconfirmed.
      knownFieldValue.current = value;
      heldDraft.current = true;
      allowOpen.current = false;
      setDraft(value.slice(0, 100));
      setDraftKeyBlocked(composing.current || imeEnter.current);
    }
    preserveUnobservedInput();
    finishAttachment.current = preserveUnobservedInput;
    return () => {
      finishAttachment.current = null;
      attachmentComplete.current = false;
      clearDraftKeySignals(imeKeys, unwatchDraftImeKeys.current);
    };
  }, []);

  useEffect(() => {
    finishAttachment.current?.();
    finishAttachment.current = null;
    const field = inputRef.current;
    if (!attachmentComplete.current && field && document.activeElement === field) {
      setFocused(true);
      setDraftFieldFocused(true);
    }
    attachmentComplete.current = true;
    // An unchanged URL is not a navigation. Resetting here on mount can
    // overwrite a native edit that React has already accepted.
    if (initialQuery === committedUrlQuery.current) return;
    committedUrlQuery.current = initialQuery;
    knownFieldValue.current = initialQuery;
    // Only a different, committed URL may replace the browser's field value.
    if (field && field.value !== initialQuery) field.value = initialQuery;
    heldDraft.current = false;
    composing.current = false;
    imeEnter.current = false;
    uncertainCompositionEnd.current = false;
    requestRef.current?.abort();
    finishPress(errorPressRef, setHeldErrorPress);
    retryInProgress.current = false;
    allowOpen.current = Boolean(initialQuery);
    setQuery(initialQuery);
    setDraft(null);
    setDraftConfirmed(false);
    setDraftKeyBlocked(false);
    clearDraftKeySignals(draftImeKeys.current, unwatchDraftImeKeys.current, setDraftKeySignalPending);
    setResults([]);
    setSelectedIndex(-1);
    setShowDropdown(false);
    setLoading(false);
    setSlowHeaders(false);
    setError(false);
  }, [initialQuery]);

  function changeQuery(next: string, hold = false) {
    finishPress(errorPressRef, setHeldErrorPress);
    requestRef.current?.abort();
    retryInProgress.current = false;
    heldDraft.current = hold;
    allowOpen.current = !hold;
    const value = next.slice(0, 100);
    knownFieldValue.current = next;
    setDraft(hold ? value : null);
    setDraftConfirmed(false);
    if (!hold) clearDraftKeySignals(draftImeKeys.current, unwatchDraftImeKeys.current, setDraftKeySignalPending);
    if (!hold) setQuery(value);
    setResults([]);
    setSelectedIndex(-1);
    setShowDropdown(false);
    setLoading(false);
    setSlowHeaders(false);
    setError(false);
  }
  function adoptUnobservedInput() {
    const value = inputRef.current?.value;
    if (typeof value !== "string" || value === knownFieldValue.current) return false;
    changeQuery(value, true);
    return true;
  }

  function fieldMatchesRenderedQuery() {
    const value = inputRef.current?.value;
    // Match the query captured by this render, not the latest field ref: a
    // prior event can update that ref before an old link is removed.
    return !heldDraft.current && (typeof value !== "string" || value === query);
  }

  function blockStaleSuggestion(event: { preventDefault(): void }, reconcile = false) {
    if (fieldMatchesRenderedQuery()) return false;
    event.preventDefault();
    if (reconcile) adoptUnobservedInput();
    return true;
  }

  function applySearchChoice(value: string) {
    const field = inputRef.current;
    if (field && field.value !== value) field.value = value;
    changeQuery(value);
    field?.focus();
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    const native = event.nativeEvent as InputEvent;
    // Browser restoration and event replay can emit input after attachment too.
    const directEdit = native?.isTrusted && document.activeElement === event.target && DIRECT_EDITS.has(native.inputType);
    if (native?.isTrusted && native.isComposing) composing.current = true;
    else if (directEdit && uncertainCompositionEnd.current) {
      composing.current = false;
      uncertainCompositionEnd.current = false;
    }
    if (native?.isTrusted) setDraftKeyBlocked(composing.current || imeEnter.current);
    changeQuery(event.target.value, composing.current || imeEnter.current || native?.isComposing || !directEdit);
  }
  function refreshDraftKeySignals() {
    const pending = draftImeKeys.current.size > 0;
    setDraftKeySignalPending(pending);
    if (!pending) unwatchDraftImeKeys.current?.();
  }
  function observeDraftImeKey(event: KeyboardEvent<HTMLInputElement>) {
    if (!heldDraft.current || !event.nativeEvent?.isTrusted || isEnterKey(event) ||
        (!isCompositionKey(event) && event.key !== "Process")) return;
    const id = draftKeyIdentity(event) ?? anonymousDraftKey;
    const count = draftImeKeys.current.get(id) ?? 0;
    draftImeKeys.current.set(id, id === anonymousDraftKey && !event.repeat ? count + 1 : Math.max(1, count));
    setDraftKeySignalPending(true);
    if (unwatchDraftImeKeys.current) return;

    // A matching trusted keyup may land on a neighboring control after blur.
    // Listen only while a signal is outstanding; never intercept another key.
    function keyup(released: globalThis.KeyboardEvent) {
      if (!released.isTrusted) return;
      // A nameless signal can only be released by another anonymous
      // composing-key event, never by an unrelated or merely nameless keyup.
      const identity = draftKeyIdentity(released) ??
        (released.keyCode === 229 || released.isComposing ? anonymousDraftKey : null);
      if (!identity) return;
      const count = draftImeKeys.current.get(identity);
      if (count === undefined || (identity === anonymousDraftKey && count === 0)) return;
      if (count > 1) draftImeKeys.current.set(identity, count - 1);
      else if (released.isComposing) draftImeKeys.current.set(identity, 0);
      else draftImeKeys.current.delete(identity);
      refreshDraftKeySignals();
    }
    document.addEventListener("keyup", keyup, true);
    unwatchDraftImeKeys.current = () => {
      document.removeEventListener("keyup", keyup, true);
      unwatchDraftImeKeys.current = null;
    };
  }
  function finishComposition(event: CompositionEvent<HTMLInputElement>) {
    if (!event.nativeEvent.isTrusted) {
      uncertainCompositionEnd.current = composing.current;
      return;
    }
    composing.current = false;
    uncertainCompositionEnd.current = false;
    setDraftKeyBlocked(imeEnter.current);
    for (const [id, pressed] of draftImeKeys.current) {
      if (!pressed) draftImeKeys.current.delete(id);
    }
    refreshDraftKeySignals();
    if (heldDraft.current && document.activeElement === event.currentTarget && event.data) {
      // Committing an IME choice is not another search confirmation while
      // the same composing Enter is still held.
      changeQuery(event.currentTarget.value, imeEnter.current);
    }
  }
  function dismiss() {
    finishPress(errorPressRef, setHeldErrorPress);
    allowOpen.current = false;
    setShowDropdown(false);
    setSelectedIndex(-1);
    setFocused(false);
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- optional browser storage only after hydration
    setSearchHistory(getSearchHistory());
  }, []);

  useEffect(() => {
    const outside = (target: Node | null) =>
      target && wrapperRef.current && !wrapperRef.current.contains(target) && !popupRef.current?.contains(target);
    function dismissOutside() {
      allowOpen.current = false;
      setShowDropdown(false);
      setSelectedIndex(-1);
      setFocused(false);
    }
    function endErrorPress() {
      if (!errorPressRef.current) return;
      finishPress(errorPressRef, setHeldErrorPress);
      if (document.activeElement && outside(document.activeElement)) dismissOutside();
    }
    function pointerDown(event: PointerEvent) {
      if (event.isPrimary === false) return;
      const target = event.target as Node | null;
      const pressedRetry = retryButtonRef.current?.contains(target) &&
        (retryInProgress.current || errorPressRef.current?.kind === "retry");
      finishPress(errorPressRef, setHeldErrorPress);
      const pressedOutside = outside(target);
      if (target && event.button === 0 && errorPanelRef.current && (pressedRetry || pressedOutside)) {
        // Keep the old hit target through a retry response, whether it is
        // the inert retry button itself or a control after the error panel.
        const control = (target as Element).closest?.('a[href], button, input, label, select, textarea, summary, [role="button"], [role="link"]');
        if (!control?.matches(":disabled")) {
          const kind = pressedRetry ? "retry" : "outside";
          errorPressRef.current = { kind, target: control ?? target, pointerId: event.pointerId, multiTouch: false };
          setHeldErrorPress(kind);
          return;
        }
      }
      if (pressedOutside) dismissOutside();
    }
    function focusIn(event: FocusEvent) {
      const target = event.target as Node | null;
      if (!outside(target)) return;
      const press = errorPressRef.current;
      if (press && (target === press.target || target?.contains(press.target))) return;
      finishPress(errorPressRef, setHeldErrorPress);
      dismissOutside();
    }
    function click(event: MouseEvent) {
      const target = event.target as Node | null;
      const press = errorPressRef.current;
      // The request may fail and enable retry again after this press began.
      if (press?.kind === "retry" && (target === press.target || press.target.contains(target))) event.preventDefault();
      const dismiss = errorPanelRef.current && outside(target);
      finishPress(errorPressRef, setHeldErrorPress);
      if (dismiss) dismissOutside();
    }
    function pointerUp(event: PointerEvent) {
      const press = errorPressRef.current;
      if (press?.pointerId !== event.pointerId || press.multiTouch) return;
      // Touch captures the pointer even when released away from its target.
      // Use the actual hit rather than waiting for a click that won't follow.
      const hit = document.elementFromPoint(event.clientX, event.clientY);
      if (!hit || (hit !== press.target && !press.target.contains(hit))) endErrorPress();
    }
    function pointerCancel(event: PointerEvent) {
      const press = errorPressRef.current;
      if (press?.pointerId === event.pointerId && !press.multiTouch) endErrorPress();
    }
    function touchStart(event: TouchEvent) {
      if (errorPressRef.current && event.touches.length > 1) errorPressRef.current.multiTouch = true;
    }
    function touchFinish(event: TouchEvent) {
      // A multi-touch gesture can end without a compatibility click.
      if (errorPressRef.current?.multiTouch && event.touches.length === 0) endErrorPress();
    }
    function visibilityChange() {
      if (document.hidden) endErrorPress();
    }
    document.addEventListener("pointerdown", pointerDown, true);
    document.addEventListener("pointerup", pointerUp, true);
    document.addEventListener("focusin", focusIn, true);
    document.addEventListener("click", click, true);
    document.addEventListener("pointercancel", pointerCancel, true);
    document.addEventListener("touchstart", touchStart, { capture: true, passive: true });
    document.addEventListener("touchend", touchFinish, { capture: true, passive: true });
    document.addEventListener("touchcancel", touchFinish, { capture: true, passive: true });
    document.addEventListener("keydown", endErrorPress, true);
    document.addEventListener("contextmenu", endErrorPress, true);
    document.addEventListener("dragstart", endErrorPress, true);
    document.addEventListener("visibilitychange", visibilityChange);
    return () => {
      errorPressRef.current = null;
      document.removeEventListener("pointerdown", pointerDown, true);
      document.removeEventListener("pointerup", pointerUp, true);
      document.removeEventListener("focusin", focusIn, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("pointercancel", pointerCancel, true);
      document.removeEventListener("touchstart", touchStart, true);
      document.removeEventListener("touchend", touchFinish, true);
      document.removeEventListener("touchcancel", touchFinish, true);
      document.removeEventListener("keydown", endErrorPress, true);
      document.removeEventListener("contextmenu", endErrorPress, true);
      document.removeEventListener("dragstart", endErrorPress, true);
      document.removeEventListener("visibilitychange", visibilityChange);
    };
  }, []);

  useLayoutEffect(() => {
    if (!popupOpen || !inputRef.current || !popupRef.current) return;
    const updatePosition = (event?: Event) => {
      if (event?.target === popupRef.current || !inputRef.current || !popupRef.current) return;
      const viewport = window.visualViewport;
      const bounds = { left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0, width: viewport?.width ?? window.innerWidth, height: viewport?.height ?? window.innerHeight };
      const rect = inputRef.current.getBoundingClientRect();
      // Apply width before measuring wrapped names. The shared Select helper
      // flips above the field and bounds height around the mobile keyboard.
      popupRef.current.style.width = `${positionSelectPopup(rect, bounds, 320).width}px`;
      const next = positionSelectPopup(rect, bounds, popupRef.current.scrollHeight + 2);
      setPopupPosition(previous => previous && Object.keys(next).every(key => previous[key as keyof SelectPopupPosition] === next[key as keyof SelectPopupPosition]) ? previous : next);
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    window.visualViewport?.addEventListener("scroll", updatePosition);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => updatePosition());
    observer?.observe(inputRef.current);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
      window.visualViewport?.removeEventListener("scroll", updatePosition);
      observer?.disconnect();
    };
  }, [popupOpen, query, results.length, loading, error, searchHistory.length]);

  useEffect(() => {
    if (!showDropdown || selectedIndex < 0 || !listRef.current) return;
    const option = listRef.current.children[selectedIndex] as HTMLElement | undefined;
    const panel = listRef.current.parentElement;
    if (!option || !panel) return;
    // Scroll only the dropdown, not the scoreboard underneath it.
    if (option.offsetTop < panel.scrollTop) panel.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > panel.scrollTop + panel.clientHeight) panel.scrollTop = option.offsetTop + option.offsetHeight - panel.clientHeight;
  }, [showDropdown, selectedIndex]);

  function navigate(player: PlayerIdentity) {
    dismiss();
    router.push(`/player/${player.id}`);
  }
  function retrySearch() {
    if (adoptUnobservedInput() || !fieldMatchesRenderedQuery()) {
      inputRef.current?.focus();
      return;
    }
    if (!showRetry || retryInProgress.current) return;
    retryInProgress.current = true;
    allowOpen.current = true;
    // Restore input focus before disabling this button, so the next arrow key works.
    inputRef.current?.focus();
    // Keep the same button in place during the retry so a second tap cannot
    // land on another control that would move up as the error panel closes.
    setLoading(true);
    setRetry(value => value + 1);
  }
  function handleErrorControlKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "Escape" || !showRetry) return;
    event.preventDefault();
    inputRef.current?.focus();
    dismiss();
  }
  function submitVisibleQuery() {
    const value = inputRef.current?.value ?? inputValue;
    const submitted = value.slice(0, 100).trim();
    if (!canSearchPlayers(submitted)) return;
    setDraftConfirmed(true);
    clearDraftKeySignals(draftImeKeys.current, unwatchDraftImeKeys.current, setDraftKeySignalPending);
    if (variant === "page" && submitted === initialQuery) {
      // Next does not commit a new prop for the same URL. Confirm this draft
      // here, without navigation or rewriting the input and its selection.
      if (heldDraft.current || submitted !== query.trim()) changeQuery(value);
      else if (results.length > 0) { allowOpen.current = true; setShowDropdown(true); }
      return;
    }
    dismiss();
    router.push(`/search?q=${encodeURIComponent(submitted)}`);
  }
  function submitFromUser() {
    if (composing.current || imeEnter.current) return;
    adoptUnobservedInput();
    if (fieldMatchesRenderedQuery() && (showRetry || retryInProgress.current)) {
      retrySearch();
      return;
    }
    submitVisibleQuery();
  }
  function trackEnter(event: KeyboardEvent<HTMLElement>) {
    if (!isEnterKey(event)) return false;
    const composingKey = isCompositionKey(event);
    if (event.repeat) {
      // Repeats are never a new confirmation, even if composition just ended.
      imeEnter.current = true;
      if (event.nativeEvent?.isTrusted) setDraftKeyBlocked(true);
      if (!composingKey) event.preventDefault();
      return true;
    }
    if (event.nativeEvent?.isTrusted && uncertainCompositionEnd.current && !composingKey) {
      composing.current = false;
      uncertainCompositionEnd.current = false;
    }
    // Let the input method handle its first key; only activation is guarded.
    imeEnter.current = composing.current || composingKey;
    if (event.nativeEvent?.isTrusted) setDraftKeyBlocked(imeEnter.current);
    return false;
  }
  function releaseEnter(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent?.isTrusted && isEnterKey(event)) {
      imeEnter.current = false;
      setDraftKeyBlocked(composing.current);
    }
  }
  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    observeDraftImeKey(event);
    if (trackEnter(event) || composing.current || isCompositionKey(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (slowHeaders) {
        requestRef.current?.abort();
        retryInProgress.current = false;
        setSlowHeaders(false);
        setLoading(false);
        // Keep the query and allow an explicit retry when the field reopens.
        setError(true);
      }
      dismiss();
      return;
    }
    if (event.key === "Tab") {
      if (adoptUnobservedInput() || !showRetry || event.shiftKey) dismiss();
      return;
    }
    const selecting = event.key === "ArrowDown" || event.key === "ArrowUp";
    if ((event.key === "Enter" || selecting) && (adoptUnobservedInput() || !fieldMatchesRenderedQuery())) {
      if (event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat && event.nativeEvent?.isTrusted) submitVisibleQuery();
      }
      return;
    }
    if (event.key === "Enter" && (showRetry || retryInProgress.current)) {
      event.preventDefault();
      retrySearch();
      return;
    }
    if (selecting && results.length > 0) {
      event.preventDefault();
      allowOpen.current = true;
      setShowDropdown(true);
      setSelectedIndex((previous) => event.key === "ArrowDown" ? (previous + 1) % results.length : (previous <= 0 ? results.length : previous) - 1);
      return;
    }
    if (event.key === "Enter" && showDropdown && results.length > 0) {
      const selected = selectedIndex >= 0 ? selectedIndex : results.length === 1 ? 0 : -1;
      if (selected >= 0 && selected < results.length) { event.preventDefault(); navigate(results[selected]); }
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    if (heldDraft.current || hasDraft || knownFieldValue.current !== query || !canSearchPlayers(query)) {
      return () => controller.abort();
    }

    let slowNotice: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    function clearClocks() {
      clearTimeout(slowNotice);
      clearTimeout(deadline);
    }
    function invalidated() {
      return controller.signal.aborted || requestRef.current !== controller ||
        adoptUnobservedInput() || heldDraft.current || knownFieldValue.current !== query;
    }
    function expire() {
      if (invalidated()) return;
      controller.abort();
      retryInProgress.current = false;
      setSlowHeaders(false);
      setLoading(false);
      setError(true);
      setShowDropdown(allowOpen.current);
    }
    const debounce = setTimeout(async () => {
      if (invalidated()) return;
      setLoading(true);
      if (!retryInProgress.current) setError(false);
      setShowDropdown(allowOpen.current);
      const totalExpiresAt = performance.now() + SEARCH_TOTAL_MAX_MS;
      slowNotice = setTimeout(() => {
        if (invalidated()) return;
        if (allowOpen.current) setSlowHeaders(true);
        else expire(); // A previously dismissed search need not use the grace period.
      }, SEARCH_SLOW_HEADERS_MS);
      deadline = setTimeout(expire, SEARCH_TOTAL_MAX_MS);
      try {
        const response = await fetch(`/api/players/search?q=${encodeURIComponent(query.trim())}&limit=${limit}`, { signal: controller.signal });
        if (invalidated()) return;
        const headersAt = performance.now();
        if (headersAt >= totalExpiresAt) { expire(); return; }
        clearClocks();
        if (!response.ok) throw new Error("Search unavailable");
        // Start the existing JSON limit at receipt of the headers, and never
        // let delivery exceed the total budget even if timers were throttled.
        const bodyExpiresAt = Math.min(totalExpiresAt, headersAt + SEARCH_BODY_MAX_MS);
        deadline = setTimeout(expire, bodyExpiresAt - headersAt);
        const json: { data?: unknown } = await response.json();
        if (invalidated()) return;
        if (performance.now() >= bodyExpiresAt) { expire(); return; }
        if (!Array.isArray(json.data)) throw new Error("Invalid search response");
        if (json.data.some((row) => !isPlayerSearchResult(row))) throw new Error("Invalid player identity");
        const unique = new Set<number>();
        const rows = json.data.filter(isPlayerSearchResult).filter((row) => {
          if (unique.has(row.id)) return false;
          unique.add(row.id);
          return true;
        }).slice(0, limit);
        setError(false);
        setResults(rows);
        setSelectedIndex(-1);
        setShowDropdown(allowOpen.current);
        if (rows.length > 0) {
          saveSearchHistory(query.trim());
          setSearchHistory(getSearchHistory());
        }
      } catch {
        if (!invalidated()) {
          setError(true);
          setShowDropdown(allowOpen.current);
        }
      } finally {
        clearClocks();
        if (!invalidated()) {
          retryInProgress.current = false;
          setSlowHeaders(false);
          setLoading(false);
        }
      }
    }, 250);
    controller.signal.addEventListener("abort", () => {
      clearTimeout(debounce);
      clearClocks();
    }, { once: true });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reconciliation reads only the live DOM, stable refs and state setters
  }, [query, initialQuery, limit, retry, hasDraft]);

  const hasResults = resultMenu && !showErrorPanel && !loading && results.length > 0;
  const errorLabel = isZh ? "搜索暂时不可用" : "Search is temporarily unavailable";
  const waitingLabel = isZh ? "响应较慢，仍在等待…" : "This is taking longer than usual…";
  const status = loading ? (slowHeaders ? waitingLabel : isZh ? "正在搜索…" : "Searching…") : error ? errorLabel : `${results.length} ${isZh ? "位球员" : results.length === 1 ? "player" : "players"}`;

  return (
    <div ref={wrapperRef} className={`${styles.root} ${variant === "home" ? styles.home : ""}`} data-player-search={variant}>
      <form ref={formRef} action="/search" method="get" role="search" aria-label={isZh ? "球员搜索" : "Player search"}
        onKeyDownCapture={(event) => { if (event.target !== inputRef.current) trackEnter(event); }}
        onKeyUpCapture={(event) => { if (event.target !== inputRef.current) releaseEnter(event); }}
        onBlurCapture={(event) => {
          if (event.nativeEvent.isTrusted) { imeEnter.current = false; setDraftKeyBlocked(composing.current); }
        }}
        onSubmit={(event) => {
        event.preventDefault();
        // requestSubmit() can produce a trusted submit event without a user
        // gesture. A held draft requires the Enter or search button path.
        if (!event.nativeEvent?.isTrusted || composing.current || imeEnter.current ||
            adoptUnobservedInput() || heldDraft.current) return;
        submitFromUser();
      }}>
        <script dangerouslySetInnerHTML={{ __html: EARLY_SEARCH_IME }} />
        <div className={styles.field}>
          <button type="submit" aria-label={isZh ? "提交搜索" : "Submit search"}
            className="absolute left-0 top-1/2 z-[1] flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
            onClick={(event) => {
              const cancelled = event.defaultPrevented;
              event.preventDefault();
              if (cancelled || !event.nativeEvent.isTrusted) return;
              const explicit = event.detail > 0 || event.currentTarget.matches(":focus");
              if (explicit && (!composing.current || uncertainCompositionEnd.current)) {
                composing.current = false;
                uncertainCompositionEnd.current = false;
                imeEnter.current = false;
                setDraftKeyBlocked(false);
              }
              submitFromUser();
            }}>
            <Search size={20} aria-hidden="true" />
          </button>
          <input
            ref={inputRef} name="q" type="search" enterKeyHint="search" role="combobox" autoComplete="off" spellCheck={false}
            // Let native input survive hydration and React's event replay. Synchronize only intentional changes.
            defaultValue={initialQuery} maxLength={100} onChange={handleInputChange} onKeyDown={handleKeyDown}
            onCompositionStart={(event) => {
              if (event.nativeEvent.isTrusted) {
                composing.current = true;
                uncertainCompositionEnd.current = false;
                setDraftKeyBlocked(true);
              }
            }} onCompositionEnd={finishComposition}
            onKeyUp={releaseEnter}
            onBlur={() => setDraftFieldFocused(false)}
            onFocus={() => {
              // An early focus can be replayed while the static HTML is still attaching.
              if (!attachmentComplete.current) return;
              setFocused(true);
              setDraftFieldFocused(true);
              if (adoptUnobservedInput() || !fieldMatchesRenderedQuery()) return;
              allowOpen.current = true;
              if (validQuery) setShowDropdown(true);
            }}
            placeholder={isZh ? "球员姓名 / NBA ID" : "Player name or NBA ID"}
            aria-label={isZh ? "搜索球员姓名或 NBA ID" : "Search player name or NBA ID"}
            aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={Boolean(hasResults)}
            aria-controls={hasResults ? listId : undefined}
            aria-activedescendant={hasResults && selectedIndex >= 0 ? `${listId}-${results[selectedIndex]?.id}` : undefined}
            aria-describedby={`${id}-hint`} className={styles.input} autoFocus={autoFocus}
          />
          {inputValue && <button type="button" aria-label={isZh ? "清空搜索" : "Clear search"} onClick={() => applySearchChoice("")} onKeyDown={handleErrorControlKeyDown} className={styles.clear}><X size={17} aria-hidden="true" /></button>}
        </div>
      </form>
      {/* Preserve this draft's footprint when blur comes before a neighboring click. */}
      {keepDraftHintSpace && <p aria-hidden="true" className={styles.draftHint} style={showDraftHint ? undefined : { visibility: "hidden" }}>{draftHint}</p>}
      <span id={`${id}-hint`} className="sr-only">{isZh ? "支持中英文姓名、昵称和 NBA ID。使用上下方向键选择，回车打开，Esc 关闭。" : "Search names, known aliases or NBA IDs. Use arrow keys to choose, Enter to open, Escape to close."}</span>
      <span className="sr-only" aria-live="polite">{showDraftHint ? draftHint : ""}{resultMenu && !settledErrorPanel ? status : ""}{showRetry && (isZh ? "。使用 Tab 移至重试，或按回车重试。" : ". Use Tab to reach Try again, or press Enter to retry.")}</span>
      {/* Keep the error action in the field's native tab order, not at the end of the body. */}
      {showErrorPanel && <div ref={errorPanelRef} className={`${styles.hint} ${styles.error}${hiddenErrorSpace ? ` ${styles.errorFootprint}` : ""}`} aria-busy={loading} aria-hidden={hiddenErrorSpace || undefined}>
        <strong>{slowHeaders ? waitingLabel : errorLabel}</strong>
        {slowHeaders
          ? (isZh ? "可以改词或清空来取消。" : "Edit or clear to cancel.")
          : (isZh ? "请稍后重试，输入的内容会保留。" : "Please try again. Your search is still here.")}
        <div className={styles.errorActions}>
          <button
            ref={retryButtonRef} type="button" className={styles.retry} aria-disabled={!showRetry || undefined} tabIndex={showRetry ? undefined : -1}
            onPointerDown={(event) => {
              // A native disabled button can move touch focus to the outer main.
              // Cancel only this repeated press's default focus action.
              if (event.button === 0 && (retryInProgress.current || errorPressRef.current?.kind === "retry")) event.preventDefault();
            }}
            onClick={(event) => { if (!event?.defaultPrevented) retrySearch(); }} onKeyDown={handleErrorControlKeyDown}
          >{isZh ? "重试" : "Try again"}</button>
          {loading && <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />}
        </div>
      </div>}
      {helpMenu && typeof document !== "undefined" && createPortal(<div ref={popupRef} className={styles.popup} style={popupPosition ?? { visibility: "hidden" }}>
        <div className={styles.hint}><strong>{isZh ? "从名字或球员 ID 开始" : "Start with a name or player ID"}</strong>{isZh ? "例如 Curry、乔丹、2544" : "Try Curry, Michael Jordan, or 2544"}</div>
        {searchHistory.length > 0 && !query && <><div className={styles.caption}>{isZh ? "最近搜索" : "Recent searches"}</div>{searchHistory.map((item) => <button key={item} type="button" className={styles.history} onMouseDown={(event) => event.preventDefault()} onClick={() => applySearchChoice(item)}>{item}</button>)}</>}
      </div>, document.body)}
      {resultMenu && !showErrorPanel && typeof document !== "undefined" && createPortal(<div ref={popupRef} className={styles.popup} style={popupPosition ?? { visibility: "hidden" }} data-player-search-popup="true">
        {loading ? <div className={`${styles.hint} flex items-center gap-2`}><LoaderCircle size={16} className="animate-spin" aria-hidden="true" />{status}</div>
          : results.length === 0 ? <div className={styles.hint}><strong>{t.searchPage.noResults}</strong>{isZh ? "试试完整姓名、英文拼写或 NBA ID。" : "Try the full name, another spelling, or an NBA ID."}</div>
          : <>
            <div className={styles.caption}><span>{status}</span><span>{isZh ? "打开球员档案" : "Open player profile"}</span></div>
            <div id={listId} ref={listRef} role="listbox" aria-label={isZh ? "匹配的球员" : "Matching players"}>
              {results.map((player, index) => {
                const context = [player.teamLabel, player.position].filter(Boolean).join(" · ");
                const years = player.sourceYears ? `${player.sourceYears.from}${player.sourceYears.from === player.sourceYears.to ? "" : `–${player.sourceYears.to}`} · ${isZh ? "NBA 赛季起始年" : "NBA season starts"}` : null;
                const source = player.indexProvenance ? playerIndexLabel(player.indexProvenance, locale) : player.shotCoverage ? `${player.shotCoverage.firstSeason}–${player.shotCoverage.lastSeason} · ${isZh ? "投篮档案" : "shot archive"}` : (isZh ? "NBA 球员名录" : "NBA player index");
                return <Link key={player.id} id={`${listId}-${player.id}`} href={`/player/${player.id}`} prefetch={false} role="option" aria-selected={index === selectedIndex} tabIndex={-1}
                  onClick={(event) => { if (!blockStaleSuggestion(event, true)) dismiss(); }}
                  onAuxClick={(event) => { if (event.button === 1) blockStaleSuggestion(event, true); }}
                  onContextMenu={(event) => { blockStaleSuggestion(event); }}
                  onDragStart={(event) => { blockStaleSuggestion(event); }}
                  onPointerMove={(event) => {
                    // Hover may select a current result, but must not evict an old hit target.
                    if (event.pointerType === "mouse" && fieldMatchesRenderedQuery()) setSelectedIndex(index);
                  }}
                  onPointerDown={(event) => { if (event.pointerType === "mouse") event.preventDefault(); }}
                  className={styles.option} data-active={index === selectedIndex || undefined}>
                  <span className={styles.avatar} aria-hidden="true"><UserRound size={17} /></span>
                  <span className="min-w-0 flex-1"><ResultName name={player.name} query={query} /><span className={styles.context}>{context ? `${context} · ` : ""}{!player.indexProvenance && years ? years : source}</span></span>
                  <span className={styles.id}>ID {player.id}</span><ArrowUpRight size={15} aria-hidden="true" className="shrink-0 text-text-secondary" />
                </Link>;
              })}
            </div>
          </>}
      </div>, document.body)}
    </div>
  );
}
