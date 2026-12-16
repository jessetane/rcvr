# rcvr
Omnichannel AI interaction platform.

## Why
Answering services charge by the minute and force callers through rigid scripts, while DIY voice bot demos stop at a webhook and leave out SMS follow-up, structured triage schemas, staff workflows, and agent tooling. `rcvr` wires voice agents, bidirectional SMS, structured extraction, and team routing into a single self-hosted Node app.

## How

* Voice agents over ElevenLabs or Retell backed by Twilio Elastic SIP trunks, with in-browser microphone test calls before buying a phone number.
* Bidirectional SMS powered by Gemini with inbound debouncing, MMS vision transcription, active-call threading, and live escalation tools.
* Post-interaction JSON schema extraction and reconciliation via Gemini, pushed over WebSocket RPC (`rpc-engine`).
* Built-in REST router and JSON-RPC MCP server (`/mcp` and per-agent `/api/agents/:id/mcp`) protected by an OAuth 2.0 PKCE server.
* Zero-build Web Components UI backed by SQLite, passwordless OTP auth (Twilio Verify + Mailgun), and Stripe per-agent subscriptions.

## Install
```sh
git clone https://github.com/jessetane/rcvr.git
cd rcvr
npm i
cp .env.example .env
npm start
```

The server listens on `PORT` (default `8080`) and runs migrations in [`migrations/`](migrations) automatically on startup. Configure credentials for Gemini, Twilio, Stripe, Mailgun, and ElevenLabs or Retell in `.env` (see [`.env.example`](.env.example)).

For local webhook development over SSH reverse tunneling:
```sh
bin/tunnel
```

## Usage
Open `http://localhost:8080` to create agents from [`templates/`](templates), run browser test calls and SMS chats, customize extraction schemas, and review incoming interactions.

Connect an OAuth-capable MCP client to `https://<host>/mcp`:
```json
{
	"mcpServers": {
		"rcvr": {
			"serverUrl": "https://<host>/mcp"
		}
	}
}
```

Or use the scripts in [`bin/`](bin) to provision numbers, configure SIP trunks and Stripe billing, simulate SMS sessions (`bin/chat.js`), and manage team access.

## Docs

* [System architecture](docs/architecture.md) — voice/SMS flows, auth, OAuth/MCP layers, REST router, and environment variables.
* [CLI reference](docs/cli.md) — agent provisioning, SIP trunking, Stripe billing setup, and SMS chat simulator.
* Core modules: [`db.js`](db.js) (SQLite schema), [`voice.js`](voice.js) (voice providers), [`sms.js`](sms.js) (SMS loop), [`mcp.js`](mcp.js) (MCP server), and [`ai.js`](ai.js) (Gemini extraction).

## Test
```sh
npm test
```
