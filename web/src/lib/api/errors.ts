import type { ApiError } from "@/lib/api/types";

/** A non-2xx API response: its HTTP status and the contract's error object (§ 8). */
export class ApiRequestError extends Error {
  readonly status: number;
  readonly error: ApiError;

  constructor(status: number, error: ApiError) {
    super(error.message);
    this.name = "ApiRequestError";
    this.status = status;
    this.error = error;
  }
}

/**
 * The body of every "the server is down" message: a request that got no answer at all (not an
 * `ApiRequestError`). Screens keep a specific title ("Couldn't load the library") and a "Try
 * again" button, and use this text as is.
 */
export const SERVER_UNREACHABLE_MESSAGE =
  "Can't reach the server. Check that AutoClipper is running, then try again.";

/** The message of a failed request: the server's own message, or the server-down text. */
export function requestErrorMessage(error: unknown): string {
  return error instanceof ApiRequestError
    ? error.error.message
    : SERVER_UNREACHABLE_MESSAGE;
}

/** How to set up the Twitch credentials (`twitch_credentials_missing`). */
export const TWITCH_CREDENTIALS_DOCS_URL =
  "https://github.com/adillpickles/AutoClipper/blob/main/docs/development/setup.md#twitch-credentials";

/** The Windows app's own steps for adding the Twitch keys. */
export const WINDOWS_APP_KEYS_DOCS_URL =
  "https://github.com/adillpickles/AutoClipper/blob/main/docs/user/windows-app.md#add-your-twitch-keys";

/** Where the Windows app keeps its settings, as a user would type it into File Explorer. */
export const WINDOWS_APP_ENV_FILE = "%LOCALAPPDATA%\\AutoClipper\\.env";

/** Whether this is the installed Windows app (its build sets `NEXT_PUBLIC_DESKTOP_APP=1`). */
export function isDesktopApp(): boolean {
  return process.env.NEXT_PUBLIC_DESKTOP_APP === "1";
}

/** The plain-words body of a `twitch_credentials_missing` error; the setting names go behind an (i). */
export const TWITCH_CREDENTIALS_MESSAGE =
  "AutoClipper needs your Twitch app's Client ID and Secret to read from Twitch. Add them, restart AutoClipper, then try again.";

/** The settings a `twitch_credentials_missing` error names (its `details.missing`). */
export function missingCredentials(
  error: ApiError | null | undefined,
): string[] {
  const raw = error?.details?.missing;
  return Array.isArray(raw) && raw.length > 0
    ? raw.map(String)
    : ["TWITCH_CLIENT_ID", "TWITCH_CLIENT_SECRET"];
}
