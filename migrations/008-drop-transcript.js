export async function up (db) {
	try {
		db.exec(`ALTER TABLE interactions DROP COLUMN transcript;`)
	} catch (e) {
		// Ignore if column is already dropped
	}
}
