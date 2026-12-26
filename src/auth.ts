import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";

export const DEFAULT_API_URL = "https://api.payghaam.com/api";

/** Missing means the hosted API, the only place an early release signed in to. */
export function normalizeApiUrl(url: string | undefined): string {
  return (url || DEFAULT_API_URL).replace(/\/+$/, "");
}

export interface StoredCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number; // epoch ms
  projectId?: string;
  apiUrl?: string;
}

export function getCredentialsDir(): string {
  return join(homedir(), ".payghaam");
}

export function getCredentialsPath(): string {
  return join(getCredentialsDir(), "credentials.json");
}

export function saveCredentials(creds: StoredCredentials): void {
  const dir = getCredentialsDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Renamed into place so another process never reads half a file.
  const temporary = `${getCredentialsPath()}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(creds, null, 2), { mode: 0o600 });
  renameSync(temporary, getCredentialsPath());
}

export function clearCredentials(): void {
  const path = getCredentialsPath();
  if (existsSync(path)) {
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
  }
}

export function readCredentials(): StoredCredentials | null {
  try {
    const creds = JSON.parse(readFileSync(getCredentialsPath(), "utf-8")) as StoredCredentials;
    return creds.accessToken ? creds : null;
  } catch {
    return null;
  }
}

export function generatePkce(): { codeVerifier: string; codeChallenge: string; state: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(16).toString("hex");
  return { codeVerifier, codeChallenge, state };
}

function openBrowser(url: string): void {
  // Never through a shell: the URL is built from flags and environment.
  const [command, args]: [string, string[]] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  execFile(command, args, () => {
    // Best effort; the URL is printed too.
  });
}

/** For text from a URL or a response, shown on the local callback page. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export interface LoginOptions {
  apiUrl?: string;
  dashboardUrl?: string;
  /**
   * Preselect "Read and draft" on the consent screen. Only a preselection:
   * the person still sees the choice and can grant read-only instead.
   */
  write?: boolean;
}

export async function runLoginFlow(options: LoginOptions = {}): Promise<void> {
  const apiUrl = normalizeApiUrl(options.apiUrl || process.env.PAYGHAAM_API_URL);

  // Default dashboard URL: infer localhost:3000 if apiUrl is localhost, else https://payghaam.com
  let defaultDashboard = "https://payghaam.com";
  if (apiUrl.includes("localhost") || apiUrl.includes("127.0.0.1")) {
    defaultDashboard = "http://localhost:3000";
  }
  const dashboardUrl = (options.dashboardUrl || process.env.PAYGHAAM_DASHBOARD_URL || defaultDashboard).replace(
    /\/+$/,
    "",
  );

  const { codeVerifier, codeChallenge, state } = generatePkce();

  return new Promise<void>((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        if (!req.url || !req.url.startsWith("/callback")) {
          res.writeHead(404);
          res.end();
          return;
        }

        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const callbackUrl = new URL(req.url, `http://127.0.0.1:${port}`);
        const code = callbackUrl.searchParams.get("code");
        const returnedState = callbackUrl.searchParams.get("state");
        const error = callbackUrl.searchParams.get("error");
        const errorDescription = callbackUrl.searchParams.get("error_description");

        // Checked first, and a wrong one is ignored rather than fatal: any page
        // open in the browser can call this port and must not end the sign-in.
        if (returnedState !== state) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<html><body><h2>State mismatch</h2><p>This is not the sign-in in progress.</p></body></html>`);
          return;
        }

        if (error) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<html><body style="font-family: system-ui, sans-serif; padding: 40px; text-align: center;">` +
              `<h2 style="color: #ef4444;">Authorization Denied</h2>` +
              `<p>${escapeHtml(errorDescription || error)}</p>` +
              `<p>You can close this tab and return to your terminal.</p>` +
              `</body></html>`,
          );
          server.close();
          reject(new Error(`OAuth authorization error: ${errorDescription || error}`));
          return;
        }

        if (!code) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<html><body><h2>Missing code</h2><p>No authorization code received.</p></body></html>`);
          server.close();
          reject(new Error("No authorization code provided in callback."));
          return;
        }

        // Exchange authorization code for tokens
        const tokenRes = await fetch(`${apiUrl}/oauth/token`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            grant_type: "authorization_code",
            client_id: "payghaam-cli",
            code,
            redirect_uri: `http://127.0.0.1:${port}/callback`,
            code_verifier: codeVerifier,
          }),
        });

        if (!tokenRes.ok) {
          const body = await tokenRes.text();
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            `<html><body style="font-family: system-ui, sans-serif; padding: 40px; text-align: center;">` +
              `<h2 style="color: #ef4444;">Token Exchange Failed</h2>` +
              `<p>${escapeHtml(body)}</p>` +
              `</body></html>`,
          );
          server.close();
          reject(new Error(`Failed to exchange authorization code for token: ${body}`));
          return;
        }

        const tokenData = (await tokenRes.json()) as {
          access_token: string;
          token_type: string;
          expires_in: number;
          refresh_token?: string;
          project_id: string;
          scope?: string;
        };

        // Save credentials locally
        saveCredentials({
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token,
          expiresAt: Date.now() + tokenData.expires_in * 1000,
          projectId: tokenData.project_id,
          apiUrl,
        });

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<html><body style="font-family: system-ui, sans-serif; padding: 40px; text-align: center; background: #0f172a; color: #f8fafc;">` +
            `<div style="max-width: 440px; margin: 0 auto; background: #1e293b; padding: 32px; border-radius: 12px; border: 1px solid #334155;">` +
            `<h2 style="color: #10b981; margin-top: 0;">✓ Connected to Payghaam!</h2>` +
            `<p style="color: #94a3b8; font-size: 14px;">Your MCP client is now authenticated for project <code style="color: #38bdf8; background: #0f172a; padding: 2px 6px; border-radius: 4px;">${escapeHtml(tokenData.project_id)}</code>.</p>` +
            `<p style="color: #64748b; font-size: 13px; margin-top: 24px;">You can safely close this browser tab.</p>` +
            `</div>` +
            `</body></html>`,
        );

        server.close();
        process.stdout.write(
          `\n✓ Successfully authenticated with Payghaam!\n` +
            `Project: ${tokenData.project_id}\n` +
            `Access: ${tokenData.scope === "mcp:write" ? "read and draft" : "read only (run \`login --write\` to allow drafting)"}\n` +
            `Credentials saved to: ${getCredentialsPath()}\n\n` +
            `You can now use Claude Desktop or Cursor IDE with zero manual configuration.\n`,
        );
        resolve();
      } catch (err) {
        server.close();
        reject(err);
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const redirectUri = `http://127.0.0.1:${port}/callback`;

      const authUrl =
        `${dashboardUrl}/oauth/authorize` +
        `?client_id=payghaam-cli` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code` +
        `&code_challenge=${encodeURIComponent(codeChallenge)}` +
        `&code_challenge_method=S256` +
        `&state=${encodeURIComponent(state)}` +
        `&scope=${encodeURIComponent(options.write ? "mcp mcp:write" : "mcp")}`;

      process.stdout.write(
        `Opening your browser to authorize Payghaam MCP...\n` +
          `If the browser does not open automatically, visit this URL:\n\n` +
          `  ${authUrl}\n\n` +
          `Waiting for authorization...\n`,
      );

      openBrowser(authUrl);
    });

    server.on("error", (err) => {
      reject(err);
    });
  });
}

export async function runLogoutFlow(): Promise<void> {
  const creds = readCredentials();
  if (creds?.refreshToken) {
    // To the issuer, whatever PAYGHAAM_API_URL says now.
    await fetch(`${normalizeApiUrl(creds.apiUrl)}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: creds.refreshToken, token_type_hint: "refresh_token" }),
      redirect: "error",
    }).catch(() => undefined);
  }
  clearCredentials();
  process.stdout.write("✓ Logged out. Stored credentials removed.\n");
}
