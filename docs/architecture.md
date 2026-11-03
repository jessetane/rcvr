# System Architecture

## Overview

This is a multi-tenant AI Interaction Management platform. It unifies real-time voice bots (ElevenLabs or Retell over Twilio SIP), bidirectional SMS messaging (Twilio + Gemini), dynamic schema extraction, Model Context Protocol (MCP) tooling, and a real-time collaborative single-page application (SPA) dashboard.

The backend processes telephony and messaging webhooks, orchestrates post-interaction structured schema extraction via Gemini, manages passwordless OTP authentication (Twilio Verify), broadcasts real-time updates over WebSocket RPC, and serves the agent dashboard.

---

## Authentication & Security

The platform implements a secure, passwordless OTP authentication flow:

1. **OTP Initiation:** The user enters their phone number. The backend verifies the user exists and is assigned to at least one agent team, then requests a 6-digit code via Twilio Verify.
2. **Verification:** The user submits the code. The backend validates it against Twilio Verify.
3. **Session Management:** On successful verification, a session is created in the `sessions` table storing `user_id`, `user_agent`, and `expires_at`.
4. **Authorization:** All API and WebSocket RPC endpoints enforce session validity and team-level permissions (`admin`, `staff`, `developer`).

---

## Multi-Tenancy & Data Isolation

The platform isolates all operations by agent/tenant:

- **Agents:** Each agent possesses a dedicated phone number, customizable system prompt, first message greeting, voice settings, extraction schema, and dedicated lifecycle/billing status (`draft`, `active`, `past_due`, `canceled`).
- **Users & Teams:** Users can belong to multiple agent teams with distinct roles (`admin`, `staff`, `developer`) and on-call statuses.
- **Subscriptions & Billing Isolation:** Stripe Customers are tied 1:1 to users (`users.stripe_customer_id`), while Stripe Subscriptions are tied directly to agents (`agents.stripe_subscription_id`). Only the current billing owner for an agent can open its Stripe Customer Portal, while other admins on the agent can view the current payer and take over billing under their own Stripe Customer account at any time.
- **Data Partitioning:** Interaction records, message event logs, and settings are strictly partitioned by `agent_id`.
- **Internal Tooling:** CLI tools in `bin/` automate agent provisioning, number acquisition, SIP trunk routing, and user management.

---

## Interaction Flows

### Voice Flow
```
1. Caller dials the agent's dedicated phone number
       ↓
2. Voice Provider (ElevenLabs / Retell) receives call via Twilio SIP trunk
   Maps to agent persona and pulls real-time context from initiation webhook
       ↓
3. Interactive Conversation
   LLM drives the dialogue using agent-specific context and rules
   Tools executed via Model Context Protocol (send_sms, list_sms, search_interactions)
       ↓
4. Call Terminates
   Bot delivers closing message and calls end_call()
   Voice provider posts post-interaction webhook to backend
       ↓
5. Backend Processing & Summarization
   Writes raw interaction and message logs to SQLite
   Invokes Gemini with conversation transcript and agent JSON extraction schema
   Writes structured extracted_data and timestamps to database
       ↓
6. Real-Time Dashboard
   Server event bus dispatches WebSocket update to connected team members
   Staff review structured summary, claim tasks, add notes, and resolve
```

### SMS Flow
```
1. Inbound SMS received via Twilio webhook
       ↓
2. Active Call Check & Inbound Debounce
   - If caller is in an active voice call: message is threaded directly into the call log
   - If standalone: message enters debounce queue (2s) to bundle rapid inbound texts
       ↓
3. Gemini Conversational Turn
   Agent processes dialogue history with live function execution
   Sends reply back to user via Twilio Messaging
       ↓
4. Inactivity & Summary Reconciliation
   Inactivity timer (90s) triggers background structured schema extraction via Gemini
   Updates interaction record and notifies dashboard clients via WebSocket
```

---

## Core Components

### 1. Voice & Audio Layer (ElevenLabs / Retell)
- Handles real-time speech-to-text, text-to-speech, turn-taking, and conversational voice logic.
- Configured with agent-specific system prompts, custom voice IDs, normalized speed rates, and advanced tuning (stability, similarity boost, style).
- Integrates with pre-call initiation and post-call webhooks.

### 2. SMS & Messaging Engine
- Manages bidirectional texting with session TTL windows and message debouncing.
- Integrates with Gemini 3.8 Flash for context-aware conversation and live tool calling.

