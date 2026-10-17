export async function up (db) {
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN status TEXT NOT NULL DEFAULT 'draft'`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN plan TEXT DEFAULT 'starter'`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN allow_overages INTEGER NOT NULL DEFAULT 0`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN stripe_customer_id TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN stripe_subscription_id TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN period_start TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN period_end TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE agents ADD COLUMN twilio_phone_sid TEXT DEFAULT NULL`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE interactions ADD COLUMN billable INTEGER NOT NULL DEFAULT 1`)
	} catch (e) {}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_interactions_billing ON interactions (agent_id, billable, created_at)`)
	db.exec(`UPDATE agents SET voice_provider = 'retell' WHERE voice_provider IS NULL OR trim(voice_provider) = ''`)
	db.exec(`
		UPDATE agents
		SET status = 'active',
			plan = COALESCE(plan, 'starter'),
			period_start = COALESCE(period_start, datetime('now')),
			period_end = COALESCE(period_end, datetime('now', '+365 days')),
			allow_overages = COALESCE(allow_overages, 0)
		WHERE phone IS NOT NULL AND trim(phone) != '' AND (status IS NULL OR status = 'draft' OR status = 'sandbox')
	`)
	db.exec(`UPDATE agents SET status = 'sandbox', plan = COALESCE(plan, 'starter'), allow_overages = COALESCE(allow_overages, 0) WHERE status IS NULL OR status = 'draft' OR plan IS NULL OR allow_overages IS NULL`)
	db.exec(`UPDATE interactions SET billable = 1 WHERE billable IS NULL`)
}
