# CLI Tools & Administration

The project includes command-line tools for development, provisioning, and operational management. All scripts are located in the `bin/` directory.

---

## Agent Management

### Provisioning an Agent
`configure-agent.js` provisions an agent in SQLite, purchases a Twilio phone number, configures Twilio SMS webhooks and emergency addresses, binds the number to the voice provider's SIP trunk, and configures the voice persona on ElevenLabs or Retell.

```bash
node bin/configure-agent.js <name|id> [provider] [areaCode|phone]
```

- **Parameters:**
	- `<name|id>`: Agent name or existing UUID.
	- `[provider]`: Voice provider (`elevenlabs` or `retell`, defaults to `elevenlabs`).
	- `[areaCode|phone]`: Target area code (e.g. `617`) or explicit phone number.
- **Example:** `node bin/configure-agent.js "Main Clinic" elevenlabs 617`

### Synchronizing Voice Settings
`pull-voice-settings.js` fetches remote voice configuration (voice ID, speed, stability, similarity boost, style) from ElevenLabs or Retell and persists them into the local database.

```bash
node bin/pull-voice-settings.js [agentIdOrName]
```

### Removing an Agent
`rm-agent.js` deprovisions an agent from the voice provider, deletes the agent and related records from SQLite, and optionally releases the Twilio phone number.

```bash
node bin/rm-agent.js <agentIdOrName> [--release-phone]
```

---

## Infrastructure & Telephony

### Twilio SIP Trunk Setup
`configure-trunk.js` provisions and configures a Twilio Elastic SIP Trunk with credential lists and IP access controls for ElevenLabs or Retell.

```bash
node bin/configure-trunk.js <application-name> <provider-name> [<origination-uri>]
```

- **Example:** `node bin/configure-trunk.js myapp elevenlabs`

### Infrastructure Webhook Sync
`sync-infra.js` synchronizes all Twilio SMS webhook URLs and voice provider webhook endpoints with the current `APP_URL` specified in `.env`.

```bash
node bin/sync-infra.js
```

### Local Webhook Tunnel
`tunnel` opens an SSH reverse tunnel to forward remote webhook requests to the local development server.

```bash
bin/tunnel [port]
```

### Stripe Billing Setup
`configure-stripe.js` idempotently provisions the Stripe Billing Meter (`agent_interactions`), Products (`Starter`, `Pro`, `Business`), base monthly and metered overage Prices (with `lookup_key`s), Customer Portal configuration, and the `/webhook/stripe` endpoint against the active `STRIPE_SECRET_KEY` (test or live).

```bash
node bin/configure-stripe.js [--webhook-url <url>] [--reset-webhook]
```

---

## User & Team Management

### Inviting Team Members
`invite-user.js` creates a user (if not already present) and grants them access to an agent's dashboard with a designated role.

```bash
node bin/invite-user.js <agent_id> <phone> [role]
```

- **Roles:** `admin`, `staff`, `developer` (defaults to `staff`).
- **Example:** `node bin/invite-user.js a1b2c3d4 +15555550123 admin`

### Listing Users
`ls-users.js` lists all users, their phone numbers, agent associations, roles, and emails.

```bash
node bin/ls-users.js [agent_id]
```

---

## Inspection & Testing

### Listing Agents
`ls-agents.js` lists all configured agents with phone numbers, voice providers, voice agent IDs, and schema statuses.

```bash
node bin/ls-agents.js
```

### Listing Interactions
`ls-interactions.js` displays the most recent interactions across all agents or filtered by a specific agent.

```bash
node bin/ls-interactions.js [agent_id]
```

### Interactive SMS Chat Simulator
`chat.js` launches an interactive terminal session to simulate inbound/outbound SMS interactions with an agent.

```bash
node bin/chat.js [options] [message]
```

- **Options:**
	- `-a, --agent <name|id>`: Target specific agent (defaults to most recently updated).
	- `-f, --from <phone>`: Caller phone number (defaults to `+15555550100`).
	- `-h, --help`: Show help.

### Reindexing & Summarizing Interactions
`reindex-interactions.js` re-executes dynamic schema summarization via Gemini against past interaction transcripts.

```bash
node bin/reindex-interactions.js [--force]
```
