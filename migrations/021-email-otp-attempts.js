export async function up (db) {
	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN attempts INTEGER DEFAULT 0`)
	} catch (e) {}
}
