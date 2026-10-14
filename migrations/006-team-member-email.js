export async function up (db) {
	try {
		db.exec(`ALTER TABLE agent_team ADD COLUMN email TEXT DEFAULT ''`)
	} catch (err) {
		if (!err.message.includes('duplicate column name')) {
			throw err
		}
	}
}
