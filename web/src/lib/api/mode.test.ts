// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import {
  apiMode,
  isMockMode,
  isSampleMode,
  resolveApiOrigin,
} from "@/lib/api/mode";

const savedMode = process.env.NEXT_PUBLIC_API_MODE;
const savedOrigin = process.env.NEXT_PUBLIC_API_ORIGIN;

afterEach(() => {
  delete window.__AUTOCLIPPER_RUNTIME_CONFIG__;
  if (savedMode === undefined) delete process.env.NEXT_PUBLIC_API_MODE;
  else process.env.NEXT_PUBLIC_API_MODE = savedMode;
  if (savedOrigin === undefined) delete process.env.NEXT_PUBLIC_API_ORIGIN;
  else process.env.NEXT_PUBLIC_API_ORIGIN = savedOrigin;
});

describe("apiMode & resolveApiOrigin precedence", () => {
  it("falls back to build env when no argument or runtime config is set", () => {
    delete process.env.NEXT_PUBLIC_API_MODE;
    delete process.env.NEXT_PUBLIC_API_ORIGIN;
    expect(apiMode()).toBe("mock");
    expect(resolveApiOrigin()).toBeNull();
    expect(isMockMode()).toBe(true);
    expect(isSampleMode()).toBe(false);

    process.env.NEXT_PUBLIC_API_ORIGIN = "http://127.0.0.1:8000";
    expect(apiMode()).toBe("http");
    expect(resolveApiOrigin()).toBe("http://127.0.0.1:8000");
    expect(isMockMode()).toBe(false);

    process.env.NEXT_PUBLIC_API_MODE = "sample";
    expect(apiMode()).toBe("sample");
    expect(resolveApiOrigin()).toBeNull();
    expect(isSampleMode()).toBe(true);
    expect(isMockMode()).toBe(true);
  });

  it("lets runtime window.__AUTOCLIPPER_RUNTIME_CONFIG__ override build env", () => {
    process.env.NEXT_PUBLIC_API_MODE = "sample";
    process.env.NEXT_PUBLIC_API_ORIGIN = "http://127.0.0.1:8000";

    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiMode: "http",
      apiOrigin: "http://127.0.0.1:3811",
    };
    expect(apiMode()).toBe("http");
    expect(resolveApiOrigin()).toBe("http://127.0.0.1:3811");
    expect(isSampleMode()).toBe(false);
    expect(isMockMode()).toBe(false);

    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiMode: "mock",
      apiOrigin: "http://127.0.0.1:3811",
    };
    expect(apiMode()).toBe("mock");
    expect(resolveApiOrigin()).toBeNull();
    expect(isMockMode()).toBe(true);
  });

  it("uses runtime apiOrigin when runtime apiMode is unset and build env has no mode", () => {
    delete process.env.NEXT_PUBLIC_API_MODE;
    delete process.env.NEXT_PUBLIC_API_ORIGIN;
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiOrigin: "http://127.0.0.1:3811",
    };
    expect(apiMode()).toBe("http");
    expect(resolveApiOrigin()).toBe("http://127.0.0.1:3811");
  });

  it("lets explicit config override both runtime config and build env", () => {
    process.env.NEXT_PUBLIC_API_MODE = "mock";
    process.env.NEXT_PUBLIC_API_ORIGIN = "http://127.0.0.1:8000";
    window.__AUTOCLIPPER_RUNTIME_CONFIG__ = {
      apiMode: "http",
      apiOrigin: "http://127.0.0.1:3811",
    };

    expect(apiMode({ mode: "sample" })).toBe("sample");
    expect(resolveApiOrigin({ mode: "sample" })).toBeNull();
    expect(isSampleMode({ mode: "sample" })).toBe(true);

    expect(apiMode({ mode: "http", origin: "http://127.0.0.1:9999" })).toBe(
      "http",
    );
    expect(
      resolveApiOrigin({ mode: "http", origin: "http://127.0.0.1:9999" }),
    ).toBe("http://127.0.0.1:9999");

    expect(apiMode({ mode: "mock", origin: "http://127.0.0.1:9999" })).toBe(
      "mock",
    );
    expect(
      resolveApiOrigin({ mode: "mock", origin: "http://127.0.0.1:9999" }),
    ).toBeNull();
  });
});
