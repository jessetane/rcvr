# AI Interaction Management Platform

A multi-tenant, omnichannel AI interaction management platform that replaces traditional answering services with intelligent voice bots, automated SMS conversational workflows, dynamic schema extraction and triage, and a real-time collaborative dashboard.

---

## Quick Links

- **Engineering & Implementation**
	- [System Architecture](docs/architecture.md) — Technical overview of omnichannel routing, auth, and data flow.
	- [Database Schema](db.js) — SQLite table definitions, indexes, and migrations.
	- [Voice Layer](voice.js) — ElevenLabs and Retell provider implementations, voice settings schema, and initiation webhooks.
	- [SMS Channel](sms.js) — Twilio SMS routing, inbound debouncing, auto-reply orchestration, and tool handling.
	- [Model Context Protocol (MCP)](mcp/server.js) — Built-in JSON-RPC MCP server and tool definitions (`send_sms`, `list_sms`, `search_interactions`).
	- [AI Summarization](summarize.js) — Gemini post-interaction structured schema extraction.
	- [CLI Administration](docs/cli.md) — Provisioning, synchronization, and user management guide.
	- [Environment Template](.env.example) — Complete reference for configuration and credentials.
- **Product & Commercial**
	- [Launch Roadmap](docs/roadmap.md) — Prioritized critical path to launch across billing, templates, security, and compliance.
	- [Competitive Landscape](docs/comps.md) — Market analysis of AI interaction management and answering services.
	- [Pricing & Unit Economics](docs/pricing.md) — Sandbox preview, 4-tier pricing ($15 / $79 / $199 / Enterprise), overage controls, and COGS analysis.

---

## Core Capabilities

- **Omnichannel Communication (Voice & SMS)**
	- **Voice Bot Layer:** Real-time STT/TTS and conversational AI via ElevenLabs or Retell over Twilio SIP trunks.
	- **Bidirectional SMS:** Inbound and outbound SMS powered by Gemini with session inactivity tracking, message debouncing, and automated response generation.
	- **Cross-Channel Unification:** Inbound SMS messages received from a caller during an active voice call are automatically routed into the active call timeline in real time.
- **AI Orchestration & Dynamic Schema Extraction**
	- **Targeted LLM Routing:** Gemini 3.8 Flash for low-latency SMS conversations and live function execution; Gemini 3.5 Flash-Lite for structured schema extraction and triage summarization.
	- **Custom Extraction Schemas:** Agents define custom JSON extraction schemas for dynamic fields (e.g. caller intent, urgency level, patient details) with schema fallback templates.
	- **Dynamic Transcripts:** Message-based timeline storage (`interaction_messages`) with on-demand transcript compilation and periodic background reconciliation for pending summaries.
- **Model Context Protocol (MCP) & Extensibility**
	- **Top-Level MCP Endpoint:** Connect external AI agents (ChatGPT, Claude, Cursor, Antigravity) directly to `https://<domain>/mcp` via self-documenting domain tool bags and the OpenAPI 3.0 specification.
	- **OAuth 2.0 Authorization Server:** Full RFC 8414 & RFC 9728 discovery and PKCE authorization server backed by the unified `sessions` table.
	- **Built-in In-Call Tools:** Real-time telephony tools exposed over agent-specific MCP endpoints (`send_sms` for sending links/intake forms on active calls, `list_sms` for reading incoming texts during calls, `search_interactions` for historical patient context).
	- **External MCP Server Integration:** Connect third-party MCP servers per agent with automatic OAuth 2.0 PKCE discovery and authorization.
	- **Tool Syncing:** Automatically introspects MCP tools and synchronizes tool definitions with voice provider agent configurations.
- **Voice Customization & Provider Parity**
	- **Voice Catalog:** Dynamic voice selection cached from ElevenLabs and Retell catalogs with in-browser audio preview playback.
	- **Voice Speed & Tuning:** Standardized voice speed controls with normalized interpolation across providers and schema-driven advanced settings (stability, similarity boost, style).
- **Real-Time WebSockets & Dashboard**
	- **Live Updates:** Server-side event bus broadcasting team-scoped change events via WebSocket RPC for instant UI updates on interaction claims, resolutions, internal notes, and active call statuses.
	- **Zero-Build SPA:** Built with vanilla JS Web Components, native CSS variables, and zero build steps.
- **Security & Multi-Tenancy**
	- **Passwordless Multi-Factor Auth:** Passwordless sign-in with phone SMS/voice OTP (Twilio Verify) and email magic links (Mailgun). Enforce 1 or multi-factor authentication across linked identities.
	- **Stateless OAuth Authorization:** Authorize external MCP clients on temporary devices without leaving persistent web session cookies.
	- **Role-Based Access:** Scoped team roles (`admin`, `staff`, `developer`) and complete data isolation per agent.


---

## Administration CLI

Administrative tools in `bin/` streamline day-to-day operations and infrastructure provisioning:

