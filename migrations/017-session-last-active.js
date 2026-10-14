export async function up (db) {
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN last_active_at DATETIME`)
		db.exec(`UPDATE sessions SET last_active_at = created_at WHERE last_active_at IS NULL`)
	} catch (e) {}
}
