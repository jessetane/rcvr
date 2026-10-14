export async function up (db) {
	try {
		db.exec(`ALTER TABLE interactions ADD COLUMN summarized_at TEXT;`)
	} catch (e) {
		// Ignore if column already exists
	}
	db.exec(`
		UPDATE interactions 
		SET summarized_at = COALESCE(updated_at, created_at)
		WHERE extracted_data IS NOT NULL 
		  AND extracted_data != '{}' 
		  AND extracted_data != ''
		  AND summarized_at IS NULL;
	`)
}
