import type { KeyboardEvent } from "react";
import { describe, expect, it, vi } from "vitest";

import { handleRovingKey } from "@/components/ui/roving";

function radio() {
  return { focus: vi.fn() };
}

function pressKey(
  key: string,
  radios: ReturnType<typeof radio>[] = [],
): {
  event: KeyboardEvent<HTMLElement>;
  preventDefault: ReturnType<typeof vi.fn>;
  querySelectorAll: ReturnType<typeof vi.fn>;
} {
  const preventDefault = vi.fn();
  const querySelectorAll = vi.fn(() => radios);
  const event = {
    key,
    preventDefault,
    currentTarget: { querySelectorAll },
  } as unknown as KeyboardEvent<HTMLElement>;
  return { event, preventDefault, querySelectorAll };
}

describe("handleRovingKey", () => {
  it.each(["ArrowRight", "ArrowDown"])(
    "selects the next option and wraps on %s",
    (key) => {
      const values = ["one", "two", "three"];
      const onSelect = vi.fn();

      const next = pressKey(key, [radio(), radio(), radio()]);
      expect(handleRovingKey(next.event, values, "one", onSelect)).toBe(true);
      expect(next.preventDefault).toHaveBeenCalledOnce();
      expect(next.querySelectorAll).toHaveBeenCalledWith('[role="radio"]');
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith("two");

      // From the last option it wraps to the first.
      const wrap = pressKey(key, [radio(), radio(), radio()]);
      expect(handleRovingKey(wrap.event, values, "three", onSelect)).toBe(true);
      expect(onSelect).toHaveBeenLastCalledWith("one");
    },
  );

  it.each(["ArrowLeft", "ArrowUp"])(
    "selects the previous option and wraps on %s",
    (key) => {
      const values = ["one", "two", "three"];
      const onSelect = vi.fn();

      const previous = pressKey(key, [radio(), radio(), radio()]);
      expect(handleRovingKey(previous.event, values, "two", onSelect)).toBe(
        true,
      );
      expect(previous.preventDefault).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledWith("one");

      // From the first option it wraps to the last.
      const wrap = pressKey(key, [radio(), radio(), radio()]);
      expect(handleRovingKey(wrap.event, values, "one", onSelect)).toBe(true);
      expect(onSelect).toHaveBeenLastCalledWith("three");
    },
  );

  it("focuses the option it selected, in the order of all values", () => {
    const values = ["one", "two", "three"];
    const radios = [radio(), radio(), radio()];
    const { event } = pressKey("ArrowRight", radios);
    expect(handleRovingKey(event, values, "one", vi.fn())).toBe(true);
    expect(radios[0].focus).not.toHaveBeenCalled();
    expect(radios[1].focus).toHaveBeenCalledOnce();
    expect(radios[2].focus).not.toHaveBeenCalled();
  });

  it("jumps to the ends on Home and End", () => {
    const values = ["one", "two", "three"];
    const onSelect = vi.fn();

    const home = pressKey("Home", [radio(), radio(), radio()]);
    expect(handleRovingKey(home.event, values, "three", onSelect)).toBe(true);
    expect(home.preventDefault).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenLastCalledWith("one");

    const end = pressKey("End", [radio(), radio(), radio()]);
    expect(handleRovingKey(end.event, values, "one", onSelect)).toBe(true);
    expect(end.preventDefault).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenLastCalledWith("three");
  });

  it("skips disabled options and focuses the selected radio's own index", () => {
    // "two" and "four" are disabled; the DOM still has a radio for each value
    // in `values` order, so the selected "three" is radios[2], not radios[1].
    const values = ["one", "two", "three", "four"];
    const isDisabled = (value: string) => value === "two" || value === "four";
    const onSelect = vi.fn();

    const nextRadios = [radio(), radio(), radio(), radio()];
    const next = pressKey("ArrowRight", nextRadios);
    expect(
      handleRovingKey(next.event, values, "one", onSelect, isDisabled),
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith("three");
    expect(nextRadios[2].focus).toHaveBeenCalledOnce();
    expect(nextRadios[1].focus).not.toHaveBeenCalled();

    // From the last enabled option it wraps to the first enabled one.
    const wrapRadios = [radio(), radio(), radio(), radio()];
    const wrap = pressKey("ArrowRight", wrapRadios);
    expect(
      handleRovingKey(wrap.event, values, "three", onSelect, isDisabled),
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith("one");
    expect(wrapRadios[0].focus).toHaveBeenCalledOnce();

    const backRadios = [radio(), radio(), radio(), radio()];
    const back = pressKey("ArrowLeft", backRadios);
    expect(
      handleRovingKey(back.event, values, "one", onSelect, isDisabled),
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith("three");
    expect(backRadios[2].focus).toHaveBeenCalledOnce();
  });

  it("selects the only enabled option again when moving in either direction", () => {
    const values = ["one", "two"];
    const isDisabled = (value: string) => value === "two";
    const onSelect = vi.fn();

    for (const key of ["ArrowRight", "ArrowLeft"]) {
      const radios = [radio(), radio()];
      const { event } = pressKey(key, radios);
      expect(handleRovingKey(event, values, "one", onSelect, isDisabled)).toBe(
        true,
      );
      expect(onSelect).toHaveBeenLastCalledWith("one");
      expect(radios[0].focus).toHaveBeenCalledOnce();
    }
  });

  it("moves to the first enabled option when the current value is disabled", () => {
    const values = ["one", "two", "three"];
    const { event, preventDefault } = pressKey("ArrowRight");
    const onSelect = vi.fn();
    expect(
      handleRovingKey(event, values, "one", onSelect, (v) => v === "one"),
    ).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith("two");
  });

  it("does nothing when every option is disabled", () => {
    const values = ["one", "two"];
    const onSelect = vi.fn();
    const { event, preventDefault, querySelectorAll } = pressKey("ArrowRight");
    expect(handleRovingKey(event, values, "one", onSelect, () => true)).toBe(
      false,
    );
    expect(preventDefault).not.toHaveBeenCalled();
    expect(querySelectorAll).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it.each(["Enter", " ", "Tab", "Escape", "a", "Home "])(
    "returns false for an unhandled key (%j)",
    (key) => {
      const values = ["one", "two"];
      const onSelect = vi.fn();
      const { event, preventDefault, querySelectorAll } = pressKey(key);
      expect(handleRovingKey(event, values, "one", onSelect)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(querySelectorAll).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
    },
  );

  it("still selects when the group has no radio elements to focus", () => {
    const onSelect = vi.fn();
    // An empty list or a shorter one must not throw; focus is optional.
    for (const radios of [[], [radio()]]) {
      const { event, preventDefault } = pressKey("End", radios);
      expect(handleRovingKey(event, ["one", "two"], "one", onSelect)).toBe(
        true,
      );
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(onSelect).toHaveBeenLastCalledWith("two");
    }
  });

  it("works with values of any type, including unicode labels", () => {
    const onSelect = vi.fn();
    const numbers = pressKey("ArrowUp", [radio(), radio(), radio()]);
    expect(handleRovingKey(numbers.event, [10, 20, 30], 20, onSelect)).toBe(
      true,
    );
    expect(onSelect).toHaveBeenLastCalledWith(10);

    const unicode = pressKey("ArrowLeft", [radio(), radio(), radio()]);
    expect(
      handleRovingKey(unicode.event, ["😀", "é", "中"], "😀", onSelect),
    ).toBe(true);
    expect(onSelect).toHaveBeenLastCalledWith("中");
  });
});
