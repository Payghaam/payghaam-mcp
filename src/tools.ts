import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  PayghaamApiError,
  type EventProperty,
  type EventReadiness,
  type JourneySettings,
  type PayghaamClient,
  type Platform,
} from "./client.js";
import { SessionError } from "./session.js";
import { PLAN_SCHEMA_DOC } from "./plan-schema.js";

const PLATFORMS = ["FLUTTER", "ANDROID", "IOS", "REACT_NATIVE", "WEB"] as const;

/**
 * Behaviour hints for the client, per the MCP spec.
 *
 * Unannotated tools are assumed write-capable and destructive, so without these
 * a client would prompt for confirmation before merely listing journeys. They
 * are hints for presentation only — never a security boundary. What an MCP key
 * can actually reach is enforced server-side by the key type, and stays true
 * whatever this file claims.
 *
 * `openWorldHint` is false throughout: every call resolves against one project
 * in one API, which is a closed domain even though its contents change.
 */
const READS = { readOnlyHint: true, openWorldHint: false } as const;

/**
 * Additive and idempotent: it only ever upserts event definitions, never
 * deletes, and never downgrades an event the app is already sending. Declaring
 * the same names twice leaves the same state, so a client is free to retry.
 */
const DECLARE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Additive — it only ever creates a new draft, never touches an existing
 * journey — but not idempotent: calling twice makes two drafts. Clients should
 * confirm rather than retry silently.
 */
const DRAFT = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/**
 * The opposite shape from `DRAFT`: this one only ever touches a journey that
 * already exists, and it replaces its plan wholesale rather than layering
 * something new on — so it is destructive (the previous plan is gone) but
 * idempotent (submitting the same plan twice leaves the same result, unlike
 * create making a second draft).
 */
const EDIT_DRAFT = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Creates, or overwrites when given an existing id. Destructive because of the
 * second case: the previous copy is gone, and for an email template a journey
 * linked to it sends the new one from its next message.
 */
const SAVE_OR_REPLACE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

/**
 * Inputs for the template tools. The API reads all of these from `plan`, with
 * only `templateId` beside it; `templateArgs` does that wrapping. Sending them
 * flat is what once made every template proposal and save fail.
 *
 * Blocks pass unknown keys through so the API, which owns the format, is the
 * one to reject them. Stripping here would drop a typo without a word.
 */
const EMAIL_TEMPLATE_INPUT = {
  name: z.string().describe("Template name, at least 2 characters"),
  subject: z.string().describe("Email subject line"),
  preheader: z.string().optional().describe("Inbox preview text shown after the subject"),
  blocks: z
    .array(
      z
        .object({
          type: z.enum(["heading", "text", "button", "image", "divider", "spacer", "columns"]),
          text: z.string().optional().describe("heading, text, button. Supports {{ tag.x }}; text allows markdown links"),
          level: z.enum(["h1", "h2", "h3"]).optional().describe("heading only, default h1"),
          align: z.enum(["left", "center", "right"]).optional(),
          color: z.string().optional().describe("Hex, for heading, text or divider"),
          url: z.string().optional().describe("Link for a button (required), or the picture for an image"),
          backgroundColor: z.string().optional().describe("Hex, button only. Omit for the brand colour"),
          alt: z.string().optional().describe("image only"),
          href: z.string().optional().describe("Link wrapping an image"),
          height: z.number().optional().describe("spacer only, 4 to 160 pixels"),
          leftHeadline: z.string().optional().describe("columns only"),
          leftBody: z.string().optional().describe("columns only"),
          rightHeadline: z.string().optional().describe("columns only"),
          rightBody: z.string().optional().describe("columns only"),
        })
        .passthrough(),
    )
    .min(1)
    .describe("The email, top to bottom. An unsubscribe line is added if you leave it out"),
  fontFamily: z
    .enum([
      "MODERN_SANS",
      "BOOK_SANS",
      "ORGANIC_SANS",
      "GEOMETRIC_SANS",
      "HEAVY_SANS",
      "ROUNDED_SANS",
      "MODERN_SERIF",
      "BOOK_SERIF",
      "MONOSPACE",
    ])
    .optional(),
  canvasColor: z.string().optional().describe("Hex background of the email"),
  backdropColor: z.string().optional().describe("Hex colour around the email"),
  textColor: z.string().optional().describe("Default hex text colour"),
  templateId: z.string().optional().describe("Existing template to replace. Omit to create a new one"),
};

