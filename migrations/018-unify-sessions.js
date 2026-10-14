export async function up (db) {
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN type TEXT NOT NULL DEFAULT 'cookie'`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN name TEXT DEFAULT ''`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN client_id TEXT DEFAULT NULL`)
	} catch (e) {}

	// Migrate any existing mcp_tokens records into sessions
	const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='mcp_tokens'`).get()
	if (tables) {
		const tokens = db.prepare(`SELECT * FROM mcp_tokens`).all()
		const insertSession = db.prepare(`
			INSERT OR REPLACE INTO sessions (id, user_id, type, name, client_id, last_active_at, expires_at, created_at)
			VALUES (?, ?, 'bearer', ?, ?, ?, ?, ?)
		`)
		for (const t of tokens) {
			insertSession.run(
				t.token,
				t.user_id,
				t.name || `${t.client_id || 'MCP'} Session`,
				t.client_id || 'mcp_client',
				t.last_used_at || t.created_at,
				t.expires_at || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
				t.created_at || new Date().toISOString()
			)
		}
		db.exec(`DROP TABLE mcp_tokens`)
	}
}
