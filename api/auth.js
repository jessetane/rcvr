import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, startVerify, checkVerify } from '../phone.js'
import { parseUA, maskIdentifier, getAppName } from '../util.js'
import { sendMail } from '../email.js'
import { validateAuthorizeParams, verifyCodeChallenge } from '../oauth.js'
import {
	cleanExpiredSessions,
	parseMeta,
	parseVerifiedIdentities,
	getSession,
	createSession,
	listSessions,
	deleteSession,
	deleteOtherSessions,
	logout,
	createConsentSession,
	getConsentSession,
	createAuthCode,
	consumeAuthCode,
	createToken
} from './sessions.js'
import {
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
} from './account.js'

export {
	createChallenge,
	getAuthStatus,
	answerChallenge,
	cancelChallenge,
	getMagicOtp,
	inspectMagicOtp,
	approveMagicOtp,
	transitionToOauthConsent,
	prepareOAuthAuthorize,
	approveOAuthConsent,
	exchangeOAuthToken,
	getSession,
	createSession,
	listSessions,
	deleteSession,
	deleteOtherSessions,
	logout,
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

async function sendEmailChallengeOtp ({ identifier, magicToken, code, returnTo, userAgent, ip }) {
	const appUrl = process.env.APP_URL || 'http://localhost:8080'
	const queryParams = new URLSearchParams({ token: magicToken })
	if (returnTo) queryParams.set('return_to', returnTo)
	const magicUrl = `${appUrl.replace(/\/$/, '')}/auth?${queryParams.toString()}`
	const deviceInfo = parseUA(userAgent)
	const ipInfo = ip ? ` (${ip})` : ''
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Auth] Email OTP requested for ${identifier}:`)
		console.log(`  🔗 Magic Link: ${magicUrl}`)
		console.log(`  🔑 Security Code: ${code}`)
	}
	const appName = getAppName()
	await sendMail({
		to: identifier,
		subject: `Sign in to ${appName}`,
		text: `Sign in to ${appName}:\n\n${magicUrl}\n\nDevice: ${deviceInfo}${ipInfo}\nExpires in 10 minutes. If you did not request this, please ignore this email.`,
		html: `<p>Click below to sign in to ${appName}:</p><p><a href="${magicUrl}">Sign in to ${appName}</a></p><p style="color: #666; font-size: 13px;">Device: ${deviceInfo}${ipInfo}<br>Expires in 10 minutes.</p>`
	})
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
		await sendEmailChallengeOtp({
			identifier,
			magicToken,
			code,
			returnTo: returnToVal,
			userAgent: opts.userAgent,
			ip: opts.ip
		})
	} else {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[Auth] Phone verification requested for ${identifier} via ${opts.channel === 'call' ? 'call' : 'sms'}`)
		}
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

function inspectMagicOtp (token) {
	const otp = getMagicOtp(token)
	if (!otp) return null
	const device = parseUA(otp.user_agent)
	let targetUser = null
	let willMerge = false
	if (otp.link_user_id) {
		targetUser = getUserById(otp.link_user_id)
		const conflict = getUserByIdentifier(otp.email)
		if (conflict && conflict.id !== otp.link_user_id) {
			willMerge = true
		}
	}
	return {
		...otp,
		device,
		isLink: Boolean(otp.link_user_id),
		willMerge,
		targetUser
	}
}

