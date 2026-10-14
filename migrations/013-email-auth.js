export async function up (db) {
	const userCols = db.prepare(`PRAGMA table_info(users)`).all().map(c => c.name)
	if (!userCols.includes('email')) {
		try {
			db.exec(`ALTER TABLE users ADD COLUMN email TEXT`)
		} catch (e) {}
		try {
			db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email) WHERE email IS NOT NULL`)
		} catch (e) {}
	}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN email TEXT`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN ip TEXT`)
	} catch (e) {}
	db.exec(`
		CREATE TABLE IF NOT EXISTS email_otps (
			id TEXT PRIMARY KEY,
			email TEXT NOT NULL,
			code TEXT NOT NULL,
			session_id TEXT,
			ip TEXT,
			user_agent TEXT,
			expires_at DATETIME NOT NULL,
			created_at DATETIME DEFAULT CURRENT_TIMESTAMP
		);
		CREATE INDEX IF NOT EXISTS idx_email_otps_email ON email_otps (email);
	`)
	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN session_id TEXT`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN ip TEXT`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN user_agent TEXT`)
	} catch (e) {}
}
