import crypto from 'crypto'
import db from '../db.js'

export {
	listServers,
	addServer,
	removeServer,
	saveOAuthState,
	consumeOAuthState,
	createConsentSession,
	getConsentSession,
	createAuthCode,
	consumeAuthCode,
	createToken,
	getToken,
	touchToken,
	revokeToken,
	listTokensByUser
}

function parseMeta (json) {
	if (!json) return {}
	try {
		return JSON.parse(json) || {}
	} catch {
		return {}
	}
}

function cleanExpiredSessions () {
	try {
		db.prepare(`DELETE FROM sessions WHERE expires_at IS NOT NULL AND datetime(expires_at) < datetime('now')`).run()
	} catch (e) {}
}

function listServers (agentId) {
	return db.prepare(`
		SELECT id, agent_id, name, url, token, created_at
		FROM agent_mcp_servers
		WHERE agent_id = ?
		ORDER BY created_at ASC
	`).all(agentId)
}

function addServer (agentId, { url, token = '', name = null }) {
	let serverName = name
	if (!serverName) {
		try {
			serverName = new URL(url).hostname
		} catch (err) {
			serverName = 'mcp-server'
		}
	}
	const existing = db.prepare(`SELECT id FROM agent_mcp_servers WHERE agent_id = ? AND url = ?`).get(agentId, url)
	if (existing) {
		db.prepare(`UPDATE agent_mcp_servers SET name = ?, token = ? WHERE id = ?`).run(serverName, token, existing.id)
		return { id: existing.id, name: serverName, url }
	}
	const result = db.prepare(`
		INSERT INTO agent_mcp_servers (agent_id, name, url, token)
		VALUES (?, ?, ?, ?)
		RETURNING id
	`).get(agentId, serverName, url, token)
	return { id: result.id, name: serverName, url }
}

function removeServer (agentId, serverId) {
	db.prepare(`DELETE FROM agent_mcp_servers WHERE id = ? AND agent_id = ?`).run(serverId, agentId)
	return true
}

function saveOAuthState ({ token, agentId, mcpUrl, tokenEndpoint, redirectUri, codeVerifier }) {
	cleanExpiredSessions()
	const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
	const meta = JSON.stringify({
		agent_id: agentId,
		mcp_url: mcpUrl,
		token_endpoint: tokenEndpoint,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier
	})
	db.prepare(`
		INSERT OR REPLACE INTO sessions (id, type, name, meta, expires_at)
		VALUES (?, 'oauth_state', 'MCP OAuth State', ?, ?)
	`).run(token, meta, expiresAt)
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
		agent_id: meta.agent_id,
		mcp_url: meta.mcp_url,
		token_endpoint: meta.token_endpoint,
		redirect_uri: meta.redirect_uri,
		code_verifier: meta.code_verifier
	}
}

function createConsentSession ({ userId, clientId = 'mcp_client', redirectUri = null, state = null, codeChallenge = null, codeChallengeMethod = null, expiresInSeconds = 300 }) {
	cleanExpiredSessions()
	const id = crypto.randomBytes(24).toString('base64url')
	const expiresAt = new Date(Date.now() + (expiresInSeconds * 1000)).toISOString()
	const meta = JSON.stringify({
		redirect_uri: redirectUri,
		state,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod
	})
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, meta, expires_at)
		VALUES (?, ?, 'oauth_consent', ?, ?, ?, ?)
	`).run(id, userId, `${clientId || 'MCP'} OAuth Consent`, clientId, meta, expiresAt)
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
		redirectUri: meta.redirect_uri || null,
		state: meta.state || null,
		codeChallenge: meta.code_challenge || null,
		codeChallengeMethod: meta.code_challenge_method || null
	}
}

function createAuthCode ({ userId, clientId = 'mcp_client', redirectUri = null, codeChallenge = null, codeChallengeMethod = null, expiresInSeconds = 600 }) {
	cleanExpiredSessions()
	const code = crypto.randomBytes(32).toString('base64url')
	const expiresAt = new Date(Date.now() + (expiresInSeconds * 1000)).toISOString()
	const meta = JSON.stringify({
		redirect_uri: redirectUri,
		code_challenge: codeChallenge,
		code_challenge_method: codeChallengeMethod
	})
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, meta, expires_at)
		VALUES (?, ?, 'oauth_code', ?, ?, ?, ?)
	`).run(code, userId, `${clientId || 'MCP'} OAuth Code`, clientId, meta, expiresAt)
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
		redirect_uri: meta.redirect_uri || null,
		code_challenge: meta.code_challenge || null,
		code_challenge_method: meta.code_challenge_method || null
	}
}

function createToken ({ userId, name = 'MCP Client', clientId = 'mcp_client', expiresInDays = 365 }) {
	const token = crypto.randomBytes(32).toString('base64url')
	const expiresAt = expiresInDays ? new Date(Date.now() + (expiresInDays * 24 * 60 * 60 * 1000)).toISOString() : new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000).toISOString()
	db.prepare(`
		INSERT INTO sessions (id, user_id, type, name, client_id, expires_at)
		VALUES (?, ?, 'bearer', ?, ?, ?)
	`).run(token, userId, name, clientId, expiresAt)
	return { id: token, token, user_id: userId, name, client_id: clientId, expires_at: expiresAt }
}

function getToken (tokenStr) {
	if (!tokenStr) return null
	return db.prepare(`
		SELECT s.*, u.display_name
		FROM sessions s
		JOIN users u ON s.user_id = u.id
		WHERE s.id = ? AND s.type = 'bearer' AND (s.expires_at IS NULL OR datetime(s.expires_at) > datetime('now'))
	`).get(tokenStr) || null
}

function touchToken (tokenStr) {
	if (!tokenStr) return
	db.prepare(`UPDATE sessions SET last_active_at = datetime('now') WHERE id = ?`).run(tokenStr)
}

function revokeToken (tokenStr) {
	if (!tokenStr) return false
	const res = db.prepare(`DELETE FROM sessions WHERE id = ? AND type = 'bearer'`).run(tokenStr)
	return res.changes > 0
}

function listTokensByUser (userId) {
	return db.prepare(`
		SELECT id, name, client_id, created_at, last_active_at as last_used_at, expires_at
		FROM sessions
		WHERE user_id = ? AND type = 'bearer'
		ORDER BY created_at DESC
	`).all(userId)
}
