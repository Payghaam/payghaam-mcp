import { closeSync, openSync, statSync, unlinkSync } from "node:fs";
import {
  getCredentialsPath,
  normalizeApiUrl,
  readCredentials,
  saveCredentials,
  type StoredCredentials,
} from "./auth.js";

/** Renew this long before expiry, so a token does not lapse mid-request. */
const RENEW_BEFORE_MS = 60_000;
const RENEW_TIMEOUT_MS = 15_000;
/** Longer than a renewal can take, so only a crashed process leaves one behind. */
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 100;

const SIGN_IN = "Run `npx -y @payghaam/mcp-server login` in a terminal, then try again. No restart is needed.";

/** The browser sign-in cannot be used; the message says what to do about it. */
export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

/**
 * The browser sign-in saved by `login`, kept usable while the server runs.
 *
 * An access token lasts an hour and an editor keeps this process for days, so
 * reading it once at startup meant every tool failed after the first hour. It
 * is read from disk on each call instead, which also picks up a sign-in made
 * after the editor started the server.
 */
export class StoredSession {
  private readonly apiUrl: string;
  private renewing: Promise<string> | null = null;

  constructor(apiUrl: string) {
    this.apiUrl = normalizeApiUrl(apiUrl);
  }

  async accessToken(): Promise<string> {
    const creds = this.read();
    const fresh = !creds.expiresAt || creds.expiresAt - Date.now() > RENEW_BEFORE_MS;
    return fresh ? creds.accessToken : this.renew(creds.accessToken);
  }

  /** A token other than `rejected`, which the API refused or which is expiring. */
  renew(rejected: string): Promise<string> {
    // An agent calls several tools at once; they share one renewal.
    this.renewing ??= this.renewLocked(rejected).finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  /**
   * Every editor on the machine shares one credentials file, and the API
   * accepts each refresh token once. Without the lock, two editors renewing
   * together both spent the same one, and the loser was signed out.
   */
  private async renewLocked(rejected: string): Promise<string> {
    const release = await acquireLock(`${getCredentialsPath()}.lock`);
    try {
      const creds = this.read();
      if (creds.accessToken !== rejected) return creds.accessToken;
      if (!creds.refreshToken) throw new SessionError(`Your Payghaam sign-in has expired. ${SIGN_IN}`);

      const res = await this.requestRenewal(creds.refreshToken);
      if (res.ok) {
        const body = (await res.json()) as {
          access_token: string;
          refresh_token?: string;
          expires_in?: number;
        };
        saveCredentials({
          ...creds,
          accessToken: body.access_token,
          refreshToken: body.refresh_token ?? creds.refreshToken,
          expiresAt: body.expires_in ? Date.now() + body.expires_in * 1000 : undefined,
        });
        return body.access_token;
      }

      if (res.status !== 400 && res.status !== 401) {
        return this.unlessExpired(creds, `the API answered ${res.status}`);
      }
      // A release without the lock may have renewed in the meantime.
      const latest = this.read();
      if (latest.accessToken !== rejected) return latest.accessToken;
      // The file stays. Deleting it here could remove a sign-in another
      // process is saving right now, and `login` overwrites it anyway.
      throw new SessionError(`Your Payghaam sign-in has expired or was revoked. ${SIGN_IN}`);
    } finally {
      release();
    }
  }

  private async requestRenewal(refreshToken: string): Promise<Response> {
    try {
      return await fetch(`${this.apiUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          client_id: "payghaam-cli",
          refresh_token: refreshToken,
        }),
        // A followed redirect would carry the refresh token to another host.
        redirect: "error",
        signal: AbortSignal.timeout(RENEW_TIMEOUT_MS),
      });
    } catch (err) {
      return new Response(String(err), { status: 503 });
    }
  }

  /** An outage is not a sign-out: use what is left of the token, or say so. */
  private unlessExpired(creds: StoredCredentials, reason: string): string {
    if (creds.expiresAt && creds.expiresAt > Date.now()) return creds.accessToken;
    throw new SessionError(
      `Could not renew your Payghaam sign-in (${reason} or could not be reached). You are still signed in; try again shortly.`,
    );
  }

  private read(): StoredCredentials {
    const creds = readCredentials();
    if (!creds) throw new SessionError(`Not signed in to Payghaam. ${SIGN_IN}`);
    // A sign-in goes only to the API that issued it. The address can come from a
    // project's editor config, which is not always the developer's own.
    const issuer = normalizeApiUrl(creds.apiUrl);
    if (issuer !== this.apiUrl) {
      throw new SessionError(
        `Your Payghaam sign-in is for ${issuer}, but this server is set to use ${this.apiUrl}, so it was not sent. ` +
          `If you trust that address, run \`npx -y @payghaam/mcp-server login --api-url ${this.apiUrl}\`; otherwise check PAYGHAAM_API_URL in your editor config.`,
      );
    }
    return creds;
  }
}

async function acquireLock(path: string): Promise<() => void> {
  const deadline = Date.now() + LOCK_STALE_MS * 2;
  for (;;) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      return () => removeIfPresent(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let age = 0;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      continue; // released between the two calls
    }
    if (age > LOCK_STALE_MS) removeIfPresent(path);
    else if (Date.now() > deadline) {
      throw new SessionError(`Timed out waiting to renew your Payghaam sign-in. If this repeats, delete ${path}.`);
    } else await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
  }
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}
