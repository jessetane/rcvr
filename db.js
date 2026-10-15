import Database from 'better-sqlite3'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const dbPath = process.env.DB_FILE || (process.env.NODE_TEST_CONTEXT ? ':memory:' : path.join(__dirname, 'data.db'))
const db = new Database(dbPath)
db.pragma('busy_timeout = 5000')
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

db.exec(`DROP TABLE IF EXISTS verifications`)

db.exec(`
  CREATE TABLE IF NOT EXISTS migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`)

db.exec(`
  CREATE TABLE IF NOT EXISTS agents (
    id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    name                    TEXT NOT NULL,
    description             TEXT DEFAULT '',
    voice_agent_id          TEXT,
    voice_provider          TEXT DEFAULT 'retell',
    phone                   TEXT,
    system_prompt           TEXT DEFAULT '',
    first_message           TEXT DEFAULT '',
    emergency_phone         TEXT DEFAULT '',
    schema                  TEXT DEFAULT '{}',
    timezone                TEXT DEFAULT 'America/New_York',
    voice_id                TEXT DEFAULT NULL,
    voice_speed             REAL DEFAULT 0.0,
    voice_settings          TEXT DEFAULT '{}',
    status                  TEXT NOT NULL DEFAULT 'sandbox',
    plan                    TEXT DEFAULT 'starter',
    allow_overages          INTEGER NOT NULL DEFAULT 0,
    stripe_customer_id      TEXT DEFAULT NULL,
    stripe_subscription_id  TEXT DEFAULT NULL,
    period_start            TEXT DEFAULT NULL,
    period_end              TEXT DEFAULT NULL,
    twilio_phone_sid        TEXT DEFAULT NULL,
    last_alert              REAL DEFAULT NULL,
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
  )
`)
try {
  db.exec(`ALTER TABLE agents ADD COLUMN updated_at TEXT`)
  db.exec(`UPDATE agents SET updated_at = created_at WHERE updated_at IS NULL`)
} catch (e) {}
try {
  db.exec(`ALTER TABLE agents ADD COLUMN timezone TEXT DEFAULT 'America/New_York'`)
  db.exec(`UPDATE agents SET timezone = 'America/New_York' WHERE timezone IS NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN status TEXT NOT NULL DEFAULT 'sandbox'`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN plan TEXT DEFAULT 'starter'`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN allow_overages INTEGER NOT NULL DEFAULT 0`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN stripe_customer_id TEXT DEFAULT NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN stripe_subscription_id TEXT DEFAULT NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN period_start TEXT DEFAULT NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN period_end TEXT DEFAULT NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN twilio_phone_sid TEXT DEFAULT NULL`)
} catch (e) {}
try {
	db.exec(`ALTER TABLE agents ADD COLUMN last_alert REAL DEFAULT NULL`)
} catch (e) {}

db.exec(`
	CREATE TABLE IF NOT EXISTS users (
		id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		display_name            TEXT DEFAULT '',
		required_factors        INTEGER NOT NULL DEFAULT 1,
		created_at              TEXT NOT NULL DEFAULT (datetime('now'))
	)
`)
db.exec(`UPDATE users SET display_name = '' WHERE display_name IS NULL`)

db.exec(`
	CREATE TABLE IF NOT EXISTS user_identities (
		id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		user_id                 TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
		provider                TEXT NOT NULL,
		identifier              TEXT NOT NULL,
		is_contact              INTEGER NOT NULL DEFAULT 0,
		is_profile              INTEGER NOT NULL DEFAULT 0,
		verified_at             DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
		config                  TEXT DEFAULT '{}',
		created_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
		UNIQUE (provider, identifier)
	);
	CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (user_id);
	CREATE INDEX IF NOT EXISTS idx_user_identities_provider_identifier ON user_identities (provider, identifier);
`)

db.exec(`
	CREATE TABLE IF NOT EXISTS sessions (
		id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		user_id                 TEXT REFERENCES users(id),
		verified_identities     TEXT DEFAULT '[]',
		meta                    TEXT DEFAULT '{}',
		user_agent              TEXT,
		ip                      TEXT,
		type                    TEXT DEFAULT 'cookie',
		name                    TEXT,
		client_id               TEXT,
		last_active_at          DATETIME,
		expires_at              TEXT,
		created_at              TEXT NOT NULL DEFAULT (datetime('now'))
	);
`)

db.exec(`
	CREATE TABLE IF NOT EXISTS notes (
		id                      TEXT PRIMARY KEY,
		agent_id                TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
		content                 TEXT NOT NULL,
		max_age_seconds         INTEGER NOT NULL DEFAULT 604800,
		created_by_user_id      TEXT,
		created_at              DATETIME DEFAULT CURRENT_TIMESTAMP,
		updated_at              DATETIME DEFAULT CURRENT_TIMESTAMP
	);
	CREATE INDEX IF NOT EXISTS idx_notes_agent ON notes (agent_id, created_at);
`)

db.exec(`
	CREATE TABLE IF NOT EXISTS agent_team (
    agent_id                TEXT NOT NULL REFERENCES agents(id),
    user_id                 TEXT NOT NULL REFERENCES users(id),
    role                    TEXT NOT NULL DEFAULT 'staff',
    display_name            TEXT DEFAULT '',
    phone                   TEXT DEFAULT '',
    email                   TEXT DEFAULT '',
    description             TEXT DEFAULT '',
    on_call                 INTEGER DEFAULT 0,
    PRIMARY KEY (agent_id, user_id)
  )
`)

try {
	db.exec(`ALTER TABLE agent_team ADD COLUMN phone TEXT DEFAULT ''`)
} catch (e) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS interactions (
    id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    created_at              TEXT NOT NULL DEFAULT (datetime('now')),
    conversation_id         TEXT UNIQUE NOT NULL,
    agent_id                TEXT REFERENCES agents(id),
    caller_phone            TEXT,
    duration_seconds        INTEGER,
    termination_reason      TEXT,
    extracted_data          TEXT DEFAULT '{}',
    claimed_by              TEXT REFERENCES users(id),
    resolved_at             TEXT,
    internal_notes          TEXT,
    channel                 TEXT DEFAULT 'voice',
    billable                INTEGER NOT NULL DEFAULT 1,
    summarized_at           TEXT,
    updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
  )
`)

try {
	db.exec(`ALTER TABLE interactions ADD COLUMN billable INTEGER NOT NULL DEFAULT 1`)
} catch (e) {}

db.exec(`CREATE INDEX IF NOT EXISTS idx_interactions_created_at ON interactions (created_at DESC)`)
db.exec(`CREATE INDEX IF NOT EXISTS idx_interactions_billing ON interactions (agent_id, billable, created_at)`)

db.exec(`
  CREATE TABLE IF NOT EXISTS interaction_messages (
    id                    TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    interaction_id        TEXT NOT NULL REFERENCES interactions(id) ON DELETE CASCADE,
    channel               TEXT NOT NULL DEFAULT 'voice',
    role                  TEXT NOT NULL,
    type                  TEXT NOT NULL DEFAULT 'text',
    content               TEXT,
    media_url             TEXT,
    media_type            TEXT,
    tool_name             TEXT,
    tool_args             TEXT,
    tool_result           TEXT,
    time_offset_seconds   REAL DEFAULT 0,
    created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`)
try {
  db.exec(`ALTER TABLE interaction_messages ADD COLUMN media_url TEXT DEFAULT NULL`)
} catch (e) {}
try {
  db.exec(`ALTER TABLE interaction_messages ADD COLUMN media_type TEXT DEFAULT NULL`)
} catch (e) {}

db.exec(`CREATE INDEX IF NOT EXISTS idx_interaction_messages_order ON interaction_messages (interaction_id, time_offset_seconds ASC, created_at ASC)`)

db.exec(`
	CREATE TABLE IF NOT EXISTS agent_mcp_servers (
		id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
		agent_id    TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
		name        TEXT,
		url         TEXT NOT NULL,
		token       TEXT,
		created_at  TEXT NOT NULL DEFAULT (datetime('now'))
	)
`)

export default db

