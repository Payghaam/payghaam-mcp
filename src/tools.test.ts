import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import type { PayghaamClient } from "./client.js";
import { registerTools } from "./tools.js";

/** Call a tool over the protocol against a stubbed API client. */
async function callTool(api: Partial<PayghaamClient>, name: string, args: Record<string, unknown> = {}) {
  const server = new McpServer({ name: "test", version: "0" });
  registerTools(server, api as PayghaamClient);

  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const result = await client.callTool({ name, arguments: args });
  await client.close();

  const [first] = result.content as { text: string }[];
  return { text: first?.text, isError: result.isError };
}

function listChannels(data: Record<string, unknown>) {
  const api = { callTool: async () => ({ ok: true, data }) } as unknown as PayghaamClient;
  return callTool(api, "list_channels");
}

/** What a tool call puts on the wire to the API. */
async function sentBy(name: string, args: Record<string, unknown>) {
  const sent: unknown[] = [];
  const api = {
    callTool: async (tool: string, body: unknown) => {
      sent.push([tool, body]);
      return { ok: true, data: {} };
    },
  } as unknown as PayghaamClient;
  const { text, isError } = await callTool(api, name, args);
  expect(isError, text).toBeFalsy();
  return sent;
}

describe("list_channels", () => {
  it("reports the plain booleans the API sends", async () => {
    // The shape of `list_channels` in the API's ai/tools/registry.ts.
    const { text } = await listChannels({
      channels: { push: true, email: false, sms: true },
      emailWriteMode: "design",
    });
    expect(text).toBe("- **push**: Enabled\n- **email**: Disabled\n- **sms**: Enabled\n\nEmail write mode: design");
  });

  it("says when the project sends provider templates, not designed layouts", async () => {
    const { text } = await listChannels({ channels: { email: true }, emailWriteMode: "sendgrid" });
    expect(text).toContain("Email write mode: sendgrid");
  });

  it("errors on a shape it does not know instead of guessing", async () => {
    const { text, isError } = await listChannels({ channels: { push: { enabled: true } } });
    expect(isError).toBe(true);
    expect(text).toContain('Unexpected state for channel "push"');
  });
});

describe("template tools", () => {
  const email = { name: "Welcome", subject: "Hi", blocks: [{ type: "heading", text: "Hello" }] };
  const push = { name: "Welcome", channel: "PUSH", content: { title: "Hi", body: "There" } };

  // The API reads `args.plan`; sent flat, every one of these was refused.
  it.each([
    ["propose_email_template", email],
    ["save_email_template", email],
    ["propose_message_template", push],
    ["save_message_template", push],
  ])("%s nests its fields under plan", async (name, args) => {
    expect(await sentBy(name, args)).toEqual([[name, { plan: args }]]);
    expect(await sentBy(name, { ...args, templateId: "tpl_1" })).toEqual([
      [name, { plan: args, templateId: "tpl_1" }],
    ]);
  });
});

describe("goals", () => {
  it("sends a campaign's goal through to the API", async () => {
    const plan = {
      name: "Sale",
      channel: "PUSH",
      content: { title: "Sale", body: "Today" },
      audience: { all: true },
      conversionEventName: "purchase",
      conversionWindowHours: 24,
    };
    expect(await sentBy("save_campaign_draft", { plan })).toEqual([["save_campaign", { plan }]]);
  });

  it("shows a journey's goals, which a revised plan has to repeat", async () => {
    const goals = [{ kind: "event", eventName: "purchase", windowDays: 7, exitOnConversion: true }];
    const journey = { id: "j1", name: "Win back", status: "DRAFT", steps: [], events: [], ready: 0, total: 0, goals };
    const { text } = await callTool({ journey: async () => journey }, "describe_journey", { journeyId: "j1" });
    expect(text).toContain(`goals: ${JSON.stringify(goals)}`);
  });
});

describe("campaign drafts", () => {
  it("revises a draft with only the fields that change", async () => {
    const plan = { content: { title: "New" }, conversionEventName: null };
    expect(await sentBy("save_campaign_draft", { campaignId: "c1", plan })).toEqual([
      ["save_campaign", { plan, campaignId: "c1" }],
    ]);
  });
});

describe("save_webhook_connection", () => {
  it("says the connection is paused and who can enable it", async () => {
    const api = {
      callTool: async () => ({ ok: true, data: { name: "CRM", connectionId: "wh1", warnings: ["Careful"] } }),
    } as unknown as PayghaamClient;
    const { text } = await callTool(api, "save_webhook_connection", { name: "CRM", url: "https://x.example.com" });
    expect(text).toMatch(/wh1.*paused/);
    expect(text).toContain("Warning: Careful");
    expect(text).toMatch(/admin/);
  });
});