const MESSAGE_TEMPLATE_INPUT = {
  name: z.string(),
  channel: z.enum(["PUSH", "SMS"]).describe("Cannot be changed on an existing template"),
  content: z.object({
    title: z.string().optional().describe("PUSH only"),
    body: z.string(),
    url: z.string().optional().describe("Link opened on tap"),
  }),
  templateId: z.string().optional().describe("Existing template to replace. Omit to create a new one"),
};

function templateArgs({ templateId, ...plan }: { templateId?: string } & Record<string, unknown>) {
  return { plan, ...(templateId ? { templateId } : {}) };
}

/** Fields are spelled out because an agent cannot use a goal it is never told about. */
const CAMPAIGN_PLAN = z
  .object({
    name: z.string().optional().describe("Required for a new campaign"),
    channel: z.enum(["PUSH", "EMAIL", "SMS"]).optional().describe("Required for a new campaign"),
    content: z
      .record(z.unknown())
      .optional()
      .describe(
        "Required for a new campaign. PUSH: title and body. SMS: body. EMAIL depends on list_channels' email write mode: for design, a templateId from list_email_templates is enough, and a subject you add wins over the template's; for sendgrid or webhook, give subject, body and remoteTemplateId, the provider's own template id. To use a push or SMS template, copy its content from get_message_template.",
      ),
    audience: z
      .record(z.unknown())
      .optional()
      .describe("Required for a new campaign. { all: true }, or { segmentId } from list_segments, or { subscriberIds: [...] }"),
    variants: z
      .array(z.record(z.unknown()))
      .nullable()
      .optional()
      .describe("A/B test: two or more of { id, name, weight, content }, weights adding up to 100. When revising, pass the whole list and keep each existing id"),
    conversionEventName: z
      .string()
      .nullable()
      .optional()
      .describe("The campaign's goal: the event that counts as converting, from list_event_names"),
    conversionWindowHours: z
      .number()
      .optional()
      .describe("Hours after the send that a conversion still counts, 1 to 720. Default 72"),
    conversionValueProperty: z
      .string()
      .optional()
      .describe("Numeric property of the goal event to sum as revenue, e.g. total"),
  })
  .passthrough();

const CAMPAIGN_EDIT_ID = z
  .string()
  .optional()
  .describe(
    "Omit for a new campaign. Pass a draft's id to revise it: whatever the plan leaves out keeps its current value, and null removes a content field, the variants or conversionEventName",
  );

function campaignArgs({ campaignId, plan }: { campaignId?: string; plan: unknown }) {
  return { plan, ...(campaignId ? { campaignId } : {}) };
}

/**
 * Register everything the agent can do.
 *
 * The split of labour is the point: we supply what the product is waiting for,
 * and the agent — which has the repo, the imports, the type checker and the
 * test suite — decides where in the code that belongs. We deliberately do not
 * try to tell it where to put the call.
 */
