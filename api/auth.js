import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, startVerify, checkVerify } from '../phone.js'
import { parseUA, sendMail, maskIdentifier, getAppName } from '../util.js'

export {
	createChallenge,
	getAuthStatus,
	answerChallenge,
	cancelChallenge,
	getMagicOtp,
	approveMagicOtp,
	logout,
	listSessions,
	deleteSession,
	deleteOtherSessions,
	getAccount,
	getSession,
	createSession,
	getUserById,
	getUserByIdentifier,
	listIdentities,
	updateIdentity,
	requestIdentityLink,
	verifyIdentityLink,
	unlinkIdentity,
	updateSecuritySettings,
	mergeUsers
}

function parseMeta (json) {
	if (!json) return {}
	try {
		const parsed = JSON.parse(json)
		return parsed && typeof parsed === 'object' ? parsed : {}
	} catch {
		return {}
	}
}

function parseVerifiedIdentities (json) {
	if (!json) return []
	try {
		const parsed = JSON.parse(json)
		return Array.isArray(parsed) ? parsed : []
	} catch {
		return []
	}
}

function verifyOtpCode (expected, received) {
	if (typeof expected !== 'string' || typeof received !== 'string') return false
	const bufA = Buffer.from(expected.trim())
	const bufB = Buffer.from(received.trim())
	if (bufA.byteLength !== bufB.byteLength) return false
	return crypto.timingSafeEqual(bufA, bufB)
}

function cleanExpiredSessions () {
	try {
		db.prepare(`DELETE FROM sessions WHERE expires_at IS NOT NULL AND datetime(expires_at) < datetime('now')`).run()
	} catch (e) {}
}

function getSession (sessionId) {
	if (!sessionId) return null
	cleanExpiredSessions()
	const session = db.prepare(`
		SELECT s.*, u.display_name, u.required_factors
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE s.id = ? AND s.type IN ('cookie', 'bearer') AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now')) AND s.user_id IS NOT NULL
	`).get(sessionId)
	return session || null
}

function createSession ({ userId, verifiedIdentities = [], userAgent = null, ip = null, expiresInDays = 30 }) {
	if (!userId) {
		const err = new Error('userId required')
		err.status = 400
		throw err
	}
	const expiresAt = expiresInDays ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString() : null
	const session = db.prepare(`
		INSERT INTO sessions (user_id, type, name, verified_identities, meta, user_agent, ip, expires_at)
		VALUES (?, 'cookie', 'Web Session', ?, '{}', ?, ?, ?)
		RETURNING *
	`).get(userId, JSON.stringify(verifiedIdentities), userAgent, ip, expiresAt)
	return session
}

function formatChallengeStatus (challengeRow) {
	const meta = parseMeta(challengeRow.meta)
	const isMerge = meta.kind === 'merge'
	const targetUserId = challengeRow.user_id
	let requiredFactors = 1
	let pendingIdentities = []
	const verifiedIdentities = parseVerifiedIdentities(challengeRow.verified_identities)
	if (targetUserId) {
		const targetUser = db.prepare(`SELECT id, display_name, required_factors FROM users WHERE id = ?`).get(targetUserId)
		requiredFactors = targetUser?.required_factors || 1
		const allIdentities = db.prepare(`
			SELECT id, provider, identifier, is_contact, is_profile
			FROM user_identities
			WHERE user_id = ?
		`).all(targetUserId)
		const verifiedIds = new Set(verifiedIdentities.map(v => v.identity_id))
		pendingIdentities = allIdentities
			.filter(ident => !verifiedIds.has(ident.id))
			.map(ident => ({
				id: ident.id,
				provider: ident.provider,
				masked: maskIdentifier(ident.identifier)
			}))
	}
	const remainingFactors = Math.max(0, requiredFactors - verifiedIdentities.length)
	return {
		authenticated: false,
		complete: false,
		pending: true,
		merging: isMerge,
		session_id: challengeRow.id,
		userId: targetUserId || null,
		requiredFactors,
		verifiedCount: verifiedIdentities.length,
		remainingFactors,
		provider: meta.provider || null,
		identifier: meta.identifier ? maskIdentifier(meta.identifier) : null,
		pendingIdentities,
		challenge: {
			type: meta.kind || 'login',
			provider: meta.provider || null,
			identifier: meta.identifier ? maskIdentifier(meta.identifier) : null,
			requiredFactors,
			verifiedCount: verifiedIdentities.length,
			remainingFactors,
			pendingIdentities
		}
	}
}

function transitionToOauthConsent (sessionId, userId, verifiedIdentities, returnTo) {
	const oauthUrl = new URL(returnTo, 'http://localhost')
	const query = Object.fromEntries(oauthUrl.searchParams.entries())
	const consentExpiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
	const consentMeta = {
		redirect_uri: query.redirect_uri || null,
		state: query.state || null,
		code_challenge: query.code_challenge || null,
		code_challenge_method: query.code_challenge_method || (query.code_challenge ? 'S256' : null)
	}
	const clientId = query.client_id || 'mcp_client'
	db.prepare(`
		UPDATE sessions
		SET user_id = ?, type = 'oauth_consent', name = ?, client_id = ?, verified_identities = ?, meta = ?, expires_at = ?
		WHERE id = ?
	`).run(userId, `${clientId} OAuth Consent`, clientId, JSON.stringify(verifiedIdentities), JSON.stringify(consentMeta), consentExpiresAt, sessionId)
	return sessionId
}

