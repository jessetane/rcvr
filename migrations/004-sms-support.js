export async function up (db) {
	try {
		db.exec(`ALTER TABLE interactions ADD COLUMN channel TEXT DEFAULT 'voice'`)
	} catch (err) {
		if (!err.message.includes('duplicate column name')) {
			throw err
		}
	}
	try {
		db.exec(`ALTER TABLE interactions ADD COLUMN updated_at TEXT`)
		db.exec(`UPDATE interactions SET updated_at = created_at WHERE updated_at IS NULL`)
	} catch (err) {
		if (!err.message.includes('duplicate column name')) {
			throw err
		}
	}
}
