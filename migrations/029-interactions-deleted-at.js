export async function up (db) {
	const cols = db.prepare(`PRAGMA table_info(interactions)`).all().map(c => c.name)
	if (!cols.includes('deleted_at')) {
		db.exec(`ALTER TABLE interactions ADD COLUMN deleted_at TEXT DEFAULT NULL`)
	}
}