export function registerTools(server: McpServer, client: PayghaamClient): void {
  // The plan format lives in a resource rather than a tool description: it is
  // long, it is only needed when someone is actually drafting, and a tool
  // description is paid for on every tools/list by every session.
  server.registerResource(
    "journey-plan-schema",
    "payghaam://journey-plan-schema",
    {
      title: "Journey plan format",
      description:
        "How to write a journey plan for create_journey_draft, with a worked example.",
      mimeType: "text/markdown",
    },
    () => ({
      contents: [
        {
          uri: "payghaam://journey-plan-schema",
          mimeType: "text/markdown",
          text: PLAN_SCHEMA_DOC,
        },
      ],
    }),
  );

  server.registerTool(
    "list_expected_events",
    {
      title: "List events the app doesn't send yet",
      description:
        "Events that this project's journeys wait on but which have never arrived from the app. Each one is a step where users currently get stuck forever. Start here.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const events = await client.expectedEvents();
        if (events.length === 0) {
          return "Every event this project's journeys depend on is already arriving. There is nothing to instrument.";
        }
        return events
          .map((event) => {
            const journeys = event.neededBy.map((j) => j.journeyName).join(", ");
            /*
             * An arriving event with a missing property is a different job from
             * a missing event, and saying "not in the code anywhere" about one
             * sends the agent to add a tracking call that already exists. What
             * it needs is one more field on the call that is already there.
             */
            const state =
              event.status === "OBSERVED"
                ? `arriving, but without ${event.missingProperties?.join(", ")} — a journey filters on ${
                    (event.missingProperties?.length ?? 0) === 1 ? "that property" : "those properties"
                  }, so every one of these events is turned away. Add ${
                    (event.missingProperties?.length ?? 0) === 1 ? "it" : "them"
                  } to the existing call; do not add a new event`
                : event.status === "DECLARED"
                  ? "already added to the code, but nothing has arrived yet — the build may not have shipped"
                  : "not in the code anywhere";
            return `${event.name}\n  needed by: ${journeys || "no active journey"}\n  status: ${state}`;
          })
          .join("\n\n");
      }),
  );

  server.registerTool(
    "list_event_properties",
    {
      title: "List event properties the app already sends",
      description:
        "The property keys this project's events actually carry, and the type each arrives as. Use this when a journey needs a property it is not getting, to see what the event does send today and what the key should be called. Types matter as much as names: the journey engine compares strictly, so a number sent as a string is a filter that never matches and never errors.",
      inputSchema: {
        eventName: z
          .string()
          .optional()
          .describe("Narrow to one event. Omit for every event in the project."),
      },
      annotations: READS,
    },
    async ({ eventName }) =>
      run(async () => {
        const properties = await client.properties(eventName);
        if (properties.length === 0) {
          return eventName
            ? `No properties have been seen on "${eventName}" yet. Either the event carries none, or it has not arrived since the project started cataloguing them.`
            : "No event properties have been catalogued for this project yet.";
        }
        return formatProperties(properties);
      }),
  );

  server.registerTool(
    "list_journeys",
    {
      title: "List journeys",
      description:
        "Every active journey in this project and the events each one depends on.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const journeys = await client.journeys();
        if (journeys.length === 0) return "This project has no journeys yet.";
        return journeys
          .map((j) => `${j.name} (${j.status})\n  id: ${j.id}\n  events: ${j.events.join(", ") || "none"}`)
          .join("\n\n");
      }),
  );

  server.registerTool(
    "describe_journey",
    {
      title: "Describe a journey",
      description:
        "What one journey does, step by step in plain English, plus the state of every event it needs. Use this to understand what a missing event actually blocks before deciding where to track it.",
      inputSchema: {
        journeyId: z.string().describe("From list_journeys."),
      },
      annotations: READS,
    },
    async ({ journeyId }) =>
      run(async () => {
        const journey = await client.journey(journeyId);
        const steps = journey.steps.map((s, i) => `  ${i + 1}. ${s.detail}`).join("\n");
        return [
          `${journey.name} (${journey.status})`,
          "",
          "What happens:",
          steps || "  (no steps)",
          "",
          "Settings:",
          formatSettings(journey),
          "",
          `Events (${journey.ready}/${journey.total} arriving):`,
          formatReadiness(journey.events),
          "",
          journey.status === "DRAFT"
            ? "This is a draft — update_journey_draft can revise it."
            : "Not a draft, so update_journey_draft cannot touch it.",
        ].join("\n");
      }),
  );

  server.registerTool(
    "generate_event_constants",
    {
      title: "Generate typed event constants",
      description:
        "The generated constants file for this project's events, in the language you ask for. Write it into the repo and call the constants instead of string literals — event matching is exact, so a typo is a journey that silently never advances. Regenerating produces an identical file.",
      inputSchema: {
        platform: z.enum(PLATFORMS).describe("The language to generate for."),
        packageName: z
          .string()
          .optional()
          .describe(
            "Android only. The package of the directory you're writing the file into, e.g. com.acme.wallet.",
          ),
        events: z
          .array(z.string())
          .optional()
          .describe("Restrict to these events. Omit for every event the project is waiting on."),
      },
      annotations: READS,
    },
    async ({ platform, packageName, events }) =>
      run(async () => {
        const result = await client.constants({
          platform: platform as Platform,
          packageName,
          events,
        });
        if (!result.content) return result.note ?? "Nothing to generate.";
        return [
          `Suggested path: ${result.path} (put it wherever this repo's source actually lives)`,
          result.note ? `Note: ${result.note}` : "",
          "",
          result.content,
        ]
          .filter(Boolean)
          .join("\n");
      }),
  );

  server.registerTool(
    "mark_events_declared",
    {
      title: "Report events as added to the code",
      description:
        "Call this once you have actually written the tracking calls. It tells the dashboard the events exist in the app but haven't arrived yet, which distinguishes 'nobody has done this' from 'done, waiting on a release'. Do not call it for events you only planned to add.",
      inputSchema: {
        events: z
          .array(z.string())
          .min(1)
          .describe("The event names you added tracking calls for."),
      },
      annotations: DECLARE,
    },
    async ({ events }) =>
      run(async () => {
        const readiness = await client.declare(events);
        return [
          `Recorded ${events.length} event(s) as present in the app's code.`,
          "",
          formatReadiness(readiness),
          "",
          "These flip to arriving on their own once a build ships and real users hit those paths. Nothing else to do in the dashboard.",
        ].join("\n");
      }),
  );

  server.registerTool(
    "create_journey_draft",
    {
      title: "Draft a journey",
      description:
        "Create a DRAFT journey from a plan. Read the payghaam://journey-plan-schema resource first — it has the format and a worked example. The draft sends nothing; a person reviews and activates it in the dashboard, and it is labelled there as machine-written. Requires an author key (ek_mcpa_). If the plan is invalid you get the specific problems back and can fix and retry. To revise a draft you already created, use update_journey_draft instead of creating a second one.",
      inputSchema: {
        plan: z
          .record(z.unknown())
          .describe("A journey plan object, per payghaam://journey-plan-schema."),
      },
      annotations: DRAFT,
    },
    async ({ plan }) =>
      run(async () => {
        const journey = await client.createDraft(plan);
        return [
          `Created draft "${journey.name}" (${journey.id}).`,
          "",
          "What it does:",
          journey.steps.map((s, i) => `  ${i + 1}. ${s.detail}`).join("\n") || "  (no steps)",
          "",
          "Settings:",
          formatSettings(journey),
          "",
          journey.warnings.length ? `Warnings:\n${journey.warnings.map((w) => `  - ${w}`).join("\n")}\n` : "",
          "Events it depends on:",
          formatReadiness(journey.events),
          "",
          "It is a draft and will not send anything until someone activates it in the dashboard. Tell the developer to review it there.",
        ]
          .filter((line) => line !== "")
          .join("\n");
      }),
  );

  server.registerTool(
    "update_journey_draft",
    {
      title: "Revise a draft journey",
      description:
        "Recompile a plan onto a journey you already drafted, replacing its steps and settings entirely — this is not a partial patch, so the plan must be complete, not just the part you're changing. Call describe_journey first to see the current settings, goals and steps, then submit the full plan with your changes: a goal you leave out is removed. Only works while the journey is still DRAFT: once a person activates it in the dashboard, this refuses (409) rather than silently rewriting something already running for real users. Requires an author key (ek_mcpa_).",
      inputSchema: {
        journeyId: z.string().describe("From list_journeys or the id returned by create_journey_draft."),
        plan: z
          .record(z.unknown())
          .describe("The complete, replacement journey plan object, per payghaam://journey-plan-schema."),
      },
      annotations: EDIT_DRAFT,
    },
    async ({ journeyId, plan }) =>
      run(async () => {
        const journey = await client.updateDraft(journeyId, plan);
        return [
          `Updated draft "${journey.name}" (${journey.id}).`,
          "",
          "What it does now:",
          journey.steps.map((s, i) => `  ${i + 1}. ${s.detail}`).join("\n") || "  (no steps)",
          "",
          "Settings:",
          formatSettings(journey),
          "",
          journey.warnings.length ? `Warnings:\n${journey.warnings.map((w) => `  - ${w}`).join("\n")}\n` : "",
          "Events it depends on:",
          formatReadiness(journey.events),
          "",
          "Still a draft — nothing sends until someone activates it in the dashboard.",
        ]
          .filter((line) => line !== "")
          .join("\n");
      }),
  );

  server.registerTool(
    "get_project_context",
    {
      title: "Project overview",
      description:
        "Which Payghaam project this key belongs to and whether anything needs instrumenting.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const context = await client.context();
        return [
          `Project: ${context.project}`,
          `Journeys: ${context.journeys}`,
          context.summary,
        ].join("\n");
      }),
  );

  // ── Extended Copilot Tools: Overview, Channels, Webhooks, Issues ──

  server.registerTool(
    "get_project_overview",
    {
      title: "Project overview and delivery metrics",
      description:
        "Delivery totals for the last 24h, rolling 30-day MAU, active campaigns, and open delivery or configuration issues.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "project_overview");
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "list_channels",
    {
      title: "List configured channels",
      description:
        "Whether push, email and SMS are enabled for this project, and how its email is written (design, sendgrid or webhook). Only design email layouts when the mode is design; save_email_template is refused otherwise.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_channels");
        const channels = (data.channels ?? {}) as Record<string, unknown>;
        const lines = Object.entries(channels).map(([ch, enabled]) => {
          // The API sends plain booleans. This once read `.enabled` off them, which
          // is undefined on a boolean, so every channel was reported as Disabled.
          // Refuse any other shape rather than guess a state from it.
          if (typeof enabled !== "boolean") {
            throw new Error(`Unexpected state for channel "${ch}": ${JSON.stringify(enabled)}`);
          }
          return `- **${ch}**: ${enabled ? "Enabled" : "Disabled"}`;
        });
        if (!lines.length) return "No channels configured.";
        // Without this an agent designs a layout for a project that sends provider
        // templates, and only learns it was wasted when the save is refused.
        if (data.emailWriteMode !== undefined) {
          lines.push("", `Email write mode: ${String(data.emailWriteMode)}`);
        }
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "list_webhook_connections",
    {
      title: "List custom webhook integrations",
      description: "Custom webhook integrations configured for this project.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_webhook_connections");
        const connections = (data.connections ?? []) as Array<{ id: string; name: string; method: string; url: string; enabled?: boolean }>;
        if (!connections.length) return "No webhook connections configured.";
        return connections
          .map((c) => `- ${c.name} (${c.method} ${c.url}) [id: ${c.id}]${c.enabled === false ? " — paused" : ""}`)
          .join("\n");
      }),
  );

  server.registerTool(
    "save_webhook_connection",
    {
      title: "Create a webhook connection",
      description:
        "Create a webhook connection that journeys can call from a webhook step. It is created paused and sends nothing until an admin enables it on the Webhooks page in the dashboard, where they also add any secret headers. Never ask for or pass a credential. Confirm the address with the user first. Needs a browser sign-in with write access by a project admin; API keys are refused. Cannot change an existing connection.",
      inputSchema: {
        name: z.string().describe("Short name shown in the dashboard"),
        url: z.string().describe("https address, with no username, password or token in it"),
        method: z.enum(["POST", "PUT", "PATCH", "GET", "DELETE"]).optional().describe("Default POST"),
        bodyTemplate: z
          .string()
          .optional()
          .describe(
            'JSON body. Pipe values through json and do not quote them: {"id": {{ externalId | json }}, "plan": {{ tag.plan | json }}, "total": {{ event.total | json }}}',
          ),
      },
      annotations: DRAFT,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "save_webhook_connection", args);
        const warnings = (data.warnings ?? []) as string[];
        return [
          `Created webhook connection "${data.name}" (id: ${data.connectionId}). It is paused.`,
          ...warnings.map((w) => `Warning: ${w}`),
          "Tell the user that an admin has to add any secret headers and enable it on the Webhooks page before it sends anything.",
        ].join("\n");
      }),
  );

  server.registerTool(
    "list_issues",
    {
      title: "List open delivery and configuration issues",
      description: "Open delivery and channel issues for this project — failed credentials, bounces, provider outages.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_issues");
        const issues = (data.issues ?? []) as Array<{ id: string; title: string; severity: string; channel?: string; count: number }>;
        if (!issues.length) return "No open issues found.";
        return issues
          .map((i) => `[${i.severity}] ${i.title}${i.channel ? ` (channel: ${i.channel})` : ""} — count: ${i.count} (id: ${i.id})`)
          .join("\n");
      }),
  );

  // ── Campaigns ──

  server.registerTool(
    "list_campaigns",
    {
      title: "List campaigns",
      description: "Campaigns in this project, newest first, with status, channel, and scheduled/sent times.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_campaigns");
        const campaigns = (data.campaigns ?? []) as Array<{ id: string; name: string; channel: string; status: string; sentAt?: string }>;
        if (!campaigns.length) return "No campaigns found.";
        return campaigns
          .map((c) => `- **${c.name}** [${c.status}] (${c.channel}) — id: ${c.id}${c.sentAt ? ` (sent: ${c.sentAt})` : ""}`)
          .join("\n");
      }),
  );

  server.registerTool(
    "get_campaign",
    {
      title: "Get campaign detail",
      description:
        "One campaign's channel, content, goal and audience. Call this before revising a draft with save_campaign_draft.",
      inputSchema: { campaignId: z.string().describe("From list_campaigns") },
      annotations: READS,
    },
    async ({ campaignId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "get_campaign", { campaignId });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "get_campaign_analytics",
    {
      title: "Get campaign analytics",
      description: "Send / deliver / open / click / fail counts and rates for one campaign.",
      inputSchema: {
        campaignId: z.string().describe("The ID of the campaign to inspect"),
      },
      annotations: READS,
    },
    async ({ campaignId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "campaign_analytics", { campaignId });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "propose_campaign",
    {
      title: "Preview / propose a one-shot campaign",
      description: "Preview a one-shot campaign, or changes to a draft, without saving. Checks channels and reports audience size.",
      inputSchema: {
        plan: CAMPAIGN_PLAN,
        campaignId: CAMPAIGN_EDIT_ID,
      },
      annotations: READS,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "propose_campaign", campaignArgs(args));
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "save_campaign_draft",
    {
      title: "Save a campaign as DRAFT",
      description: "Save a new campaign as DRAFT, or revise a draft by passing campaignId. It sends nothing. Sending is confirmed in dashboard. Requires write access.",
      inputSchema: {
        plan: CAMPAIGN_PLAN,
        campaignId: CAMPAIGN_EDIT_ID,
      },
      annotations: SAVE_OR_REPLACE,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "save_campaign", campaignArgs(args));
        return `Campaign draft saved: ID ${data.campaignId} (status: ${data.status})`;
      }),
  );

  // ── Templates ──

  server.registerTool(
    "list_email_templates",
    {
      title: "List email templates",
      description: "Designed email templates defined in this project.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_email_templates");
        const templates = (data.templates ?? []) as Array<{ id: string; name: string; subject?: string; updatedAt?: string }>;
        if (!templates.length) return "No email templates found.";
        return templates.map((t) => `- **${t.name}** [id: ${t.id}]${t.subject ? ` — Subject: "${t.subject}"` : ""}`).join("\n");
      }),
  );

  server.registerTool(
    "get_email_template",
    {
      title: "Get email template detail",
      description: "An email template's name, subject and blocks with their full text. Colours, spacing and block types other than those save_email_template takes are not described, so replacing a template designed in the dashboard loses them: tell the user first.",
      inputSchema: {
        templateId: z.string().describe("The template ID from list_email_templates"),
      },
      annotations: READS,
    },
    async ({ templateId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "get_email_template", { templateId });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "propose_email_template",
    {
      title: "Preview / propose changes to an email template",
      description: "Compile and preview email template changes without saving.",
      inputSchema: EMAIL_TEMPLATE_INPUT,
      annotations: READS,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "propose_email_template", templateArgs(args));
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "save_email_template",
    {
      title: "Save an email template",
      description: "Create an email template, or replace one by passing templateId. Replacing swaps the whole template, and live journeys linked to it send the new version, so confirm with the user first. Only for projects whose email write mode is design. Requires write access.",
      inputSchema: EMAIL_TEMPLATE_INPUT,
      annotations: SAVE_OR_REPLACE,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "save_email_template", templateArgs(args));
        return `Email template saved: ID ${data.templateId}`;
      }),
  );

  server.registerTool(
    "list_message_templates",
    {
      title: "List push/SMS message templates",
      description: "Designed push and SMS message templates in this project.",
      inputSchema: {
        channel: z.enum(["PUSH", "SMS"]).optional().describe("Filter by channel (PUSH or SMS)"),
      },
      annotations: READS,
    },
    async ({ channel }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_message_templates", channel ? { channel } : {});
        const templates = (data.templates ?? []) as Array<{ id: string; name: string; channel: string; content?: { title?: string; body: string } }>;
        if (!templates.length) return "No message templates found.";
        return templates
          .map((t) => `- **${t.name}** (${t.channel}) [id: ${t.id}]${t.content?.body ? `: "${t.content.body.slice(0, 60)}..."` : ""}`)
          .join("\n");
      }),
  );

  server.registerTool(
    "get_message_template",
    {
      title: "Get push/SMS message template",
      description: "Inspect a message template by ID.",
      inputSchema: {
        templateId: z.string().describe("The template ID"),
      },
      annotations: READS,
    },
    async ({ templateId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "get_message_template", { templateId });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "propose_message_template",
    {
      title: "Preview / propose a message template",
      description: "Preview push or SMS message template rendering with personalization fields.",
      inputSchema: MESSAGE_TEMPLATE_INPUT,
      annotations: READS,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "propose_message_template", templateArgs(args));
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "save_message_template",
    {
      title: "Save a push/SMS message template",
      description: "Create a push/SMS message template, or replace one by passing templateId. Messages that already copied its content do not change. Requires write access.",
      inputSchema: MESSAGE_TEMPLATE_INPUT,
      annotations: SAVE_OR_REPLACE,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "save_message_template", templateArgs(args));
        return `Message template saved: ID ${data.templateId} (${data.name}, ${data.channel})`;
      }),
  );

  // ── Deliveries ──

  server.registerTool(
    "list_recent_deliveries",
    {
      title: "List recent deliveries",
      description: "Recent message delivery attempts with status, channel, and error hints.",
      inputSchema: {
        subscriberId: z.string().optional().describe("Filter by subscriber ID"),
        status: z.enum(["QUEUED", "SENT", "DELIVERED", "OPENED", "CLICKED", "FAILED", "BOUNCED", "UNSUBSCRIBED"]).optional(),
      },
      annotations: READS,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_recent_deliveries", args);
        const items = (data.items ?? []) as Array<{ id: string; status: string; channel: string; messageTitle?: string; error?: string; hint?: string }>;
        if (!items.length) return "No deliveries found.";
        return items
          .map((d) => `- [${d.status}] ${d.channel}: ${d.messageTitle ?? "Message"} (id: ${d.id})${d.hint ? ` — Hint: ${d.hint}` : ""}`)
          .join("\n");
      }),
  );

  server.registerTool(
    "explain_delivery",
    {
      title: "Explain delivery failure or status",
      description: "Timeline and actionable diagnosis for why a specific message delivery failed, bounced, or is queued.",
      inputSchema: {
        deliveryId: z.string().describe("The delivery ID"),
      },
      annotations: READS,
    },
    async ({ deliveryId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "explain_delivery", { deliveryId });
        return JSON.stringify(data, null, 2);
      }),
  );

  // ── Audience, Subscribers & Subscriptions ──

  server.registerTool(
    "get_subscriber",
    {
      title: "Inspect subscriber profile",
      description: "Look up a subscriber by email, phone, externalId, or subscriber ID to view attributes and channels.",
      inputSchema: {
        query: z.string().describe("Email, phone, externalId, or subscriber ID to find"),
      },
      annotations: READS,
    },
    async ({ query }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "get_subscriber", { query });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "list_segments",
    {
      title: "List audience segments",
      description: "Audience segments defined in this project. Use returned IDs for campaign or journey audience targeting.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_segments");
        const segments = (data.segments ?? []) as Array<{ id: string; name: string }>;
        if (!segments.length) return "No audience segments defined.";
        return segments.map((s) => `- **${s.name}** [id: ${s.id}]`).join("\n");
      }),
  );

  server.registerTool(
    "list_subscriptions",
    {
      title: "List subscriptions",
      description: "Subscriptions in this project (channels and device push tokens). Filter by type (EMAIL, SMS, IOS_PUSH, ANDROID_PUSH, WEB_PUSH) or search by subscriber/token/externalId.",
      inputSchema: {
        type: z.string().optional().describe("Filter by subscription type: EMAIL, SMS, IOS_PUSH, ANDROID_PUSH, WEB_PUSH"),
        search: z.string().optional().describe("Search text: subscription ID, external ID, email, or phone"),
        limit: z.number().optional().describe("Max items to return (default 20, max 100)"),
      },
      annotations: READS,
    },
    async (args) =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_subscriptions", args);
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "get_subscription",
    {
      title: "Get subscription details",
      description: "Details for one subscription by ID: type, status, subscriber, and recent delivery attempts.",
      inputSchema: {
        subscriptionId: z.string().describe("The ID of the subscription"),
      },
      annotations: READS,
    },
    async ({ subscriptionId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "get_subscription", { subscriptionId });
        return JSON.stringify(data, null, 2);
      }),
  );

  // ── Journeys & Events Parity ──

  server.registerTool(
    "check_journey_readiness",
    {
      title: "Check journey readiness",
      description: "Readiness check for a journey — verifies all needed events and properties are arriving.",
      inputSchema: {
        journeyId: z.string().describe("The journey ID"),
      },
      annotations: READS,
    },
    async ({ journeyId }) =>
      run(async () => {
        const data = await callToolOrThrow(client, "check_journey_readiness", { journeyId });
        return JSON.stringify(data, null, 2);
      }),
  );

  server.registerTool(
    "list_event_names",
    {
      title: "List received event names",
      description: "Events this project has actually received in the last 90 days, most frequent first.",
      inputSchema: {},
      annotations: READS,
    },
    async () =>
      run(async () => {
        const data = await callToolOrThrow(client, "list_event_names");
        const events = (data.events ?? []) as Array<{ name: string; count?: number; lastSeenAt?: string }>;
        if (!events.length) return "No events received in the last 90 days.";
        return events.map((e) => `- ${e.name}${e.count ? ` (${e.count.toLocaleString()} times)` : ""}`).join("\n");
      }),
  );
}