function getAuthStatus (sessionId, { isCookieSession = false } = {}) {
	cleanExpiredSessions()
	if (!sessionId) return { authenticated: false, complete: false, pending: false }
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(sessionId)
	if (!row) return { authenticated: false, complete: false, pending: false }
	if (row.type === 'challenge') {
		return formatChallengeStatus(row)
	}
	if (row.type === 'oauth_consent' && row.user_id) {
		const user = db.prepare(`SELECT id, display_name, required_factors FROM users WHERE id = ?`).get(row.user_id)
		return {
			authenticated: true,
			complete: true,
			pending: false,
			stateless: true,
			consent_token: row.id,
			session_id: row.id,
			userId: row.user_id,
			user: {
				id: user?.id,
				display_name: user?.display_name
			}
		}
	}
	if ((row.type === 'cookie' || row.type === 'bearer') && row.user_id) {
		const activeMerge = db.prepare(`
			SELECT * FROM sessions
			WHERE type = 'challenge'
				AND json_extract(meta, '$.kind') = 'merge'
				AND json_extract(meta, '$.target_user_id') = ?
				AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
			ORDER BY created_at DESC
			LIMIT 1
		`).get(row.user_id)
		if (activeMerge) {
			return formatChallengeStatus(activeMerge)
		}
		const meta = parseMeta(row.meta)
		let claimable = false
		if (meta.claimable) {
			claimable = true
			db.prepare(`UPDATE sessions SET meta = '{}' WHERE id = ?`).run(row.id)
		}
		const user = db.prepare(`SELECT id, display_name, required_factors FROM users WHERE id = ?`).get(row.user_id)
		return {
			authenticated: true,
			complete: true,
			pending: false,
			setCookie: isCookieSession || claimable,
			session_id: row.id,
			userId: row.user_id,
			user: {
				id: user?.id,
				display_name: user?.display_name
			}
		}
	}
	return { authenticated: false, complete: false, pending: false }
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

async function createChallenge (arg, userAgent, ip, returnTo, existingSessionId = null, identity = null, channel = 'sms') {
	cleanExpiredSessions()
	const opts = (arg && typeof arg === 'object' && !Array.isArray(arg)) ? arg : {
		identifier: arg,
		userAgent,
		ip,
		returnTo,
		session_id: existingSessionId,
		identity,
		channel
	}
	let existingChallenge = null
	let existingMeta = {}
	const rawSessionId = opts.session_id || opts.token || null
	if (rawSessionId) {
		existingChallenge = db.prepare(`
			SELECT * FROM sessions
			WHERE id = ? AND type = 'challenge' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		`).get(rawSessionId)
		if (!existingChallenge) {
			const err = new Error('invalid or expired challenge')
			err.status = 400
			throw err
		}
		existingMeta = parseMeta(existingChallenge.meta)
	}
	let provider = null
	let identifier = null
	let targetUserId = existingChallenge?.user_id || null
	const verifiedIdentities = existingChallenge ? parseVerifiedIdentities(existingChallenge.verified_identities) : []
	const rawIdentity = opts.identity || opts.identity_id || null
	if (rawIdentity) {
		const identRow = db.prepare(`SELECT * FROM user_identities WHERE id = ? OR identifier = ?`).get(rawIdentity, rawIdentity)
		if (!identRow) {
			const err = new Error('identity not found')
			err.status = 400
			throw err
		}
		provider = identRow.provider
		identifier = identRow.identifier
		targetUserId = identRow.user_id
	} else {
		const rawIdentifier = opts.identifier || opts.phone || opts.email || null
		if (!rawIdentifier || typeof rawIdentifier !== 'string') {
			const err = new Error('phone or email required')
			err.status = 400
			throw err
		}
		const clean = rawIdentifier.trim()
		const isEmail = clean.includes('@')
		provider = isEmail ? 'email' : 'phone'
		if (isEmail) {
			if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
				const err = new Error('invalid email address')
				err.status = 400
				throw err
			}
			identifier = clean.toLowerCase()
		} else {
			try {
				identifier = normalizePhone(clean)
			} catch (err) {
				const e = new Error('invalid phone number')
				e.status = 400
				throw e
			}
		}
		const existingUser = getUserByIdentifier(identifier)
		if (existingUser) {
			targetUserId = existingUser.id
		}
	}
	const isEmail = provider === 'email'
	const code = isEmail ? String(Math.floor(100000 + Math.random() * 900000)) : null
	const magicToken = isEmail ? crypto.randomBytes(24).toString('base64url') : null
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
	const returnToVal = opts.returnTo ?? opts.return_to ?? existingMeta.return_to ?? null
	const rememberVal = opts.remember !== undefined ? (opts.remember !== false && opts.remember !== 'false') : (existingMeta.remember ?? true)
	const meta = {
		kind: existingMeta.kind || 'login',
		provider,
		identifier,
		code,
		token: magicToken,
		attempts: 0,
		target_user_id: existingMeta.target_user_id || null,
		return_to: returnToVal,
		remember: rememberVal
	}
	const challengeName = isEmail ? 'Email Challenge' : 'Phone Challenge'
	let sessionRow
	if (existingChallenge) {
		sessionRow = db.prepare(`
			UPDATE sessions
			SET user_id = ?, name = ?, verified_identities = ?, meta = ?, user_agent = COALESCE(?, user_agent), ip = COALESCE(?, ip), expires_at = ?
			WHERE id = ?
			RETURNING *
		`).get(targetUserId, challengeName, JSON.stringify(verifiedIdentities), JSON.stringify(meta), opts.userAgent || null, opts.ip || null, expiresAt, existingChallenge.id)
	} else {
		sessionRow = db.prepare(`
			INSERT INTO sessions (user_id, type, name, verified_identities, meta, user_agent, ip, expires_at)
			VALUES (?, 'challenge', ?, ?, ?, ?, ?, ?)
			RETURNING *
		`).get(targetUserId, challengeName, JSON.stringify(verifiedIdentities), JSON.stringify(meta), opts.userAgent || null, opts.ip || null, expiresAt)
	}
	if (isEmail) {
		const appUrl = process.env.APP_URL || 'http://localhost:8080'
		const queryParams = new URLSearchParams({ token: magicToken })
		if (returnToVal) queryParams.set('return_to', returnToVal)
		const magicUrl = `${appUrl.replace(/\/$/, '')}/auth?${queryParams.toString()}`
		const deviceInfo = parseUA(opts.userAgent)
		const ipInfo = opts.ip ? ` (${opts.ip})` : ''
		console.log(`[Auth] Email OTP requested for ${identifier}:`)
		console.log(`  🔗 Magic Link: ${magicUrl}`)
		console.log(`  🔑 Security Code: ${code}`)
		const appName = getAppName()
		await sendMail({
			to: identifier,
			subject: `Sign in to ${appName}`,
			text: `Sign in to ${appName}:\n\n${magicUrl}\n\nDevice: ${deviceInfo}${ipInfo}\nExpires in 10 minutes. If you did not request this, please ignore this email.`,
			html: `<p>Click below to sign in to ${appName}:</p><p><a href="${magicUrl}">Sign in to ${appName}</a></p><p style="color: #666; font-size: 13px;">Device: ${deviceInfo}${ipInfo}<br>Expires in 10 minutes.</p>`
		})
	} else {
		console.log(`[Auth] Phone verification requested for ${identifier} via ${opts.channel === 'call' ? 'call' : 'sms'}`)
		await startVerify(identifier, opts.channel || 'sms')
	}
	return {
		session_id: sessionRow.id,
		isEmail,
		provider,
		identifier
	}
}

