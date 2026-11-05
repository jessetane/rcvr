import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'stream'
import * as auth from '../api/auth.js'
import * as sessions from '../api/sessions.js'
import * as agents from '../agents.js'
import * as rest from '../router.js'
import db, { runMigrations } from '../db.js'
import { isAllowedRedirectUri, deriveClientName, discoverOAuth } from '../oauth.js'
import {
	handleMcp,
	handleHttpRequest
} from '../http.js'

test('MCP server and OAuth discovery suite', async (t) => {
	await runMigrations()

	await t.test('isAllowedRedirectUri allows localhost, 127.0.0.1, [::1], antigravity, and app schemes while rejecting unsafe URIs', () => {
		assert.equal(isAllowedRedirectUri('http://localhost:3000/callback'), true)
		assert.equal(isAllowedRedirectUri('http://localhost:54321/auth'), true)
		assert.equal(isAllowedRedirectUri('http://127.0.0.1:8000/oauth'), true)
		assert.equal(isAllowedRedirectUri('http://[::1]:8080/callback'), true)
		assert.equal(isAllowedRedirectUri('https://localhost:8443/callback'), true)
		assert.equal(isAllowedRedirectUri('https://antigravity.google/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://auth.antigravity.google/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('antigravity://oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('cursor://anyserver/auth'), true)
		assert.equal(isAllowedRedirectUri('vscode://auth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://chatgpt.com/mcp/oauth'), true)
		assert.equal(isAllowedRedirectUri('https://claude.ai/oauth/redirect'), true)
		assert.equal(isAllowedRedirectUri('https://anthropic.com/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://openai.com/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://cursor.sh/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://windsurf.com/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://codeium.com/oauth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://vscode.dev/redirect'), true)
		assert.equal(isAllowedRedirectUri('https://github.dev/redirect'), true)
		assert.equal(isAllowedRedirectUri('http://claude.ai/oauth/redirect'), false)
		assert.equal(isAllowedRedirectUri('http://antigravity.google/oauth/callback'), false)
		assert.equal(isAllowedRedirectUri('javascript:alert(1)'), false)
		assert.equal(isAllowedRedirectUri('data:text/html,<script>alert(1)</script>'), false)
		assert.equal(isAllowedRedirectUri('file:///etc/passwd'), false)
		assert.equal(isAllowedRedirectUri('https://claude.ai/oauth/redirect#fragment'), false)
		assert.equal(isAllowedRedirectUri('http://127.0.0.1:8000/oauth#frag'), false)
		assert.equal(isAllowedRedirectUri('https://malicious-site.com/steal'), false)
		assert.equal(isAllowedRedirectUri(''), false)
		assert.equal(isAllowedRedirectUri(null), false)
	})

	await t.test('deriveClientName resolves known client domains and explicit names', () => {
		assert.equal(deriveClientName('https://antigravity.google/client-metadata.json'), 'Google Antigravity')
		assert.equal(deriveClientName('https://app.antigravity.google/oauth/client'), 'Google Antigravity')
		assert.equal(deriveClientName('https://claude.ai/oauth/client'), 'Claude')
		assert.equal(deriveClientName('https://chatgpt.com/mcp'), 'ChatGPT')
		assert.equal(deriveClientName('https://cursor.com/client'), 'Cursor')
		assert.equal(deriveClientName('https://custom.example.org/client.json'), 'custom.example.org')
		assert.equal(deriveClientName('https://antigravity.google/client', 'Custom Explicit Name'), 'Custom Explicit Name')
		assert.equal(deriveClientName('my_custom_client'), 'my_custom_client')
		assert.equal(deriveClientName('client_12345'), null)
		assert.equal(deriveClientName('client_bearer_12345'), null)
		assert.equal(deriveClientName('client_12345', 'Explicit Client'), 'Explicit Client')
		assert.equal(deriveClientName(null), null)
	})

	await t.test('well-known metadata endpoints support root and subpath discovery for RFC 9728, RFC 8414, and OpenID configuration', async () => {
		const req = { headers: { host: 'app.example.com', 'x-forwarded-proto': 'https' } }
		const prmRoot = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/oauth-protected-resource',
			req
		})
		assert.equal(prmRoot.resource, 'https://app.example.com/mcp')
		assert.deepEqual(prmRoot.authorization_servers, ['https://app.example.com'])
		assert.equal(prmRoot.authorization_endpoint, 'https://app.example.com/oauth/authorize')
		assert.equal(prmRoot.token_endpoint, 'https://app.example.com/oauth/token')
		assert.deepEqual(prmRoot.bearer_methods_supported, ['header'])
		assert.deepEqual(prmRoot.scopes_supported, ['mcp'])
		const prmSub = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/oauth-protected-resource/mcp',
			req
		})
		assert.deepEqual(prmSub, prmRoot)
		const asRoot = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/oauth-authorization-server',
			req
		})
		assert.equal(asRoot.issuer, 'https://app.example.com')
		assert.equal(asRoot.authorization_endpoint, 'https://app.example.com/oauth/authorize')
		assert.equal(asRoot.token_endpoint, 'https://app.example.com/oauth/token')
		assert.equal(asRoot.registration_endpoint, 'https://app.example.com/oauth/register')
		assert.equal(asRoot.revocation_endpoint, 'https://app.example.com/oauth/revoke')
		assert.deepEqual(asRoot.response_types_supported, ['code'])
		assert.deepEqual(asRoot.response_modes_supported, ['query'])
		assert.deepEqual(asRoot.grant_types_supported, ['authorization_code', 'refresh_token'])
		assert.deepEqual(asRoot.token_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic'])
		assert.deepEqual(asRoot.revocation_endpoint_auth_methods_supported, ['none', 'client_secret_post', 'client_secret_basic'])
		assert.deepEqual(asRoot.code_challenge_methods_supported, ['S256'])
		assert.deepEqual(asRoot.scopes_supported, ['mcp', 'offline_access', 'openid', 'profile', 'email'])
		assert.equal(asRoot.client_id_metadata_document_supported, true)
		const asSub = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/oauth-authorization-server/mcp',
			req
		})
		assert.deepEqual(asSub, asRoot)
		const oidcRoot = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/openid-configuration',
			req
		})
		assert.deepEqual(oidcRoot, asRoot)
		const oidcSub = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/openid-configuration/mcp',
			req
		})
		assert.deepEqual(oidcSub, asRoot)
	})

	await t.test('POST /oauth/register supports Dynamic Client Registration and rejects disallowed redirect_uris', async () => {
		let statusCode = 200
		const res = {
			get statusCode () { return statusCode },
			set statusCode (v) { statusCode = v }
		}
		const reg = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/register',
			body: {
				client_name: 'Google Antigravity',
				redirect_uris: ['https://antigravity.google/oauth/callback', 'http://127.0.0.1:43210/callback'],
				token_endpoint_auth_method: 'none'
			},
			res
		})
		assert.equal(statusCode, 201)
		assert.ok(reg.client_id.startsWith('client_'))
		assert.equal(typeof reg.client_id_issued_at, 'number')
		assert.equal(reg.client_name, 'Google Antigravity')
		assert.deepEqual(reg.redirect_uris, ['https://antigravity.google/oauth/callback', 'http://127.0.0.1:43210/callback'])
		assert.deepEqual(reg.grant_types, ['authorization_code', 'refresh_token'])
		assert.deepEqual(reg.response_types, ['code'])
		assert.equal(reg.token_endpoint_auth_method, 'none')
		assert.equal(reg.client_secret, undefined)
		const secretReg = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/register',
			body: {
				redirect_uris: ['http://localhost:8080/callback'],
				token_endpoint_auth_method: 'client_secret_post'
			}
		})
		assert.ok(secretReg.client_secret?.startsWith('cs_'))
		assert.equal(secretReg.client_secret_expires_at, 0)
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/register',
				body: { redirect_uris: [] }
			}),
			err => err.status === 400 && err.code === 'invalid_client_metadata'
		)
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/register',
				body: { redirect_uris: [123] }
			}),
			err => err.status === 400 && err.code === 'invalid_client_metadata'
		)
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/register',
				body: { redirect_uris: ['https://evil.example.com/callback'] }
			}),
			err => err.status === 400 && err.code === 'invalid_redirect_uri'
		)
	})

	await t.test('handleMcp returns 401 with WWW-Authenticate header when unauthenticated', async () => {
		const req = {
			method: 'POST',
			headers: { host: 'app.example.com', 'x-forwarded-proto': 'https' }
		}
		let statusCode
		let headers = {}
		let body = ''
		const res = {
			writeHead (status, h) {
				statusCode = status
				headers = h
			},
			end (data) {
				body = data
			}
		}
		await handleMcp(req, res, null)
		assert.equal(statusCode, 401)
		assert.ok(headers['WWW-Authenticate'])
		assert.ok(headers['WWW-Authenticate'].includes('resource_metadata='))
		assert.ok(headers['WWW-Authenticate'].includes('authorization_uri='))
		assert.equal(headers['Access-Control-Allow-Origin'], '*')
		const parsed = JSON.parse(body)
		assert.equal(parsed.error, 'Unauthorized')
		assert.ok(parsed.authorization_url)
		assert.ok(parsed.token_url)

		// HEAD request returns 401 without body
		let headStatus
		let headHeaders = {}
		let headBody = ''
		await handleMcp({ method: 'HEAD', headers: { host: 'app.example.com' } }, {
			writeHead (s, h) {
				headStatus = s
				headHeaders = h
			},
			end (d) { headBody = d || '' }
		}, null)
		assert.equal(headStatus, 401)
		assert.ok(headHeaders['WWW-Authenticate'])
		assert.equal(headBody, '')
	})

	await t.test('createConsentSession and getConsentSession manage oauth_consent sessions and expiration', () => {
		const userId = 'test_user_consent'
		db.prepare(`INSERT OR IGNORE INTO users (id, display_name, required_factors) VALUES (?, 'Consent User', 1)`).run(userId)
		const token = sessions.createConsentSession({
			userId,
			clientId: 'cursor',
			redirectUri: 'cursor://auth/callback',
			state: 'abc123state',
			expiresInSeconds: 60
		})
		assert.ok(token)
		const verified = sessions.getConsentSession(token, { consume: false })
		assert.ok(verified)
		assert.equal(verified.userId, userId)
		assert.equal(verified.clientId, 'cursor')
		assert.equal(verified.redirectUri, 'cursor://auth/callback')
		// Consuming removes the session row
		const consumed = sessions.getConsentSession(token, { consume: true })
		assert.ok(consumed)
		assert.equal(sessions.getConsentSession(token), null)
		// Expired session fails
		const expiredToken = sessions.createConsentSession({
			userId,
			clientId: 'cursor',
			redirectUri: 'cursor://auth/callback',
			expiresInSeconds: -10
		})
		assert.equal(sessions.getConsentSession(expiredToken), null)
	})

	await t.test('handleAuthorizeConsent generates oauth_code and handleToken exchanges it for bearer token', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const challenge = await auth.createChallenge(phone)
		const verified = await auth.answerChallenge(challenge.session_id, { code: '000000' })
		const user = verified.user
		assert.ok(user)
		const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
		const codeChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		const consentToken = sessions.createConsentSession({
			userId: user.id,
			clientId: 'mcp_client',
			redirectUri: 'http://localhost:54321/oauth/callback',
			state: 'random_state',
			codeChallenge,
			codeChallengeMethod: 'S256',
			expiresInSeconds: 60
		})
		const consentRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/authorize/consent',
			session: { user_id: user.id },
			body: { consent_token: consentToken }
		})
		assert.ok(consentRes.redirectUrl)
		const location = new URL(consentRes.redirectUrl)
		assert.equal(location.origin, 'http://localhost:54321')
		assert.equal(location.pathname, '/oauth/callback')
		assert.equal(location.searchParams.get('state'), 'random_state')
		const code = location.searchParams.get('code')
		// Exchange code for token via rest.dispatchApiRequest
		let tokenHeaders = {}
		const tokenRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'authorization_code',
				code,
				redirect_uri: 'http://localhost:54321/oauth/callback',
				code_verifier: codeVerifier
			},
			res: {
				setHeader (k, v) { tokenHeaders[k] = v }
			}
		})
		assert.ok(tokenRes.access_token)
		assert.ok(tokenRes.refresh_token)
		assert.equal(tokenRes.token_type, 'Bearer')
		assert.equal(tokenRes.expires_in, 3600)
		assert.equal(tokenRes.scope, 'mcp')
		assert.equal(tokenHeaders['Cache-Control'], 'no-store')
		assert.equal(tokenHeaders['Pragma'], 'no-cache')
		// Verify the bearer token authenticates with MCP
		let mcpStatus
		let mcpHeaders = {}
		let mcpBody = ''
		const mockMcpReq = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))])
		mockMcpReq.method = 'POST'
		mockMcpReq.headers = { authorization: `Bearer ${tokenRes.access_token}` }
		const mockResObj = {
			writableEnded: false,
			writeHead (status, h) {
				mcpStatus = status
				mcpHeaders = h
			},
			end (d) {
				this.writableEnded = true
				mcpBody = d
			}
		}
		await handleMcp(mockMcpReq, mockResObj)
		assert.equal(mcpStatus, 200)
		const parsedMcp = JSON.parse(mcpBody)
		assert.equal(parsedMcp.jsonrpc, '2.0')
		assert.ok(Array.isArray(parsedMcp.result.tools))
	})

	await t.test('GET /oauth/authorize prepares authorization details for signed-in session', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const challenge = await auth.createChallenge(phone)
		const verified = await auth.answerChallenge(challenge.session_id, { code: '000000' })
		const user = verified.user
		const prep = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/oauth/authorize?client_id=test_agent&redirect_uri=http://localhost:54321/callback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256',
			session: { user_id: user.id }
		})
		assert.ok(prep.consentToken)
		assert.equal(prep.clientName, 'test_agent')
		assert.ok(prep.signedInUser)
		const agPrep = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/oauth/authorize?client_id=https%3A%2F%2Fantigravity.google%2Fclient.json&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth%2Fcallback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256',
			session: { user_id: user.id }
		})
		assert.equal(agPrep.clientName, 'Google Antigravity')
	})

	await t.test('OAuth refresh_token grant rotates expired access token, preserves stability within 60s window, and supports revocation by access_token or refresh_token', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const challenge = await auth.createChallenge(phone)
		const verified = await auth.answerChallenge(challenge.session_id, { code: '000000' })
		const user = verified.user
		const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
		const codeChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		const consentToken = sessions.createConsentSession({
			userId: user.id,
			clientId: 'https://antigravity.google/client',
			redirectUri: 'https://antigravity.google/oauth/callback',
			codeChallenge,
			codeChallengeMethod: 'S256',
			expiresInSeconds: 60
		})
		const consentRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/authorize/consent',
			session: { user_id: user.id },
			body: { consent_token: consentToken }
		})
		const code = new URL(consentRes.redirectUrl).searchParams.get('code')
		const initialTokens = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'authorization_code',
				code,
				redirect_uri: 'https://antigravity.google/oauth/callback',
				code_verifier: codeVerifier
			}
		})
		assert.ok(initialTokens.access_token)
		assert.ok(initialTokens.refresh_token)
		assert.equal(initialTokens.expires_in, 3600)
		const initialRow = sessions.getToken(initialTokens.access_token)
		assert.ok(initialRow)
		const stableSessionId = initialRow.id
		assert.notEqual(stableSessionId, initialTokens.access_token)
		// 1. Refreshing immediately within 60s stability window returns the same access_token
		const freshRefresh = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'refresh_token',
				refresh_token: initialTokens.refresh_token
			}
		})
		assert.equal(freshRefresh.access_token, initialTokens.access_token)
		assert.equal(freshRefresh.refresh_token, initialTokens.refresh_token)
		// 2. Simulate expired access_token (expired 10 minutes ago)
		const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString()
		db.prepare(`UPDATE sessions SET expires_at = ? WHERE id = ?`).run(pastIso, stableSessionId)
		assert.equal(sessions.getToken(initialTokens.access_token), null)
		// Ensure cleanExpiredSessions does not wipe bearer sessions that have a refresh_token
		sessions.cleanExpiredSessions()
		// Even while 1-hour access_token is expired, listSessions still shows the refreshable bearer session with a 30-day rolling expiration
		const activeSessionsWhileExpired = sessions.listSessions(user.id, null)
		const listedSession = activeSessionsWhileExpired.find(s => s.id === stableSessionId)
		assert.ok(listedSession)
		assert.ok(new Date(listedSession.expires_at).getTime() > Date.now() + 29 * 24 * 60 * 60 * 1000)
		// Refreshing an expired access_token rotates meta.access_token while preserving both refresh_token and stable sessions.id
		const rotatedRefresh = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'refresh_token',
				refresh_token: initialTokens.refresh_token
			}
		})
		assert.notEqual(rotatedRefresh.access_token, initialTokens.access_token)
		assert.equal(rotatedRefresh.refresh_token, initialTokens.refresh_token)
		assert.equal(rotatedRefresh.expires_in, 3600)
		assert.equal(sessions.getToken(initialTokens.access_token), null)
		const rotatedRow = sessions.getToken(rotatedRefresh.access_token)
		assert.ok(rotatedRow)
		assert.equal(rotatedRow.id, stableSessionId)
		// 3. Revoking by refresh_token destroys the session
		await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/revoke',
			body: { token: rotatedRefresh.refresh_token }
		})
		assert.equal(sessions.getToken(rotatedRefresh.access_token), null)
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/token',
				body: {
					grant_type: 'refresh_token',
					refresh_token: rotatedRefresh.refresh_token
				}
			}),
			err => err.status === 400 && err.code === 'invalid_grant'
		)
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/token',
				body: { grant_type: 'refresh_token' }
			}),
			err => err.status === 400 && err.code === 'invalid_request'
		)
		// 4. Direct browser token copy (no redirect_uri) issues non-expiring static bearer token and revokes by access_token
		const directConsent = sessions.createConsentSession({
			userId: user.id,
			clientId: 'mcp_client'
		})
		const directRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/authorize/consent',
			session: { user_id: user.id },
			body: { consent_token: directConsent }
		})
		assert.ok(directRes.token)
		const directRow = sessions.getToken(directRes.token)
		assert.ok(directRow)
		assert.equal(directRow.expires_at, null)
		await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/revoke',
			body: { token: directRes.token }
		})
		assert.equal(sessions.getToken(directRes.token), null)
		// 5. Dormant bearer sessions (>30 days inactive) with expires_at are pruned by cleanExpiredSessions while static bearer sessions (expires_at IS NULL) are exempt
		const dormantToken = sessions.createToken({
			userId: user.id,
			name: 'Dormant Client',
			withRefreshToken: true
		})
		const staticToken = sessions.createToken({
			userId: user.id,
			name: 'Static Bearer Client'
		})
		assert.equal(staticToken.expires_at, null)
		const fortyDaysAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)
		db.prepare(`UPDATE sessions SET created_at = ?, last_active_at = ? WHERE id IN (?, ?)`).run(fortyDaysAgo, fortyDaysAgo, dormantToken.id, staticToken.id)
		sessions.cleanExpiredSessions()
		assert.equal(sessions.refreshOAuthToken(dormantToken.refresh_token), null)
		assert.ok(sessions.getToken(staticToken.token), 'Static bearer session with expires_at IS NULL must not be pruned by 30-day dormancy')
		// 6. Embedded DCR client (grant_types: ['authorization_code'] without refresh_token) receives client_bearer_ ID and non-expiring static token
		const bearerReg = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/register',
			body: {
				client_name: 'Embedded Agent Client',
				redirect_uris: ['http://localhost:54321/oauth/callback'],
				grant_types: ['authorization_code'],
				response_types: ['code'],
				token_endpoint_auth_method: 'none'
			}
		})
		assert.ok(bearerReg.client_id.startsWith('client_bearer_'))
		assert.deepEqual(bearerReg.grant_types, ['authorization_code'])
		const bearerConsent = sessions.createConsentSession({
			userId: user.id,
			clientId: bearerReg.client_id,
			redirectUri: 'http://localhost:54321/oauth/callback',
			codeChallenge,
			codeChallengeMethod: 'S256',
			expiresInSeconds: 60
		})
		const bearerConsentRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/authorize/consent',
			session: { user_id: user.id },
			body: { consent_token: bearerConsent }
		})
		const bearerCode = new URL(bearerConsentRes.redirectUrl).searchParams.get('code')
		const bearerTokens = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'authorization_code',
				client_id: bearerReg.client_id,
				code: bearerCode,
				redirect_uri: 'http://localhost:54321/oauth/callback',
				code_verifier: codeVerifier
			}
		})
		assert.ok(bearerTokens.access_token)
		assert.equal(bearerTokens.refresh_token, undefined)
		assert.equal(bearerTokens.expires_in, undefined)
		assert.equal(bearerTokens.token_type, 'Bearer')
		assert.equal(bearerTokens.scope, 'mcp')
		const bearerSessionRow = sessions.getToken(bearerTokens.access_token)
		assert.ok(bearerSessionRow)
		assert.equal(bearerSessionRow.expires_at, null)
		assert.equal(bearerSessionRow.name, 'MCP Session')
		// Verify /oauth/token rejects mismatched client_id and ignores unauthenticated client_bearer_ body param when code was issued to default client
		const boundCode = sessions.createAuthCode({
			userId: user.id,
			clientId: 'client_refresh_bound',
			redirectUri: 'http://localhost:54321/oauth/callback'
		})
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/token',
				body: {
					grant_type: 'authorization_code',
					client_id: 'client_bearer_spoofed',
					code: boundCode,
					redirect_uri: 'http://localhost:54321/oauth/callback'
				}
			}),
			err => err.status === 400 && err.code === 'invalid_grant' && err.message === 'client_id mismatch'
		)
		const defaultClientCode = sessions.createAuthCode({
			userId: user.id,
			clientId: 'mcp_client',
			redirectUri: 'http://localhost:54321/oauth/callback'
		})
		const unspoofedTokens = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				grant_type: 'authorization_code',
				client_id: 'client_bearer_spoofed',
				code: defaultClientCode,
				redirect_uri: 'http://localhost:54321/oauth/callback'
			}
		})
		assert.ok(unspoofedTokens.refresh_token, 'Unauthenticated client_id=client_bearer_... body param must not downgrade default client code to static bearer')
		assert.equal(unspoofedTokens.expires_in, 3600)
		// 7. Unsupported grant_type throws 400 unsupported_grant_type
		await assert.rejects(
			() => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/token',
				body: { grant_type: 'client_credentials' }
			}),
			err => err.status === 400 && err.code === 'unsupported_grant_type'
		)
	})

	await t.test('GET /api/auth?token= inspects magic link token details', async () => {
		const email = `test_magic_${Date.now()}@example.com`
		const challenge = await auth.createChallenge(email)
		const challengeRow = db.prepare(`SELECT meta FROM sessions WHERE id = ?`).get(challenge.session_id)
		const meta = JSON.parse(challengeRow.meta)
		assert.ok(meta.token)
		const inspection = await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?token=${encodeURIComponent(meta.token)}`
		})
		assert.equal(inspection.token, meta.token)
		assert.equal(inspection.email, email)
		assert.equal(inspection.isLink, false)
	})

	await t.test('stateless OAuth flow completes without session cookie or leftover sessions', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const returnTo = '/oauth/authorize?client_id=cursor&redirect_uri=cursor://auth/callback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=xyz'
		// 1. POST /api/auth with remember: false
		let postHeaders = {}
		const postRes = { setHeader (k, v) { postHeaders[k] = v } }
		const challengeRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/api/auth',
			body: { identifier: phone, return_to: returnTo, remember: false },
			res: postRes
		})
		assert.ok(challengeRes.session_id)
		assert.equal(postHeaders['Set-Cookie'], undefined)
		// 2. PATCH /api/auth to verify OTP with remember: false
		let patchHeaders = {}
		const patchRes = { setHeader (k, v) { patchHeaders[k] = v } }
		const answerRes = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { session_id: challengeRes.session_id, code: '000000', return_to: returnTo, remember: false },
			res: patchRes
		})
		assert.equal(answerRes.ok, true)
		assert.equal(answerRes.complete, true)
		assert.ok(answerRes.consent_token)
		assert.equal(answerRes.session, null)
		assert.ok(patchHeaders['Set-Cookie']?.includes('Max-Age=0'))
		// 3. Follow consent with the consent_token
		const consentRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/authorize/consent',
			body: { consent_token: answerRes.consent_token }
		})
		assert.ok(consentRes.redirectUrl)
		const redirectLocation = new URL(consentRes.redirectUrl)
		assert.equal(redirectLocation.protocol, 'cursor:')
		assert.equal(redirectLocation.searchParams.get('state'), 'xyz')
		const code = redirectLocation.searchParams.get('code')
		assert.ok(code)
		// 4. Exchange code for bearer token and verify zero cookie sessions exist for user
		const tokenRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				code,
				redirect_uri: 'cursor://auth/callback',
				code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
			}
		})
		assert.ok(tokenRes.access_token)
		const userCookieSessions = db.prepare(`SELECT * FROM sessions WHERE user_id = ? AND type != 'bearer'`).all(answerRes.user.id)
		assert.equal(userCookieSessions.length, 0)
		// 5. Rejects unallowed redirect_uri in handleAuthorizeConsent
		const badConsentToken = sessions.createConsentSession({
			userId: answerRes.user.id,
			clientId: 'evil_client',
			redirectUri: 'https://evil.example.com/callback',
			codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
			codeChallengeMethod: 'S256'
		})
		await assert.rejects(
			async () => rest.dispatchApiRequest({
				method: 'POST',
				url: '/oauth/authorize/consent',
				body: { consent_token: badConsentToken }
			}),
			err => {
				assert.equal(err.status, 400)
				assert.match(err.message, /redirect_uri is not allowed/)
				return true
			}
		)
	})

	await t.test('handleMcp serves agent-scoped interaction tools and executes send_sms for agent endpoints', async () => {
		const agent = await agents.create({ name: 'Agent MCP Test' })
		const token = agents.getAgentMcpToken ? agents.getAgentMcpToken(agent.id) : null || (await import('../agents.js')).getAgentMcpToken(agent.id)
		const callerPhone = '+15559876543'

		// 1. tools/list returns interaction tools
		const listReq = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }))])
		listReq.method = 'POST'
		listReq.url = `/api/agents/${agent.id}/mcp?caller_phone=${callerPhone}`
		listReq.headers = { authorization: `Bearer ${token}` }
		let listStatus
		let listBody = ''
		await handleMcp(listReq, {
			writeHead (s) { listStatus = s },
			end (d) { listBody = d }
		}, agent.id)
		assert.equal(listStatus, 200)
		const listParsed = JSON.parse(listBody)
		const toolNames = listParsed.result.tools.map(t => t.name)
		assert.ok(toolNames.includes('send_sms'))
		assert.ok(toolNames.includes('list_sms'))
		assert.ok(toolNames.includes('search_interactions'))
		assert.ok(toolNames.includes('get_interaction'))

		// 2. tools/call executes send_sms
		const callReq = Readable.from([Buffer.from(JSON.stringify({
			jsonrpc: '2.0',
			id: 11,
			method: 'tools/call',
			params: {
				name: 'send_sms',
				arguments: { message: 'Hello from agent tool!' }
			}
		}))])
		callReq.method = 'POST'
		callReq.url = `/api/agents/${agent.id}/mcp?caller_phone=${callerPhone}`
		callReq.headers = { authorization: `Bearer ${token}` }
		let callStatus
		let callBody = ''
		await handleMcp(callReq, {
			writeHead (s) { callStatus = s },
			end (d) { callBody = d }
		}, agent.id)
		assert.equal(callStatus, 200)
		const callParsed = JSON.parse(callBody)
		assert.equal(callParsed.id, 11)
		const resContent = JSON.parse(callParsed.result.content[0].text)
		assert.equal(resContent.recipient, callerPhone)
		assert.ok(resContent.message.includes('Hello from agent tool!'))
	})

	await t.test('discoverOAuth discovers auth metadata from RFC 9728 protected resource and RFC 8414 auth server', async () => {
		const { createServer } = await import('http')
		const authServer = createServer((req, res) => {
			if (req.url === '/.well-known/oauth-authorization-server/oauth2') {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({
					issuer: `http://localhost:${authServer.address().port}/oauth2`,
					authorization_endpoint: `http://localhost:${authServer.address().port}/oauth2/authorize`,
					token_endpoint: `http://localhost:${authServer.address().port}/oauth2/token`,
					registration_endpoint: `http://localhost:${authServer.address().port}/oauth2/register`,
					revocation_endpoint: `http://localhost:${authServer.address().port}/oauth2/revoke`,
					scopes_supported: ['mcp']
				}))
			} else if (req.url === '/oauth2/register' && req.method === 'POST') {
				let raw = ''
				req.on('data', c => { raw += c })
				req.on('end', () => {
					const body = JSON.parse(raw || '{}')
					res.writeHead(201, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify({
						client_id: 'client_bearer_mock_123',
						client_name: body.client_name || 'MCP Client',
						redirect_uris: body.redirect_uris || [],
						grant_types: body.grant_types || ['authorization_code']
					}))
				})
			} else if (req.url === '/oauth2/revoke' && req.method === 'POST') {
				let raw = ''
				req.on('data', c => { raw += c })
				req.on('end', () => {
					authServer.revokedTokens.push(new URLSearchParams(raw).get('token'))
					res.writeHead(200, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify({ status: 'ok' }))
				})
			} else {
				res.writeHead(404).end()
			}
		})
		authServer.revokedTokens = []
		await new Promise(resolve => authServer.listen(0, resolve))
		const authPort = authServer.address().port
		const resourceServer = createServer((req, res) => {
			if (req.url === '/mcp/endpoint') {
				res.writeHead(401, {
					'WWW-Authenticate': `Bearer resource_metadata="http://localhost:${resourceServer.address().port}/.well-known/oauth-protected-resource/mcp/endpoint", scope="mcp"`
				})
				res.end(JSON.stringify({ error: 'unauthorized' }))
			} else if (req.url === '/.well-known/oauth-protected-resource/mcp/endpoint') {
				res.writeHead(200, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({
					resource: `http://localhost:${resourceServer.address().port}/mcp/endpoint`,
					authorization_servers: [`http://localhost:${authPort}/oauth2`],
					scopes_supported: ['mcp']
				}))
			} else {
				res.writeHead(404).end()
			}
		})
		await new Promise(resolve => resourceServer.listen(0, resolve))
		const resourcePort = resourceServer.address().port
		try {
			const mcpEndpointUrl = `http://localhost:${resourcePort}/mcp/endpoint`
			const discovered = await discoverOAuth(mcpEndpointUrl)
			assert.ok(discovered)
			assert.equal(discovered.authorizationEndpoint, `http://localhost:${authPort}/oauth2/authorize`)
			assert.equal(discovered.tokenEndpoint, `http://localhost:${authPort}/oauth2/token`)
			assert.equal(discovered.registrationEndpoint, `http://localhost:${authPort}/oauth2/register`)
			assert.equal(discovered.revocationEndpoint, `http://localhost:${authPort}/oauth2/revoke`)
			assert.deepEqual(discovered.scopesSupported, ['mcp'])
			assert.equal(discovered.resource, mcpEndpointUrl)
			// Verify startMcpServerOAuth sets client_name on the authorize redirect URL
			const testAgent = await agents.create({ name: 'Revoke Disconnect Agent' })
			const started = await agents.startMcpServerOAuth(testAgent.id, mcpEndpointUrl, 'http://localhost:8080')
			const startedUrl = new URL(started.redirectUrl)
			assert.equal(startedUrl.searchParams.get('client_id'), 'client_bearer_mock_123')
			assert.ok(startedUrl.searchParams.get('client_name'), 'startMcpServerOAuth must pass client_name on authorize redirect URL')
			// Verify re-adding an MCP server with a new token revokes the old token upstream
			const serverEntry = await agents.addMcpServer(testAgent.id, { url: mcpEndpointUrl, token: 'tok_initial_111' })
			await agents.addMcpServer(testAgent.id, { url: mcpEndpointUrl, token: 'tok_disconnect_123' })
			assert.deepEqual(authServer.revokedTokens, ['tok_initial_111'])
			// Verify disconnecting an MCP server or deleting a sandbox agent revokes the token upstream via RFC 7009
			await agents.removeMcpServer(testAgent.id, serverEntry.id)
			assert.deepEqual(authServer.revokedTokens, ['tok_initial_111', 'tok_disconnect_123'])
			assert.equal(agents.listMcpServers(testAgent.id).length, 0)
			await agents.addMcpServer(testAgent.id, { url: mcpEndpointUrl, token: 'tok_delete_agent_456' })
			await agents.deleteAgent(testAgent.id)
			assert.deepEqual(authServer.revokedTokens, ['tok_initial_111', 'tok_disconnect_123', 'tok_delete_agent_456'])
			// Verify deleting a sandbox agent that has interactions also revokes and removes its MCP servers
			const agentWithHistory = await agents.create({ name: 'Sandbox Agent With Interactions' })
			db.prepare(`INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel) VALUES (?, ?, '+15550001111', 'sms')`).run(`conv_hist_${agentWithHistory.id}`, agentWithHistory.id)
			await agents.addMcpServer(agentWithHistory.id, { url: mcpEndpointUrl, token: 'tok_history_agent_789' })
			await agents.deleteAgent(agentWithHistory.id)
			assert.deepEqual(authServer.revokedTokens, ['tok_initial_111', 'tok_disconnect_123', 'tok_delete_agent_456', 'tok_history_agent_789'])
			assert.equal(agents.listMcpServers(agentWithHistory.id).length, 0)
		} finally {
			authServer.close()
			resourceServer.close()
		}
	})

	await t.test('MCP Protocol: domain tool bags list, schema generation, and direct execution', async () => {
		const { dispatchMcp } = await import('../mcp.js')
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const challenge = await auth.createChallenge(phone)
		const verified = await auth.answerChallenge(challenge.session_id, { code: '000000' })
		const user = verified.user
		const context = { userId: user.id, session: verified.session }

		// 1. Initialize supports 2025-03-26
		const initRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 100,
			method: 'initialize',
			params: { protocolVersion: '2025-03-26' }
		}), context)
		assert.equal(JSON.parse(initRes.body).result.protocolVersion, '2025-03-26')

		// 2. tools/list returns domain tool bags (no api_http proxy fallback)
		const listRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 101,
			method: 'tools/list',
			params: {}
		}), context)
		const tools = JSON.parse(listRes.body).result.tools
		const toolNames = tools.map(t => t.name)
		assert.ok(toolNames.includes('account'))
		assert.ok(toolNames.includes('sessions'))
		assert.ok(toolNames.includes('agents'))
		assert.ok(toolNames.includes('billing'))
		assert.ok(toolNames.includes('members'))
		assert.ok(toolNames.includes('notes'))
		assert.ok(toolNames.includes('mcp_servers'))
		assert.ok(toolNames.includes('interactions'))
		assert.equal(toolNames.includes('api_http'), false)

		const agentsTool = tools.find(t => t.name === 'agents')
		assert.ok(agentsTool.inputSchema.properties.action.enum.includes('create'))
		assert.ok(agentsTool.inputSchema.properties.action.enum.includes('list'))
		assert.ok(agentsTool.inputSchema.properties.action.enum.includes('get'))
		assert.ok(agentsTool.inputSchema.properties.agentId)
		assert.ok(agentsTool.description.includes('"create"'))

		// 3. Call agents.create -> notes.create -> notes.list -> account.get via tool bags
		const createAgentRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 102,
			method: 'tools/call',
			params: {
				name: 'agents',
				arguments: {
					action: 'create',
					name: 'Tool Bag Triage Agent',
					template: 'front-desk'
				}
			}
		}), context)
		const createdAgent = JSON.parse(JSON.parse(createAgentRes.body).result.content[0].text)
		assert.ok(createdAgent.id)
		assert.equal(createdAgent.name, 'Tool Bag Triage Agent')

		const createNoteRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 103,
			method: 'tools/call',
			params: {
				name: 'notes',
				arguments: {
					action: 'create',
					agentId: createdAgent.id,
					content: 'Dr. Smith is out until 2pm'
				}
			}
		}), context)
		const createdNote = JSON.parse(JSON.parse(createNoteRes.body).result.content[0].text)
		assert.ok(createdNote.id)
		assert.equal(createdNote.content, 'Dr. Smith is out until 2pm')

		const listNotesRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 104,
			method: 'tools/call',
			params: {
				name: 'notes',
				arguments: {
					action: 'list',
					agentId: createdAgent.id
				}
			}
		}), context)
		const notesList = JSON.parse(JSON.parse(listNotesRes.body).result.content[0].text)
		assert.equal(notesList.length, 1)
		assert.equal(notesList[0].id, createdNote.id)

		const accountRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 105,
			method: 'tools/call',
			params: {
				name: 'account',
				arguments: { action: 'get' }
			}
		}), context)
		const accountObj = JSON.parse(JSON.parse(accountRes.body).result.content[0].text)
		assert.equal(accountObj.user.id, user.id)

		// 4. Missing required path parameter returns error
		const missingParamRes = await dispatchMcp(JSON.stringify({
			jsonrpc: '2.0',
			id: 106,
			method: 'tools/call',
			params: {
				name: 'notes',
				arguments: { action: 'list' }
			}
		}), context)
		const missingParamParsed = JSON.parse(missingParamRes.body).result
		assert.equal(missingParamParsed.isError, true)
		assert.match(missingParamParsed.content[0].text, /"agentId" is required for notes\.list/)
	})

	await t.test('SSRF protection blocks private/metadata URLs and completeMcpServerOAuth enforces user_id session binding', async () => {
		const { validateExternalUrl } = await import('../util.js')
		assert.throws(() => validateExternalUrl('http://169.254.169.254/latest/meta-data/'), /Blocked internal or loopback URL/)
		assert.throws(() => validateExternalUrl('http://10.0.0.1:8080/mcp'), /Blocked internal or loopback URL/)
		assert.throws(() => validateExternalUrl('http://192.168.1.1/mcp'), /Blocked internal or loopback URL/)
		assert.throws(() => validateExternalUrl('http://172.16.0.1/mcp'), /Blocked internal or loopback URL/)
		assert.throws(() => validateExternalUrl('file:///etc/passwd'), /Unsupported URL protocol/)
		const savedTestCtx = process.env.NODE_TEST_CONTEXT
		try {
			delete process.env.NODE_TEST_CONTEXT
			assert.throws(() => validateExternalUrl('http://127.0.0.1:8080/mcp'), /Blocked internal or loopback URL/)
			assert.throws(() => validateExternalUrl('http://localhost:8080/mcp'), /Blocked internal or loopback URL/)
		} finally {
			process.env.NODE_TEST_CONTEXT = savedTestCtx
		}
		const { saveOAuthState } = await import('../api/sessions.js')
		const stateToken = 'test_oauth_state_' + Math.random().toString(36).slice(2, 10)
		const ownerUserId = 'owner_u_' + Math.random().toString(36).slice(2, 8)
		const otherUserId = 'other_u_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Owner'), (?, 'Other')`).run(ownerUserId, otherUserId)
		saveOAuthState({
			token: stateToken,
			userId: ownerUserId,
			agentId: 'some_agent',
			mcpUrl: 'https://mcp.example.com/sse',
			tokenEndpoint: 'https://mcp.example.com/token',
			redirectUri: 'http://localhost:8080/api/mcp/oauth/callback',
			codeVerifier: 'verifier_123'
		})
		await assert.rejects(
			() => agents.completeMcpServerOAuth({ code: 'auth_code_123', state: stateToken, userId: otherUserId }),
			(err) => err.status === 403 && /OAuth session mismatch/i.test(err.message)
		)
	})
})
