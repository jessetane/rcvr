export async function up (db) {
	try {
		db.exec(`DROP INDEX IF EXISTS idx_users_phone`)
	} catch (e) {}
	try {
		db.exec(`DROP INDEX IF EXISTS idx_users_email`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE users DROP COLUMN phone`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE users DROP COLUMN email`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE notes ADD COLUMN updated_at DATETIME`)
		db.exec(`UPDATE notes SET updated_at = created_at WHERE updated_at IS NULL`)
	} catch (e) {}
}
