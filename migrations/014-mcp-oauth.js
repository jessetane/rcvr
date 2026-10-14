export async function up (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS mcp_tokens (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			token TEXT UNIQUE NOT NULL,
			name TEXT DEFAULT 'MCP Session',
			client_id TEXT DEFAULT 'mcp_client',
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
			last_used_at DATETIME,
			expires_at DATETIME
		);
		CREATE INDEX IF NOT EXISTS idx_mcp_tokens_token ON mcp_tokens (token);
		CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens (user_id);

		CREATE TABLE IF NOT EXISTS mcp_auth_codes (
			code TEXT PRIMARY KEY,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			client_id TEXT,
			redirect_uri TEXT,
			code_challenge TEXT,
			code_challenge_method TEXT,
			expires_at DATETIME NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
		CREATE INDEX IF NOT EXISTS idx_mcp_auth_codes_code ON mcp_auth_codes (code);
	`)
}
