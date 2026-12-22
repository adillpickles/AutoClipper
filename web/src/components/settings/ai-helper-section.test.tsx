// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AiHelperSection } from "@/components/settings/ai-helper-section";
import { ApiRequestError } from "@/lib/api/client";
import type { AiHelperSettings } from "@/lib/api/types";

const state = vi.hoisted(() => ({
  updateAiHelper: vi.fn(),
  checkAiKey: vi.fn(),
}));

vi.mock("@/lib/api/client", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/api/client")>(
      "@/lib/api/client",
    );
  return {
    ...actual,
    getApiClient: () => ({
      updateAiHelper: state.updateAiHelper,
      checkAiKey: state.checkAiKey,
    }),
  };
});

const KEY = "sk-test-0123456789abcdef";

function settings(overrides: Partial<AiHelperSettings> = {}): AiHelperSettings {
  return {
    enabled: false,
    provider: "deepseek",
    key_saved: false,
    providers: [
      {
        provider: "deepseek",
        label: "DeepSeek",
        model_label: "DeepSeek V4.1 Flash",
      },
    ],
    ...overrides,
  };
}

function keyInput(): HTMLInputElement {
  return screen.getByLabelText("DeepSeek API key");
}

function toggle(): HTMLElement {
  return screen.getByRole("switch", { name: "AI helper" });
}

afterEach(() => {
  cleanup();
  state.updateAiHelper.mockReset();
  state.checkAiKey.mockReset();
});

describe("AiHelperSection", () => {
  it("turns off without the typed key, so a malformed one can't block it", async () => {
    state.updateAiHelper.mockResolvedValue(
      settings({ enabled: false, key_saved: true }),
    );
    render(
      <AiHelperSection
        initial={settings({ enabled: true, key_saved: true })}
        mock={false}
      />,
    );

    fireEvent.change(keyInput(), { target: { value: "not a key" } });
    fireEvent.click(toggle());

    expect(
      await screen.findByText("Saved. The AI helper is off."),
    ).toBeTruthy();
    expect(state.updateAiHelper.mock.calls).toEqual([
      [{ enabled: false, provider: "deepseek" }],
    ]);
    // Not sent, so not lost: it can still be fixed and saved.
    expect(keyInput().value).toBe("not a key");
    expect(toggle().getAttribute("aria-checked")).toBe("false");
  });

  it("turns on with the typed key and clears it from the page", async () => {
    state.updateAiHelper.mockResolvedValue(
      settings({ enabled: true, key_saved: true }),
    );
    const { container } = render(
      <AiHelperSection initial={settings()} mock={false} />,
    );

    fireEvent.change(keyInput(), { target: { value: KEY } });
    fireEvent.click(toggle());

    expect(
      await screen.findByText("Saved. New analyses use the AI helper."),
    ).toBeTruthy();
    expect(state.updateAiHelper).toHaveBeenCalledWith({
      enabled: true,
      provider: "deepseek",
      api_key: KEY,
    });
    expect(keyInput().value).toBe("");
    expect(container.innerHTML).not.toContain(KEY);
  });

  it("shows a refused save plainly, keeps the switch as it was and never echoes the key", async () => {
    state.updateAiHelper.mockRejectedValue(
      new ApiRequestError(422, {
        code: "invalid_api_key",
        message:
          "That doesn't look like an API key. Paste the whole key, with no spaces.",
        details: null,
      }),
    );
    const { container } = render(
      <AiHelperSection initial={settings()} mock={false} />,
    );

    fireEvent.change(keyInput(), { target: { value: "sk bad key 123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and turn on" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "doesn't look like an API key",
    );
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(keyInput().getAttribute("aria-invalid")).toBe("true");
    expect(container.textContent).not.toContain("sk bad key 123");
  });

  it("can't test a key in browser mock mode", () => {
    render(
      <AiHelperSection initial={settings({ key_saved: true })} mock={true} />,
    );

    expect(
      (screen.getByRole("button", { name: "Test key" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      screen.getByText("Connect to the local backend to test a key."),
    ).toBeTruthy();
    expect(state.checkAiKey).not.toHaveBeenCalled();
  });

  it("tests the saved key when the field is empty", async () => {
    state.checkAiKey.mockResolvedValue({
      ok: true,
      message: "DeepSeek accepted the key.",
    });
    render(
      <AiHelperSection initial={settings({ key_saved: true })} mock={false} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Test key" }));

    expect(await screen.findByText("DeepSeek accepted the key.")).toBeTruthy();
    expect(state.checkAiKey).toHaveBeenCalledWith({ provider: "deepseek" });
  });
});
