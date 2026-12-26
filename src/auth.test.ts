import { describe, expect, it } from "vitest";
import { generatePkce, getCredentialsPath } from "./auth.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

describe("OAuth PKCE and auth helpers", () => {
  it("generates RFC 7636 compliant PKCE parameters", () => {
    const { codeVerifier, codeChallenge, state } = generatePkce();

    expect(codeVerifier).toBeDefined();
    expect(codeChallenge).toBeDefined();
    expect(state).toBeDefined();

    // Verifier should be high entropy (at least 43 chars base64url)
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);

    // Challenge must equal SHA256(verifier) in base64url
    const computed = createHash("sha256").update(codeVerifier).digest("base64url");
    expect(codeChallenge).toEqual(computed);
  });

  it("determines credentials path under home directory", () => {
    const credsPath = getCredentialsPath();
    expect(credsPath).toContain(".payghaam");
    expect(credsPath).toMatch(/credentials\.json$/);
  });
});

/**
 * Runs the built `login` command against a fake token endpoint, playing the
 * browser's part. HOME is temporary, so a developer's own sign-in is never
 * overwritten, and `open`/`xdg-open` are stubbed so no real browser appears.
 */
async function login(args: string[], grantedScope: string) {
  const home = mkdtempSync(join(tmpdir(), "payghaam-login-"));
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(home, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const api = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: "token",
        token_type: "Bearer",
        expires_in: 3600,
        project_id: "proj_1",
        scope: grantedScope,
      }),
    );
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));

  try {
    const apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const child = spawn(process.execPath, [entry, "login", ...args, "--api-url", apiUrl], {
      env: { ...process.env, HOME: home, PATH: `${home}${delimiter}${process.env.PATH ?? ""}` },
    });
    let output = "";
    let authorizeUrl: URL | undefined;
    let forgedReply: { status: number; body: string } | undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /(http\S+\/oauth\/authorize\S+)\s/.exec(output);
      if (match && !authorizeUrl) {
        authorizeUrl = new URL(match[1]);
        const callback = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
        callback.searchParams.set("code", "code");
        callback.searchParams.set("state", authorizeUrl.searchParams.get("state") ?? "");
        // What another open page could send while the person is deciding.
        const forged = new URL(callback.origin + callback.pathname);
        forged.searchParams.set("error", "<script>alert(1)</script>");
        forged.searchParams.set("state", "guess");
        void fetch(forged, { headers: { Connection: "close" } })
          .then(async (res) => {
            forgedReply = { status: res.status, body: await res.text() };
          })
          .then(() => fetch(callback, { headers: { Connection: "close" } }));
      }
    });
    const exitCode = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const saved = JSON.parse(readFileSync(join(home, ".payghaam", "credentials.json"), "utf8")) as {
      accessToken: string;
    };
    return { exitCode, output, scope: authorizeUrl?.searchParams.get("scope"), saved, forgedReply };
  } finally {
    api.close();
    rmSync(home, { recursive: true, force: true });
  }
}

describe("login", () => {
  it("asks for read only by default", async () => {
    const result = await login([], "mcp");
    expect(result.exitCode).toBe(0);
    expect(result.scope).toBe("mcp");
    expect(result.output).toContain("Access: read only");
    expect(result.saved.accessToken).toBe("token");
  });

  it("ignores a callback that is not from this sign-in", async () => {
    const result = await login([], "mcp");
    expect(result.forgedReply?.status).toBe(400);
    expect(result.forgedReply?.body).not.toContain("<script>");
    expect(result.exitCode).toBe(0);
  });

  it("asks for drafting with --write", async () => {
    const result = await login(["--write"], "mcp:write");
    expect(result.exitCode).toBe(0);
    expect(result.scope).toBe("mcp mcp:write");
    expect(result.output).toContain("Access: read and draft");
  });

  // The person can still choose read only on the consent screen.
  it("reports the access that was granted, not the access asked for", async () => {
    const result = await login(["--write"], "mcp");
    expect(result.output).toContain("Access: read only");
  });
});
