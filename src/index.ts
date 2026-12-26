#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PayghaamClient } from "./client.js";
import { registerTools } from "./tools.js";
import { DEFAULT_API_URL, readCredentials, runLoginFlow, runLogoutFlow } from "./auth.js";
import { StoredSession } from "./session.js";

function getArgValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index !== -1 && index + 1 < process.argv.length) {
    return process.argv[index + 1];
  }
  return undefined;
}

async function main(): Promise<void> {
  const cmd = process.argv[2];

  if (cmd === "login") {
    const apiUrl = getArgValue("--api-url");
    const dashboardUrl = getArgValue("--dashboard-url");
    await runLoginFlow({ apiUrl, dashboardUrl, write: process.argv.includes("--write") });
    return;
  }

  if (cmd === "logout") {
    await runLogoutFlow();
    return;
  }

  const baseUrl = process.env.PAYGHAAM_API_URL?.trim() || DEFAULT_API_URL;
  const apiKey = process.env.PAYGHAAM_API_KEY?.trim();

  if (!apiKey && !readCredentials()) {
    // Not fatal. Exiting showed up in the editor as "Connection closed" with no
    // reason; running, every tool says to sign in, and works once that is done.
    // stderr, not stdout: stdout is the JSON-RPC channel and anything written
    // there that isn't a protocol message breaks the client's parser.
    process.stderr.write(
      "Not signed in to Payghaam yet.\n\n" +
        "  1. Run `npx -y @payghaam/mcp-server login` to sign in with your browser, OR\n" +
        "  2. Create an MCP key in the Payghaam dashboard under Project settings → Code, " +
        "then set PAYGHAAM_API_KEY in your MCP client config.\n",
    );
  }

  const client = new PayghaamClient({
    apiKey,
    session: apiKey ? undefined : new StoredSession(baseUrl),
    baseUrl,
  });

  const server = new McpServer({
    name: "payghaam",
    version: "0.2.0",
  });

  registerTools(server, client);

  await server.connect(new StdioServerTransport());
}

main().catch((err: unknown) => {
  process.stderr.write(`payghaam-mcp failed to start: ${String(err)}\n`);
  process.exit(1);
});