async function approveMagicOtp (token) {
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
		return await approveMagicOtp(body.token)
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
			await sendEmailChallengeOtp({
				identifier,
				magicToken,
				code,
				returnTo: nextMeta.return_to,
				userAgent: userAgent || challenge.user_agent,
				ip: ip || challenge.ip
			})
		} else {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[Auth] Phone verification requested for ${identifier} via ${body.channel === 'call' ? 'call' : 'sms'}`)
			}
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

function prepareOAuthAuthorize (query = {}, session = null) {
	const validation = validateAuthorizeParams(query)
	let consent = null
	if (query.consent_token) {
		consent = getConsentSession(query.consent_token, { consume: false })
	}
	const effectiveUserId = consent?.userId || session?.user_id
	const returnUrl = `/oauth/authorize?${new URLSearchParams(query).toString()}`
	if (!effectiveUserId) {
		return { redirect: `/login?return_to=${encodeURIComponent(returnUrl)}` }
	}
	const consentToken = consent ? consent.id : createConsentSession({
		userId: effectiveUserId,
		clientId: query.client_id || 'mcp_client',
		redirectUri: query.redirect_uri || null,
		state: query.state || null,
		codeChallenge: validation.codeChallenge,
		codeChallengeMethod: validation.codeChallengeMethod
	})
	const user = getUserById(effectiveUserId)
	const clientName = query.client_id || consent?.clientId || 'AI Assistant / MCP Client'
	const signedInUser = user?.display_name ? (user.identifier ? `${user.display_name} (${user.identifier})` : user.display_name) : (user?.identifier || 'User')
	return {
		consentToken,
		clientName,
		signedInUser
	}
}

function approveOAuthConsent (consentToken, sessionUserId = null) {
	if (!consentToken) {
		const err = new Error('Missing consent_token')
		err.code = 'invalid_request'
		err.status = 400
		throw err
	}
	const consent = getConsentSession(consentToken, { consume: true })
	if (!consent) {
		const err = new Error('Invalid or expired consent token')
		err.code = 'invalid_grant'
		err.status = 400
		throw err
	}
	if (sessionUserId && consent.userId !== sessionUserId) {
		const err = new Error('Consent token user mismatch')
		err.code = 'invalid_grant'
		err.status = 400
		throw err
	}
	validateAuthorizeParams({
		redirect_uri: consent.redirectUri,
		code_challenge: consent.codeChallenge,
		code_challenge_method: consent.codeChallengeMethod
	})
	const code = createAuthCode({
		userId: consent.userId,
		clientId: consent.clientId || 'mcp_client',
		redirectUri: consent.redirectUri || null,
		codeChallenge: consent.codeChallenge,
		codeChallengeMethod: consent.codeChallengeMethod
	})
	if (consent.redirectUri) {
		const redirectUrl = new URL(consent.redirectUri)
		redirectUrl.searchParams.set('code', code)
		if (consent.state) {
			redirectUrl.searchParams.set('state', consent.state)
		}
		return { redirectUrl: redirectUrl.toString() }
	}
	const mcpToken = createToken({
		userId: consent.userId,
		clientId: consent.clientId || 'mcp_client',
		name: `${consent.clientId || 'MCP'} Session`
	})
	return { token: mcpToken.token }
}

function exchangeOAuthToken ({ code, redirect_uri: redirectUri, code_verifier: codeVerifier } = {}) {
	if (!code) {
		const err = new Error('Missing code')
		err.code = 'invalid_request'
		err.status = 400
		throw err
	}
	const authCode = consumeAuthCode(code)
	if (!authCode) {
		const err = new Error('Invalid or expired authorization code')
		err.code = 'invalid_grant'
		err.status = 400
		throw err
	}
	if (authCode.redirect_uri && authCode.redirect_uri !== redirectUri) {
		const err = new Error('redirect_uri mismatch')
		err.code = 'invalid_grant'
		err.status = 400
		throw err
	}
	if (authCode.code_challenge) {
		if (!codeVerifier) {
			const err = new Error('Missing code_verifier')
			err.code = 'invalid_grant'
			err.status = 400
			throw err
		}
		if (typeof codeVerifier !== 'string' || codeVerifier.length < 43 || codeVerifier.length > 128) {
			const err = new Error('Invalid code_verifier')
			err.code = 'invalid_grant'
			err.status = 400
			throw err
		}
		if (!verifyCodeChallenge(codeVerifier, authCode.code_challenge, authCode.code_challenge_method)) {
			const err = new Error('Invalid code_verifier')
			err.code = 'invalid_grant'
			err.status = 400
			throw err
		}
	}
	const mcpToken = createToken({
		userId: authCode.user_id,
		clientId: authCode.client_id || 'mcp_client',
		name: `${authCode.client_id || 'MCP'} Session`
	})
	return {
		access_token: mcpToken.token,
		token_type: 'Bearer',
		expires_in: 365 * 24 * 60 * 60
	}
}
