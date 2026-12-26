# Changelog

## Unreleased

- Renew a browser sign-in while the server is running. Tools used to stop with "Authentication failed" about an hour after the editor started.
- Several editors can share one sign-in. Renewing at the same time could sign one of them out.
- A failed renewal no longer removes the saved sign-in.
- Start without credentials instead of exiting, which editors showed as "Connection closed". Tools say how to sign in, and work once you have, without a restart.
- Send a saved sign-in only to the API it came from. After changing `PAYGHAAM_API_URL`, run `login --api-url <address>`.
- `logout` always revokes the sign-in with the API it came from, so it no longer takes `--api-url`.
- Harden the local page and browser launch used by `login`.

## 0.7.0

- `login --write` opens the consent screen on **Read and draft**, so a browser sign-in can save journey, campaign and template drafts without an `ek_mcpa_` key. The default sign-in is still read only.

## 0.6.0

- Fix `list_channels` reporting every channel as Disabled, whatever its real state. It now also reports the email write mode, and its description names only the channels it returns (push, email, SMS).
- Fix `propose_email_template`, `save_email_template`, `propose_message_template` and `save_message_template`, which the API refused every time. The email tools now take `blocks` instead of `doc`.
- Show the API's error message and each problem in a rejected plan, instead of raw JSON.
- `describe_journey` and the draft tools show a journey's goals, so revising a draft no longer drops them unseen.
- Document journey goals, campaign goals, and using a saved template in a journey or campaign.
- Add `save_webhook_connection` and a `webhook` journey step. Connections start paused until an admin enables them.
- `save_campaign_draft` and `propose_campaign` can revise a draft with `campaignId`, changing only what is passed. Add `get_campaign`.
- An email campaign can be made from a `templateId` alone.
- `get_email_template` and `describe_journey` return message text in full.

## 0.5.0

- Expanded tool catalog to full Copilot parity (33 tools total).
- Added Project Overview, Channels, Webhooks, and Issues discovery tools (`get_project_overview`, `list_channels`, `list_webhook_connections`, `list_issues`).
- Added Campaign listing, analytics, drafting, and proposal tools (`list_campaigns`, `get_campaign_analytics`, `propose_campaign`, `save_campaign_draft`).
- Added Template management for Email & Multi-Channel messaging (`list_email_templates`, `get_email_template`, `propose_email_template`, `save_email_template`, `list_message_templates`, `get_message_template`, `propose_message_template`, `save_message_template`).
- Added Delivery diagnostics and root-cause explanation (`list_recent_deliveries`, `explain_delivery`).
- Added Audience, Subscriber, and Subscription inspection (`get_subscriber`, `list_segments`, `list_subscriptions`, `get_subscription`).
- Added Journey readiness check and event names lookup (`check_journey_readiness`, `list_event_names`).

## 0.3.0

- Add OAuth 2.0 PKCE authentication (`payghaam-mcp login` and `payghaam-mcp logout`).
- Auto-refresh access tokens from `~/.payghaam/credentials.json`.
- Add Cursor Marketplace plugin manifest (`.cursor-plugin/plugin.json`).
- Add Smithery 1-click install manifest (`smithery.yaml`).

## 0.1.0

- Initial release: `get_project_context`, `list_expected_events`,
  `list_journeys`, `describe_journey`, `generate_event_constants`,
  `mark_events_declared`.