function getMagicOtp (token) {
	if (!token) return null
	cleanExpiredSessions()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE type = 'challenge' AND json_extract(meta, '$.token') = ? AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(token)
	if (!row) return null
	const meta = parseMeta(row.meta)
	if (meta.provider !== 'email' || !meta.code || !meta.token) return null
	return {
		id: meta.token,
		token: meta.token,
		session_id: row.id,
		email: meta.identifier,
		code: meta.code,
		link_user_id: meta.target_user_id || null,
		attempts: meta.attempts || 0,
		ip: row.ip,
		user_agent: row.user_agent,
		expires_at: row.expires_at,
		created_at: row.created_at
	}
}

async function approveMagicOtp (token, approvingUserAgent, approvingIp) {
	if (!token) {
		const err = new Error('token required')
		err.status = 400
		throw err
	}
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE type = 'challenge' AND json_extract(meta, '$.token') = ? AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(token)
	const meta = row ? parseMeta(row.meta) : null
	if (!row || meta.provider !== 'email' || !meta.code || !meta.token) {
		const err = new Error('invalid or expired sign-in link')
		err.status = 400
		throw err
	}
	const email = meta.identifier
	const isLink = meta.kind === 'link' || meta.kind === 'merge' || !!meta.target_user_id
	if (meta.kind === 'link' && meta.target_user_id) {
		const user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(meta.target_user_id)
		if (user) {
			const conflict = getUserByIdentifier(email)
			if (conflict && conflict.id !== user.id) {
				const requiredFactors = conflict.required_factors || 1
				if (requiredFactors > 1) {
					const conflictIdentity = db.prepare(`SELECT id, provider, identifier FROM user_identities WHERE user_id = ? AND provider = 'email' AND identifier = ?`).get(conflict.id, email)
					const initialVerified = [{
						identity_id: conflictIdentity.id,
						provider: conflictIdentity.provider,
						identifier: conflictIdentity.identifier,
						verified_at: new Date().toISOString()
					}]
					const nextMeta = {
						kind: 'merge',
						target_user_id: user.id,
						provider: null,
						identifier: null,
						code: null,
						token: null,
						attempts: 0,
						return_to: meta.return_to || null
					}
					const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
					db.prepare(`
						UPDATE sessions
						SET user_id = ?, name = 'Account Merge Challenge', verified_identities = ?, meta = ?, expires_at = ?
						WHERE id = ?
					`).run(conflict.id, JSON.stringify(initialVerified), JSON.stringify(nextMeta), expiresAt, row.id)
					return {
						ok: true,
						user,
						isLink: true,
						merging: true,
						complete: false,
						requiresMfa: true,
						requiredFactors,
						remainingFactors: requiredFactors - 1,
						session_id: row.id
					}
				}
				db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id)
				mergeUsers(conflict.id, user.id)
			} else if (!conflict) {
				const hasContact = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'email' AND is_contact = 1`).get(user.id)
				const hasProfile = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1`).get(user.id)
				db.prepare(`
					INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
					VALUES (lower(hex(randomblob(16))), ?, 'email', ?, ?, ?)
				`).run(user.id, email, hasContact ? 0 : 1, hasProfile ? 0 : 1)
				db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id)
			} else {
				db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id)
			}
			return {
				ok: true,
				user,
				isLink: true,
				complete: true,
				requiresMfa: false,
				requiredFactors: user.required_factors || 1,
				remainingFactors: 0,
				session_id: row.id
			}
		}
	}
	let user = row.user_id ? db.prepare(`SELECT * FROM users WHERE id = ?`).get(row.user_id) : null
	if (!user) {
		user = getUserByIdentifier(email)
		if (!user) {
			const newId = crypto.randomUUID().replace(/-/g, '')
			user = db.prepare(`
				INSERT INTO users (id, display_name, required_factors)
				VALUES (?, '', 1)
				RETURNING *
			`).get(newId)
			db.prepare(`
				INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
				VALUES (lower(hex(randomblob(16))), ?, 'email', ?, 1, 1)
			`).run(user.id, email)
		}
	}
	let identity = db.prepare(`
		SELECT * FROM user_identities WHERE user_id = ? AND provider = 'email' AND identifier = ?
	`).get(user.id, email)
	if (!identity) {
		const hasContact = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'email' AND is_contact = 1`).get(user.id)
		const hasProfile = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1`).get(user.id)
		const id = crypto.randomUUID().replace(/-/g, '')
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (?, ?, 'email', ?, ?, ?)
		`).run(id, user.id, email, hasContact ? 0 : 1, hasProfile ? 0 : 1)
		identity = db.prepare(`SELECT * FROM user_identities WHERE id = ?`).get(id)
	}
	const existingVerified = parseVerifiedIdentities(row.verified_identities)
	const filtered = existingVerified.filter(v => v.identity_id !== identity.id)
	filtered.push({
		identity_id: identity.id,
		provider: identity.provider,
		identifier: identity.identifier,
		verified_at: new Date().toISOString()
	})
	const requiredFactors = user.required_factors || 1
	const isComplete = filtered.length >= requiredFactors
	const remainingFactors = Math.max(0, requiredFactors - filtered.length)
	if (!isComplete) {
		const nextMeta = {
			...meta,
			provider: null,
			identifier: null,
			code: null,
			token: null,
			attempts: 0
		}
		const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
		db.prepare(`
			UPDATE sessions
			SET user_id = ?, verified_identities = ?, meta = ?, expires_at = ?
			WHERE id = ?
		`).run(user.id, JSON.stringify(filtered), JSON.stringify(nextMeta), expiresAt, row.id)
		console.log(`[Auth] Magic OTP factor verified for ${email} (user: ${user.id}, remainingFactors: ${remainingFactors})`)
		return {
			ok: true,
			user: null,
			isLink,
			merging: meta.kind === 'merge',
			complete: false,
			requiresMfa: true,
			requiredFactors,
			remainingFactors,
			session_id: row.id
		}
	}
	if (meta.kind === 'merge' && meta.target_user_id) {
		db.prepare(`DELETE FROM sessions WHERE id = ?`).run(row.id)
		mergeUsers(user.id, meta.target_user_id)
		const loggedInUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(meta.target_user_id)
		console.log(`[Auth] Magic OTP merge complete for ${email} into ${meta.target_user_id}`)
		return {
			ok: true,
			user: loggedInUser,
			isLink: true,
			merging: true,
			merged: true,
			complete: true,
			requiresMfa: false,
			requiredFactors,
			remainingFactors: 0,
			session_id: row.id
		}
	}
	if (meta.remember === false && meta.return_to?.startsWith('/oauth/authorize')) {
		transitionToOauthConsent(row.id, user.id, filtered, meta.return_to)
		return {
			ok: true,
			user,
			isLink: false,
			complete: true,
			requiresMfa: false,
			requiredFactors,
			remainingFactors: 0,
			consent_token: row.id,
			session: null,
			session_id: row.id
		}
	}
	const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
	const updatedSession = db.prepare(`
		UPDATE sessions
		SET user_id = ?, type = 'cookie', name = 'Web Session', verified_identities = ?, meta = '{"claimable":true}', expires_at = ?
		WHERE id = ?
		RETURNING *
	`).get(user.id, JSON.stringify(filtered), sessionExpiresAt, row.id)
	console.log(`[Auth] Magic OTP approved for ${email} (user: ${user.id}, session: ${row.id}, complete: true)`)
	return {
		ok: true,
		user,
		isLink: false,
		complete: true,
		requiresMfa: false,
		requiredFactors,
		remainingFactors: 0,
		session: updatedSession,
		session_id: updatedSession.id
	}
}

async function answerChallenge (sessionIdOrBody, bodyArg = {}, userAgent, ip) {
	cleanExpiredSessions()
	let sessionId = null
	let body = {}
	if (typeof sessionIdOrBody === 'string') {
		sessionId = sessionIdOrBody
		body = bodyArg || {}
	} else if (sessionIdOrBody && typeof sessionIdOrBody === 'object') {
		body = { ...sessionIdOrBody, ...(bodyArg || {}) }
		sessionId = body.session_id || null
	}
	if (body.token && !body.code && !body.identity && !body.identity_id && !body.resend) {
		return await approveMagicOtp(body.token, userAgent, ip)
	}
	if (!sessionId) {
		const err = new Error('challenge session missing, please start over')
		err.status = 400
		throw err
	}
	let challenge = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'challenge' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(sessionId)
	if (!challenge) {
		const activeCookie = db.prepare(`
			SELECT * FROM sessions
			WHERE id = ? AND type = 'cookie' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		`).get(sessionId)
		if (activeCookie?.user_id) {
			challenge = db.prepare(`
				SELECT * FROM sessions
				WHERE type = 'challenge'
					AND json_extract(meta, '$.kind') = 'merge'
					AND json_extract(meta, '$.target_user_id') = ?
					AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
				ORDER BY created_at DESC
				LIMIT 1
			`).get(activeCookie.user_id)
		}
	}
	if (!challenge) {
		const err = new Error('invalid or expired challenge')
		err.status = 400
		throw err
	}
	const meta = parseMeta(challenge.meta)
	const verifiedIdentities = parseVerifiedIdentities(challenge.verified_identities)
	const identityVal = body.identity || body.identity_id || null
	if (identityVal || body.resend) {
		let provider = meta.provider
		let identifier = meta.identifier
		if (identityVal) {
			const targetUserId = challenge.user_id
			if (!targetUserId) {
				const err = new Error('cannot select identity on unlinked challenge')
				err.status = 400
				throw err
			}
			const ident = db.prepare(`SELECT * FROM user_identities WHERE user_id = ? AND (id = ? OR identifier = ?)`).get(targetUserId, identityVal, identityVal)
			if (!ident) {
				const err = new Error('identity not found')
				err.status = 400
				throw err
			}
			if (verifiedIdentities.some(v => v.identity_id === ident.id)) {
				const err = new Error(`This ${ident.provider} has already been verified for this challenge`)
				err.status = 400
				throw err
			}
			provider = ident.provider
			identifier = ident.identifier
		} else if (body.resend) {
			if (!provider || !identifier) {
				const err = new Error('no factor currently selected')
				err.status = 400
				throw err
			}
		}
		const isEmail = provider === 'email'
		const code = isEmail ? String(Math.floor(100000 + Math.random() * 900000)) : null
		const magicToken = isEmail ? crypto.randomBytes(24).toString('base64url') : null
		const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
		const nextMeta = {
			...meta,
			provider,
			identifier,
			code,
			token: magicToken,
			attempts: 0,
			return_to: body.return_to ?? meta.return_to ?? null,
			remember: body.remember !== undefined ? (body.remember !== false && body.remember !== 'false') : (meta.remember ?? true)
		}
		db.prepare(`
			UPDATE sessions
			SET meta = ?, user_agent = COALESCE(?, user_agent), ip = COALESCE(?, ip), expires_at = ?
			WHERE id = ?
		`).run(JSON.stringify(nextMeta), userAgent || null, ip || null, expiresAt, challenge.id)
		if (isEmail) {
			const appUrl = process.env.APP_URL || 'http://localhost:8080'
			const queryParams = new URLSearchParams({ token: magicToken })
			if (nextMeta.return_to) queryParams.set('return_to', nextMeta.return_to)
			const magicUrl = `${appUrl.replace(/\/$/, '')}/auth?${queryParams.toString()}`
			const deviceInfo = parseUA(userAgent || challenge.user_agent)
			const ipInfo = (ip || challenge.ip) ? ` (${ip || challenge.ip})` : ''
			console.log(`[Auth] Email OTP requested for ${identifier}:`)
			console.log(`  🔗 Magic Link: ${magicUrl}`)
			console.log(`  🔑 Security Code: ${code}`)
			const appName = getAppName()
			await sendMail({
				to: identifier,
				subject: `Sign in to ${appName}`,
				text: `Sign in to ${appName}:\n\n${magicUrl}\n\nDevice: ${deviceInfo}${ipInfo}\nExpires in 10 minutes. If you did not request this, please ignore this email.`,
				html: `<p>Click below to sign in to ${appName}:</p><p><a href="${magicUrl}">Sign in to ${appName}</a></p><p style="color: #666; font-size: 13px;">Device: ${deviceInfo}${ipInfo}<br>Expires in 10 minutes.</p>`
			})
		} else {
			console.log(`[Auth] Phone verification requested for ${identifier} via ${body.channel === 'call' ? 'call' : 'sms'}`)
			await startVerify(identifier, body.channel || 'sms')
		}
		return {
			ok: true,
			isEmail,
			provider,
			identifier: maskIdentifier(identifier),
			session_id: challenge.id
		}
	}
	const code = body.code
	if (!code) {
		const err = new Error('code, token, or identity required')
		err.status = 400
		throw err
	}
	const provider = meta.provider
	const identifier = meta.identifier
	if (!provider || !identifier) {
		const err = new Error('no factor currently selected')
		err.status = 400
		throw err
	}
	if (provider === 'email') {
		if (!meta.code) {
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
				const burnedMeta = { ...meta, code: null, token: null, attempts: nextAttempts }
				db.prepare(`UPDATE sessions SET meta = ? WHERE id = ?`).run(JSON.stringify(burnedMeta), challenge.id)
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
	} else {
		const isValid = await checkVerify(identifier, code)
		if (!isValid) {
			const err = new Error('invalid or expired code')
			err.status = 400
			throw err
		}
	}
	const isMerge = meta.kind === 'merge'
	let user = null
	if (isMerge) {
		user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(challenge.user_id)
		if (!user) {
			const err = new Error('user not found')
			err.status = 404
			throw err
		}
	} else {
		if (challenge.user_id) {
			user = db.prepare(`SELECT * FROM users WHERE id = ?`).get(challenge.user_id)
		}
		if (!user) {
			user = getUserByIdentifier(identifier)
		}
		if (!user) {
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
	}
	let identity = db.prepare(`
		SELECT * FROM user_identities WHERE user_id = ? AND provider = ? AND identifier = ?
	`).get(user.id, provider, identifier)
	if (!identity) {
		const hasContact = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND provider = ? AND is_contact = 1`).get(user.id, provider)
		const hasProfile = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1`).get(user.id)
		const id = crypto.randomUUID().replace(/-/g, '')
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(id, user.id, provider, identifier, hasContact ? 0 : 1, hasProfile ? 0 : 1)
		identity = db.prepare(`SELECT * FROM user_identities WHERE id = ?`).get(id)
	}
	const filtered = verifiedIdentities.filter(v => v.identity_id !== identity.id)
	filtered.push({
		identity_id: identity.id,
		provider: identity.provider,
		identifier: identity.identifier,
		verified_at: new Date().toISOString()
	})
	const requiredFactors = user.required_factors || 1
	const complete = filtered.length >= requiredFactors
	if (isMerge) {
		if (complete) {
			const targetUserId = meta.target_user_id
			db.prepare(`DELETE FROM sessions WHERE id = ?`).run(challenge.id)
			mergeUsers(challenge.user_id, targetUserId)
			const loggedInUser = db.prepare(`SELECT * FROM users WHERE id = ?`).get(targetUserId)
			return {
				ok: true,
				complete: true,
				merging: true,
				merged: true,
				user: loggedInUser,
				verifiedIdentities: filtered,
				requiredFactors,
				remainingFactors: 0
			}
		}
		const nextMeta = {
			...meta,
			provider: null,
			identifier: null,
			code: null,
			token: null,
			attempts: 0
		}
		const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
		db.prepare(`
			UPDATE sessions
			SET verified_identities = ?, meta = ?, expires_at = ?
			WHERE id = ?
		`).run(JSON.stringify(filtered), JSON.stringify(nextMeta), expiresAt, challenge.id)
		const allIdentities = db.prepare(`SELECT id, provider, identifier, is_contact, is_profile FROM user_identities WHERE user_id = ?`).all(user.id)
		const verifiedIds = new Set(filtered.map(v => v.identity_id))
		const pendingIdentities = allIdentities
			.filter(i => !verifiedIds.has(i.id))
			.map(i => ({ id: i.id, provider: i.provider, masked: maskIdentifier(i.identifier) }))
		return {
			ok: true,
			complete: false,
			merging: true,
			user: null,
			verifiedIdentities: filtered,
			requiredFactors,
			remainingFactors: Math.max(0, requiredFactors - filtered.length),
			pendingIdentities,
			session_id: challenge.id
		}
	}
	if (complete) {
		const effectiveReturnTo = body.return_to ?? meta.return_to ?? null
		const effectiveRemember = body.remember !== undefined ? (body.remember !== false && body.remember !== 'false') : (meta.remember ?? true)
		if (!effectiveRemember && effectiveReturnTo?.startsWith('/oauth/authorize')) {
			transitionToOauthConsent(challenge.id, user.id, filtered, effectiveReturnTo)
			return {
				ok: true,
				complete: true,
				user,
				consent_token: challenge.id,
				session: null,
				session_id: challenge.id,
				verifiedIdentities: filtered,
				requiredFactors,
				remainingFactors: 0
			}
		}
		const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
		const session = db.prepare(`
			UPDATE sessions
			SET user_id = ?, type = 'cookie', name = 'Web Session', verified_identities = ?, meta = '{}', user_agent = COALESCE(?, user_agent), ip = COALESCE(?, ip), expires_at = ?
			WHERE id = ?
			RETURNING *
		`).get(user.id, JSON.stringify(filtered), userAgent || null, ip || null, sessionExpiresAt, challenge.id)
		return {
			ok: true,
			complete: true,
			user,
			session,
			session_id: session.id,
			verifiedIdentities: filtered,
			requiredFactors,
			remainingFactors: 0
		}
	}
	const nextMeta = {
		...meta,
		provider: null,
		identifier: null,
		code: null,
		token: null,
		attempts: 0
	}
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
	db.prepare(`
		UPDATE sessions
		SET user_id = ?, verified_identities = ?, meta = ?, expires_at = ?
		WHERE id = ?
	`).run(user.id, JSON.stringify(filtered), JSON.stringify(nextMeta), expiresAt, challenge.id)
	const allIdentities = db.prepare(`SELECT id, provider, identifier, is_contact, is_profile FROM user_identities WHERE user_id = ?`).all(user.id)
	const verifiedIds = new Set(filtered.map(v => v.identity_id))
	const pendingIdentities = allIdentities
		.filter(i => !verifiedIds.has(i.id))
		.map(i => ({ id: i.id, provider: i.provider, masked: maskIdentifier(i.identifier) }))
	return {
		ok: true,
		complete: false,
		user: null,
		verifiedIdentities: filtered,
		requiredFactors,
		remainingFactors: Math.max(0, requiredFactors - filtered.length),
		pendingIdentities,
		session_id: challenge.id
	}
}

function cancelChallenge (sessionId, userId = null) {
	if (sessionId) {
		db.prepare(`DELETE FROM sessions WHERE id = ? AND type = 'challenge'`).run(sessionId)
	}
	if (userId) {
		db.prepare(`
			DELETE FROM sessions
			WHERE type = 'challenge'
				AND (user_id = ? OR json_extract(meta, '$.target_user_id') = ?)
		`).run(userId, userId)
	}
	return { ok: true }
}

function logout (sessionId) {
	if (!sessionId) return
	db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId)
}

function listSessions (userId, currentSessionId) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	cleanExpiredSessions()
	const sessions = db.prepare(`
		SELECT id, type, name, client_id, created_at, expires_at, last_active_at, user_agent, ip, verified_identities
		FROM sessions
		WHERE user_id = ? AND type IN ('cookie', 'bearer') AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		ORDER BY COALESCE(last_active_at, created_at) DESC
	`).all(userId)
	return sessions.map(s => ({
		id: s.id,
		type: s.type || 'cookie',
		name: s.name || '',
		client_id: s.client_id || null,
		created_at: s.created_at,
		expires_at: s.expires_at,
		last_active_at: s.last_active_at || s.created_at,
		ip: s.ip,
		device_info: s.type === 'bearer' ? (s.name || `${s.client_id || 'API'} Client`) : parseUA(s.user_agent),
		verified_identities: parseVerifiedIdentities(s.verified_identities),
		is_current: s.id === currentSessionId
	}))
}

function deleteSession (targetSessionId, userId, currentSessionId = null) {
	const sessionId = targetSessionId === 'current' ? currentSessionId : targetSessionId
	if (!sessionId) {
		const err = new Error('session not found')
		err.status = 404
		throw err
	}
	const targetSession = db.prepare('SELECT user_id FROM sessions WHERE id = ?').get(sessionId)
	if (!targetSession || targetSession.user_id !== userId) {
		const err = new Error('forbidden')
		err.status = 403
		throw err
	}
	db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
	return true
}

function deleteOtherSessions (userId, currentSessionId) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	if (currentSessionId) {
		db.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').run(userId, currentSessionId)
	} else {
		db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
	}
	return true
}

function getAccount (userId, currentSessionId) {
	cleanExpiredSessions()
	const user = db.prepare(`SELECT id, display_name, required_factors, created_at FROM users WHERE id = ?`).get(userId)
	if (!user) {
		const err = new Error('user not found')
		err.status = 404
		throw err
	}
	const sessions = db.prepare(`
		SELECT id, type, name, client_id, created_at, expires_at, last_active_at, user_agent, ip, verified_identities
		FROM sessions
		WHERE user_id = ? AND type IN ('cookie', 'bearer') AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		ORDER BY COALESCE(last_active_at, created_at) DESC
	`).all(userId)
	const identities = db.prepare(`
		SELECT id, provider, identifier, is_contact, is_profile, verified_at, created_at
		FROM user_identities
		WHERE user_id = ?
		ORDER BY is_profile DESC, is_contact DESC, created_at ASC
	`).all(userId)
	return {
		user: {
			id: user.id,
			display_name: user.display_name,
			required_factors: user.required_factors || 1,
			created_at: user.created_at
		},
		identities,
		sessions: sessions.map(s => ({
			id: s.id,
			type: s.type || 'cookie',
			name: s.name || '',
			client_id: s.client_id || null,
			created_at: s.created_at,
			expires_at: s.expires_at,
			last_active_at: s.last_active_at || s.created_at,
			ip: s.ip,
			device_info: s.type === 'bearer' ? (s.name || `${s.client_id || 'API'} Client`) : parseUA(s.user_agent),
			verified_identities: parseVerifiedIdentities(s.verified_identities),
			is_current: s.id === currentSessionId
		}))
	}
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
	cleanExpiredSessions()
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

async function verifyIdentityLink (userId, { provider, identifier, code, session_id }) {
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
	cleanExpiredSessions()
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
	if (session_id) {
		linkChallenge = db.prepare(`
			SELECT * FROM sessions
			WHERE id = ? AND type = 'challenge' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
		`).get(session_id)
	}
	if (!linkChallenge) {
		linkChallenge = db.prepare(`
			SELECT * FROM sessions
			WHERE type = 'challenge'
				AND json_extract(meta, '$.identifier') = ?
				AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
			ORDER BY (CASE WHEN json_extract(meta, '$.target_user_id') = ? THEN 0 ELSE 1 END), created_at DESC
			LIMIT 1
		`).get(cleanIdentifier, userId)
	}
	const existingLinkMeta = linkChallenge ? parseMeta(linkChallenge.meta) : null
	if (provider === 'email') {
		if (!linkChallenge || !existingLinkMeta?.code) {
			const err = new Error('invalid or expired code')
			err.status = 400
			throw err
		}
		const attempts = existingLinkMeta.attempts || 0
		if (attempts >= 5) {
			db.prepare(`DELETE FROM sessions WHERE id = ?`).run(linkChallenge.id)
			const err = new Error('too many failed attempts, please request a new code')
			err.status = 429
			throw err
		}
		if (!verifyOtpCode(existingLinkMeta.code, String(code))) {
			const nextAttempts = attempts + 1
			if (nextAttempts >= 5) {
				db.prepare(`DELETE FROM sessions WHERE id = ?`).run(linkChallenge.id)
				const err = new Error('too many failed attempts, please request a new code')
				err.status = 429
				throw err
			}
			const updatedMeta = { ...existingLinkMeta, attempts: nextAttempts }
			db.prepare(`UPDATE sessions SET meta = ? WHERE id = ?`).run(JSON.stringify(updatedMeta), linkChallenge.id)
			const err = new Error('invalid or expired code')
			err.status = 400
			throw err
		}
	} else if (provider === 'phone') {
		const isValid = await checkVerify(cleanIdentifier, code)
		if (!isValid) {
			const err = new Error('invalid or expired verification code')
			err.status = 400
			throw err
		}
	}
	const conflict = getUserByIdentifier(cleanIdentifier)
	if (conflict && conflict.id !== userId) {
		const requiredFactors = conflict.required_factors || 1
		if (requiredFactors > 1) {
			const conflictIdentity = db.prepare(`
				SELECT id, provider, identifier FROM user_identities
				WHERE user_id = ? AND provider = ? AND identifier = ?
			`).get(conflict.id, provider, cleanIdentifier)
			const initialVerified = [{
				identity_id: conflictIdentity.id,
				provider: conflictIdentity.provider,
				identifier: conflictIdentity.identifier,
				verified_at: new Date().toISOString()
			}]
			const mergeMeta = {
				kind: 'merge',
				target_user_id: userId,
				provider: null,
				identifier: null,
				code: null,
				token: null,
				attempts: 0,
				return_to: existingLinkMeta?.return_to || null
			}
			const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
			let mergeSession
			if (linkChallenge) {
				mergeSession = db.prepare(`
					UPDATE sessions
					SET user_id = ?, name = 'Account Merge Challenge', verified_identities = ?, meta = ?, expires_at = ?
					WHERE id = ?
					RETURNING *
				`).get(conflict.id, JSON.stringify(initialVerified), JSON.stringify(mergeMeta), expiresAt, linkChallenge.id)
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
				identifier: cleanIdentifier,
				merging: true,
				complete: false,
				requiresMfa: true,
				requiredFactors,
				remainingFactors: requiredFactors - 1,
				session_id: mergeSession.id
			}
		}
		if (linkChallenge) {
			db.prepare(`DELETE FROM sessions WHERE id = ?`).run(linkChallenge.id)
		}
		mergeUsers(conflict.id, userId)
		return { ok: true, provider, identifier: cleanIdentifier, complete: true, merged: true }
	} else if (!conflict) {
		if (linkChallenge) {
			db.prepare(`DELETE FROM sessions WHERE id = ?`).run(linkChallenge.id)
		}
		const hasContact = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND provider = ? AND is_contact = 1`).get(userId, provider)
		const hasProfile = db.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND is_profile = 1`).get(userId)
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?, ?)
		`).run(userId, provider, cleanIdentifier, hasContact ? 0 : 1, hasProfile ? 0 : 1)
	} else if (linkChallenge) {
		db.prepare(`DELETE FROM sessions WHERE id = ?`).run(linkChallenge.id)
	}
	return { ok: true, provider, identifier: cleanIdentifier, complete: true }
}

function mergeUsers (sourceUserId, targetUserId) {
	if (!sourceUserId || !targetUserId || sourceUserId === targetUserId) return
	console.log(`[Auth] Merging user ${sourceUserId} into ${targetUserId}`)
	const roleHierarchy = { admin: 3, developer: 2, staff: 1 }
	const doMerge = db.transaction(() => {
		const sourceUser = db.prepare(`SELECT required_factors FROM users WHERE id = ?`).get(sourceUserId)
		const targetUser = db.prepare(`SELECT required_factors FROM users WHERE id = ?`).get(targetUserId)
		const maxFactors = Math.max(sourceUser?.required_factors || 1, targetUser?.required_factors || 1)
		db.prepare(`UPDATE users SET required_factors = ? WHERE id = ?`).run(maxFactors, targetUserId)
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
