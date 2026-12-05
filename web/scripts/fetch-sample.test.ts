import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { fetchSample } from "./fetch-sample.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix = "autoclipper-fetch-sample-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Pack `{ name, data, deflate? }` entries into a standard ZIP buffer. */
function makeZip(
  entries: readonly { name: string; data: Buffer; deflate?: boolean }[],
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const checksum = crc32(entry.data) >>> 0;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    nameBytes.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);

    offset += local.length + payload.length;
  }
  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function syntheticSampleZip(tag = "v2"): { buffer: Buffer; sha256: string } {
  const index = {
    format: 2,
    generated_at: "2026-12-05T00:00:00Z",
    jobs: [
      {
        job_id: "job_a",
        thumbnail_url: "media/job_a/thumb.jpg",
      },
    ],
    tag,
  };
  const jobDoc = {
    job: { job_id: "job_a" },
    result: { candidates: [] },
    candidates: {
      c001: {
        export: { download_url: "media/job_a/c001.mp4" },
      },
    },
  };
  const buffer = makeZip([
    {
      name: "index.json",
      data: Buffer.from(JSON.stringify(index)),
      deflate: true,
    },
    {
      name: "jobs/job_a.json",
      data: Buffer.from(JSON.stringify(jobDoc)),
      deflate: true,
    },
    { name: "media/job_a/thumb.jpg", data: Buffer.from(`thumb-${tag}`) },
    { name: "media/job_a/c001.mp4", data: Buffer.from(`clip-${tag}`) },
  ]);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return { buffer, sha256 };
}

