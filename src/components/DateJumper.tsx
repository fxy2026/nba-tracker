"use client";

import { useEffect, useRef, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useLocale } from "@/components/LocaleProvider";
import { homeDateUrl } from "@/lib/date-navigation";
import { observeLocalDay } from "@/lib/local-day-clock";

export default function DateJumper() {
  const router = useRouter();
  const { locale } = useLocale();
  const isZh = locale === "zh";
  const id = "date-jump";
  const input = useRef<HTMLInputElement>(null);
  const edited = useRef(false);
  const lastAutomatic = useRef("");

  useEffect(() => {
    const field = input.current;
    if (!field) return;
    // The native control can receive edits before React attaches.
    if (field.value !== lastAutomatic.current || field.validity.badInput) edited.current = true;
    return observeLocalDay(undefined, ({ date }) => {
      if (edited.current || field.validity.badInput) return;
      field.value = date;
      lastAutomatic.current = date;
    });
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("date") as HTMLInputElement | null;
    if (!field?.value || !field.validity.valid) return;
    const href = homeDateUrl(field.value);
    if (href !== "/") router.push(href);
  }

  const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
  return (
    <form action="/" method="get" onSubmit={submit} className="mb-5 flex min-w-0 flex-wrap items-end gap-2">
      <div className="min-w-0 max-w-full">
        <label htmlFor={id} className="mb-1 block text-[10px] font-mono uppercase tracking-[0.2em] text-text-secondary">
          {isZh ? "跳转到日期" : "Jump to date"}
        </label>
        <input
          type="date"
          name="date"
          id={id}
          ref={input}
          required
          min="0001-01-01"
          max="9999-12-31"
          onInput={() => { edited.current = true; }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            } else if (/^(?:Arrow(?:Up|Down)|Backspace|Delete|[0-9])$/.test(event.key)) {
              // Some segmented date inputs can change a partial draft before firing input.
              edited.current = true;
            }
          }}
          className={`glass-tile block min-h-[44px] max-w-full cursor-pointer px-3 py-1.5 text-sm font-mono tabular-nums text-text-primary ${focus}`}
        />
      </div>
      <button type="submit" className={`min-h-[44px] min-w-[44px] rounded-lg border border-accent/40 bg-accent/10 px-3 text-sm font-semibold text-accent hover:bg-accent/20 ${focus}`}>
        {isZh ? "前往" : "Go"}
      </button>
    </form>
  );
}
