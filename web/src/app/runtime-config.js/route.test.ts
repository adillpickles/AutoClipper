import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  connection: vi.fn(async () => {}),
}));

import { GET } from "./route";

describe("GET /runtime-config.js", () => {
  const originalOrigin = process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN;
  const originalMode = process.env.AUTOCLIPPER_RUNTIME_API_MODE;

  afterEach(() => {
    if (originalOrigin === undefined) {
      delete process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN;
    } else {
      process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN = originalOrigin;
    }
    if (originalMode === undefined) {
      delete process.env.AUTOCLIPPER_RUNTIME_API_MODE;
    } else {
      process.env.AUTOCLIPPER_RUNTIME_API_MODE = originalMode;
    }
  });

  it("returns a no-op script with no-store caching when unset", async () => {
    delete process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN;
    delete process.env.AUTOCLIPPER_RUNTIME_API_MODE;

    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain(
      "application/javascript",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.text()).toBe("/* default */\n");
  });

  it("serializes a valid runtime API origin and mode", async () => {
    process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN =
      "http://127.0.0.1:3811/ignored-path";
    process.env.AUTOCLIPPER_RUNTIME_API_MODE = "http";

    const response = await GET();
    const text = await response.text();
    expect(text).toBe(
      'window.__AUTOCLIPPER_RUNTIME_CONFIG__={"apiOrigin":"http://127.0.0.1:3811","apiMode":"http"};\n',
    );
  });

  it("ignores invalid origins and unknown modes", async () => {
    process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN = "javascript:alert(1)";
    process.env.AUTOCLIPPER_RUNTIME_API_MODE = "invalid";

    const response = await GET();
    expect(await response.text()).toBe("/* default */\n");
  });
});
