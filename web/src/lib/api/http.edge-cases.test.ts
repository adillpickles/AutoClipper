import { describe, expect, it, vi } from "vitest";

import { ApiRequestError } from "@/lib/api/errors";
import { createHttpClient, normalizeOrigin } from "./http";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class FakeXHR {
  static instances: FakeXHR[] = [];
  upload: {
    onprogress: ((event: ProgressEvent) => void) | null;
  } = { onprogress: null };
  status = 0;
  responseText = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  withCredentials = false;
  aborted = false;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  sent: unknown = null;

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(key: string, value: string) {
    this.headers[key] = value;
  }
  send(body: unknown) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

function fakeXhrClient() {
  FakeXHR.instances = [];
  const factory = () => {
    const xhr = new FakeXHR();
    FakeXHR.instances.push(xhr);
    return xhr as unknown as XMLHttpRequest;
  };
  return {
    factory,
    client: createHttpClient(
      "http://127.0.0.1:8000",
      vi.fn() as unknown as typeof fetch,
      factory,
    ),
  };
}

describe("HTTP client hostile responses", () => {
  it("normalizes origins and rejects malformed ones", () => {
    expect(normalizeOrigin("  HTTP://LOCALHOST:8000/api/v1/  ")).toBe(
      "http://localhost:8000",
    );
    expect(() => normalizeOrigin("127.0.0.1:8000")).toThrow(TypeError);
    expect(() => normalizeOrigin("not a url")).toThrow(TypeError);
  });

  it("falls back to a generic error for every malformed error body", async () => {
    const bodies: Array<[string, number]> = [
      ["plain text", 502],
      ["", 500],
      ["null", 500],
      ["[]", 500],
      ['{"error":null}', 500],
      ['{"error":"bad"}', 500],
      ['{"error":{"code":1,"message":"x"}}', 500],
      ['{"error":{"code":"x"}}', 500],
      ['{"error":{"code":"x","message":42}}', 500],
    ];
    for (const [body, status] of bodies) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(body, {
          status,
          headers: { "Content-Type": "application/json" },
        }),
      );
      const client = createHttpClient("http://127.0.0.1:8000", fetchMock);
      await expect(client.getHealth()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ApiRequestError &&
          error.status === status &&
          error.error.code === "internal_error" &&
          error.error.message === `Server returned HTTP ${status}.` &&
          error.error.details === null,
      );
    }
  });

  it("keeps a valid error envelope, defaulting missing details to null", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "job_not_found", message: "Gone." } },
          404,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "invalid_request",
              message: "Bad.",
              details: { fields: ["vod"] },
              extra: "ignored",
            },
          },
          422,
        ),
      );
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);
    await expect(client.getJob("x")).rejects.toMatchObject({
      status: 404,
      error: {
        code: "job_not_found",
        message: "Gone.",
        details: null,
      },
    });
    await expect(client.getJob("x")).rejects.toMatchObject({
      status: 422,
      error: {
        code: "invalid_request",
        message: "Bad.",
        details: { fields: ["vod"] },
      },
    });
  });

  it("propagates network and abort failures, and rejects non-JSON 2xx bodies", async () => {
    const offline = new TypeError("Failed to fetch");
    const client = createHttpClient(
      "http://127.0.0.1:8000",
      vi.fn<typeof fetch>().mockRejectedValue(offline),
    );
    await expect(client.getHealth()).rejects.toBe(offline);

    const aborted = new DOMException("Aborted", "AbortError");
    const abortClient = createHttpClient(
      "http://127.0.0.1:8000",
      vi.fn<typeof fetch>().mockRejectedValue(aborted),
    );
    await expect(abortClient.getHealth()).rejects.toBe(aborted);

    const htmlClient = createHttpClient(
      "http://127.0.0.1:8000",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response("<html>proxy</html>", { status: 200 })),
    );
    await expect(htmlClient.getHealth()).rejects.toBeInstanceOf(SyntaxError);
  });

  it("encodes query parameters and path ids, trimming blank filters", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({}));
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);

    await client.lookupVod("https://twitch.tv/videos/1?a=b&c=d 加");
    const lookupUrl = new URL(String(fetchMock.mock.calls[0][0]));
    expect(lookupUrl.pathname).toBe("/api/v1/vods/lookup");
    expect(lookupUrl.searchParams.get("vod")).toBe(
      "https://twitch.tv/videos/1?a=b&c=d 加",
    );

    await client.listJobs({
      limit: 5,
      offset: 2,
      before: "cur|1",
      q: "  hello world  ",
      state: "done",
      channel: "  User_001 ",
    });
    const listUrl = new URL(String(fetchMock.mock.calls[1][0]));
    expect(listUrl.searchParams.get("q")).toBe("hello world");
    expect(listUrl.searchParams.get("channel")).toBe("User_001");
    expect(listUrl.searchParams.get("before")).toBe("cur|1");
    expect(listUrl.searchParams.get("limit")).toBe("5");
    expect(listUrl.searchParams.get("offset")).toBe("2");
    expect(listUrl.searchParams.get("state")).toBe("done");

    await client.listJobs({ q: "   ", channel: "  " });
    expect(String(fetchMock.mock.calls[2][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs",
    );

    await client.listJobChannels({
      q: "  x ",
      state: "running",
      jobs_per_channel: 3,
    });
    const channelsUrl = new URL(String(fetchMock.mock.calls[3][0]));
    expect(channelsUrl.pathname).toBe("/api/v1/jobs/channels");
    expect(channelsUrl.searchParams.get("q")).toBe("x");
    expect(channelsUrl.searchParams.get("jobs_per_channel")).toBe("3");

    await client.getClipTimeline("job/1", "c 1", {
      start_s: 1.5,
      end_s: 2,
    });
    expect(String(fetchMock.mock.calls[4][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs/job%2F1/candidates/c%201/timeline?start_s=1.5&end_s=2",
    );
    await client.getClipTimeline("job_1", "c_1");
    expect(String(fetchMock.mock.calls[5][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs/job_1/candidates/c_1/timeline",
    );

    await client.deleteJob("job/1", { deleteExports: true });
    expect(fetchMock.mock.calls[6][1]?.method).toBe("DELETE");
    expect(String(fetchMock.mock.calls[6][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs/job%2F1?delete_exports=true",
    );
    await client.deleteJob("job_1", { deleteExports: false });
    expect(String(fetchMock.mock.calls[7][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs/job_1",
    );

    await client.getArchiveStatus("job 1", "highlights");
    expect(String(fetchMock.mock.calls[8][0])).toBe(
      "http://127.0.0.1:8000/api/v1/jobs/job%201/archives/highlights",
    );
  });

  it("distinguishes 202 started tool setup from 200 and only sends bodies when given", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ state: "running", items: [] }, 202))
      .mockResolvedValueOnce(jsonResponse({ state: "done", items: [] }, 200));
    const client = createHttpClient("http://127.0.0.1:8000", fetchMock);
    expect((await client.startToolSetup()).started).toBe(true);
    expect((await client.startToolSetup()).started).toBe(false);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    expect(String(firstUrl)).toBe("http://127.0.0.1:8000/api/v1/tools/setup");
    expect(firstInit?.body).toBeUndefined();
    expect(new Headers(firstInit?.headers).has("Content-Type")).toBe(false);
  });
});

describe("HTTP upload hostile cases", () => {
  it("rejects pre-aborted uploads without opening a request", async () => {
    const { client } = fakeXhrClient();
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.uploadVideo(new File(["abc"], "vod.mp4"), {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeXHR.instances).toHaveLength(0);
  });

  it("reports progress with unknown totals, empty files and encoded names", async () => {
    const { client } = fakeXhrClient();
    const progress: Array<{
      loaded: number;
      total: number | null;
      fraction: number | null;
    }> = [];
    const promise = client.uploadVideo(
      new File(["0123456789ab"], "my vod 加.mp4"),
      { onProgress: (p) => progress.push(p) },
    );
    const xhr = FakeXHR.instances[0];
    expect(xhr.url).toBe(
      "http://127.0.0.1:8000/api/v1/uploads?filename=my%20vod%20%E5%8A%A0.mp4",
    );
    expect(xhr.headers["Content-Type"]).toBe("application/octet-stream");
    xhr.upload.onprogress?.({
      lengthComputable: false,
      total: 0,
      loaded: 6,
    } as ProgressEvent);
    expect(progress).toEqual([
      { loaded: 0, total: 12, fraction: 0 },
      { loaded: 6, total: 12, fraction: 0.5 },
    ]);
    xhr.status = 201;
    xhr.responseText = JSON.stringify({
      upload_id: "upl_1",
      filename: "my vod 加.mp4",
      size_bytes: 12,
      duration_s: null,
    });
    xhr.onload?.();
    await expect(promise).resolves.toMatchObject({ upload_id: "upl_1" });

    const emptyProgress: typeof progress = [];
    const empty = client.uploadVideo(new File([], "empty.mp4"), {
      onProgress: (p) => emptyProgress.push(p),
    });
    const emptyXhr = FakeXHR.instances[1];
    emptyXhr.upload.onprogress?.({
      lengthComputable: false,
      total: 0,
      loaded: 0,
    } as ProgressEvent);
    expect(emptyProgress).toEqual([
      { loaded: 0, total: null, fraction: null },
      { loaded: 0, total: null, fraction: null },
    ]);
    emptyXhr.status = 201;
    emptyXhr.responseText = JSON.stringify({
      upload_id: "upl_2",
      filename: "empty.mp4",
      size_bytes: 0,
      duration_s: null,
    });
    emptyXhr.onload?.();
    await expect(empty).resolves.toMatchObject({ upload_id: "upl_2" });
  });

  it("maps network errors, aborts and malformed error bodies", async () => {
    const { client } = fakeXhrClient();
    const network = client.uploadVideo(new File(["a"], "vod.mp4"));
    FakeXHR.instances[0].onerror?.();
    await expect(network).rejects.toThrow("Network error during upload.");

    const controller = new AbortController();
    const aborted = client.uploadVideo(new File(["a"], "vod.mp4"), {
      signal: controller.signal,
    });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });

    const badBody = client.uploadVideo(new File(["a"], "vod.mp4"));
    const xhr = FakeXHR.instances[2];
    xhr.status = 500;
    xhr.responseText = "<html>error</html>";
    xhr.onload?.();
    await expect(badBody).rejects.toMatchObject({
      status: 500,
      error: {
        code: "internal_error",
        message: "Server returned HTTP 500.",
        details: null,
      },
    });

    const envelope = client.uploadVideo(new File(["a"], "vod.mp4"));
    const xhr2 = FakeXHR.instances[3];
    xhr2.status = 422;
    xhr2.responseText = JSON.stringify({
      error: {
        code: "invalid_video_upload",
        message: "Bad video.",
        details: { field: "file" },
      },
    });
    xhr2.onload?.();
    await expect(envelope).rejects.toMatchObject({
      status: 422,
      error: {
        code: "invalid_video_upload",
        message: "Bad video.",
        details: { field: "file" },
      },
    });
  });

  it.each(["not json", "null", "[]", '{"filename":"vod.mp4"}'])(
    "rejects a 2xx upload response without an upload in it: %s",
    async (body) => {
      const { client } = fakeXhrClient();
      const promise = client.uploadVideo(new File(["a"], "vod.mp4"));
      const xhr = FakeXHR.instances[FakeXHR.instances.length - 1];
      xhr.status = 201;
      xhr.responseText = body;
      xhr.onload?.();
      await expect(promise).rejects.toMatchObject({
        error: { message: "The upload didn't finish properly. Try again." },
      });
    },
  );
});
