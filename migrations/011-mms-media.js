export async function up (db) {
	try {
		db.exec(`ALTER TABLE interaction_messages ADD COLUMN media_url TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE interaction_messages ADD COLUMN media_type TEXT DEFAULT NULL`)
	} catch (e) {}
}
