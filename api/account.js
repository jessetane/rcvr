import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, startVerify, checkVerify } from '../phone.js'
import { parseUA, getAppName } from '../util.js'
import { sendMail } from '../email.js'
import { parseMeta, listSessions } from './sessions.js'

export {
	verifyOtpCode,
	verifyEmailChallengeCode,
	ensureUserAndIdentity,
	resolveIdentityLinkOrMerge,
	getAccount,
	updateSecuritySettings,
	getUserById,
	getUserByIdentifier,
	listIdentities,
	updateIdentity,
	requestIdentityLink,
	verifyIdentityLink,
	unlinkIdentity,
	mergeUsers
}

function verifyOtpCode (expected, received) {
	if (typeof expected !== 'string' || typeof received !== 'string') return false
	const bufA = Buffer.from(expected.trim())
	const bufB = Buffer.from(received.trim())
	if (bufA.byteLength !== bufB.byteLength) return false
	return crypto.timingSafeEqual(bufA, bufB)
}

function verifyEmailChallengeCode (challenge, meta, code, { deleteOnExhaust = false } = {}) {
	if (!challenge || !meta?.code) {
		const err = new Error('invalid or expired code')
		err.status = 400
		throw err
	}
	const attempts = meta.attempts || 0
	if (attempts >= 5) {
		db.prepare(`DELETE FROM sessions WHERE id = ?`).run(challenge.id)
		const err = new Error('too many failed attempts, please request a new code')
		err.status = 429
		throw err
	}
	if (!verifyOtpCode(meta.code, String(code))) {
		const nextAttempts = attempts + 1
		if (nextAttempts >= 5) {
			if (deleteOnExhaust) {
				db.prepare(`DELETE FROM sessions WHERE id = ?`).run(challenge.id)
			} else {
				const burnedMeta = { ...meta, code: null, token: null, attempts: nextAttempts }
				db.prepare(`UPDATE sessions SET meta = ? WHERE id = ?`).run(JSON.stringify(burnedMeta), challenge.id)
			}
			const err = new Error('too many failed attempts, please request a new code')
			err.status = 429
			throw err
		}
		const updatedMeta = { ...meta, attempts: nextAttempts }
		db.prepare(`UPDATE sessions SET meta = ? WHERE id = ?`).run(JSON.stringify(updatedMeta), challenge.id)
		const err = new Error('invalid or expired code')
		err.status = 400
		throw err
	}
}

