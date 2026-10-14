export async function up (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS auth_challenges (
			id                   TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
			session_id           TEXT REFERENCES sessions(id) ON DELETE CASCADE,
			type                 TEXT NOT NULL,
			user_id              TEXT REFERENCES users(id) ON DELETE CASCADE,
			provider             TEXT,
			identifier           TEXT,
			verified_identities  TEXT NOT NULL DEFAULT '[]',
			expires_at           DATETIME NOT NULL,
			created_at           DATETIME NOT NULL DEFAULT (datetime('now'))
		);
		CREATE INDEX IF NOT EXISTS idx_auth_challenges_session ON auth_challenges (session_id);
		CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires ON auth_challenges (expires_at);
	`)
}