### Provisioning & Configuration
- `node bin/configure-agent.js <name|id> [provider] [areaCode|phone]`: Provisions an agent, purchases a Twilio phone number, configures SMS webhooks and emergency addresses, sets up SIP trunks, and initializes voice personas.
- `node bin/configure-trunk.js <app-name> <provider>`: Configures Twilio Elastic SIP Trunking, credentials, and access control lists for ElevenLabs or Retell.
- `node bin/pull-voice-settings.js [agentIdOrName]`: Pulls remote voice IDs, speech rates, and voice settings from ElevenLabs or Retell into the local database.
- `node bin/sync-infra.js`: Synchronizes Twilio SMS webhooks and voice provider initiation/post-interaction webhooks with the active `APP_URL`.
- `node bin/rm-agent.js <agentIdOrName> [--release-phone]`: Deprovisions voice agents and cleans up database records, with optional phone number release.

### Team & Interaction Management
- `node bin/invite-user.js <agent_id> <phone> [role]`: Grants dashboard access to agent team members.
- `node bin/ls-agents.js`: Lists all configured agents, phone numbers, voice providers, and schema statuses.
- `node bin/ls-users.js [agent_id]`: Lists users, roles, and agent associations.
- `node bin/ls-interactions.js [agent_id]`: Displays recent interaction records and triage statuses.
- `node bin/reindex-interactions.js [--force]`: Batch re-runs schema summarization on historical interactions.
- `node bin/chat.js [options] [message]`: Interactive CLI simulator to test SMS conversational flows with agents.

---

## Getting Started

### Prerequisites
- Node.js 18+ (ES modules)
- SQLite3
- Twilio account with Account SID and Auth Token
- Google Gemini API key
- ElevenLabs and/or Retell AI API key

### Installation

1. Clone the repository and install dependencies:
```bash
npm install
```

2. Configure environment variables:
```bash
cp .env.example .env
```
Populate `.env` with your API keys and credentials (see [.env.example](.env.example) for all supported options).

3. Start the server:
```bash
npm start
```
Database migrations in `migrations/` run automatically on startup. The server listens on `PORT` (default `8080`).

4. Local Webhook Development:
```bash
bin/tunnel
```
Opens a reverse tunnel for inbound Twilio and voice provider webhooks and updates `APP_URL`.

---

## Environment Configuration

Key environment variables configured in `.env`:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `PORT` | HTTP & WebSocket server port | `8080` |
| `APP_NAME` | Application brand name | `MyApp` |
| `APP_DESCRIPTION` | Application description for metadata and API spec | `App Description` |
| `APP_URL` | Public application base URL for webhooks and OAuth redirects | — |
| `COMPANY_NAME` | Legal entity / holding company name | `Example LLC` |
| `COMPANY_SHORT_NAME` | Short company name displayed in footer and legal text | `Example` |
| `COMPANY_URL` | Company website URL linked in the footer | `https://example.com` |
| `COMPANY_EMAIL` | Contact email displayed in Privacy Policy and Terms | `info@example.com` |
| `APP_SECRET` | Secret key used for signing MCP tokens, OAuth consent, and internal auth | — |
| `DB_FILE` | SQLite database file path | `./data.db` |
| `TIMEZONE` | Default timezone for agent operation schedules | `America/New_York` |
| `ALLOWED_REDIRECT_DOMAINS` | Allowed domains and URI schemes for OAuth redirection | `localhost,127.0.0.1,...` |
| `MAILGUN_API_KEY` | Mailgun API key for email OTP delivery | — |
| `MAILGUN_DOMAIN` | Mailgun sending domain | — |
| `MAILGUN_SENDER` | Mailgun from-address header | `<APP_NAME> <no-reply@...>` |
| `GEMINI_API_KEY` | Google Gemini API key | — |
| `GEMINI_MODEL_SMS` | Gemini model for real-time SMS conversation | `gemini-3.8-flash` |
| `GEMINI_MODEL_SUMMARIZER` | Gemini model for structured interaction summarization | `gemini-3.5-flash-lite` |
| `SMS_SESSION_TTL_SECONDS` | Inactivity window before an SMS conversation expires | `900` (15 min) |
| `SMS_DEBOUNCE_MS` | Inbound message debounce buffer before generating replies | `2000` (2 sec) |
| `SMS_SUMMARY_DEBOUNCE_MS` | Inactivity debounce window before auto-summarizing SMS | `90000` (90 sec) |
| `TWILIO_ACCOUNT_SID` | Twilio Account SID | — |
| `TWILIO_AUTH_TOKEN` | Twilio Auth Token | — |
| `TWILIO_VERIFY_SERVICE_SID` | Twilio Verify Service SID for passwordless OTP | — |
| `TWILIO_MESSAGING_SERVICE_SID` | Twilio Messaging Service SID for SMS delivery | — |
| `ELEVENLABS_API_KEY` | ElevenLabs API key | — |
| `ELEVENLABS_MODEL` | Default ElevenLabs LLM model | `gemini-2.5-flash` |
| `RETELL_API_KEY` | Retell AI API key | — |
| `RETELL_MODEL` | Default Retell LLM model | `gemini-2.5-flash` |

