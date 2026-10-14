export async function up (db) {
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN tools TEXT DEFAULT '{}'`)
	} catch (err) {
		if (!err.message.includes('duplicate column name')) {
			throw err
		}
	}
}
