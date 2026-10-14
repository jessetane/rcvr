export async function up (db) {
	try {
		db.exec(`ALTER TABLE agents DROP COLUMN tools`)
	} catch (err) {}
	db.exec(`
		CREATE TABLE IF NOT EXISTS agent_mcp_servers (
			id                      TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
			agent_id                TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
			name                    TEXT DEFAULT '',
			url                     TEXT NOT NULL,
			token                   TEXT DEFAULT '',
			created_at              TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`)
	db.exec(`
		CREATE TABLE IF NOT EXISTS oauth_states (
			token                   TEXT PRIMARY KEY,
			agent_id                TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
			mcp_url                 TEXT NOT NULL,
			token_endpoint          TEXT NOT NULL,
			redirect_uri            TEXT NOT NULL,
			code_verifier           TEXT NOT NULL,
			created_at              TEXT NOT NULL DEFAULT (datetime('now'))
		)
	`)
}
