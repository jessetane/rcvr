import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as agents from '../api/agents.js'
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
			res.setHeader = (k, v) => { res.headers[k] = v }
			res.writeHead = (code, h) => { res.statusCode = code; Object.assign(res.headers, h) }
			const done = new Promise(resolve => {
				res.end = (data) => {
					res.body = data
					res.writableEnded = true
					resolve({ statusCode: res.statusCode || 200, headers: res.headers, body: data })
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
	})
})
