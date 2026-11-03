import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'stream'
import * as auth from '../api/auth.js'
import * as sessions from '../api/sessions.js'
import * as agents from '../agents.js'
import * as rest from '../router.js'
import db, { runMigrations } from '../db.js'
import { isAllowedRedirectUri, discoverOAuth } from '../oauth.js'
import {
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
		const parsed = await rest.dispatchApiRequest({
			method: 'GET',
			url: '/.well-known/oauth-protected-resource',
			req
		})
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
		const tokenRes = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/oauth/token',
			body: {
				code,
				redirect_uri: 'http://localhost:54321/oauth/callback',
				code_verifier: codeVerifier
			}
		})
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
					scopes_supported: ['mcp']
				}))
			} else {
				res.writeHead(404).end()
			}
		})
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
			const discovered = await discoverOAuth(`http://localhost:${resourcePort}/mcp/endpoint`)
			assert.ok(discovered)
			assert.equal(discovered.authorizationEndpoint, `http://localhost:${authPort}/oauth2/authorize`)
			assert.equal(discovered.tokenEndpoint, `http://localhost:${authPort}/oauth2/token`)
			assert.equal(discovered.registrationEndpoint, `http://localhost:${authPort}/oauth2/register`)
			assert.deepEqual(discovered.scopesSupported, ['mcp'])
			assert.equal(discovered.resource, `http://localhost:${resourcePort}/mcp/endpoint`)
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
