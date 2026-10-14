export async function up (db) {
	try {
		db.exec(`ALTER TABLE user_identities ADD COLUMN is_contact INTEGER NOT NULL DEFAULT 0`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE user_identities ADD COLUMN is_profile INTEGER NOT NULL DEFAULT 0`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE email_otps ADD COLUMN link_user_id TEXT REFERENCES users(id)`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN pending_provider TEXT`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN pending_identifier TEXT`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions ADD COLUMN verified_identities TEXT DEFAULT '[]'`)
	} catch (e) {}

	// Backfill is_contact and is_profile for existing identities
	const users = db.prepare(`SELECT id FROM users`).all()
	const updateIdentity = db.prepare(`UPDATE user_identities SET is_contact = ?, is_profile = ? WHERE id = ?`)
	const getUserIdentities = db.prepare(`SELECT id, provider, identifier, created_at FROM user_identities WHERE user_id = ? ORDER BY created_at ASC`)

	for (const u of users) {
		const identities = getUserIdentities.all(u.id)
		let hasContactPhone = false
		let hasContactEmail = false
		let hasProfile = false
		for (const ident of identities) {
			let isContact = 0
			let isProfile = 0
			if (ident.provider === 'phone' && !hasContactPhone) {
				isContact = 1
				hasContactPhone = true
			}
			if (ident.provider === 'email' && !hasContactEmail) {
				isContact = 1
				hasContactEmail = true
			}
			if (!hasProfile) {
				isProfile = 1
				hasProfile = true
			}
			updateIdentity.run(isContact, isProfile, ident.id)
		}
	}

	// Backfill pending_provider and pending_identifier from legacy phone/email if present
	try {
		db.exec(`
			UPDATE sessions
			SET pending_provider = CASE WHEN email IS NOT NULL AND trim(email) != '' THEN 'email' ELSE 'phone' END,
			    pending_identifier = COALESCE(NULLIF(email, ''), NULLIF(phone, ''))
			WHERE pending_identifier IS NULL AND (phone IS NOT NULL OR email IS NOT NULL)
		`)
	} catch (e) {}

	// Migrate existing sessions' verified_factors if present
	try {
		const sessions = db.prepare(`SELECT id, verified_factors, pending_user_id, user_id FROM sessions WHERE verified_factors IS NOT NULL`).all()
		const updateSession = db.prepare(`UPDATE sessions SET verified_identities = ? WHERE id = ?`)
		for (const s of sessions) {
			const targetUserId = s.user_id || s.pending_user_id
			if (!targetUserId) continue
			try {
				const factors = JSON.parse(s.verified_factors || '[]')
				if (Array.isArray(factors) && factors.length > 0) {
					const verifiedIdentities = []
					for (const factor of factors) {
						const identity = db.prepare(`SELECT id, provider, identifier FROM user_identities WHERE user_id = ? AND provider = ? LIMIT 1`).get(targetUserId, factor)
						if (identity) {
							verifiedIdentities.push({
								identity_id: identity.id,
								provider: identity.provider,
								identifier: identity.identifier,
								verified_at: new Date().toISOString()
							})
						}
					}
					if (verifiedIdentities.length > 0) {
						updateSession.run(JSON.stringify(verifiedIdentities), s.id)
					}
				}
			} catch (e) {}
		}
	} catch (e) {}

	// Drop legacy columns if supported
	try {
		db.exec(`ALTER TABLE users DROP COLUMN phone`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE users DROP COLUMN email`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions DROP COLUMN phone`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions DROP COLUMN email`)
	} catch (e) {}
	try {
		db.exec(`ALTER TABLE sessions DROP COLUMN verified_factors`)
	} catch (e) {}
}
