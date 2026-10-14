export async function up (db) {
	try {
		db.exec(`ALTER TABLE agent_team ADD COLUMN phone TEXT DEFAULT ''`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN pending_merge_user_id TEXT REFERENCES users(id)`)
	} catch (e) {}
	try {
		const teams = db.prepare(`SELECT agent_id, user_id FROM agent_team WHERE phone IS NULL OR phone = ''`).all()
		const getPhone = db.prepare(`
			SELECT identifier FROM user_identities
			WHERE user_id = ? AND provider = 'phone'
			ORDER BY is_contact DESC, created_at ASC
			LIMIT 1
		`)
		const updatePhone = db.prepare(`UPDATE agent_team SET phone = ? WHERE agent_id = ? AND user_id = ?`)
		for (const t of teams) {
			const p = getPhone.get(t.user_id)
			if (p?.identifier) {
				updatePhone.run(p.identifier, t.agent_id, t.user_id)
			}
		}
	} catch (e) {}
}