function ensureUserAndIdentity ({ userId = null, provider, identifier, allowAttach = false }) {
	let user = userId ? db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId) : null
	if (!user && !userId) {
		user = getUserByIdentifier(identifier)
	}
	if (!user && !userId) {
		const newId = crypto.randomUUID().replace(/-/g, '')
		user = db.prepare(`
			INSERT INTO users (id, display_name, required_factors)
			VALUES (?, '', 1)
			RETURNING *
		`).get(newId)
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (lower(hex(randomblob(16))), ?, ?, ?, 1, 1)
		`).run(user.id, provider, identifier)
	}
	if (!user) {
		const err = new Error('invalid or expired challenge')
		err.status = 400
		throw err
	}
	let identity = db.prepare(`
		SELECT * FROM user_identities WHERE user_id = ? AND provider = ? AND identifier = ?
	`).get(user.id, provider, identifier)
	if (!identity) {
		if (!allowAttach) {
			const err = new Error('invalid or expired challenge')
			err.status = 400
			throw err
		}
		const hasContact = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND provider = ? AND is_contact = 1`).get(user.id, provider)
		const hasProfile = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1`).get(user.id)
		const id = crypto.randomUUID().replace(/-/g, '')
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(id, user.id, provider, identifier, hasContact ? 0 : 1, hasProfile ? 0 : 1)
		identity = db.prepare(`SELECT * FROM user_identities WHERE id = ?`).get(id)
	}
	return { user, identity }
}

function resolveIdentityLinkOrMerge ({ targetUserId, provider, identifier, challengeRow = null, returnTo = null }) {
	const conflict = getUserByIdentifier(identifier)
	if (conflict && conflict.id !== targetUserId) {
		const requiredFactors = conflict.required_factors || 1
		if (requiredFactors > 1) {
			const conflictIdentity = db.prepare(`
				SELECT id, provider, identifier FROM user_identities
				WHERE user_id = ? AND provider = ? AND identifier = ?
			`).get(conflict.id, provider, identifier)
			const initialVerified = [{
				identity_id: conflictIdentity.id,
				provider: conflictIdentity.provider,
				identifier: conflictIdentity.identifier,
				verified_at: new Date().toISOString()
			}]
			const mergeMeta = {
				kind: 'merge',
				target_user_id: targetUserId,
				provider: null,
				identifier: null,
				code: null,
				token: null,
				attempts: 0,
				return_to: returnTo || null
			}
			const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
			let mergeSession
			if (challengeRow) {
				mergeSession = db.prepare(`
					UPDATE sessions
					SET user_id = ?, name = 'Account Merge Challenge', verified_identities = ?, meta = ?, expires_at = ?
					WHERE id = ?
					RETURNING *
				`).get(conflict.id, JSON.stringify(initialVerified), JSON.stringify(mergeMeta), expiresAt, challengeRow.id)
			} else {
				mergeSession = db.prepare(`
					INSERT INTO sessions (user_id, type, name, verified_identities, meta, expires_at)
					VALUES (?, 'challenge', 'Account Merge Challenge', ?, ?, ?)
					RETURNING *
				`).get(conflict.id, JSON.stringify(initialVerified), JSON.stringify(mergeMeta), expiresAt)
			}
			return {
				ok: true,
				provider,
				identifier,
				isLink: true,
				merging: true,
				complete: false,
				requiresMfa: true,
				requiredFactors,
				remainingFactors: requiredFactors - 1,
				session_id: mergeSession.id
			}
		}
		if (challengeRow) {
			db.prepare(`DELETE FROM sessions WHERE id = ?`).run(challengeRow.id)
		}
		mergeUsers(conflict.id, targetUserId)
		return {
			ok: true,
			provider,
			identifier,
			isLink: true,
			complete: true,
			merged: true,
			requiresMfa: false,
			remainingFactors: 0,
			session_id: challengeRow?.id || null
		}
	}
	if (challengeRow) {
		db.prepare(`DELETE FROM sessions WHERE id = ?`).run(challengeRow.id)
	}
	if (!conflict) {
		ensureUserAndIdentity({ userId: targetUserId, provider, identifier, allowAttach: true })
	}
	return {
		ok: true,
		provider,
		identifier,
		isLink: true,
		complete: true,
		requiresMfa: false,
		remainingFactors: 0,
		session_id: challengeRow?.id || null
	}
}

function getUserById (userId) {
	if (!userId) return null
	const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userId)
	if (!user) return null
	const primaryIdentity = db.prepare(`
		SELECT identifier FROM user_identities
		WHERE user_id = ?
		ORDER BY is_profile DESC, is_contact DESC, created_at ASC
		LIMIT 1
	`).get(userId)
	return {
		...user,
		identifier: primaryIdentity?.identifier || null
	}
}

function getUserByIdentifier (identifier) {
	if (!identifier) return null
	const clean = identifier.trim()
	const cleanLower = clean.toLowerCase()
	return db.prepare(`
		SELECT u.* FROM users u
		JOIN user_identities ui ON ui.user_id = u.id
		WHERE ui.identifier = ? OR ui.identifier = ?
		LIMIT 1
	`).get(cleanLower, clean) || null
}

function listIdentities (userId) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	return db.prepare(`
		SELECT id, provider, identifier, is_contact, is_profile, verified_at, created_at
		FROM user_identities
		WHERE user_id = ?
		ORDER BY is_profile DESC, is_contact DESC, created_at ASC
	`).all(userId)
}

function getAccount (userId, currentSessionId) {
	const user = db.prepare(`SELECT id, display_name, required_factors, stripe_customer_id, created_at FROM users WHERE id = ?`).get(userId)
	if (!user) {
		const err = new Error('user not found')
		err.status = 404
		throw err
	}
	return {
		user: {
			id: user.id,
			display_name: user.display_name,
			required_factors: user.required_factors || 1,
			stripe_customer_id: user.stripe_customer_id || null,
			created_at: user.created_at
		},
		identities: listIdentities(userId),
		sessions: listSessions(userId, currentSessionId)
	}
}

function updateIdentity (userId, identityId, { is_contact, is_profile }) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	const identity = db.prepare(`SELECT * FROM user_identities WHERE id = ? AND user_id = ?`).get(identityId, userId)
	if (!identity) {
		const err = new Error('identity not found')
		err.status = 404
		throw err
	}
	const updateTx = db.transaction(() => {
		if (is_contact !== undefined) {
			if (is_contact) {
				db.prepare(`UPDATE user_identities SET is_contact = 0 WHERE user_id = ? AND provider = ?`).run(userId, identity.provider)
				db.prepare(`UPDATE user_identities SET is_contact = 1 WHERE id = ?`).run(identityId)
			} else {
				db.prepare(`UPDATE user_identities SET is_contact = 0 WHERE id = ?`).run(identityId)
			}
		}
		if (is_profile !== undefined) {
			if (is_profile) {
				db.prepare(`UPDATE user_identities SET is_profile = 0 WHERE user_id = ?`).run(userId)
				db.prepare(`UPDATE user_identities SET is_profile = 1 WHERE id = ?`).run(identityId)
			} else {
				db.prepare(`UPDATE user_identities SET is_profile = 0 WHERE id = ?`).run(identityId)
			}
		}
	})
	updateTx()
	return listIdentities(userId)
}

async function requestIdentityLink (userId, { provider, identifier, channel = 'sms', userAgent, ip, returnTo }) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	if (!provider || !identifier) {
		const err = new Error('provider and identifier required')
		err.status = 400
		throw err
	}
	let cleanIdentifier = identifier.trim()
	if (provider === 'email') {
		cleanIdentifier = cleanIdentifier.toLowerCase()
	} else if (provider === 'phone') {
		try {
			cleanIdentifier = normalizePhone(cleanIdentifier)
		} catch (e) {
			const err = new Error('invalid phone number')
			err.status = 400
			throw err
		}
	} else {
		const err = new Error(`unsupported provider: ${provider}`)
		err.status = 400
		throw err
	}
	const existingSelf = db.prepare(`
		SELECT * FROM user_identities WHERE user_id = ? AND provider = ? AND identifier = ?
	`).get(userId, provider, cleanIdentifier)
	if (existingSelf) {
		const err = new Error(`This ${provider} is already linked to your account`)
		err.status = 400
		throw err
	}
	const conflict = getUserByIdentifier(cleanIdentifier)
	const isEmail = provider === 'email'
	const code = isEmail ? String(Math.floor(100000 + Math.random() * 900000)) : null
	const magicToken = isEmail ? crypto.randomBytes(24).toString('base64url') : null
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
	const meta = {
		kind: 'link',
		target_user_id: userId,
		provider,
		identifier: cleanIdentifier,
		code,
		token: magicToken,
		attempts: 0,
		return_to: returnTo || null
	}
	db.prepare(`
		DELETE FROM sessions
		WHERE type = 'challenge'
			AND json_extract(meta, '$.kind') = 'link'
			AND json_extract(meta, '$.target_user_id') = ?
			AND json_extract(meta, '$.identifier') = ?
	`).run(userId, cleanIdentifier)
	const challengeSession = db.prepare(`
		INSERT INTO sessions (user_id, type, name, verified_identities, meta, user_agent, ip, expires_at)
		VALUES (?, 'challenge', ?, '[]', ?, ?, ?, ?)
		RETURNING *
	`).get(userId, isEmail ? 'Email Link Challenge' : 'Phone Link Challenge', JSON.stringify(meta), userAgent || null, ip || null, expiresAt)
	if (isEmail) {
		const appUrl = process.env.APP_URL || 'http://localhost:8080'
		const queryParams = new URLSearchParams({ token: magicToken, link_to_user: userId })
		if (returnTo) queryParams.set('return_to', returnTo)
		const magicUrl = `${appUrl.replace(/\/$/, '')}/auth?${queryParams.toString()}`
		const deviceInfo = parseUA(userAgent)
		const ipInfo = ip ? ` (${ip})` : ''
		const appName = getAppName()
		await sendMail({
			to: cleanIdentifier,
			subject: `Link email to ${appName} account`,
			text: `Link this email to your ${appName} account:\n\n${magicUrl}\n\nDevice: ${deviceInfo}${ipInfo}\nExpires in 10 minutes. If you did not request this, please ignore this email.`,
			html: `<p>Click below to link this email address to your ${appName} account:</p><p><a href="${magicUrl}">Link email to ${appName}</a></p><p style="color: #666; font-size: 13px;">Device: ${deviceInfo}${ipInfo}<br>Expires in 10 minutes.</p>`
		})
	} else if (provider === 'phone') {
		await startVerify(cleanIdentifier, channel)
	}
	return {
		ok: true,
		session_id: challengeSession.id,
		provider,
		identifier: cleanIdentifier,
		isConflict: !!conflict && conflict.id !== userId,
		willMerge: !!conflict && conflict.id !== userId
	}
}

async function verifyIdentityLink (userId, { provider, identifier, code, session_id }, fallbackSessionId = null) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	if (!provider || !identifier) {
		const err = new Error('provider and identifier required')
		err.status = 400
		throw err
	}
	if (!code) {
		const err = new Error('verification code required')
		err.status = 400
		throw err
	}
	let cleanIdentifier = identifier.trim()
	if (provider === 'email') {
		cleanIdentifier = cleanIdentifier.toLowerCase()
	} else if (provider === 'phone') {
		try {
			cleanIdentifier = normalizePhone(cleanIdentifier)
		} catch (e) {
			const err = new Error('invalid phone number')
			err.status = 400
			throw err
		}
	}
	let linkChallenge = null
	const targetSessionId = session_id || fallbackSessionId
	if (targetSessionId) {
		linkChallenge = db.prepare(`
			SELECT * FROM sessions
			WHERE id = ? AND type = 'challenge'
				AND json_extract(meta, '$.kind') = 'link'
				AND json_extract(meta, '$.target_user_id') = ?
				AND json_extract(meta, '$.identifier') = ?
				AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		`).get(targetSessionId, userId, cleanIdentifier)
	}
	if (!linkChallenge) {
		linkChallenge = db.prepare(`
			SELECT * FROM sessions
			WHERE type = 'challenge'
				AND json_extract(meta, '$.kind') = 'link'
				AND json_extract(meta, '$.target_user_id') = ?
				AND json_extract(meta, '$.identifier') = ?
				AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
			ORDER BY created_at DESC
			LIMIT 1
		`).get(userId, cleanIdentifier)
	}
	if (!linkChallenge) {
		const err = new Error('invalid or expired verification challenge')
		err.status = 400
		throw err
	}
	const existingLinkMeta = parseMeta(linkChallenge.meta)
	if (provider === 'email') {
		verifyEmailChallengeCode(linkChallenge, existingLinkMeta, code, { deleteOnExhaust: true })
	} else if (provider === 'phone') {
		const isValid = await checkVerify(cleanIdentifier, code)
		if (!isValid) {
			const err = new Error('invalid or expired verification code')
			err.status = 400
			throw err
		}
	}
	return resolveIdentityLinkOrMerge({
		targetUserId: userId,
		provider,
		identifier: cleanIdentifier,
		challengeRow: linkChallenge,
		returnTo: existingLinkMeta?.return_to || null
	})
}

function mergeUsers (sourceUserId, targetUserId) {
	if (!sourceUserId || !targetUserId || sourceUserId === targetUserId) return
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Auth] Merging user ${sourceUserId} into ${targetUserId}`)
	}
	const roleHierarchy = { admin: 3, developer: 2, staff: 1 }
	const doMerge = db.transaction(() => {
		const sourceUser = db.prepare(`SELECT required_factors, stripe_customer_id FROM users WHERE id = ?`).get(sourceUserId)
		const targetUser = db.prepare(`SELECT required_factors, stripe_customer_id FROM users WHERE id = ?`).get(targetUserId)
		const maxFactors = Math.max(sourceUser?.required_factors || 1, targetUser?.required_factors || 1)
		const mergedCustomerId = targetUser?.stripe_customer_id || sourceUser?.stripe_customer_id || null
		db.prepare(`UPDATE users SET required_factors = ?, stripe_customer_id = ? WHERE id = ?`).run(maxFactors, mergedCustomerId, targetUserId)
		const sourceIdentities = db.prepare(`SELECT id, provider, identifier FROM user_identities WHERE user_id = ?`).all(sourceUserId)
		for (const si of sourceIdentities) {
			const existingTargetIdent = db.prepare(`SELECT id FROM user_identities WHERE user_id = ? AND provider = ? AND identifier = ?`).get(targetUserId, si.provider, si.identifier)
			if (existingTargetIdent) {
				db.prepare(`DELETE FROM user_identities WHERE id = ?`).run(si.id)
			} else {
				db.prepare(`UPDATE user_identities SET user_id = ? WHERE id = ?`).run(targetUserId, si.id)
			}
		}
		const targetIdentities = db.prepare(`SELECT id, provider, is_contact, is_profile FROM user_identities WHERE user_id = ? ORDER BY created_at ASC`).all(targetUserId)
		let hasContactPhone = false
		let hasContactEmail = false
		let hasProfile = false
		for (const ident of targetIdentities) {
			let contact = 0
			let profile = 0
			if (ident.provider === 'phone' && !hasContactPhone && ident.is_contact) {
				contact = 1
				hasContactPhone = true
			}
			if (ident.provider === 'email' && !hasContactEmail && ident.is_contact) {
				contact = 1
				hasContactEmail = true
			}
			if (!hasProfile && ident.is_profile) {
				profile = 1
				hasProfile = true
			}
			db.prepare(`UPDATE user_identities SET is_contact = ?, is_profile = ? WHERE id = ?`).run(contact, profile, ident.id)
		}
		if (!hasProfile && targetIdentities.length > 0) {
			db.prepare(`UPDATE user_identities SET is_profile = 1 WHERE id = ?`).run(targetIdentities[0].id)
		}
		const sourceMemberships = db.prepare(`SELECT * FROM agent_team WHERE user_id = ?`).all(sourceUserId)
		for (const m of sourceMemberships) {
			const existing = db.prepare(`SELECT * FROM agent_team WHERE agent_id = ? AND user_id = ?`).get(m.agent_id, targetUserId)
			if (!existing) {
				db.prepare(`UPDATE agent_team SET user_id = ? WHERE agent_id = ? AND user_id = ?`).run(targetUserId, m.agent_id, sourceUserId)
			} else {
				const sourceRank = roleHierarchy[m.role] || 0
				const targetRank = roleHierarchy[existing.role] || 0
				const newRole = sourceRank > targetRank ? m.role : existing.role
				const onCall = (existing.on_call || m.on_call) ? 1 : 0
				const phone = existing.phone || m.phone || ''
				const email = existing.email || m.email || ''
				const displayName = existing.display_name || m.display_name || ''
				const description = existing.description || m.description || ''
				db.prepare(`
					UPDATE agent_team
					SET role = ?, on_call = ?, phone = ?, email = ?, display_name = ?, description = ?
					WHERE agent_id = ? AND user_id = ?
				`).run(newRole, onCall, phone, email, displayName, description, m.agent_id, targetUserId)
				db.prepare(`DELETE FROM agent_team WHERE agent_id = ? AND user_id = ?`).run(m.agent_id, sourceUserId)
			}
		}
		db.prepare(`UPDATE interactions SET claimed_by = ? WHERE claimed_by = ?`).run(targetUserId, sourceUserId)
		db.prepare(`UPDATE notes SET created_by_user_id = ? WHERE created_by_user_id = ?`).run(targetUserId, sourceUserId)
		db.prepare(`DELETE FROM sessions WHERE user_id = ? AND type = 'challenge'`).run(sourceUserId)
		db.prepare(`UPDATE sessions SET user_id = ? WHERE user_id = ?`).run(targetUserId, sourceUserId)
		db.prepare(`DELETE FROM users WHERE id = ?`).run(sourceUserId)
	})
	doMerge()
}

