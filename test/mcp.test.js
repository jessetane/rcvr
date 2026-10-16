import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'stream'
import * as api from '../api/index.js'
import db, { runMigrations } from '../db.js'
import { isAllowedRedirectUri } from '../oauth.js'
import {
	handleProtectedResourceMetadata,
	handleAuthorizeConsent,
	handleToken,
	handleMcp
} from '../http.js'

test('MCP server and OAuth discovery suite', async (t) => {
	await runMigrations()

	await t.test('isAllowedRedirectUri allows localhost, 127.0.0.1, [::1], and app schemes', () => {
		assert.equal(isAllowedRedirectUri('http://localhost:3000/callback'), true)
		assert.equal(isAllowedRedirectUri('http://localhost:54321/auth'), true)
		assert.equal(isAllowedRedirectUri('http://127.0.0.1:8000/oauth'), true)
		assert.equal(isAllowedRedirectUri('http://[::1]:8080/callback'), true)
		assert.equal(isAllowedRedirectUri('cursor://anyserver/auth'), true)
		assert.equal(isAllowedRedirectUri('vscode://auth/callback'), true)
		assert.equal(isAllowedRedirectUri('https://chatgpt.com/mcp/oauth'), true)
		assert.equal(isAllowedRedirectUri('https://claude.ai/oauth/redirect'), true)
		assert.equal(isAllowedRedirectUri('https://malicious-site.com/steal'), false)
	})

	await t.test('handleProtectedResourceMetadata returns CORS headers and resource_metadata', async () => {
		const req = { headers: { host: 'app.example.com', 'x-forwarded-proto': 'https' } }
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
		await handleProtectedResourceMetadata(req, res)
		assert.equal(statusCode, 200)
		assert.equal(headers['Access-Control-Allow-Origin'], '*')
		const parsed = JSON.parse(body)
		assert.ok(parsed.resource.includes('/mcp'))
		assert.ok(Array.isArray(parsed.authorization_servers))
		assert.ok(parsed.authorization_endpoint.includes('/oauth/authorize'))
		assert.ok(parsed.token_endpoint.includes('/oauth/token'))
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
		const token = api.sessions.createConsentSession({
			userId,
			clientId: 'cursor',
			redirectUri: 'cursor://auth/callback',
			state: 'abc123state',
			expiresInSeconds: 60
		})
		assert.ok(token)
		const verified = api.sessions.getConsentSession(token, { consume: false })
		assert.ok(verified)
		assert.equal(verified.userId, userId)
		assert.equal(verified.clientId, 'cursor')
		assert.equal(verified.redirectUri, 'cursor://auth/callback')
		// Consuming removes the session row
		const consumed = api.sessions.getConsentSession(token, { consume: true })
		assert.ok(consumed)
		assert.equal(api.sessions.getConsentSession(token), null)
		// Expired session fails
		const expiredToken = api.sessions.createConsentSession({
			userId,
			clientId: 'cursor',
			redirectUri: 'cursor://auth/callback',
			expiresInSeconds: -10
		})
		assert.equal(api.sessions.getConsentSession(expiredToken), null)
	})

	await t.test('handleAuthorizeConsent generates oauth_code and handleToken exchanges it for bearer token', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const challenge = await api.auth.createChallenge(phone)
		const verified = await api.auth.answerChallenge(challenge.session_id, { code: '000000' })
		const user = verified.user
		assert.ok(user)
		const codeVerifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
		const codeChallenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
		const consentToken = api.sessions.createConsentSession({
			userId: user.id,
			clientId: 'mcp_client',
			redirectUri: 'http://localhost:54321/oauth/callback',
			state: 'random_state',
			codeChallenge,
			codeChallengeMethod: 'S256',
			expiresInSeconds: 60
		})
		let redirectStatus
		let redirectHeaders = {}
		const mockRes = {
			writeHead (status, headers) {
				redirectStatus = status
				redirectHeaders = headers
			},
			end () {}
		}
		await handleAuthorizeConsent({}, mockRes, { user_id: user.id }, { consent_token: consentToken })
		assert.equal(redirectStatus, 302)
		const location = new URL(redirectHeaders.Location)
		assert.equal(location.origin, 'http://localhost:54321')
		assert.equal(location.pathname, '/oauth/callback')
		assert.equal(location.searchParams.get('state'), 'random_state')
		const code = location.searchParams.get('code')
		assert.ok(code)
		// Exchange code for token via handleToken
		let tokenStatus
		let tokenBody = ''
		const mockTokenRes = {
			writeHead (status) { tokenStatus = status },
			end (data) { tokenBody = data }
		}
		await handleToken({}, mockTokenRes, {
			code,
			redirect_uri: 'http://localhost:54321/oauth/callback',
			code_verifier: codeVerifier
		})
		assert.equal(tokenStatus, 200)
		const tokenRes = JSON.parse(tokenBody)
		assert.ok(tokenRes.access_token)
		assert.equal(tokenRes.token_type, 'Bearer')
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
		await handleMcp(mockMcpReq, mockResObj, tokenRes.access_token)
		assert.equal(mcpStatus, 200)
		const parsedMcp = JSON.parse(mcpBody)
		assert.equal(parsedMcp.jsonrpc, '2.0')
		assert.ok(Array.isArray(parsedMcp.result.tools))
	})

	await t.test('stateless OAuth flow completes without session cookie or leftover sessions', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const returnTo = '/oauth/authorize?client_id=cursor&redirect_uri=cursor://auth/callback&response_type=code&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256&state=xyz'
		// 1. POST /api/auth with remember: false
		let postHeaders = {}
		const postRes = { setHeader (k, v) { postHeaders[k] = v } }
		const challengeRes = await api.router.dispatchApiRequest({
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
		const answerRes = await api.router.dispatchApiRequest({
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
		let consentStatus
		let consentHeaders = {}
		const mockConsentRes = {
			writeHead (s, h) {
				consentStatus = s
				consentHeaders = h
			},
			end () {}
		}
		await handleAuthorizeConsent({}, mockConsentRes, null, { consent_token: answerRes.consent_token })
		assert.equal(consentStatus, 302)
		const redirectLocation = new URL(consentHeaders.Location)
		assert.equal(redirectLocation.protocol, 'cursor:')
		assert.equal(redirectLocation.searchParams.get('state'), 'xyz')
		const code = redirectLocation.searchParams.get('code')
		assert.ok(code)
		// 4. Exchange code for bearer token and verify zero cookie sessions exist for user
		let tokenStatus
		let tokenBody = ''
		await handleToken({}, {
			writeHead (s) { tokenStatus = s },
			end (d) { tokenBody = d }
		}, {
			code,
			redirect_uri: 'cursor://auth/callback',
			code_verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
		})
		assert.equal(tokenStatus, 200)
		const userCookieSessions = db.prepare(`SELECT * FROM sessions WHERE user_id = ? AND type != 'bearer'`).all(answerRes.user.id)
		assert.equal(userCookieSessions.length, 0)
		// 5. Rejects unallowed redirect_uri in handleAuthorizeConsent
		const badConsentToken = api.sessions.createConsentSession({
			userId: answerRes.user.id,
			clientId: 'evil_client',
			redirectUri: 'https://evil.example.com/callback',
			codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
			codeChallengeMethod: 'S256'
		})
		let badStatus
		let badBody = ''
		await handleAuthorizeConsent({}, {
			writeHead (s) { badStatus = s },
			end (d) { badBody = d || '' }
		}, null, { consent_token: badConsentToken })
		assert.equal(badStatus, 400)
		assert.match(badBody, /redirect_uri is not allowed/)
	})
})
