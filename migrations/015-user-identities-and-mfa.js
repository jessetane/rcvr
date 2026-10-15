export async function up (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS user_identities (
			id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			provider TEXT NOT NULL,
			identifier TEXT NOT NULL,
			verified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
			config TEXT DEFAULT '{}',
			created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
			UNIQUE (provider, identifier)
		);
		CREATE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities (user_id);
		CREATE INDEX IF NOT EXISTS idx_user_identities_provider_identifier ON user_identities (provider, identifier);
	`)

	try {
		db.exec(`ALTER TABLE users ADD COLUMN required_factors INTEGER NOT NULL DEFAULT 1`)
	} catch (e) {}

	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN pending_user_id TEXT REFERENCES users(id)`)
	} catch (e) {}

	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN verified_factors TEXT DEFAULT '[]'`)
	} catch (e) {}

	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN link_user_id TEXT REFERENCES users(id)`)
	} catch (e) {}

	const userCols = db.prepare(`PRAGMA table_info(users)`).all().map(c => c.name)
	const insertIdentity = db.prepare(`
		INSERT OR IGNORE INTO user_identities (id, user_id, provider, identifier, verified_at, created_at)
		VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?)
	`)
	if (userCols.includes('phone')) {
		const usersWithPhone = db.prepare(`SELECT id, phone, created_at FROM users WHERE phone IS NOT NULL AND trim(phone) != ''`).all()
		for (const u of usersWithPhone) {
			insertIdentity.run(u.id, 'phone', u.phone.trim(), u.created_at || new Date().toISOString(), u.created_at || new Date().toISOString())
		}
	}
	if (userCols.includes('email')) {
		const usersWithEmail = db.prepare(`SELECT id, email, created_at FROM users WHERE email IS NOT NULL AND trim(email) != ''`).all()
		for (const u of usersWithEmail) {
			insertIdentity.run(u.id, 'email', u.email.trim().toLowerCase(), u.created_at || new Date().toISOString(), u.created_at || new Date().toISOString())
		}
	}
}