function unlinkIdentity (userId, identityId) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	const identity = db.prepare(`SELECT * FROM user_identities WHERE id = ? AND user_id = ?`).get(identityId, userId)
	if (!identity) {
		const err = new Error('identity not found')
		err.status = 404
		throw err
	}
	const totalIdentities = db.prepare(`SELECT COUNT(*) as count FROM user_identities WHERE user_id = ?`).get(userId).count
	const user = db.prepare(`SELECT required_factors FROM users WHERE id = ?`).get(userId)
	const requiredFactors = user?.required_factors || 1
	if (totalIdentities <= 1) {
		const err = new Error('cannot remove your only authentication identity')
		err.status = 400
		throw err
	}
	if (totalIdentities - 1 < requiredFactors) {
		const err = new Error(`cannot remove identity: multi-factor authentication requires at least ${requiredFactors} linked methods`)
		err.status = 400
		throw err
	}
	const unlinkTx = db.transaction(() => {
		db.prepare(`DELETE FROM user_identities WHERE id = ?`).run(identityId)
		if (identity.is_contact) {
			const nextContact = db.prepare(`SELECT id FROM user_identities WHERE user_id = ? AND provider = ? LIMIT 1`).get(userId, identity.provider)
			if (nextContact) {
				db.prepare(`UPDATE user_identities SET is_contact = 1 WHERE id = ?`).run(nextContact.id)
			}
		}
		if (identity.is_profile) {
			const nextProfile = db.prepare(`SELECT id FROM user_identities WHERE user_id = ? LIMIT 1`).get(userId)
			if (nextProfile) {
				db.prepare(`UPDATE user_identities SET is_profile = 1 WHERE id = ?`).run(nextProfile.id)
			}
		}
	})
	unlinkTx()
	return { ok: true }
}

function updateSecuritySettings (userId, { required_factors, display_name }) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	if (required_factors !== undefined) {
		const factors = parseInt(required_factors, 10)
		if (isNaN(factors) || factors < 1) {
			const err = new Error('required_factors must be an integer >= 1')
			err.status = 400
			throw err
		}
		const totalIdentities = db.prepare(`SELECT COUNT(*) as count FROM user_identities WHERE user_id = ?`).get(userId).count
		if (factors > totalIdentities) {
			const err = new Error(`cannot require ${factors} factors: you only have ${totalIdentities} verified identities linked`)
			err.status = 400
			throw err
		}
		db.prepare(`UPDATE users SET required_factors = ? WHERE id = ?`).run(factors, userId)
	}
	if (display_name !== undefined) {
		db.prepare(`UPDATE users SET display_name = ? WHERE id = ?`).run(String(display_name || '').trim(), userId)
	}
	return getAccount(userId)
}
