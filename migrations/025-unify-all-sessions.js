export async function up (db) {
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN meta TEXT DEFAULT '{}'`)
	} catch (e) {}
	try {
		db.exec(`DROP TABLE IF EXISTS email_otps`)
	} catch (e) {}
	try {
		db.exec(`DROP TABLE IF EXISTS oauth_codes`)
	} catch (e) {}
	try {
		db.exec(`DROP TABLE IF EXISTS oauth_states`)
	} catch (e) {}
	try {
		db.exec(`DROP TABLE IF EXISTS auth_challenges`)
	} catch (e) {}
}
