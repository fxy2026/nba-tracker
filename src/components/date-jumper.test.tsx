import { expect, it, vi } from "vitest";
import type { ReactElement } from "react";
const mocks = vi.hoisted(() => ({ push: vi.fn(), effect: [] as (() => void | (() => void))[], refs: [] as { current: unknown }[] }));
vi.mock("react", async load => ({
  ...await load<typeof import("react")>(),
  useRef: (initial: unknown) => { const ref = { current: initial }; mocks.refs.push(ref); return ref; },
  useEffect: (effect: () => void | (() => void)) => mocks.effect.push(effect),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("./LocaleProvider", () => ({ useLocale: () => ({ locale: "en" }) }));
import DateJumper from "./DateJumper";
type Control = ReactElement<Record<string, unknown>>;
function all(node: unknown): Control[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const el = node as Control;
  return [el, ...all(el.props.children)];
}
it("does not navigate merely on potentially incomplete edits, and submits a valid same-value day repeatedly", () => {
  mocks.push.mockClear();
  const controls = all(DateJumper());
  const input = controls.find(x => x.type === "input")!;
  const form = controls.find(x => x.type === "form")!;
  expect(form).toBeDefined();
  expect(form.props.action).toBe("/");
  expect(form.props.method).toBe("get");
  const typeDate = input.props.onInput as (() => void) | undefined;
  typeDate?.();
  expect(mocks.push).not.toHaveBeenCalled();
  const submit = form.props.onSubmit as (event: unknown) => void;
  for (const value of ["", "2026-02-30", "2026-12-15", "2026-12-15"]) {
    const element = { value, validity: { valid: true } };
    submit({ currentTarget: { elements: { namedItem: () => element } }, preventDefault() {} });
  }
  expect(mocks.push.mock.calls).toEqual([["/?date=2026-12-15"], ["/?date=2026-12-15"]]);
});

it("syncs the untouched field at browser-local midnight and on resume without replacing a draft", () => {
  mocks.effect.length = 0;
  mocks.refs.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 59, 900));
  const browser = new EventTarget(), page = new EventTarget();
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", page);
  let cleanup: void | (() => void) = undefined;
  try {
    const input = all(DateJumper()).find(x => x.type === "input")!;
    const field = { value: "", validity: { badInput: false } };
    mocks.refs[0].current = field;
    cleanup = mocks.effect[0]();
    expect(field.value).toBe("2026-12-15");
    vi.advanceTimersByTime(100);
    expect(field.value).toBe("2026-12-16");
    vi.setSystemTime(new Date(2026, 11, 17, 12));
    browser.dispatchEvent(new Event("pageshow"));
    expect(field.value).toBe("2026-12-17");
    field.value = "";
    (input.props.onInput as () => void)();
    vi.setSystemTime(new Date(2026, 11, 18, 12));
    page.dispatchEvent(new Event("visibilitychange"));
    expect(field.value).toBe("");
  } finally {
    cleanup?.();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});


it.each([{ value: "2026-12-06", badInput: false }, { value: "", badInput: true }])(
  "does not replace a date already entered or partially edited before effects run ($value $badInput)", draft => {
    mocks.effect.length = 0;
    mocks.refs.length = 0;
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 15, 23, 59, 59, 900));
    const browser = new EventTarget(), page = new EventTarget();
    vi.stubGlobal("window", browser);
    vi.stubGlobal("document", page);
    let cleanup: void | (() => void) = undefined;
    try {
      DateJumper();
      const field = { value: draft.value, validity: { badInput: draft.badInput } };
      mocks.refs[0].current = field;
      cleanup = mocks.effect[0]();
      expect(field.value).toBe(draft.value);
      vi.advanceTimersByTime(100);
      browser.dispatchEvent(new Event("pageshow"));
      expect(field.value).toBe(draft.value);
    } finally {
      cleanup?.();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  }
);