async function serveZip(
  zips: Record<string, Buffer>,
): Promise<{ origin: string; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    hits.push(path);
    const body = zips[path];
    if (!body) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/zip" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("server failed to bind");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("fetchSample", () => {
  it("skips immediately outside sample mode", async () => {
    const root = makeTempDir();
    const res = await fetchSample({
      env: { NEXT_PUBLIC_API_MODE: "mock" },
      root,
      log: () => {},
    });
    expect(res.status).toBe("skipped");
  });

  it("requires both SAMPLE_DATA_URL and a pinned SAMPLE_DATA_SHA256 for remote builds", async () => {
    const root = makeTempDir();
    await expect(
      fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          SAMPLE_DATA_SHA256: "a".repeat(64),
        },
        root,
        log: () => {},
      }),
    ).rejects.toThrow(
      /SAMPLE_DATA_URL and SAMPLE_DATA_SHA256 are both required/i,
    );

    await expect(
      fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          SAMPLE_DATA_URL: "http://127.0.0.1:1/sample.zip",
        },
        root,
        log: () => {},
      }),
    ).rejects.toThrow(/SAMPLE_DATA_SHA256 is required/i);
  });

  it("re-downloads when a cached MP4 is truncated to zero bytes or corrupted", async () => {
    const root = makeTempDir();
    const zipA = syntheticSampleZip("vA");
    const server = await serveZip({ "/a.zip": zipA.buffer });
    try {
      const env = {
        NEXT_PUBLIC_API_MODE: "sample",
        SAMPLE_DATA_URL: `${server.origin}/a.zip`,
        SAMPLE_DATA_SHA256: zipA.sha256,
      };
      const target = join(root, "public", "sample");
      const clipPath = join(target, "media", "job_a", "c001.mp4");

      const first = await fetchSample({ env, root, log: () => {} });
      expect(first.status).toBe("downloaded");
      expect(server.hits).toHaveLength(1);

      // Truncate cached MP4 to zero bytes: cache check must fail and re-download.
      writeFileSync(clipPath, Buffer.alloc(0));
      const afterTruncate = await fetchSample({ env, root, log: () => {} });
      expect(afterTruncate.status).toBe("downloaded");
      expect(server.hits).toHaveLength(2);
      expect(readFileSync(clipPath, "utf8")).toBe("clip-vA");

      // Corrupt cached MP4 while preserving byte length: manifest SHA-256 catches it too.
      writeFileSync(clipPath, "XXXX-vA");
      const afterCorrupt = await fetchSample({ env, root, log: () => {} });
      expect(afterCorrupt.status).toBe("downloaded");
      expect(server.hits).toHaveLength(3);
      expect(readFileSync(clipPath, "utf8")).toBe("clip-vA");
    } finally {
      await server.close();
    }
  });

  it("downloads a synthetic ZIP with valid checksum, reuses matching cache, and busts on version change", async () => {
    const root = makeTempDir();
    const zipA = syntheticSampleZip("vA");
    const zipB = syntheticSampleZip("vB");
    const server = await serveZip({
      "/a.zip": zipA.buffer,
      "/b.zip": zipB.buffer,
    });
    try {
      // Seed an unverified stale index.json: must NOT bypass checksum & version check.
      const target = join(root, "public", "sample");
      mkdirSync(target, { recursive: true });
      writeFileSync(
        join(target, "index.json"),
        JSON.stringify({ format: 1, jobs: [] }),
      );

      const first = await fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          SAMPLE_DATA_URL: `${server.origin}/a.zip`,
          SAMPLE_DATA_SHA256: zipA.sha256,
        },
        root,
        log: () => {},
      });
      expect(first.status).toBe("downloaded");
      expect(server.hits).toEqual(["/a.zip"]);
      expect(
        readFileSync(join(target, "media", "job_a", "c001.mp4"), "utf8"),
      ).toBe("clip-vA");

      // Second run with the same URL & SHA-256 reuses verified cache without HTTP.
      const cached = await fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          SAMPLE_DATA_URL: `${server.origin}/a.zip`,
          SAMPLE_DATA_SHA256: zipA.sha256,
        },
        root,
        log: () => {},
      });
      expect(cached.status).toBe("cached");
      expect(server.hits).toEqual(["/a.zip"]);

      // Invalid checksum fails without clobbering the previously verified set.
      await expect(
        fetchSample({
          env: {
            NEXT_PUBLIC_API_MODE: "sample",
            SAMPLE_DATA_URL: `${server.origin}/b.zip`,
            SAMPLE_DATA_SHA256: "0".repeat(64),
          },
          root,
          log: () => {},
        }),
      ).rejects.toThrow(/SHA-256 is/i);
      expect(
        readFileSync(join(target, "media", "job_a", "c001.mp4"), "utf8"),
      ).toBe("clip-vA");

      // Valid new version replaces the cached set.
      const updated = await fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          SAMPLE_DATA_URL: `${server.origin}/b.zip`,
          SAMPLE_DATA_SHA256: zipB.sha256,
        },
        root,
        log: () => {},
      });
      expect(updated.status).toBe("downloaded");
      expect(
        readFileSync(join(target, "media", "job_a", "c001.mp4"), "utf8"),
      ).toBe("clip-vB");
    } finally {
      await server.close();
    }
  });

  it("validates and uses an explicit local fixture directory via SAMPLE_DATA_DIR", async () => {
    const root = makeTempDir();
    const fixture = join(root, "fixture");
    mkdirSync(join(fixture, "jobs"), { recursive: true });
    mkdirSync(join(fixture, "media", "job_a"), { recursive: true });
    writeFileSync(
      join(fixture, "index.json"),
      JSON.stringify({
        format: 2,
        jobs: [{ job_id: "job_a", thumbnail_url: "media/job_a/thumb.jpg" }],
      }),
    );
    writeFileSync(
      join(fixture, "jobs", "job_a.json"),
      JSON.stringify({ job: { job_id: "job_a" }, candidates: {} }),
    );
    writeFileSync(join(fixture, "media", "job_a", "thumb.jpg"), "thumb");

    const res = await fetchSample({
      env: {
        NEXT_PUBLIC_API_MODE: "sample",
        NEXT_PUBLIC_SAMPLE_BASE: "/sample-test",
        SAMPLE_DATA_DIR: "fixture",
      },
      root,
      log: () => {},
    });
    expect(res.status).toBe("local");
    expect(
      existsSync(
        join(root, "public", "sample-test", "media", "job_a", "thumb.jpg"),
      ),
    ).toBe(true);

    // Missing referenced media fails validation.
    rmSync(join(fixture, "media", "job_a", "thumb.jpg"));
    await expect(
      fetchSample({
        env: {
          NEXT_PUBLIC_API_MODE: "sample",
          NEXT_PUBLIC_SAMPLE_BASE: "/sample-test",
          SAMPLE_DATA_DIR: "fixture",
        },
        root,
        log: () => {},
      }),
    ).rejects.toThrow(/missing sample media/i);
  });
});
