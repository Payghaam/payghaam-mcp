import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StoredCredentials } from "./auth.js";
import { PayghaamClient } from "./client.js";
import { StoredSession } from "./session.js";

/** An API that rotates refresh tokens the way the real one does: once each. */
let api: Server;
let apiUrl: string;
let requests: string[];
let refresh: string;
let access: string;
let tokenStatus: number;

let home: string;
const realHome = process.env.HOME;
const file = () => join(home, ".payghaam", "credentials.json");
const save = (creds: Partial<StoredCredentials>) =>
  writeFileSync(
    file(),
    JSON.stringify({ accessToken: "at_0", refreshToken: "rt_0", expiresAt: Date.now() + 3_600_000, apiUrl, ...creds }),
  );
const saved = () => JSON.parse(readFileSync(file(), "utf8")) as StoredCredentials;
const renewals = () => requests.filter((r) => r === "/oauth/token").length;

beforeEach(async () => {
  requests = [];
  refresh = "rt_0";
  access = "at_0";
  tokenStatus = 200;
  let issued = 0;
  api = createServer((req, res) => {
    requests.push(req.url ?? "");
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/oauth/token") {
        if (tokenStatus !== 200) return reply(tokenStatus, {});
        if ((JSON.parse(raw) as { refresh_token: string }).refresh_token !== refresh) return reply(401, {});
        issued += 1;
        refresh = `rt_${issued}`;
        access = `at_${issued}`;
        // Slow enough that other processes arrive while this one is renewing.
        setTimeout(() => reply(200, { access_token: access, refresh_token: refresh, expires_in: 3600 }), 150);
        return;
      }
      if (req.headers.authorization !== `Bearer ${access}`) return reply(401, { message: "Invalid or expired token" });
      reply(200, { project: "Demo", journeys: 1, expectedEventCount: 0, summary: "ok" });
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

  home = mkdtempSync(join(tmpdir(), "payghaam-session-"));
  mkdirSync(join(home, ".payghaam"));
  process.env.HOME = home;
});

afterEach(() => {
  process.env.HOME = realHome;
  api.close();
  rmSync(home, { recursive: true, force: true });
});

describe("StoredSession", () => {
  it("renews a token that is about to expire, and saves the new one", async () => {
    save({ expiresAt: Date.now() + 1_000 });
    await expect(new StoredSession(apiUrl).accessToken()).resolves.toBe("at_1");
    expect(saved()).toMatchObject({ accessToken: "at_1", refreshToken: "rt_1", apiUrl });
    expect(existsSync(`${file()}.lock`)).toBe(false);
  });

  it("renews once and repeats the calls when the API refuses the token", async () => {
    save({});
    access = "something else";
    const client = new PayghaamClient({ session: new StoredSession(apiUrl), baseUrl: apiUrl });
    const results = await Promise.all([client.context(), client.context(), client.context()]);
    expect(results.map((r) => r.project)).toEqual(["Demo", "Demo", "Demo"]);
    expect(renewals()).toBe(1);
  });

  it("sends nothing to an address the sign-in did not come from", async () => {
    // Expiring, so this covers the refresh token as well as the access token.
    save({ apiUrl: "https://api.payghaam.com/api", expiresAt: Date.now() + 1_000 });
    const client = new PayghaamClient({ session: new StoredSession(apiUrl), baseUrl: apiUrl });
    await expect(client.context()).rejects.toThrow(/was not sent/);
    save({ apiUrl: undefined });
    await expect(client.context()).rejects.toThrow(/was not sent/);
    expect(requests).toEqual([]);
  });

  it("keeps the sign-in through an outage", async () => {
    tokenStatus = 503;
    save({ expiresAt: Date.now() + 30_000 });
    await expect(new StoredSession(apiUrl).accessToken()).resolves.toBe("at_0");
    save({ expiresAt: Date.now() - 1 });
    await expect(new StoredSession(apiUrl).accessToken()).rejects.toThrow(/still signed in/);
    expect(saved().refreshToken).toBe("rt_0");
  });

  it("asks for a new sign-in when the refresh token is refused, without deleting the file", async () => {
    save({ refreshToken: "rt_revoked", expiresAt: Date.now() - 1 });
    await expect(new StoredSession(apiUrl).accessToken()).rejects.toThrow(/mcp-server login/);
    expect(saved().refreshToken).toBe("rt_revoked");
  });

  it("takes over a lock left by a crashed process", async () => {
    save({ expiresAt: Date.now() - 1 });
    writeFileSync(`${file()}.lock`, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file()}.lock`, old, old);
    await expect(new StoredSession(apiUrl).accessToken()).resolves.toBe("at_1");
  });

  it("renews once between several editors", async () => {
    save({ expiresAt: Date.now() - 1 });
    const module = new URL("../dist/session.js", import.meta.url).href;
    const script = `const { StoredSession } = await import(${JSON.stringify(module)}); process.stdout.write(await new StoredSession(${JSON.stringify(apiUrl)}).accessToken());`;
    const editor = () =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          env: { ...process.env, HOME: home },
        });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
        child.on("close", () => resolve(out));
      });
    const tokens = await Promise.all(Array.from({ length: 5 }, editor));
    expect(tokens).toEqual(Array(5).fill("at_1"));
    expect(renewals()).toBe(1);
  }, 20_000);
});

describe("the server without a sign-in", () => {
  it("starts, says how to sign in, and works after login without a restart", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PAYGHAAM_API_URL: apiUrl };
    delete env.PAYGHAAM_API_KEY;
    const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url))], { env });
    const waiting = new Map<number, (text: string) => void>();
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const message = JSON.parse(line) as { id: number; result: { content?: { text: string }[] } };
        waiting.get(message.id)?.(message.result.content?.[0].text ?? "");
      }
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const call = (id: number, method: string, params: object) =>
      new Promise<string>((resolve) => {
        waiting.set(id, resolve);
        send({ id, method, params });
      });

    try {
      await call(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      });
      send({ method: "notifications/initialized" });
      const tool = { name: "get_project_context", arguments: {} };
      expect(await call(2, "tools/call", tool)).toMatch(/Not signed in to Payghaam.*mcp-server login/);
      save({});
      expect(await call(3, "tools/call", tool)).toContain("Demo");
    } finally {
      child.kill();
    }
  }, 15_000);
});
