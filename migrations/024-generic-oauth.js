export async function up (db) {
	// Drop transient consent tokens table
	try {
		db.exec(`DROP TABLE IF EXISTS mcp_oauth_consent_tokens`)
	} catch (e) {}

	// Create generic oauth_codes table if it does not exist
	db.exec(`
		CREATE TABLE IF NOT EXISTS oauth_codes (
			code TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			client_id TEXT,
			redirect_uri TEXT,
			code_challenge TEXT,
			code_challenge_method TEXT,
			expires_at DATETIME NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
		CREATE INDEX IF NOT EXISTS idx_oauth_codes_code ON oauth_codes (code);
	`)

	// Migrate any existing unexpired auth codes from mcp_auth_codes
	const hasMcpAuthCodes = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_auth_codes'`).get()
	if (hasMcpAuthCodes) {
		try {
			db.exec(`
				INSERT OR IGNORE INTO oauth_codes (code, user_id, client_id, redirect_uri, code_challenge, code_challenge_method, expires_at, created_at)
				SELECT code, user_id, client_id, redirect_uri, code_challenge, code_challenge_method, expires_at, created_at
				FROM mcp_auth_codes
				WHERE expires_at > datetime('now');
				DROP TABLE mcp_auth_codes;
			`)
		} catch (e) {}
	}
}
