// Fetches and validates the sample set a sample-mode build serves (#347), run explicitly by
// `npm run build:sample` (never a `prebuild` hook, so plain `npm run build` and the desktop
// installer build stay untouched).
//
// Two explicit modes:
//   1. Local fixture (`SAMPLE_DATA_DIR=<path>`): validates an already-built local sample folder
//      (e.g. `public/sample-test` in e2e or a local `scripts/export_sample.py` output) and stages
//      it into `public/<NEXT_PUBLIC_SAMPLE_BASE>` if different.
//   2. Remote download: REQUIRES BOTH `SAMPLE_DATA_URL` and a pinned 64-hex `SAMPLE_DATA_SHA256`
//      together. Cached assets are reused only when `.sample-meta.json` matches the URL and
//      archive digest AND every unpacked file matches its recorded size and SHA-256 manifest.

import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

import nextEnv from "@next/env";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const META_FILENAME = ".sample-meta.json";
const SHA256_RE = /^[0-9a-f]{64}$/;
const SUPPORTED_FORMATS = new Set([1, 2]);

/**
 * The files in a zip archive (`buffer`), stored or deflated, as `{ name, data }`. Throws on
 * anything else (zip64, encryption, a bad checksum, a path outside the folder).
 */
export function unzip(buffer) {
  const EOCD = 0x06054b50;
  let end = -1;
  for (
    let i = buffer.length - 22;
    i >= Math.max(0, buffer.length - 65_557);
    i--
  ) {
    if (buffer.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("not a zip file (no end of central directory)");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) {
      throw new Error("bad central directory entry");
    }
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const crc = buffer.readUInt32LE(at + 16);
    const compressed = buffer.readUInt32LE(at + 20);
    const size = buffer.readUInt32LE(at + 24);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 1)
      throw new Error(`${name}: encrypted entries aren't supported`);
    if (
      compressed === 0xffffffff ||
      size === 0xffffffff ||
      local === 0xffffffff
    ) {
      throw new Error(`${name}: zip64 isn't supported`);
    }
    if (name.endsWith("/")) continue; // a folder
    if (name.startsWith("/") || name.split(/[\\/]/).includes("..")) {
      throw new Error(`${name}: unsafe path`);
    }
    const localName = buffer.readUInt16LE(local + 26);
    const localExtra = buffer.readUInt16LE(local + 28);
    const start = local + 30 + localName + localExtra;
    const raw = buffer.subarray(start, start + compressed);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw);
    else
      throw new Error(`${name}: compression method ${method} isn't supported`);
    if (data.length !== size || crc32(data) !== crc) {
      throw new Error(`${name}: damaged (size or checksum)`);
    }
    files.push({ name, data });
  }
  return files;
}

/** Collect every relative `media/...` string anywhere inside a JSON value. */
function collectMediaPaths(value, out) {
  if (typeof value === "string") {
    if (value.startsWith("media/")) out.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectMediaPaths(item, out);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectMediaPaths(item, out);
  }
}

/**
 * Validate a sample set folder on disk: `index.json` parses, uses a supported format, every
 * listed job has its JSON file, and every referenced `media/...` asset exists and is non-empty.
 */
export function validateSampleFolder(folder) {
  const indexPath = join(folder, "index.json");
  if (!existsSync(indexPath)) {
    throw new Error(`${folder} has no index.json`);
  }
  let index;
  try {
    index = JSON.parse(readFileSync(indexPath, "utf8"));
  } catch (error) {
    throw new Error(`index.json isn't valid JSON: ${error.message}`);
  }
  if (!SUPPORTED_FORMATS.has(index.format)) {
    throw new Error(`unsupported sample format: ${String(index.format)}`);
  }
  if (!Array.isArray(index.jobs) || index.jobs.length === 0) {
    throw new Error("index.json lists no sample jobs");
  }
  const media = new Set();
  collectMediaPaths(index, media);
  for (const job of index.jobs) {
    const jobFile = join(folder, "jobs", `${job.job_id}.json`);
    if (!existsSync(jobFile)) {
      throw new Error(`missing jobs/${job.job_id}.json`);
    }
    let doc;
    try {
      doc = JSON.parse(readFileSync(jobFile, "utf8"));
    } catch (error) {
      throw new Error(
        `jobs/${job.job_id}.json isn't valid JSON: ${error.message}`,
      );
    }
    collectMediaPaths(doc, media);
  }
  for (const rel of media) {
    const target = resolve(folder, rel);
    if (!target.startsWith(resolve(folder) + sep) || !existsSync(target)) {
      throw new Error(`missing sample media: ${rel}`);
    }
    if (statSync(target).size <= 0) {
      throw new Error(`empty sample media: ${rel}`);
    }
  }
  return index;
}

