export async function up (db) {
	try {
		db.exec(`ALTER TABLE users ADD COLUMN stripe_customer_id TEXT DEFAULT NULL`)
	} catch (e) {}
	db.exec(`CREATE INDEX IF NOT EXISTS idx_users_stripe_customer ON users (stripe_customer_id)`)
	const agentsWithCustomer = db.prepare(`
		SELECT id, stripe_customer_id
		FROM agents
		WHERE stripe_customer_id IS NOT NULL AND trim(stripe_customer_id) != ''
	`).all()
	for (const agent of agentsWithCustomer) {
		const admin = db.prepare(`
			SELECT user_id FROM agent_team
			WHERE agent_id = ? AND role = 'admin'
			LIMIT 1
		`).get(agent.id)
		if (admin?.user_id) {
			db.prepare(`
				UPDATE users
				SET stripe_customer_id = COALESCE(stripe_customer_id, ?)
				WHERE id = ?
			`).run(agent.stripe_customer_id, admin.user_id)
		}
	}
}
