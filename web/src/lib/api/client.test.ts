import { describe, expect, it, vi } from "vitest";

import {
  ApiRequestError,
  createApiClient,
  DESKTOP_CONFIG_MISSING_MESSAGE,
  POLL_INTERVAL_MS,
  resetApiClient,
} from "./client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("API client factory edge cases", () => {
  it("rejects every method with the desktop config error when the origin is missing", async () => {
    for (const config of [{ mode: "http" }, { desktop: true }]) {
      const client = createApiClient(config);
      expect(client.resolveUrl("/api/v1/media/x")).toBe("/api/v1/media/x");
      expect((client as unknown as { then?: unknown }).then).toBeUndefined();
      const calls = [
        () => client.getHealth(),
        () => client.getPreflight(),
        () => client.getJobCounts(),
        () => client.listJobs(),
        () => client.deleteJob("job_1"),
        () => client.createJob({ vod: "9000000001" }),
        () => client.uploadVideo({ name: "vod.mp4" } as File),
      ];
      for (const call of calls) {
        await expect(call()).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof ApiRequestError &&
            error.status === 0 &&
            error.error.code === "desktop_config_missing" &&
            error.error.message === DESKTOP_CONFIG_MISSING_MESSAGE &&
            error.error.details === null,
        );
      }
    }
  });

  it("still allows explicit mock or sample modes in a desktop build", async () => {
    const mock = createApiClient({ desktop: true, mode: "mock" });
    expect(mock.resolveUrl("/mock-media/clip.mp4")).toBe(
      "/mock-media/clip.mp4",
    );
    expect((await mock.getHealth()).job_runner).toBe("mock");

    const sample = createApiClient({ desktop: true, mode: "sample" });
    expect(sample.resolveUrl("/sample/a.mp4")).toBe("/sample/a.mp4");
    const health = await sample.getHealth();
    expect(health.job_runner).toBe("pipeline");
    expect(health.schema_version).toBe("1.2");
  });

  it("normalizes the configured origin before building the HTTP client", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        status: "ok",
        schema_version: "1.2",
        job_runner: "pipeline",
        captions_available: true,
      }),
    );
    const client = createApiClient(
      { origin: "  http://127.0.0.1:8000/  ", mode: "http" },
      fetchMock,
    );
    await client.getHealth();
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://127.0.0.1:8000/api/v1/health",
    );
    expect(POLL_INTERVAL_MS).toBe(2000);
    expect(() => resetApiClient()).not.toThrow();
  });
});