/** Build a per-file `{ size, sha256 }` manifest for every entry unpacked from a verified ZIP. */
function buildFileManifest(files) {
  const manifest = {};
  for (const { name, data } of files) {
    manifest[name] = {
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
  }
  return manifest;
}

/** Verify every file recorded in `manifest` exists inside `folder` with exact size and SHA-256. */
function verifyCachedManifest(folder, manifest) {
  if (!manifest || typeof manifest !== "object") return false;
  const entries = Object.entries(manifest);
  if (entries.length === 0) return false;
  const rootPrefix = resolve(folder) + sep;
  for (const [name, expected] of entries) {
    if (
      !expected ||
      typeof expected.size !== "number" ||
      typeof expected.sha256 !== "string"
    ) {
      return false;
    }
    const target = resolve(folder, name);
    if (!target.startsWith(rootPrefix) || !existsSync(target)) return false;
    const stat = statSync(target);
    if (!stat.isFile() || stat.size !== expected.size) return false;
    const actual = createHash("sha256")
      .update(readFileSync(target))
      .digest("hex");
    if (actual !== expected.sha256) return false;
  }
  return true;
}

/** Swap `staged` into `folder`, restoring the previous `folder` if replacement fails. */
function swapFolder(staged, folder) {
  const old = `${folder}.old`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(folder)) {
    renameSync(folder, old);
  }
  try {
    renameSync(staged, folder);
  } catch (error) {
    if (existsSync(old) && !existsSync(folder)) {
      renameSync(old, folder);
    }
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
}

/** Write `files` into `folder` (replacing it safely), through a temporary folder beside it. */
export function writeFolder(files, folder, meta = null) {
  mkdirSync(dirname(folder), { recursive: true });
  const partial = `${folder}.part`;
  rmSync(partial, { recursive: true, force: true });
  try {
    for (const { name, data } of files) {
      const target = resolve(partial, name);
      if (!target.startsWith(resolve(partial) + sep)) {
        throw new Error(`${name}: unsafe path`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
    }
    const index = validateSampleFolder(partial);
    if (meta !== null) {
      writeFileSync(
        join(partial, META_FILENAME),
        JSON.stringify(
          { ...meta, format: index.format, files: buildFileManifest(files) },
          null,
          2,
        ) + "\n",
      );
    }
    swapFolder(partial, folder);
    return index;
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

function readMeta(folder) {
  const path = join(folder, META_FILENAME);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Fetch or validate the sample set according to `env` (for `npm run build:sample` and tests).
 * Returns `{ status, folder, files? }`.
 *
 * @param {{
 *   env?: Record<string, string | undefined>;
 *   root?: string;
 *   fetchImpl?: typeof fetch;
 *   log?: (line: string) => void;
 * }} [options]
 */
export async function fetchSample({
  env = /** @type {Record<string, string | undefined>} */ (process.env),
  root = DEFAULT_ROOT,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const mode = (env.NEXT_PUBLIC_API_MODE ?? "").trim().toLowerCase();
  if (mode !== "sample") {
    return { status: "skipped", folder: null };
  }
  const base = (env.NEXT_PUBLIC_SAMPLE_BASE?.trim() || "/sample").replace(
    /^\/+|\/+$/g,
    "",
  );
  const folder = join(root, "public", ...base.split("/"));

  // Explicit local fixture path: validate and use (copying if outside `folder`).
  const localDirRaw = env.SAMPLE_DATA_DIR?.trim();
  if (localDirRaw) {
    const localDir = resolve(root, localDirRaw);
    const index = validateSampleFolder(localDir);
    if (resolve(localDir) !== resolve(folder)) {
      mkdirSync(dirname(folder), { recursive: true });
      const partial = `${folder}.part`;
      rmSync(partial, { recursive: true, force: true });
      try {
        cpSync(localDir, partial, { recursive: true });
        writeFileSync(
          join(partial, META_FILENAME),
          JSON.stringify(
            { source: "local", dir: localDir, format: index.format },
            null,
            2,
          ) + "\n",
        );
        swapFolder(partial, folder);
      } catch (error) {
        rmSync(partial, { recursive: true, force: true });
        throw error;
      }
    }
    log(`sample set: using local fixture ${localDir}`);
    return { status: "local", folder };
  }

  // Remote download: BOTH `SAMPLE_DATA_URL` and pinned 64-hex `SAMPLE_DATA_SHA256` are required.
  const url = env.SAMPLE_DATA_URL?.trim() ?? "";
  if (!url) {
    throw new Error(
      "SAMPLE_DATA_URL and SAMPLE_DATA_SHA256 are both required for remote sample builds (set SAMPLE_DATA_DIR for a local fixture)",
    );
  }
  const expected = env.SAMPLE_DATA_SHA256?.trim().toLowerCase() ?? "";
  if (!SHA256_RE.test(expected)) {
    throw new Error(
      "SAMPLE_DATA_SHA256 is required for remote sample builds (expected a 64-character hex SHA-256 digest; set SAMPLE_DATA_DIR for a local fixture)",
    );
  }

  // Reuse cached assets only when URL, archive digest, folder validation AND every file's
  // recorded size + SHA-256 manifest match.
  const meta = readMeta(folder);
  if (
    meta &&
    meta.url === url &&
    meta.sha256 === expected &&
    verifyCachedManifest(folder, meta.files)
  ) {
    try {
      validateSampleFolder(folder);
      log(
        `sample set: reusing verified cache in ${folder} (${expected.slice(0, 12)})`,
      );
      return { status: "cached", folder };
    } catch {
      // Cache is incomplete or damaged: re-download below.
    }
  }

  log(`sample set: downloading ${url}`);
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(
      `downloading the sample set failed: HTTP ${response.status}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(buffer).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `the sample set's SHA-256 is ${actual}, expected ${expected}`,
    );
  }
  const files = unzip(buffer);
  if (!files.some((file) => file.name === "index.json")) {
    throw new Error("the sample zip has no index.json at its top");
  }
  writeFolder(files, folder, { source: "remote", url, sha256: expected });
  log(
    `sample set: ${files.length} files (${(buffer.length / 1e6).toFixed(1)} MB) in ${folder}`,
  );
  return { status: "downloaded", folder, files: files.length };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  nextEnv.loadEnvConfig(DEFAULT_ROOT, false, {
    info: () => {},
    error: console.error,
  });
  fetchSample().catch((error) => {
    console.error(`sample set: ${error.message}`);
    console.error(
      "A sample-mode build needs a verified sample set: set both SAMPLE_DATA_URL and SAMPLE_DATA_SHA256, or set SAMPLE_DATA_DIR for a local set (docs/development/deploy.md).",
    );
    process.exit(1);
  });
}
