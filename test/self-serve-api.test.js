import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as agents from '../agents.js'
import { activateAgent, provisionAgentPhone, getAgentMcpToken } from '../agents.js'
import * as sessions from '../api/sessions.js'
import { dispatchApiRequest, getApiSpec } from '../router.js'
import { handleMcp, handleHttpRequest } from '../http.js'
import { Readable } from 'stream'
import { EventEmitter } from 'events'

test('Self-Serve API & MCP Onboarding Test Suite', async (t) => {
	const testUserId = 'test_user_selfserve_' + Math.random().toString(36).slice(2, 8)
	const testSessionId = 'test_sess_selfserve_' + Math.random().toString(36).slice(2, 8)
	db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Self-Serve API Tester')`).run(testUserId)
	db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact) VALUES (?, 'email', 'selfserve@example.com', 1)`).run(testUserId)
	db.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`).run(testSessionId, testUserId)
	const authContext = {
		session: { id: testSessionId, user_id: testUserId },
		userId: testUserId
	}

	await t.test('GET /api/plans returns pricing catalog', async () => {
		const plans = await dispatchApiRequest({
			method: 'GET',
			url: '/api/plans',
			...authContext
		})
		assert.equal(Array.isArray(plans), true)
		assert.equal(plans.length, 3)
		assert.deepEqual(plans.map(p => p.id), ['starter', 'pro', 'business'])
	})

	await t.test('GET /api/phone-numbers returns available phone numbers', async () => {
		const res = await dispatchApiRequest({
			method: 'GET',
			url: '/api/phone-numbers?area_code=617&limit=2',
			...authContext
		})
		assert.equal(Array.isArray(res), true)
		assert.equal(res.length, 2)
		assert.ok(res[0].phone_number.startsWith('+1617'))
	})

	await t.test('POST /api/agents creates sandbox agent with default template and Retell provider', async () => {
		const created = await dispatchApiRequest({
			method: 'POST',
			url: '/api/agents',
			body: {
				name: 'Acme Receptionist',
				template: 'front-desk'
			},
			...authContext
		})
		assert.ok(created.id)
		assert.equal(created.name, 'Acme Receptionist')
		assert.equal(created.status, 'sandbox')
		assert.equal(created.voice_provider, 'retell')
		assert.equal(created.phone, null)

		// Verify membership was created as admin
		const members = agents.listMembers(created.id)
		assert.equal(members.length, 1)
		assert.equal(members[0].id, testUserId)
		assert.equal(members[0].role, 'admin')
	})

	await t.test('POST /api/agents/:agentId/checkout validates parameters and returns Stripe Checkout URL', async () => {
		const agent = await agents.create({ name: 'Checkout Router Agent' }, testUserId)

		// Missing phone number throws 400
		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'POST',
				url: `/api/agents/${agent.id}/checkout`,
				body: { plan: 'starter' },
				...authContext
			}),
			{ status: 400, message: 'phone_number is required for checkout' }
		)

		// Valid checkout session creation
		const checkoutRes = await dispatchApiRequest({
			method: 'POST',
			url: `/api/agents/${agent.id}/checkout`,
			body: {
				plan: 'pro',
				phone_number: '+16172021111',
				allow_overages: true,
				return_path: `/agents/${agent.id}/settings`
			},
			...authContext
		})
		assert.ok(checkoutRes.url)
		assert.ok(checkoutRes.id)
		assert.equal(checkoutRes.metadata.agent_id, agent.id)
		assert.equal(checkoutRes.metadata.plan, 'pro')
		assert.equal(checkoutRes.metadata.phone_number, '+16172021111')
	})

	await t.test('POST /api/agents/:agentId/billing-portal returns Customer Portal URL for active agent', async () => {
		const agent = await agents.create({ name: 'Portal Router Agent' }, testUserId)
		// Before activation without stripe_customer_id, throws 400
		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'POST',
				url: `/api/agents/${agent.id}/billing-portal`,
				body: {},
				...authContext
			}),
			{ status: 400, message: 'no billing account associated with this agent' }
		)

		// Activate agent with mock customer id
		await activateAgent(agent.id, {
			phone: '+16172022222',
			stripeCustomerId: 'cus_mock_portal_test'
		})

		const portalRes = await dispatchApiRequest({
			method: 'POST',
			url: `/api/agents/${agent.id}/billing-portal`,
			body: { return_path: `/agents/${agent.id}/settings` },
			...authContext
		})
		assert.ok(portalRes.url)
		assert.ok(portalRes.id)
	})

	await t.test('DELETE /api/agents/:agentId initiates 3-day grace period cancellation while retaining records for disaster recovery', async () => {
		const agent = await agents.create({ name: 'Delete Router Agent' }, testUserId)
		await provisionAgentPhone(agent.id, '+15559876543')
		await activateAgent(agent.id, {
			phone: '+15559876543',
			stripeCustomerId: 'cus_delete_test',
			stripeSubscriptionId: 'sub_delete_test'
		})
		// Insert test interaction and note
		db.prepare(`
			INSERT INTO interactions (conversation_id, agent_id, caller_phone, billable)
			VALUES (?, ?, '+15551112222', 1)
		`).run(`conv_delete_${agent.id}`, agent.id)
		db.prepare(`
			INSERT INTO notes (id, agent_id, content)
			VALUES (?, ?, 'Important agent note')
		`).run(`note_delete_${agent.id}`, agent.id)

		// Staff member cannot delete agent
		const staffUserId = 'staff_user_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Staff Tester')`).run(staffUserId)
		db.prepare(`INSERT INTO agent_team (agent_id, user_id, role) VALUES (?, ?, 'staff')`).run(agent.id, staffUserId)

		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'DELETE',
				url: `/api/agents/${agent.id}`,
				userId: staffUserId,
				session: { user_id: staffUserId }
			}),
			{ status: 403 }
		)

		// Admin deletes agent
		const deleteRes = await dispatchApiRequest({
			method: 'DELETE',
			url: `/api/agents/${agent.id}`,
			...authContext
		})
		assert.equal(deleteRes.ok, true)

		// Verify 3-day grace cancellation behavior: records preserved, status canceled, phone preserved until grace expires
		const canceledAgent = agents.get(agent.id)
		assert.ok(canceledAgent)
		assert.equal(canceledAgent.status, 'canceled')
		assert.equal(canceledAgent.phone, '+15559876543')
		assert.ok(canceledAgent.period_end)
		assert.equal(db.prepare('SELECT * FROM agent_team WHERE agent_id = ?').all(agent.id).length, 2)
		assert.equal(db.prepare('SELECT * FROM notes WHERE agent_id = ?').all(agent.id).length, 1)
		assert.equal(db.prepare('SELECT * FROM interactions WHERE agent_id = ?').all(agent.id).length, 1)
	})

	await t.test('OpenAPI spec (getApiSpec & mcp://api/spec) exposes self-serve onboarding endpoints', async () => {
		const spec = getApiSpec()
		assert.equal(spec.paths['/api/available-phone-numbers'], undefined)
		assert.ok(spec.paths['/api/phone-numbers'])
		assert.ok(spec.paths['/api/agents'].post)
		assert.ok(spec.paths['/api/agents/{agentId}/checkout'].post)
		assert.ok(spec.paths['/api/agents/{agentId}/billing-portal'].post)
		assert.ok(spec.paths['/api/agents/{agentId}'].delete)

		// Test reading mcp://api/spec resource via MCP protocol
		const mcpToken = sessions.createToken({ userId: testUserId, name: 'Spec Reader' })
		const mcpReq = Readable.from([Buffer.from(JSON.stringify({
			jsonrpc: '2.0',
			id: 42,
			method: 'resources/read',
			params: { uri: 'mcp://api/spec' }
		}))])
		mcpReq.method = 'POST'
		mcpReq.headers = { authorization: `Bearer ${mcpToken.token}` }
		let mcpStatus
		let mcpBody = ''
		const mcpRes = {
			writableEnded: false,
			writeHead (s) { mcpStatus = s },
			end (d) {
				this.writableEnded = true
				mcpBody = d
			}
		}
		await handleMcp(mcpReq, mcpRes)
		assert.equal(mcpStatus, 200)
		const parsed = JSON.parse(mcpBody)
		assert.equal(parsed.id, 42)
		const specContent = JSON.parse(parsed.result.contents[0].text)
		assert.ok(specContent.paths['/api/agents/{agentId}/checkout'].post.requestBody)
		assert.ok(specContent.paths['/api/phone-numbers'].get.parameters.some(p => p.name === 'area_code'))
		assert.ok(specContent.paths['/api/agents/{agentId}/billing-portal'])
		assert.ok(specContent.paths['/api/agents/{agentId}'].delete)
	})
	await t.test('handleHttpRequest routes agent MCP, browser OAuth HTML vs JSON, and 404 JSON on unknown API paths', async () => {
		function makeReqRes ({ method = 'GET', url = '/', headers = {}, body = null }) {
			const req = new EventEmitter()
			req.method = method
			req.url = url
			req.headers = { host: 'localhost', ...headers }
			const res = new EventEmitter()
			res.headers = {}
			res.chunks = []
			res.setHeader = (k, v) => { res.headers[k] = v }
			res.writeHead = (code, h) => { res.statusCode = code; res.headersSent = true; Object.assign(res.headers, h) }
			res.write = (chunk) => { res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true }
			const done = new Promise(resolve => {
				res.end = (data) => {
					if (data !== undefined) res.write(data)
					res.body = res.chunks.length === 1 ? res.chunks[0].toString('utf8') : (res.chunks.length > 1 ? Buffer.concat(res.chunks).toString('utf8') : data)
					res.writableEnded = true
					resolve({ statusCode: res.statusCode || 200, headers: res.headers, body: res.body })
				}
			})
			setImmediate(() => {
				if (body !== null) {
					req.emit('data', Buffer.from(body))
				}
				req.emit('end')
			})
			return { req, res, done }
		}
		const agent = await agents.create({ name: 'HTTP Route Agent' }, testUserId)
		const mcpCall = makeReqRes({
			method: 'POST',
			url: `/api/agents/${agent.id}/mcp`,
			headers: {
				'content-type': 'application/json',
				authorization: `Bearer ${getAgentMcpToken(agent.id)}`
			},
			body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })
		})
		handleHttpRequest(mcpCall.req, mcpCall.res)
		const mcpOut = await mcpCall.done
		assert.equal(mcpOut.statusCode, 200)
		assert.ok(Array.isArray(JSON.parse(mcpOut.body).result.tools))
		const htmlCall = makeReqRes({
			method: 'GET',
			url: '/oauth/authorize?client_id=mcp_client&response_type=code',
			headers: {
				accept: 'text/html,application/xhtml+xml',
				cookie: `session_id=${testSessionId}`
			}
		})
		handleHttpRequest(htmlCall.req, htmlCall.res)
		const htmlOut = await htmlCall.done
		assert.equal(htmlOut.statusCode, 200)
		assert.match(htmlOut.headers['Content-Type'], /text\/html/)
		const jsonCall = makeReqRes({
			method: 'GET',
			url: '/oauth/authorize?client_id=mcp_client&response_type=code',
			headers: {
				accept: 'application/json',
				cookie: `session_id=${testSessionId}`
			}
		})
		handleHttpRequest(jsonCall.req, jsonCall.res)
		const jsonOut = await jsonCall.done
		assert.equal(jsonOut.statusCode, 200)
		assert.ok(JSON.parse(jsonOut.body).consentToken)
		const notFoundCall = makeReqRes({ method: 'GET', url: '/api/nonexistent' })
		handleHttpRequest(notFoundCall.req, notFoundCall.res)
		const notFoundOut = await notFoundCall.done
		assert.equal(notFoundOut.statusCode, 404)
		assert.match(JSON.parse(notFoundOut.body).error_description, /Endpoint not found/)

		// Verify Twilio signature enforcement on /webhook/sms when X-Twilio-Signature is present
		const badSigCall = makeReqRes({
			method: 'POST',
			url: '/webhook/sms',
			headers: {
				'content-type': 'application/x-www-form-urlencoded',
				'x-twilio-signature': 'invalid_signature'
			},
			body: 'From=%2B16175550199&To=%2B16175550100&Body=Hello'
		})
		handleHttpRequest(badSigCall.req, badSigCall.res)
		const badSigOut = await badSigCall.done
		assert.equal(badSigOut.statusCode, 401)

		// Verify team-scoped media access on GET /api/media/:filename
		const fs = await import('fs')
		const path = await import('path')
		const mediaDir = path.join(process.cwd(), 'data', 'media')
		fs.mkdirSync(mediaDir, { recursive: true })
		const testFilename = `test_media_${Date.now()}.png`
		const testFilePath = path.join(mediaDir, testFilename)
		fs.writeFileSync(testFilePath, Buffer.from('89504e470d0a1a0a', 'hex'))
		try {
			const inter = db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel)
				VALUES (?, ?, '+15551234567', 'sms')
				RETURNING id
			`).get(`conv_media_${Date.now()}`, agent.id)
			db.prepare(`
				INSERT INTO interaction_messages (interaction_id, channel, role, type, content, media_url)
				VALUES (?, 'sms', 'user', 'image', 'test photo', ?)
			`).run(inter.id, `/api/media/${testFilename}`)

			// Unauthenticated request -> 401
			const unauthMedia = makeReqRes({ method: 'GET', url: `/api/media/${testFilename}` })
			handleHttpRequest(unauthMedia.req, unauthMedia.res)
			const unauthMediaOut = await unauthMedia.done
			assert.equal(unauthMediaOut.statusCode, 401)

			// Non-member user -> 403
			const outsiderId = 'outsider_' + Math.random().toString(36).slice(2, 8)
			const outsiderSess = 'outsider_sess_' + Math.random().toString(36).slice(2, 8)
			db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Outsider')`).run(outsiderId)
			db.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`).run(outsiderSess, outsiderId)
			const forbiddenMedia = makeReqRes({
				method: 'GET',
				url: `/api/media/${testFilename}`,
				headers: { cookie: `session_id=${outsiderSess}` }
			})
			handleHttpRequest(forbiddenMedia.req, forbiddenMedia.res)
			const forbiddenMediaOut = await forbiddenMedia.done
			assert.equal(forbiddenMediaOut.statusCode, 403)

			// Authorized team member -> 200
			const allowedMedia = makeReqRes({
				method: 'GET',
				url: `/api/media/${testFilename}`,
				headers: { cookie: `session_id=${testSessionId}` }
			})
			handleHttpRequest(allowedMedia.req, allowedMedia.res)
			const allowedMediaOut = await allowedMedia.done
			assert.equal(allowedMediaOut.statusCode, 200)
			assert.equal(allowedMediaOut.headers['Content-Type'], 'image/png')
		} finally {
			try { fs.unlinkSync(testFilePath) } catch (e) {}
		}

		// Verify staff member (without mcp:write) is blocked from /api/agents/:agentId/mcp-servers/oauth/start
		const staffId = 'staff_oauth_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Staff No MCP')`).run(staffId)
		db.prepare(`INSERT INTO agent_team (agent_id, user_id, role) VALUES (?, ?, 'staff')`).run(agent.id, staffId)
		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'GET',
				url: `/api/agents/${agent.id}/mcp-servers/oauth/start?url=https://example.com/mcp`,
				userId: staffId,
				session: { user_id: staffId }
			}),
			{ status: 403 }
		)

		// Verify developer role is blocked from agent:billing endpoints (DELETE agent, checkout)
		const devId = 'dev_role_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Dev No Billing')`).run(devId)
		db.prepare(`INSERT INTO agent_team (agent_id, user_id, role) VALUES (?, ?, 'developer')`).run(agent.id, devId)
		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'DELETE',
				url: `/api/agents/${agent.id}`,
				userId: devId,
				session: { user_id: devId }
			}),
			{ status: 403 }
		)
		await assert.rejects(
			async () => dispatchApiRequest({
				method: 'POST',
				url: `/api/agents/${agent.id}/checkout`,
				userId: devId,
				session: { user_id: devId },
				body: { plan: 'starter', phone_number: '555' }
			}),
			{ status: 403 }
		)

		// Verify addMember and updateMember validate roles and enforce admin invariants on upsert
		assert.throws(
			() => agents.addMember(agent.id, { identifier: 'badrole@example.com', role: 'superadmin' }, testUserId),
			(err) => err.status === 400 && /invalid role/i.test(err.message)
		)
		await assert.rejects(
			() => agents.updateMember(agent.id, staffId, { role: 'superadmin' }, testUserId),
			(err) => err.status === 400 && /invalid role/i.test(err.message)
		)
		const adminEmail = `admin_${Date.now()}@example.com`
		db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact, is_profile) VALUES (?, 'email', ?, 1, 1)`).run(testUserId, adminEmail)
		assert.throws(
			() => agents.addMember(agent.id, { identifier: adminEmail, role: 'staff' }, testUserId),
			(err) => err.status === 400 && /cannot demote administrator/i.test(err.message)
		)

		// Verify agents.create ignores client-supplied body.id
		const customIdAgent = await agents.create({ id: 'evil_custom_id', name: 'Server ID Agent' }, devId)
		assert.notEqual(customIdAgent.id, 'evil_custom_id')
		assert.equal(customIdAgent.id.length, 32)
		await agents.deleteAgent(customIdAgent.id, devId)

		// Verify unowned media file returns 404 even to authenticated user
		const orphanFilename = `orphan_media_${Date.now()}.png`
		const orphanPath = path.join(mediaDir, orphanFilename)
		fs.writeFileSync(orphanPath, Buffer.from('89504e470d0a1a0a', 'hex'))
		try {
			const orphanMedia = makeReqRes({
				method: 'GET',
				url: `/api/media/${orphanFilename}`,
				headers: { cookie: `session_id=${testSessionId}` }
			})
			handleHttpRequest(orphanMedia.req, orphanMedia.res)
			const orphanOut = await orphanMedia.done
			assert.equal(orphanOut.statusCode, 404)
		} finally {
			try { fs.unlinkSync(orphanPath) } catch (e) {}
		}

		// Verify dotfiles (.env, .git/HEAD) are blocked with 404 while /.well-known works
		const dotEnvCall = makeReqRes({ method: 'GET', url: '/.env' })
		handleHttpRequest(dotEnvCall.req, dotEnvCall.res)
		assert.equal((await dotEnvCall.done).statusCode, 404)
		const dotGitCall = makeReqRes({ method: 'GET', url: '/.git/HEAD' })
		handleHttpRequest(dotGitCall.req, dotGitCall.res)
		assert.equal((await dotGitCall.done).statusCode, 404)
	})
})