async function callToolOrThrow(
  client: PayghaamClient,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await client.callTool(name, args);
  if (res.isError || !res.ok) {
    throw new PayghaamApiError(400, res.message ?? "Tool execution failed");
  }
  return (res.data ?? {}) as Record<string, unknown>;
}

/**
 * The settings a plan controls beyond its steps — entry audience, exit
 * condition, re-entry, activation window — printed as raw JSON.
 *
 * Deliberately not prose like `formatReadiness`: these are exactly the fields
 * `update_journey_draft` needs echoed back verbatim so the plan it submits can
 * reuse them, and paraphrasing here risks the agent writing back something
 * subtly different from what is actually stored.
 */
function formatSettings(journey: JourneySettings): string {
  const lines: string[] = [];
  if (journey.entryTrigger !== undefined) {
    lines.push(`entry: ${JSON.stringify(journey.entryTrigger)}`);
  }
  if (journey.entryAudience) lines.push(`entryAudience: ${JSON.stringify(journey.entryAudience)}`);
  if (journey.exitRule) lines.push(`exitOn (compiled as exitRule): ${JSON.stringify(journey.exitRule)}`);
  if (journey.goals) lines.push(`goals: ${JSON.stringify(journey.goals)}`);
  if (journey.reentry) lines.push(`reentry: ${JSON.stringify(journey.reentry)}`);
  if (journey.schedule) lines.push(`schedule: ${JSON.stringify(journey.schedule)}`);
  return lines.length
    ? lines.join("\n")
    : "  (defaults: no audience restriction beyond the trigger, runs to completion, no goals, no re-entry, no activation window)";
}