### 3. Model Context Protocol (MCP) & OAuth Layer
- In-call JSON-RPC MCP server (`POST /api/agents/:id/mcp`) exposing real-time telephony tools (`send_sms`, `list_sms`, `search_interactions`, `get_interaction`).
- Top-level JSON-RPC MCP server exposing self-documenting domain tool bags (`agents`, `interactions`, `notes`, `members`, `billing`, `mcp_servers`, `account`, `sessions`) and the `mcp://api/spec` OpenAPI resource.
- RFC 8414 & RFC 9728 OAuth 2.0 Authorization Server with PKCE for external agents and MCP clients (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/authorize`, `/oauth/token`, `/oauth/revoke`).
- Unified `sessions` table managing all authentication and OAuth lifecycles (`challenge`, `oauth_consent`, `oauth_code`, `oauth_state`, `cookie`, and `bearer`).
- External MCP client with automated OAuth 2.0 PKCE discovery and tool syncing with voice providers.

### 4. Backend & AI Orchestration (Node.js)
- **Universal REST API Router:** Single unified router (`router.js`) serving HTTP clients and MCP domain tool bags with automatic permission gating (`public`, `user`, `agent_member`, `agent_admin`) and OpenAPI 3.0 spec generation (`GET /api/spec`).
- **Session Management:** Full session inspection and lifecycle endpoints (`GET /api/sessions`, `DELETE /api/sessions/:id`, `DELETE /api/sessions` for revoking all other sessions).
- **AI Extraction Engine:** Uses Gemini 3.5 Flash-Lite to extract structured JSON data matching dynamic agent schemas.
- **WebSocket RPC Server:** Broadcasts team-scoped change events to connected dashboard clients for zero-latency UI updates.
- **Database (SQLite):** Relational schema (`agents`, `agent_team`, `users`, `user_identities`, `sessions`, `interactions`, `interaction_messages`, `notes`).


### 5. Client Dashboard (SPA)
- Lightweight, zero-build client built with vanilla JavaScript Web Components.
- Real-time interaction feed, message timeline with expandable tool calls, dynamic schema display, and voice tuning controls.

---

## Environment Variables

```
PORT                         HTTP & WebSocket server port (default: 8080)
APP_NAME                     Application display name (default: MyApp)
APP_DESCRIPTION              Application description (default: App Description)
APP_URL                      Public base URL for webhooks and OAuth redirects
COMPANY_NAME                 Legal entity / holding company name (default: Example LLC)
COMPANY_SHORT_NAME           Company short name (default: Example)
COMPANY_URL                  Company website URL (default: https://example.com)
COMPANY_EMAIL                Company contact email (default: info@example.com)
APP_SECRET                   Secret for signing MCP tokens, OAuth consent, and internal auth
DB_FILE                      Path to SQLite database (default: ./data.db)
TIMEZONE                     Default timezone for agent operations (default: America/New_York)
ALLOWED_REDIRECT_DOMAINS     Comma-separated allowed domains and schemes for OAuth redirects
MAILGUN_API_KEY              Mailgun API key for passwordless email magic link delivery
MAILGUN_DOMAIN               Mailgun domain (e.g. mail.domain.com)
MAILGUN_SENDER               Mailgun sender address
GEMINI_API_KEY               Google Gemini API key
GEMINI_MODEL_SMS             Gemini model for SMS conversations (default: gemini-3.8-flash)
GEMINI_MODEL_SUMMARIZER      Gemini model for structured extraction (default: gemini-3.5-flash-lite)
TWILIO_ACCOUNT_SID           Twilio Account SID
TWILIO_AUTH_TOKEN            Twilio Auth Token
TWILIO_VERIFY_SERVICE_SID    Twilio Verify Service SID for passwordless OTP
TWILIO_MESSAGING_SERVICE_SID Twilio Messaging Service SID
ELEVENLABS_API_KEY           ElevenLabs API key
ELEVENLABS_MODEL             ElevenLabs LLM model (default: gemini-2.5-flash)
RETELL_API_KEY               Retell AI API key
RETELL_MODEL                 Retell LLM model (default: gemini-2.5-flash)
SMS_SESSION_TTL_SECONDS      Inactivity window before SMS conversation expires (default: 900)
SMS_DEBOUNCE_MS              Inbound message debounce buffer (default: 1000)
SMS_SUMMARY_DEBOUNCE_MS      Inactivity debounce before auto-summarizing SMS (default: 90000)
```

