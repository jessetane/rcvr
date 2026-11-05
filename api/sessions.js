import crypto from 'crypto'
import db from '../db.js'
import { parseUA } from '../util.js'

export {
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
	saveOAuthState,
	consumeOAuthState,
	createToken,
	refreshOAuthToken,
	getToken,
	touchToken,
	revokeToken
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

function cleanExpiredSessions () {
	try {
		db.prepare(`DELETE FROM sessions WHERE expires_at IS NOT NULL AND datetime(expires_at) < datetime('now') AND NOT (type = 'bearer' AND json_extract(meta, '$.refresh_token') IS NOT NULL)`).run()
		db.prepare(`DELETE FROM sessions WHERE type = 'bearer' AND expires_at IS NOT NULL AND datetime(COALESCE(last_active_at, created_at)) < datetime('now', '-30 days')`).run()
	} catch (e) {}
}

function getSession (sessionId, { ip = null, userAgent = null, isBearer = false } = {}) {
	if (!sessionId) return null
	const session = db.prepare(`
		SELECT s.*, u.display_name, u.required_factors
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE (s.id = ? OR (s.type = 'bearer' AND json_extract(s.meta, '$.access_token') = ?))
			AND s.type IN ('cookie', 'bearer')
			AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
			AND s.user_id IS NOT NULL
	`).get(sessionId, sessionId)
	if (!session) return null
	if (ip !== null || userAgent !== null || isBearer) {
		const lastActiveMs = session.last_active_at ? new Date(session.last_active_at + 'Z').getTime() : 0
		const shouldTouch = !lastActiveMs || isNaN(lastActiveMs) || (Date.now() - lastActiveMs > 60000) || (ip && ip !== session.ip) || (userAgent && userAgent !== session.user_agent)
		if (shouldTouch) {
			db.prepare(`
				UPDATE sessions
				SET last_active_at = datetime('now'),
					ip = COALESCE(?, ip),
					user_agent = COALESCE(?, user_agent)
				WHERE id = ?
			`).run(ip || null, userAgent || null, session.id)
		}
		if (ip) session.ip = ip
		if (userAgent) session.user_agent = userAgent
		if (isBearer) session.is_mcp = true
	}
	return session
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

function listSessions (userId, currentSessionId) {
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	cleanExpiredSessions()
	const sessions = db.prepare(`
		SELECT id, type, name, client_id, created_at, expires_at, last_active_at, user_agent, ip, verified_identities,
			json_extract(meta, '$.refresh_token') IS NOT NULL AS has_refresh_token
		FROM sessions
		WHERE user_id = ? AND type IN ('cookie', 'bearer')
			AND (expires_at IS NULL OR datetime(expires_at) > datetime('now') OR (type = 'bearer' AND json_extract(meta, '$.refresh_token') IS NOT NULL))
		ORDER BY COALESCE(last_active_at, created_at) DESC
	`).all(userId)
	return sessions.map(s => {
		const lastActive = s.last_active_at || s.created_at
		const expiresAt = s.has_refresh_token && lastActive
			? new Date(new Date(String(lastActive).replace(' ', 'T').replace(/Z?$/, 'Z')).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
			: s.expires_at
		return {
			id: s.id,
			type: s.type || 'cookie',
			name: s.name || '',
			client_id: s.client_id || null,
			created_at: s.created_at,
			expires_at: expiresAt,
			last_active_at: lastActive,
			ip: s.ip,
			device_info: s.type === 'bearer' ? (s.name || `${s.client_id || 'API'} Client`) : parseUA(s.user_agent),
			verified_identities: parseVerifiedIdentities(s.verified_identities),
			is_current: s.id === currentSessionId
		}
	})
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

function logout (sessionId) {
	if (!sessionId) return
	db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId)
}

function saveOAuthState ({ token, userId = null, agentId, mcpUrl, tokenEndpoint, redirectUri, codeVerifier, clientId = null, clientSecret = null }) {
	cleanExpiredSessions()
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
	const meta = JSON.stringify({
		agent_id: agentId,
		mcp_url: mcpUrl,
		token_endpoint: tokenEndpoint,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier,
		client_id: clientId,
		client_secret: clientSecret
	})
	db.prepare(`
		INSERT OR REPLACE INTO sessions (id, user_id, type, name, meta, expires_at)
		VALUES (?, ?, 'oauth_state', 'MCP OAuth State', ?, ?)
	`).run(token, userId, meta, expiresAt)
}

function consumeOAuthState (token) {
	if (!token) return null
	cleanExpiredSessions()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'oauth_state' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(token)
	if (!row) return null
	db.prepare(`DELETE FROM sessions WHERE id = ?`).run(token)
	const meta = parseMeta(row.meta)
	return {
		token: row.id,
		user_id: row.user_id || null,
		agent_id: meta.agent_id,
		mcp_url: meta.mcp_url,
		token_endpoint: meta.token_endpoint,
		redirect_uri: meta.redirect_uri,
		code_verifier: meta.code_verifier,
		client_id: meta.client_id,
		client_secret: meta.client_secret
	}
}

function createConsentSession ({ userId, clientId = 'mcp_client', clientName = null, redirectUri = null, state = null, codeChallenge = null, codeChallengeMethod = null, expiresInSeconds = 300 }) {
	cleanExpiredSessions()
	const id = crypto.randomBytes(24).toString('base64url')
	const expiresAt = new Date(Date.now() + (expiresInSeconds * 1000)).toISOString()
	const meta = JSON.stringify({
		client_name: clientName,
		redirect_uri: redirectUri,
		state,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod
	})
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, meta, expires_at)
		VALUES (?, ?, 'oauth_consent', ?, ?, ?, ?)
	`).run(id, userId, `${clientName || clientId || 'MCP'} OAuth Consent`, clientId, meta, expiresAt)
	return id
}

function getConsentSession (token, { consume = false } = {}) {
	if (!token) return null
	cleanExpiredSessions()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'oauth_consent' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(token)
	if (!row) return null
	if (consume) {
		db.prepare(`DELETE FROM sessions WHERE id = ?`).run(token)
	}
	const meta = parseMeta(row.meta)
	return {
		id: row.id,
		userId: row.user_id,
		clientId: row.client_id,
		clientName: meta.client_name || null,
		redirectUri: meta.redirect_uri || null,
		state: meta.state || null,
		codeChallenge: meta.code_challenge || null,
		codeChallengeMethod: meta.code_challenge_method || null
	}
}

function createAuthCode ({ userId, clientId = 'mcp_client', clientName = null, redirectUri = null, codeChallenge = null, codeChallengeMethod = null, expiresInSeconds = 600 }) {
	cleanExpiredSessions()
	const code = crypto.randomBytes(32).toString('base64url')
	const expiresAt = new Date(Date.now() + (expiresInSeconds * 1000)).toISOString()
	const meta = JSON.stringify({
		client_name: clientName,
		redirect_uri: redirectUri,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod
	})
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, meta, expires_at)
		VALUES (?, ?, 'oauth_code', ?, ?, ?, ?)
	`).run(code, userId, `${clientName || clientId || 'MCP'} OAuth Code`, clientId, meta, expiresAt)
	return code
}

function consumeAuthCode (code) {
	if (!code) return null
	cleanExpiredSessions()
	const row = db.prepare(`
		SELECT * FROM sessions
		WHERE id = ? AND type = 'oauth_code' AND (expires_at IS NULL OR datetime(expires_at) > datetime('now'))
	`).get(code)
	if (!row) return null
	db.prepare(`DELETE FROM sessions WHERE id = ?`).run(code)
	const meta = parseMeta(row.meta)
	return {
		code: row.id,
		user_id: row.user_id,
		client_id: row.client_id,
		client_name: meta.client_name || null,
		redirect_uri: meta.redirect_uri || null,
		code_challenge: meta.code_challenge || null,
		code_challenge_method: meta.code_challenge_method || null
	}
}

function createToken ({ userId, name = 'MCP Client', clientId = 'mcp_client', expiresInSeconds = null, expiresInDays = null, withRefreshToken = false }) {
	const id = crypto.randomBytes(16).toString('hex')
	const token = crypto.randomBytes(32).toString('base64url')
	const ttlSeconds = expiresInSeconds || (withRefreshToken ? 3600 : (expiresInDays ? expiresInDays * 24 * 60 * 60 : null))
	const expiresAt = ttlSeconds ? new Date(Date.now() + (ttlSeconds * 1000)).toISOString() : null
	const refreshToken = withRefreshToken ? crypto.randomBytes(32).toString('base64url') : null
	const meta = JSON.stringify({
		access_token: token,
		...(refreshToken ? { refresh_token: refreshToken } : {})
	})
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, meta, expires_at)
		VALUES (?, ?, 'bearer', ?, ?, ?, ?)
	`).run(id, userId, name, clientId, meta, expiresAt)
	if (withRefreshToken) {
		return { id, token, refresh_token: refreshToken, expires_in: ttlSeconds, user_id: userId, name, client_id: clientId, expires_at: expiresAt }
	}
	return { id, token, user_id: userId, name, client_id: clientId, expires_at: expiresAt }
}

function refreshOAuthToken (refreshToken) {
	if (!refreshToken || typeof refreshToken !== 'string') return null
	cleanExpiredSessions()
	const row = db.prepare(`
		SELECT s.*, u.display_name
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE s.type = 'bearer' AND json_extract(s.meta, '$.refresh_token') = ?
	`).get(refreshToken)
	if (!row) return null
	const meta = parseMeta(row.meta)
	const currentAccessToken = meta.access_token || row.id
	const now = Date.now()
	const expiresAtMs = row.expires_at ? new Date(row.expires_at).getTime() : 0
	const isFresh = Boolean(expiresAtMs && (expiresAtMs - now > (3600 - 60) * 1000))
	if (isFresh) {
		db.prepare(`
			UPDATE sessions
			SET last_active_at = datetime('now')
			WHERE id = ?
		`).run(row.id)
		return {
			access_token: currentAccessToken,
			refresh_token: refreshToken,
			token_type: 'Bearer',
			expires_in: Math.max(1, Math.ceil((expiresAtMs - now) / 1000)),
			scope: 'mcp'
		}
	}
	const accessToken = crypto.randomBytes(32).toString('base64url')
	const expiresAt = new Date(now + 3600 * 1000).toISOString()
	const updatedMeta = JSON.stringify({
		...meta,
		access_token: accessToken,
		refresh_token: refreshToken
	})
	db.prepare(`
		UPDATE sessions
		SET meta = ?, expires_at = ?, last_active_at = datetime('now')
		WHERE id = ?
	`).run(updatedMeta, expiresAt, row.id)
	return {
		access_token: accessToken,
		refresh_token: refreshToken,
		token_type: 'Bearer',
		expires_in: 3600,
		scope: 'mcp'
	}
}

function getToken (tokenStr) {
	if (!tokenStr) return null
	return db.prepare(`
		SELECT s.*, u.display_name
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE (s.id = ? OR json_extract(s.meta, '$.access_token') = ?)
			AND s.type = 'bearer'
			AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
	`).get(tokenStr, tokenStr) || null
}

function touchToken (tokenStr) {
	if (!tokenStr) return
	db.prepare(`
		UPDATE sessions
		SET last_active_at = datetime('now')
		WHERE type = 'bearer' AND (id = ? OR json_extract(meta, '$.access_token') = ?)
	`).run(tokenStr, tokenStr)
}

function revokeToken (tokenStr) {
	if (!tokenStr || typeof tokenStr !== 'string') return false
	const res = db.prepare(`
		DELETE FROM sessions
		WHERE type = 'bearer'
			AND (id = ? OR json_extract(meta, '$.access_token') = ? OR json_extract(meta, '$.refresh_token') = ?)
	`).run(tokenStr, tokenStr, tokenStr)
	return res.changes > 0
}
