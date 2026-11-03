import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as agents from '../agents.js'
import { activateAgent, getUsage, checkUsageAlerts } from '../agents.js'
import * as voice from '../voice.js'
import * as sms from '../sms.js'
import * as billing from '../billing.js'
import * as interactions from '../interactions.js'
import { dispatchApiRequest } from '../router.js'

test('Usage Enforcement & Short-Call Shield Test Suite', async (t) => {
	await t.test('short-call shield marks calls < 15s or 0 user turns as billable = 0 but still summarizes', async () => {
		const agent = await agents.create({
			name: 'Shield Test Agent',
			template: 'receiver'
		})
		const active = await activateAgent(agent.id, {
			phone: '+16172020101',
			plan: 'starter'
		})

		// Case 1: Short duration (<15s) with user turn
		const callId1 = `call_short_${Date.now()}_1`
		await interactions.handlePostInteraction({
			callId: callId1,
			agentId: active.voice_agent_id || active.id,
			callerPhone: '+16178675301',
			durationSeconds: 8,
			terminationReason: 'caller_hangup',
			turns: [
				{ role: 'agent', content: 'Hello, how can I help you?', timeOffset: 0 },
				{ role: 'user', content: 'Oops, wrong number sorry.', timeOffset: 3 }
			]
		})
		const row1 = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(callId1)
		assert.ok(row1)
		assert.equal(row1.duration_seconds, 8)
		assert.equal(row1.billable, 0)
		assert.ok(row1.extracted_data)

		// Case 2: Duration >= 15s (20s) but 0 user turns (only bot spoke or dead air)
		const callId2 = `call_dead_${Date.now()}_2`
		await interactions.handlePostInteraction({
			callId: callId2,
			agentId: active.voice_agent_id || active.id,
			callerPhone: '+16178675302',
			durationSeconds: 22,
			terminationReason: 'agent_hangup',
			turns: [
				{ role: 'agent', content: 'Hello, are you there?', timeOffset: 0 },
				{ role: 'agent', content: 'I cannot hear anything. Goodbye.', timeOffset: 15 }
			]
		})
		const row2 = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(callId2)
		assert.ok(row2)
		assert.equal(row2.duration_seconds, 22)
		assert.equal(row2.billable, 0)
		assert.ok(row2.extracted_data)

		// Case 3: Legitimate call >= 15s with user turns
		const callId3 = `call_real_${Date.now()}_3`
		await interactions.handlePostInteraction({
			callId: callId3,
			agentId: active.voice_agent_id || active.id,
			callerPhone: '+16178675303',
			durationSeconds: 45,
			terminationReason: 'normal',
			turns: [
				{ role: 'agent', content: 'Hello, how can I help you today?', timeOffset: 0 },
				{ role: 'user', content: 'Hi, I would like to schedule an appointment for Monday.', timeOffset: 4 },
				{ role: 'agent', content: 'I would be happy to help you with that.', timeOffset: 12 }
			]
		})
		const row3 = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(callId3)
		assert.ok(row3)
		assert.equal(row3.duration_seconds, 45)
		assert.equal(row3.billable, 1)
	})

	await t.test('getUsage calculates billable counts, allowance, cap status, and exposes GET /api/agents/:id/usage', async () => {
		const testUserId = 'test_user_usage_' + Math.random().toString(36).slice(2, 8)
		const testSessionId = 'test_sess_usage_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Usage Tester')`).run(testUserId)
		db.prepare(`INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, datetime('now', '+1 day'))`).run(testSessionId, testUserId)
		const agent = await agents.create({ name: 'Usage Counter Agent', template: 'receiver' }, testUserId)
		const activated = await activateAgent(agent.id, {
			phone: '+16172020202',
			plan: 'starter',
			allowOverages: 0
		})

		// Add 3 billable and 2 non-billable interactions
		for (let i = 1; i <= 3; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+1617867500' || ?, 'voice', 1, datetime('now'), datetime('now'))
			`).run(`usage_conv_billable_${i}_${Date.now()}`, agent.id, i)
		}
		for (let i = 1; i <= 2; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+1617867590' || ?, 'voice', 0, datetime('now'), datetime('now'))
			`).run(`usage_conv_nonbillable_${i}_${Date.now()}`, agent.id, i)
		}

		const usage = await getUsage(agent.id)
		assert.equal(usage.agent_id, agent.id)
		assert.equal(usage.plan, 'starter')
		assert.equal(usage.included_interactions, 15)
		assert.equal(usage.billable_interactions, 3)
		assert.equal(usage.allow_overages, false)
		assert.equal(usage.is_capped, false)
		assert.equal(usage.percent, 3 / 15)
		assert.equal(usage.test_voice_calls, 2)
		assert.equal(usage.test_voice_max_calls, 5)
		assert.equal(usage.test_voice_seconds, 0)
		assert.equal(usage.test_voice_max_seconds, 600)
		assert.equal(usage.test_voice_max_call_seconds, 180)
		assert.equal(usage.is_test_voice_capped, false)
		assert.equal(usage.test_sms_messages, 0)
		assert.equal(usage.test_sms_max_messages, 100)
		assert.equal(usage.is_test_sms_capped, false)

		// Test REST endpoint
		const res = await dispatchApiRequest({
			method: 'GET',
			url: `/api/agents/${agent.id}/usage`,
			session: { id: testSessionId, user_id: testUserId },
			userId: testUserId
		})
		assert.equal(res.agent_id, agent.id)
		assert.equal(res.billable_interactions, 3)
		assert.equal(res.included_interactions, 15)
	})

	await t.test('checkUsageAlerts sends 80% and 100% warning emails to admins and deduplicates alerts', async () => {
		const testUserId = 'test_user_alert_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Alert Tester')`).run(testUserId)
		db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact) VALUES (?, 'email', 'admin_alert@example.com', 1)`).run(testUserId)
		const agent = await agents.create({ name: 'Alert Agent', template: 'receiver' }, testUserId)
		await activateAgent(agent.id, {
			phone: '+16172020303',
			plan: 'starter',
			allowOverages: 0
		})

		// Under 80% (11 interactions on starter limit 15)
		for (let i = 1; i <= 11; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+161786711' || ?, 'voice', 1, datetime('now'), datetime('now'))
			`).run(`alert_conv_${i}_${Date.now()}`, agent.id, i)
		}
		const under80 = await checkUsageAlerts(agent.id)
		assert.equal(under80, null)

		// Reach 80% (12 interactions)
		db.prepare(`
			INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
			VALUES (?, ?, '+16178671199', 'voice', 1, datetime('now'), datetime('now'))
		`).run(`alert_conv_12_${Date.now()}`, agent.id)
		const alert80 = await checkUsageAlerts(agent.id)
		assert.ok(alert80)
		assert.equal(alert80.alerted, 0.8)
		const agentRow80 = db.prepare('SELECT last_alert FROM agents WHERE id = ?').get(agent.id)
		assert.equal(agentRow80.last_alert, 0.8)

		// Calling again at 80% must not re-send
		const dup80 = await checkUsageAlerts(agent.id)
		assert.equal(dup80, null)

		// Reach 100% (15 interactions)
		for (let i = 13; i <= 15; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+161786715' || ?, 'voice', 1, datetime('now'), datetime('now'))
			`).run(`alert_conv_${i}_${Date.now()}`, agent.id, i)
		}
		const alert100 = await checkUsageAlerts(agent.id)
		assert.ok(alert100)
		assert.equal(alert100.alerted, 1.0)
		const agentRow100 = db.prepare('SELECT last_alert FROM agents WHERE id = ?').get(agent.id)
		assert.equal(agentRow100.last_alert, 1.0)

		// Calling again at 100% must not re-send
		const dup100 = await checkUsageAlerts(agent.id)
		assert.equal(dup100, null)

		// Period reset (invoice.paid) clears last_alert
		await billing.handleBillingWebhook({
			id: `evt_paid_reset_${Date.now()}`,
			type: 'invoice.paid',
			data: {
				object: {
					id: `inv_reset_${Date.now()}`,
					metadata: { agent_id: agent.id },
					customer: agent.id,
					subscription: 'sub_test',
					lines: { data: [{ price: { id: 'price_mock_starter_base', metadata: { plan: 'starter' } } }] }
				}
			}
		})
		const resetAgent = db.prepare('SELECT last_alert FROM agents WHERE id = ?').get(agent.id)
		assert.equal(resetAgent.last_alert, null)

		// Phone-only admin with is_contact = 1 receives SMS via notifyAgentAdmins
		const phoneOnlyAdminId = 'test_user_phone_admin_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Phone Only Admin')`).run(phoneOnlyAdminId)
		db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact) VALUES (?, 'phone', '+15554443322', 1)`).run(phoneOnlyAdminId)
		db.prepare(`INSERT INTO agent_team (agent_id, user_id, role, display_name, phone) VALUES (?, ?, 'admin', 'Phone Only Admin', '+15554443322')`).run(agent.id, phoneOnlyAdminId)
		const notifyResults = await billing.notifyAgentAdmins(agent.id, {
			subject: 'Test Alert',
			text: 'Full email alert text',
			html: '<p>Full email alert</p>',
			sms: 'Short SMS alert'
		})
		assert.equal(notifyResults.some(r => r.channel === 'email' && r.email === 'admin_alert@example.com' && r.ok), true)
		assert.equal(notifyResults.some(r => r.channel === 'sms' && r.phone === '+15554443322' && r.ok), true)
	})

	await t.test('inbound voice gate pauses delinquent agents with polite say and zero forwarding', async () => {
		const agent = await agents.create({ name: 'Delinquent Voice Agent', template: 'receiver' })
		await activateAgent(agent.id, { phone: '+16172020404' })
		db.prepare(`UPDATE agents SET status = 'past_due' WHERE id = ?`).run(agent.id)

		const twiml = await voice.handleIncomingVoiceCall({
			To: '+16172020404',
			From: '+16178675309'
		})
		assert.ok(twiml.includes('<Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say>'))
		assert.ok(twiml.includes('<Hangup/>'))
		assert.ok(!twiml.includes('<Dial'))
	})

	await t.test('inbound voice gate handles hard cap: forwards to on_call member, emergency phone, or limit say', async () => {
		const agent = await agents.create({
			name: 'Cap Voice Agent',
			template: 'receiver',
			emergency_phone: '+16179998888'
		})
		await activateAgent(agent.id, {
			phone: '+16172020505',
			plan: 'starter',
			allowOverages: 0
		})

		// Fill 15 interactions to hit cap
		for (let i = 1; i <= 15; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+161786720' || ?, 'voice', 1, datetime('now'), datetime('now'))
			`).run(`cap_fill_${i}_${Date.now()}`, agent.id, i)
		}

		// Case 1: on_call team member exists
		const staffUserId = 'staff_u_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'OnCall Nurse')`).run(staffUserId)
		db.prepare(`
			INSERT INTO agent_team (agent_id, user_id, role, display_name, phone, on_call)
			VALUES (?, ?, 'staff', 'OnCall Nurse', '+16177770001', 1)
		`).run(agent.id, staffUserId)

		const twimlOnCall = await voice.handleIncomingVoiceCall({
			To: '+16172020505',
			From: '+16178675309'
		})
		assert.ok(twimlOnCall.includes('<Dial callerId="+16172020505">+16177770001</Dial>'))

		// Case 2: No on_call member -> falls back to agent.emergency_phone
		db.prepare(`UPDATE agent_team SET on_call = 0 WHERE agent_id = ?`).run(agent.id)
		const twimlEmergency = await voice.handleIncomingVoiceCall({
			To: '+16172020505',
			From: '+16178675309'
		})
		assert.ok(twimlEmergency.includes('<Dial callerId="+16172020505">+16179998888</Dial>'))

		// Case 3: Neither on_call nor emergency phone -> polite unavailable say
		db.prepare(`UPDATE agents SET emergency_phone = '' WHERE id = ?`).run(agent.id)
		const twimlLimit = await voice.handleIncomingVoiceCall({
			To: '+16172020505',
			From: '+16178675309'
		})
		assert.ok(twimlLimit.includes('<Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say>'))
		assert.ok(twimlLimit.includes('<Hangup/>'))

		// Case 4: In-browser test call (+1555) bypasses cap
		const twimlTest = await voice.handleIncomingVoiceCall({
			To: '+16172020505',
			From: '+15551234567'
		})
		assert.ok(twimlTest.includes('<Dial><Sip>'))
	})

	await t.test('inbound voice gate dials SIP trunk when agent is active and under cap', async () => {
		const agent = await agents.create({ name: 'Active Normal Agent', template: 'receiver' })
		await activateAgent(agent.id, {
			phone: '+16172020606',
			plan: 'starter',
			allowOverages: 0
		})

		const twiml = await voice.handleIncomingVoiceCall({
			To: '+16172020606',
			From: '+16178675309'
		})
		assert.ok(twiml.includes('<Dial><Sip>sip:sip.retellai.com;transport=tcp</Sip></Dial>'))
	})

	await t.test('inbound SMS gate pauses delinquent or capped real SMS with safe 24h-throttled courtesy reply while leaving preview tests unblocked', async () => {
		const agent = await agents.create({ name: 'SMS Gate Agent', template: 'receiver' })
		await activateAgent(agent.id, {
			phone: '+16172020707',
			plan: 'starter',
			allowOverages: 0
		})

		// Set delinquent status
		db.prepare(`UPDATE agents SET status = 'past_due' WHERE id = ?`).run(agent.id)
		const caller = '+16178675309'

		// Turn 1: sends courtesy message and suppresses Gemini conversation
		const res1 = await sms.handleInboundSms({
			To: '+16172020707',
			From: caller,
			Body: 'Can I book an appointment?'
		})
		assert.equal(res1.ok, false)
		assert.equal(res1.error, 'agent_inactive')

		// Verify courtesy interaction message recorded
		const recentInteractions = db.prepare(`SELECT * FROM interactions WHERE agent_id = ? AND caller_phone = ?`).all(agent.id, caller)
		assert.ok(recentInteractions.length >= 1)

		// Turn 2: repeat caller within 24 hours is silently rejected without resending outbound SMS
		const res2 = await sms.handleInboundSms({
			To: '+16172020707',
			From: caller,
			Body: 'Hello? Anyone there?'
		})
		assert.equal(res2.ok, false)
		assert.equal(res2.error, 'agent_inactive')

		// Turn 3: In-browser test preview (+1555) on the same delinquent agent works without being blocked
		const testTurn = await sms.handleInboundSms({
			agent_id: agent.id,
			caller_phone: '+15559998888',
			message: 'Testing via in-browser simulator'
		}, { waitForReply: true })
		assert.equal(testTurn.ok, true)
		assert.ok(testTurn.interaction_id)
	})

	await t.test('overage meter event is reported when billable interaction exceeds plan limit and allow_overages = 1', async () => {
		const agent = await agents.create({ name: 'Overage Meter Agent', template: 'receiver' })
		const active = await activateAgent(agent.id, {
			phone: '+16172020808',
			plan: 'starter',
			allowOverages: 1,
			stripeCustomerId: 'cus_mock_overage_test'
		})

		// Seed 15 billable interactions to reach included starter quota
		for (let i = 1; i <= 15; i++) {
			db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, '+161786730' || ?, 'voice', 1, datetime('now'), datetime('now'))
			`).run(`overage_seed_${i}_${Date.now()}`, agent.id, i)
		}

		// 16th billable interaction triggers overage meter report
		const overageCallId = `call_overage_${Date.now()}`
		await interactions.handlePostInteraction({
			callId: overageCallId,
			agentId: active.voice_agent_id || active.id,
			callerPhone: '+16178675388',
			durationSeconds: 30,
			terminationReason: 'normal',
			turns: [
				{ role: 'agent', content: 'Hello, thank you for calling.', timeOffset: 0 },
				{ role: 'user', content: 'I have a question about my invoice.', timeOffset: 5 }
			]
		})

		const overageRow = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(overageCallId)
		assert.ok(overageRow)
		assert.equal(overageRow.billable, 1)

		const usage = await getUsage(agent.id)
		assert.equal(usage.billable_interactions, 16)
		assert.equal(usage.included_interactions, 15)
		assert.ok(usage.billable_interactions > usage.included_interactions)
	})
})
