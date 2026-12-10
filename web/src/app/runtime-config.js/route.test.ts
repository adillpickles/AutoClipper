import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  connection: vi.fn(async () => {}),
}));

import { GET } from "./route";

describe("GET /runtime-config.js", () => {
  const originalOrigin = process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN;
  const originalMode = process.env.AUTOCLIPPER_RUNTIME_API_MODE;
  const originalInstanceId = process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID;

  afterEach(() => {
    vi.unstubAllEnvs();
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
    if (originalInstanceId === undefined) {
      delete process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID;
    } else {
      process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID = originalInstanceId;
    }
  });

  it("returns a no-op script with no-store caching when unset", async () => {
    delete process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN;
    delete process.env.AUTOCLIPPER_RUNTIME_API_MODE;
    delete process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID;

    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain(
      "application/javascript",
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-AutoClipper-Instance")).toBeNull();
    expect(await response.text()).toBe("/* default */\n");
  });

  it("serializes a valid runtime API origin, mode, and instance header", async () => {
    process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN =
      "http://127.0.0.1:47301/ignored-path";
    process.env.AUTOCLIPPER_RUNTIME_API_MODE = "http";
    process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID = "launch-abc123";

    const response = await GET();
    const text = await response.text();
    expect(response.headers.get("X-AutoClipper-Instance")).toBe(
      "launch-abc123",
    );
    expect(text).toBe(
      'window.__AUTOCLIPPER_RUNTIME_CONFIG__={"apiOrigin":"http://127.0.0.1:47301","apiMode":"http"};\n',
    );
  });

  it("ignores invalid origins, unknown modes, and unsafe instance markers", async () => {
    process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN = "javascript:alert(1)";
    process.env.AUTOCLIPPER_RUNTIME_API_MODE = "invalid";
    process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID = "bad value\r\nX-Injected: 1";

    const response = await GET();
    expect(response.headers.get("X-AutoClipper-Instance")).toBeNull();
    expect(await response.text()).toBe("/* default */\n");
  });

  it("exposes the desktop opt-in without serializing any credential", async () => {
    vi.stubEnv("AUTOCLIPPER_RUNTIME_API_ORIGIN", "http://127.0.0.1:47301");
    vi.stubEnv("AUTOCLIPPER_RUNTIME_API_MODE", "http");
    vi.stubEnv("AUTOCLIPPER_RUNTIME_DESKTOP_SESSION", "1");
    vi.stubEnv("AUTOCLIPPER_DESKTOP_SESSION_TOKEN", "secret-test-token");

    const text = await (await GET()).text();
    expect(text).toContain('"desktopSession":true');
    expect(text).not.toContain("secret-test-token");
  });
});
