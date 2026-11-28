// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Component, type ComponentType, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isChunkLoadError, LazyView } from "@/components/lazy-view";

function chunkLoadError() {
  return Object.assign(new Error("Failed to load chunk view.js"), {
    name: "ChunkLoadError",
  });
}

/** Catches what LazyView re-throws, as the app's next boundary up would. */
class Outer extends Component<{ children: ReactNode }, { error: unknown }> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  render() {
    return this.state.error === null ? (
      this.props.children
    ) : (
      <p>Outer boundary: {String((this.state.error as Error).message)}</p>
    );
  }
}

function view(load: () => Promise<ComponentType<{ label: string }>>) {
  return (
    <Outer>
      <LazyView
        load={load}
        fallback={<p>Loading the view…</p>}
        failure={(retry) => (
          <button type="button" onClick={retry}>
            Try again
          </button>
        )}
      >
        {(Loaded) => <Loaded label="The view" />}
      </LazyView>
    </Outer>
  );
}

function Label({ label }: { label: string }) {
  return <p>{label}</p>;
}

describe("LazyView", () => {
  beforeEach(() => {
    // React and the boundaries log what they catch; keep the test output quiet.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the fallback once, then mounts again at once after the chunk has loaded", async () => {
    const chunk = Promise.withResolvers<ComponentType<{ label: string }>>();
    const load = vi.fn(() => chunk.promise);

    const first = render(view(load));
    expect(screen.getByText("Loading the view…")).toBeTruthy();
    await act(async () => chunk.resolve(Label));
    expect(screen.getByText("The view")).toBeTruthy();
    first.unmount();

    // A second mount (say Clip cards → Timeline) renders straight away: no fallback frame.
    render(view(load));
    expect(screen.getByText("The view")).toBeTruthy();
    expect(screen.queryByText("Loading the view…")).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("offers a retry for a failed chunk, and the retry loads it afresh", async () => {
    const load = vi
      .fn<() => Promise<ComponentType<{ label: string }>>>()
      .mockRejectedValueOnce(chunkLoadError())
      .mockResolvedValue(Label);

    render(view(load));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("The view")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("re-throws an error that isn't a chunk download to the next boundary", async () => {
    function Broken(): ReactNode {
      throw new Error("a real bug");
    }
    render(view(() => Promise.resolve(Broken)));
    expect(await screen.findByText("Outer boundary: a real bug")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("re-throws a failed load that isn't a chunk error", async () => {
    render(view(() => Promise.reject(new Error("module threw at import"))));
    expect(
      await screen.findByText("Outer boundary: module threw at import"),
    ).toBeTruthy();
  });
});

describe("isChunkLoadError", () => {
  it("knows bundler and native dynamic-import failures", () => {
    expect(isChunkLoadError(chunkLoadError())).toBe(true);
    expect(
      isChunkLoadError(
        new TypeError(
          "Failed to fetch dynamically imported module: /_next/x.js",
        ),
      ),
    ).toBe(true);
    expect(
      isChunkLoadError(new TypeError("Importing a module script failed.")),
    ).toBe(true);
  });

  it("leaves other errors alone", () => {
    expect(isChunkLoadError(new Error("a real bug"))).toBe(false);
    expect(
      isChunkLoadError(new TypeError("Cannot read properties of undefined")),
    ).toBe(false);
    expect(isChunkLoadError("ChunkLoadError")).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });
});
