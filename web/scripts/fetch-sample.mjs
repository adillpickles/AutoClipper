// Fetches the sample set a sample-mode build serves (#347), before `next build` (`prebuild`).
//
// Only for `NEXT_PUBLIC_API_MODE=sample`; any other build returns at once. The set's media can't
// be in git, so the build downloads it: `SAMPLE_DATA_URL` (a zip made by
// `scripts/export_sample.py --zip`, by default the `sample-data-v1` release asset) is unpacked
// into `public/<NEXT_PUBLIC_SAMPLE_BASE>` (`public/sample`). A set already there is kept, so
// local builds and the e2e tests' synthetic set (`make-test-sample.mjs`) never download. Set
// `SAMPLE_DATA_SHA256` to check the download. Environment files (.env.local, ...) are read the
// way Next reads them.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

import nextEnv from "@next/env";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
nextEnv.loadEnvConfig(root, false, { info: () => {}, error: console.error });

export const DEFAULT_SAMPLE_DATA_URL =
  "https://github.com/adillpickles/AutoClipper/releases/download/sample-data-v1/sample-data-v1.zip";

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

/** Write `files` into `folder` (replacing it), through a temporary folder beside it. */
export function writeFolder(files, folder) {
  const partial = `${folder}.part`;
  rmSync(partial, { recursive: true, force: true });
  for (const { name, data } of files) {
    const target = resolve(partial, name);
    if (!target.startsWith(resolve(partial) + sep)) {
      throw new Error(`${name}: unsafe path`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  rmSync(folder, { recursive: true, force: true });
  renameSync(partial, folder);
}

async function main() {
  const mode = (process.env.NEXT_PUBLIC_API_MODE ?? "").trim().toLowerCase();
  if (mode !== "sample") return;
  const base = (
    process.env.NEXT_PUBLIC_SAMPLE_BASE?.trim() || "/sample"
  ).replace(/^\/+|\/+$/g, "");
  const folder = join(root, "public", ...base.split("/"));
  if (existsSync(join(folder, "index.json"))) {
    console.log(`sample set: using ${folder}`);
    return;
  }
  const url = process.env.SAMPLE_DATA_URL?.trim() || DEFAULT_SAMPLE_DATA_URL;
  console.log(`sample set: downloading ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(
      `downloading the sample set failed: HTTP ${response.status}`,
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  const expected = process.env.SAMPLE_DATA_SHA256?.trim().toLowerCase();
  if (expected) {
    const actual = createHash("sha256").update(buffer).digest("hex");
    if (actual !== expected) {
      throw new Error(
        `the sample set's SHA-256 is ${actual}, expected ${expected}`,
      );
    }
  }
  const files = unzip(buffer);
  if (!files.some((file) => file.name === "index.json")) {
    throw new Error("the sample zip has no index.json at its top");
  }
  writeFolder(files, folder);
  console.log(
    `sample set: ${files.length} files (${(buffer.length / 1e6).toFixed(1)} MB) in ${folder}`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(`sample set: ${error.message}`);
    console.error(
      "A sample-mode build needs the sample set: set SAMPLE_DATA_URL, or put the set in public/sample (docs/development/deploy.md).",
    );
    process.exit(1);
  });
}