function formatReadiness(events: EventReadiness[]): string {
  if (events.length === 0) return "  (none)";
  return events
    .map((event) => {
      switch (event.status) {
        case "OBSERVED":
          if (event.missingProperties?.length) {
            // Arriving is not the same as working. Reporting only the count
            // here is what let a dead journey read as fully instrumented.
            return `  ${event.name} — arriving (${event.count.toLocaleString()}), but never carries ${event.missingProperties.join(", ")}, which a journey filters on — the filter turns every one away`;
          }
          return `  ${event.name} — arriving (${event.count.toLocaleString()} in the last 90 days)`;
        case "DECLARED":
          return `  ${event.name} — in the code, nothing received yet`;
        default:
          return `  ${event.name} — not sent by the app`;
      }
    })
    .join("\n");
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/**
 * Every tool returns text, and a failure is text too.
 *
 * Throwing across the MCP boundary gives the agent a stack trace it can do
 * nothing with. An error it can read — "your key is the wrong type" — is one it
 * can either fix or report to the developer sitting right there.
 */
async function run(fn: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: await fn() }] };
  } catch (err) {
    const message =
      err instanceof PayghaamApiError || err instanceof SessionError
        ? err.message
        : `Unexpected failure: ${String(err)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

/** Grouped by event, because a key only means something on the event it rides. */
function formatProperties(properties: EventProperty[]): string {
  const byEvent = new Map<string, EventProperty[]>();
  for (const property of properties) {
    byEvent.set(property.eventName, [...(byEvent.get(property.eventName) ?? []), property]);
  }
  return [...byEvent]
    .map(
      ([eventName, props]) =>
        `${eventName}\n${props
          .map((p) => `  ${p.key}: ${p.type.toLowerCase()}`)
          .join("\n")}`,
    )
    .join("\n\n");
}
