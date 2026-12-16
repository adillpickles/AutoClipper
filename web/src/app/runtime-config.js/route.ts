import { connection } from "next/server";

import type { RuntimeApiConfig } from "@/lib/api/mode";

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const ALLOWED_MODES = new Set(["http", "mock"]);
const INSTANCE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

function parseOrigin(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    if (!ALLOWED_PROTOCOLS.has(url.protocol)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function parseMode(raw: string | undefined): string | undefined {
  const normalized = (raw ?? "").trim().toLowerCase();
  return ALLOWED_MODES.has(normalized) ? normalized : undefined;
}

function parseInstanceId(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  return INSTANCE_ID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Exposes runtime API configuration to the browser before React hydrates so a prebuilt
 * standalone bundle (such as the Windows desktop app) can bind dynamically chosen free ports (#70).
 */
export async function GET(): Promise<Response> {
  await connection();
  const apiOrigin = parseOrigin(process.env.AUTOCLIPPER_RUNTIME_API_ORIGIN);
  const apiMode = parseMode(process.env.AUTOCLIPPER_RUNTIME_API_MODE);
  const instanceId = parseInstanceId(
    process.env.AUTOCLIPPER_RUNTIME_INSTANCE_ID,
  );

  const payload: RuntimeApiConfig = {};
  if (apiOrigin !== undefined) payload.apiOrigin = apiOrigin;
  if (apiMode !== undefined) payload.apiMode = apiMode;
  if (
    apiOrigin &&
    apiMode === "http" &&
    process.env.AUTOCLIPPER_RUNTIME_DESKTOP_SESSION === "1"
  ) {
    payload.desktopSession = true;
  }

  const body =
    Object.keys(payload).length > 0
      ? `window.__AUTOCLIPPER_RUNTIME_CONFIG__=${JSON.stringify(payload).replace(/</g, "\\u003c")};\n`
      : "/* default */\n";

  const headers: Record<string, string> = {
    "Content-Type": "application/javascript; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (instanceId !== undefined) {
    headers["X-AutoClipper-Instance"] = instanceId;
  }

  return new Response(body, {
    status: 200,
    headers,
  });
}
