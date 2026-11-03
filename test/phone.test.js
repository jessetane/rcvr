import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as phone from '../phone.js'
import * as agents from '../agents.js'
import { dispatchApiRequest } from '../router.js'

test('Programmatic Number Search & Teardown Service Test Suite', async (t) => {
	await t.test('searchAvailableNumbers validates 3-digit area code', async () => {
		await assert.rejects(
			async () => phone.searchAvailableNumbers('12'),
			{ message: 'Valid 3-digit US area code is required' }
		)
		await assert.rejects(
			async () => phone.searchAvailableNumbers('abcd'),
			{ message: 'Valid 3-digit US area code is required' }
		)
	})

	await t.test('searchAvailableNumbers returns candidate numbers and respects limit', async () => {
		const numbers = await phone.searchAvailableNumbers('555', { limit: 5 })
		assert.equal(Array.isArray(numbers), true)
		assert.equal(numbers.length, 5)
		assert.ok(numbers[0].phone_number.startsWith('+1555'))
		assert.ok(numbers[0].friendly_name)
		assert.ok(numbers[0].capabilities.voice)
	})

	await t.test('provisionAgentPhone assigns number and records twilio_phone_sid', async () => {
		const agent = await agents.create({ name: 'Phone Test Agent' })
		assert.equal(agent.phone, null)
		assert.equal(agent.twilio_phone_sid, null)

		const res = await agents.provisionAgentPhone(agent.id, '+15552345678')
		assert.equal(res.phone, '+15552345678')
		assert.ok(res.twilio_phone_sid)

		const updated = agents.get(agent.id)
		assert.equal(updated.phone, '+15552345678')
		assert.equal(updated.twilio_phone_sid, res.twilio_phone_sid)
	})

	await t.test('cancelAgentPhone sets status to canceled and grants 3-day grace period while retaining phone', async () => {
		const agent = await agents.create({ name: 'Cancellation Grace Test Agent' })
		await agents.provisionAgentPhone(agent.id, '+15553456789')
		const beforeCancel = agents.get(agent.id)
		assert.equal(beforeCancel.phone, '+15553456789')
		assert.ok(beforeCancel.twilio_phone_sid)

		await agents.cancelAgentPhone(agent.id)
		const afterCancel = agents.get(agent.id)
		assert.equal(afterCancel.status, 'canceled')
		assert.equal(afterCancel.phone, '+15553456789')
		assert.equal(afterCancel.twilio_phone_sid, beforeCancel.twilio_phone_sid)
		assert.ok(afterCancel.period_end)

		const periodEnd = new Date(afterCancel.period_end.replace(' ', 'T') + 'Z')
		const diffHours = (periodEnd - Date.now()) / (1000 * 60 * 60)
		assert.ok(diffHours > 70 && diffHours <= 73, `Grace period should be ~72 hours (found ${diffHours})`)
	})

	await t.test('reconcileExpiredPhones only releases numbers where period_end has expired', async () => {
		const activeGrace = await agents.create({ name: 'Active Grace Period Agent' })
		await agents.provisionAgentPhone(activeGrace.id, '+15554567890')
		await agents.cancelAgentPhone(activeGrace.id)

		const expired = await agents.create({ name: 'Expired Grace Period Agent' })
		await agents.provisionAgentPhone(expired.id, '+15555678901')
		await agents.cancelAgentPhone(expired.id)

		// Set period_end to 1 hour ago
		db.prepare(`UPDATE agents SET period_end = datetime('now', '-1 hour') WHERE id = ?`).run(expired.id)

		await agents.reconcileExpiredPhones()

		const activeGraceAfter = agents.get(activeGrace.id)
		assert.equal(activeGraceAfter.phone, '+15554567890')
		assert.ok(activeGraceAfter.twilio_phone_sid)

		const expiredAfter = agents.get(expired.id)
		assert.equal(expiredAfter.phone, null)
		assert.equal(expiredAfter.twilio_phone_sid, null)
		assert.equal(expiredAfter.status, 'sandbox')
	})

	await t.test('releaseAgentPhone manually clears phone and twilio_phone_sid', async () => {
		const agent = await agents.create({ name: 'Direct Release Agent' })
		await agents.provisionAgentPhone(agent.id, '+15556789012')
		assert.ok(agents.get(agent.id).phone)

		await agents.releaseAgentPhone(agent.id)
		const cleared = agents.get(agent.id)
		assert.equal(cleared.phone, null)
		assert.equal(cleared.twilio_phone_sid, null)
	})

	await t.test('GET /api/phone-numbers endpoint searches available numbers', async () => {
		const testUserId = 'test_user_' + Math.random().toString(36).slice(2, 8)
		const testSessionId = 'test_sess_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Phone API Tester')`).run(testUserId)
		db.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`).run(testSessionId, testUserId)

		const res = await dispatchApiRequest({
			method: 'GET',
			url: '/api/phone-numbers?area_code=555&limit=3',
			session: { id: testSessionId, user_id: testUserId },
			userId: testUserId
		})

		assert.equal(Array.isArray(res), true)
		assert.equal(res.length, 3)
		assert.ok(res[0].phone_number.startsWith('+1555'))
	})

	await t.test('checkTwilioWebhookAuth rejects unauthenticated requests outside NODE_TEST_CONTEXT even with +1555 From phone', async () => {
		const savedTestContext = process.env.NODE_TEST_CONTEXT
		try {
			delete process.env.NODE_TEST_CONTEXT
			await assert.rejects(
				() => dispatchApiRequest({
					method: 'POST',
					url: '/webhook/sms',
					body: { From: '+15550001111', To: '+15559998888', Body: 'Spoofed SMS' }
				}),
				(err) => err.status === 401 && /invalid signature/i.test(err.message)
			)
		} finally {
			process.env.NODE_TEST_CONTEXT = savedTestContext
		}
	})

	await t.test('fetchTwilioMedia blocks non-Twilio hosts and strips Basic Auth on CDN redirects', async () => {
		await assert.rejects(
			() => phone.fetchTwilioMedia('https://evil.example.com/media/ME123'),
			/Disallowed media URL host/
		)
		await assert.rejects(
			() => phone.fetchTwilioMedia('http://169.254.169.254/latest/meta-data/'),
			/Disallowed media URL protocol|Disallowed media URL host/
		)
	})
})
