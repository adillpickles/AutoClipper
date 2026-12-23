// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PREFLIGHT_CHANGED_EVENT } from "@/components/shell/use-preflight-setup";
import type { Profile } from "@/lib/api/types";

import { PresetRow } from "./preset-row";

const api = vi.hoisted(() => ({ getHealth: vi.fn() }));

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getApiClient: () => api,
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const PROFILES: Profile[] = [
  {
    profile_id: "clips",
    name: "Clips",
    builtin: true,
    outputs: { clips: true, highlights: false },
    layout: "stacked",
    caption_style: "bold",
    captions: true,
    clip_length: "auto",
    caption_options: null,
  },
  {
    profile_id: "shorts",
    name: "Shorts",
    builtin: false,
    outputs: { clips: true, highlights: false },
    layout: "center_crop",
    caption_style: null,
    captions: false,
    clip_length: "auto",
    caption_options: null,
  },
];

describe("PresetRow", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("says what the chosen preset makes and offers a new one instead of a second Settings link", async () => {
    api.getHealth.mockResolvedValue({
      status: "ok",
      schema_version: "1.2",
      job_runner: "pipeline",
      captions_available: true,
      caption_styles: ["classic", "bold"],
      caption_options: true,
      layouts: ["center_crop", "stacked"],
    });
    const onChange = vi.fn();
    const { rerender } = render(
      <PresetRow profiles={PROFILES} value="clips" onChange={onChange} />,
    );

    expect(
      screen.getByRole("link", { name: "New preset" }).getAttribute("href"),
    ).toBe("/settings?new=1");
    expect(screen.queryByRole("link", { name: "Edit presets" })).toBeNull();
    expect(
      (await screen.findByText("Split facecam · Bold captions · Auto")).dataset
        .testid,
    ).toBe("preset-summary");

    fireEvent.click(screen.getByRole("radio", { name: "Shorts" }));
    expect(onChange).toHaveBeenCalledWith("shorts");
    rerender(
      <PresetRow profiles={PROFILES} value="shorts" onChange={onChange} />,
    );
    expect(screen.getByTestId("preset-summary").textContent).toBe(
      "Clips · Fill · No captions · Auto",
    );
  });

  it("turns captions on once a first launch has downloaded FFmpeg", async () => {
    const health = {
      status: "ok",
      job_runner: "pipeline",
      captions_available: false,
      caption_styles: ["classic", "bold"],
      layouts: ["center_crop", "stacked"],
    };
    api.getHealth.mockResolvedValue(health);
    render(<PresetRow profiles={PROFILES} value="clips" onChange={vi.fn()} />);
    await screen.findByText("Split facecam · No captions · Auto");

    const changed = () =>
      act(async () => {
        window.dispatchEvent(new Event(PREFLIGHT_CHANGED_EVENT));
      });
    api.getHealth.mockResolvedValue({ ...health, captions_available: true });
    await changed();
    await screen.findByText("Split facecam · Bold captions · Auto");

    // A server that doesn't answer this time leaves the line as it was.
    api.getHealth.mockRejectedValue(new Error("down"));
    await changed();
    expect(screen.getByTestId("preset-summary").textContent).toBe(
      "Split facecam · Bold captions · Auto",
    );
  });
});
