export async function up (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS mcp_oauth_consent_tokens (
			token TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			client_id TEXT,
			redirect_uri TEXT,
			state TEXT,
			code_challenge TEXT,
			code_challenge_method TEXT,
			expires_at DATETIME NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
		CREATE INDEX IF NOT EXISTS idx_mcp_consent_tokens ON mcp_oauth_consent_tokens (token);
	`)
}
