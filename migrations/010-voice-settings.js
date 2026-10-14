export async function up (db) {
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN voice_id TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN voice_speed REAL DEFAULT 0.0`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN voice_settings TEXT DEFAULT '{}'`)
	} catch (e) {}
}
