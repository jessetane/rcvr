import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import db from '../db.js'
import * as agents from '../agents.js'
import { activateAgent } from '../agents.js'
import * as billing from '../billing.js'

test('Billing Products, Checkout & Webhooks Test Suite', async (t) => {
	await t.test('getCatalog and getPlanConfig return Starter, Pro, and Business tiers', async () => {
		const catalog = await billing.getCatalog()
		assert.equal(Array.isArray(catalog), true)
		assert.equal(catalog.length, 3)
		const starter = await billing.getPlanConfig('starter')
		assert.equal(starter.id, 'starter')
		assert.equal(starter.monthly_price_dollars, 15)
		assert.equal(starter.included_interactions, 15)
		assert.equal(starter.overage_price_dollars, 1.25)
		const pro = await billing.getPlanConfig('pro')
		assert.equal(pro.id, 'pro')
		assert.equal(pro.monthly_price_dollars, 79)
		assert.equal(pro.included_interactions, 100)
		assert.equal(pro.overage_price_dollars, 1.00)
		const business = await billing.getPlanConfig('business')
		assert.equal(business.id, 'business')
		assert.equal(business.monthly_price_dollars, 199)
		assert.equal(business.included_interactions, 350)
		assert.equal(business.overage_price_dollars, 0.80)
		const unknown = await billing.getPlanConfig('nonexistent_plan')
		assert.equal(unknown, null)
	})

	await t.test('flattenParams serializes nested Stripe form-urlencoded parameters', () => {
		const params = billing.flattenParams({
			mode: 'subscription',
			line_items: [
				{ price: 'price_base_123', quantity: 1 },
				{ price: 'price_overage_123' }
			],
			metadata: {
				agent_id: 'ag_123',
				phone_number: '+15551234567'
			}
		})
		assert.equal(params.get('mode'), 'subscription')
		assert.equal(params.get('line_items[0][price]'), 'price_base_123')
		assert.equal(params.get('line_items[0][quantity]'), '1')
		assert.equal(params.get('line_items[1][price]'), 'price_overage_123')
		assert.equal(params.get('metadata[agent_id]'), 'ag_123')
		assert.equal(params.get('metadata[phone_number]'), '+15551234567')
	})

	await t.test('verifyBillingSignature validates HMAC-SHA256 signatures and rejects tampering or expired timestamps', () => {
		const secret = 'whsec_test_secret_key_12345'
		const payload = JSON.stringify({ id: 'evt_123', type: 'checkout.session.completed' })
		const nowSec = Math.floor(Date.now() / 1000)
		const validSig = crypto.createHmac('sha256', secret).update(`${nowSec}.${payload}`, 'utf8').digest('hex')
		const header = `t=${nowSec},v1=${validSig}`
		assert.equal(billing.verifyBillingSignature(payload, header, secret), true)
		assert.equal(billing.verifyBillingSignature(Buffer.from(payload), header, secret), true)
		assert.equal(billing.verifyBillingSignature(payload + 'tampered', header, secret), false)
		assert.equal(billing.verifyBillingSignature(payload, `t=${nowSec},v1=deadbeef`, secret), false)
		const expiredSec = nowSec - 1000
		const expiredSig = crypto.createHmac('sha256', secret).update(`${expiredSec}.${payload}`, 'utf8').digest('hex')
		assert.equal(billing.verifyBillingSignature(payload, `t=${expiredSec},v1=${expiredSig}`, secret, 300), false)
	})

	await t.test('createCheckoutSession validates parameters, embeds metadata, and builds safe return URLs', async () => {
		const agent = await agents.create({ name: 'Checkout Test Agent' })
		await assert.rejects(
			async () => billing.createCheckoutSession(agent.id, { plan: 'starter' }),
			{ message: 'phone_number is required for checkout' }
		)
		await assert.rejects(
			async () => billing.createCheckoutSession(agent.id, { plan: 'invalid_tier', phoneNumber: '+15552223333' }),
			{ message: 'invalid plan "invalid_tier"' }
		)
		await assert.rejects(
			async () => billing.createCheckoutSession(agent.id, { plan: 'starter', phoneNumber: 'not-a-phone' }),
			{ message: 'invalid phone_number' }
		)
		const session = await billing.createCheckoutSession(agent.id, {
			plan: 'pro',
			phoneNumber: '(555) 222-3333',
			allowOverages: true,
			returnPath: `/agents/${agent.id}/test`
		})
		assert.ok(session.id.startsWith('cs_test_'))
		assert.ok(session.url.includes(`/agents/${agent.id}/test?checkout=success`))
		assert.equal(session.metadata.agent_id, agent.id)
		assert.equal(session.metadata.plan, 'pro')
		assert.equal(session.metadata.phone_number, '+15552223333')
		assert.equal(session.metadata.allow_overages, '1')
		const updated = agents.get(agent.id)
		assert.equal(updated.allow_overages, 1)
	})

	await t.test('checkout.session.completed provisions phone number and activates agent', async () => {
		const agent = await agents.create({ name: 'Webhook Activate Agent' })
		assert.equal(agent.status, 'sandbox')
		assert.equal(agent.phone, null)
		const res = await billing.handleBillingWebhook({
			id: 'evt_checkout_1',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: 'cs_test_abc123',
					customer: 'cus_test_111',
					subscription: 'sub_test_222',
					metadata: {
						agent_id: agent.id,
						plan: 'pro',
						phone_number: '+15558889999',
						allow_overages: '1'
					}
				}
			}
		})
		assert.equal(res.ok, true)
		assert.equal(res.status, 'active')
		assert.equal(res.phone, '+15558889999')
		const after = agents.get(agent.id)
		assert.equal(after.status, 'active')
		assert.equal(after.plan, 'pro')
		assert.equal(after.allow_overages, 1)
		assert.equal(after.phone, '+15558889999')
		assert.ok(after.twilio_phone_sid)
		assert.equal(after.stripe_customer_id, 'cus_test_111')
		assert.equal(after.stripe_subscription_id, 'sub_test_222')
		assert.ok(after.period_start)
		assert.ok(after.period_end)
	})

	await t.test('createPortalSession and reportMeterEvent work for activated agent', async () => {
		const agent = db.prepare(`SELECT * FROM agents WHERE stripe_customer_id = 'cus_test_111'`).get()
		assert.ok(agent)
		const portal = await billing.createPortalSession(agent.id, {
			returnPath: `/agents/${agent.id}/settings`
		})
		assert.ok(portal.id.startsWith('bps_test_'))
		assert.ok(portal.url.endsWith(`/agents/${agent.id}/settings`))
		const meterRes = await billing.reportMeterEvent(agent.id, {
			interactionId: 'int_test_999',
			value: 1
		})
		assert.equal(meterRes.ok, true)
		assert.equal(meterRes.identifier, 'interaction_int_test_999')
		assert.equal(meterRes.event_name, 'agent_interactions')
	})

	await t.test('invoice.paid advances period_start and period_end and restores active status even when metered arrears line precedes base line', async () => {
		const agent = db.prepare(`SELECT * FROM agents WHERE stripe_subscription_id = 'sub_test_222'`).get()
		db.prepare(`UPDATE agents SET status = 'past_due' WHERE id = ?`).run(agent.id)
		const prevStartUnix = Math.floor(Date.now() / 1000) - 30 * 86400
		const newStartUnix = Math.floor(Date.now() / 1000) + 3600
		const newEndUnix = newStartUnix + 30 * 86400
		const res = await billing.handleBillingWebhook({
			id: 'evt_invoice_paid_1',
			type: 'invoice.paid',
			data: {
				object: {
					id: 'in_test_1',
					customer: 'cus_test_111',
					subscription: 'sub_test_222',
					lines: {
						data: [
							{
								period: { start: prevStartUnix, end: newStartUnix },
								price: { lookup_key: 'business_overage', recurring: { usage_type: 'metered' } }
							},
							{
								period: { start: newStartUnix, end: newEndUnix },
								price: { lookup_key: 'business_base', recurring: { usage_type: 'licensed' } }
							}
						]
					}
				}
			}
		})
		assert.equal(res.ok, true)
		assert.equal(res.status, 'active')
		const after = agents.get(agent.id)
		assert.equal(after.status, 'active')
		assert.equal(after.plan, 'business')
		assert.equal(after.period_start, billing.formatSqliteTimestamp(newStartUnix))
		assert.equal(after.period_end, billing.formatSqliteTimestamp(newEndUnix))
	})

	await t.test('invoice.payment_failed immediately sets status to past_due', async () => {
		const userId = 'admin_' + crypto.randomBytes(4).toString('hex')
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Billing Admin')`).run(userId)
		const agent = await agents.create({ name: 'Delinquent Agent' }, userId)
		db.prepare(`
			UPDATE agents
			SET status = 'active', stripe_customer_id = 'cus_fail_1', stripe_subscription_id = 'sub_fail_1'
			WHERE id = ?
		`).run(agent.id)
		db.prepare(`UPDATE agent_team SET email = 'admin@example.com' WHERE agent_id = ? AND user_id = ?`).run(agent.id, userId)
		const res = await billing.handleBillingWebhook({
			id: 'evt_invoice_fail_1',
			type: 'invoice.payment_failed',
			data: {
				object: {
					id: 'in_fail_1',
					customer: 'cus_fail_1',
					subscription: 'sub_fail_1'
				}
			}
		})
		assert.equal(res.ok, true)
		assert.equal(res.status, 'past_due')
		const after = agents.get(agent.id)
		assert.equal(after.status, 'past_due')
	})

	await t.test('customer.subscription.deleted sets status to canceled and grants 3-day grace period on phone', async () => {
		const agent = await agents.create({ name: 'Sub Deleted Agent' })
		await activateAgent(agent.id, {
			phone: '+15557776666',
			plan: 'starter',
			stripeCustomerId: 'cus_del_1',
			stripeSubscriptionId: 'sub_del_1'
		})
		const res = await billing.handleBillingWebhook({
			id: 'evt_sub_del_1',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_del_1',
					customer: 'cus_del_1'
				}
			}
		})
		assert.equal(res.ok, true)
		assert.equal(res.status, 'canceled')
		const after = agents.get(agent.id)
		assert.equal(after.status, 'canceled')
		assert.equal(after.phone, '+15557776666')
		const periodEnd = new Date(after.period_end.replace(' ', 'T') + 'Z')
		const diffHours = (periodEnd - Date.now()) / (1000 * 60 * 60)
		assert.ok(diffHours > 70 && diffHours <= 73, `Expected ~72h grace period, got ${diffHours}`)
	})

	await t.test('1:1 user customer reuse across multiple agents, portal owner gating, and billing takeover handoff', async () => {
		const userA = 'user_payer_a_' + crypto.randomBytes(4).toString('hex')
		const userB = 'user_payer_b_' + crypto.randomBytes(4).toString('hex')
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Alice Payer')`).run(userA)
		db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact, is_profile) VALUES (?, 'email', 'alice@example.com', 1, 1)`).run(userA)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Bob CoAdmin')`).run(userB)
		db.prepare(`INSERT INTO user_identities (user_id, provider, identifier, is_contact, is_profile) VALUES (?, 'email', 'bob@example.com', 1, 1)`).run(userB)

		const agent1 = await agents.create({ name: 'Alice Agent 1' }, userA)
		const agent2 = await agents.create({ name: 'Alice Agent 2' }, userA)
		agents.addMember(agent2.id, { identifier: 'bob@example.com', role: 'admin' }, userA)

		// Alice creates checkout sessions for both agents -> reuses exact same user stripe_customer_id
		const session1 = await billing.createCheckoutSession(agent1.id, {
			plan: 'starter',
			phoneNumber: '+15551000001',
			userId: userA
		})
		const session2 = await billing.createCheckoutSession(agent2.id, {
			plan: 'pro',
			phoneNumber: '+15551000002',
			userId: userA
		})
		assert.ok(session1.customer)
		assert.equal(session1.customer, `cus_user_${userA}`)
		assert.equal(session1.customer, session2.customer)

		// Activate agent2 via webhook under Alice's customer and subscription sub_alice_2
		await billing.handleBillingWebhook({
			id: 'evt_alice_checkout_2',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: session2.id,
					customer: session2.customer,
					subscription: 'sub_alice_2',
					metadata: session2.metadata
				}
			}
		})

		// Alice is recognized as billing owner; Bob is not
		const usageForAlice = await agents.getUsage(agent2.id, userA)
		assert.equal(usageForAlice.is_billing_owner, true)
		assert.equal(usageForAlice.billing_user_id, userA)
		assert.equal(usageForAlice.billing_email, 'alice@example.com')

		const usageForBob = await agents.getUsage(agent2.id, userB)
		assert.equal(usageForBob.is_billing_owner, false)
		assert.equal(usageForBob.billing_user_id, userA)
		assert.equal(usageForBob.billing_email, 'alice@example.com')

		// Alice can open the billing portal; Bob gets 403 Forbidden
		const alicePortal = await billing.createPortalSession(agent2.id, { userId: userA })
		assert.ok(alicePortal.url)
		await assert.rejects(
			async () => billing.createPortalSession(agent2.id, { userId: userB }),
			{ status: 403 }
		)

		// Bob takes over billing for agent2 -> creates checkout session with Bob's customer and replaces Alice's subscription on completion
		const bobTakeoverSession = await billing.createCheckoutSession(agent2.id, {
			plan: 'pro',
			phoneNumber: '+15551000002',
			userId: userB
		})
		assert.equal(bobTakeoverSession.customer, `cus_user_${userB}`)
		const takeoverRes = await billing.handleBillingWebhook({
			id: 'evt_bob_takeover_2',
			type: 'checkout.session.completed',
			data: {
				object: {
					id: bobTakeoverSession.id,
					customer: bobTakeoverSession.customer,
					subscription: 'sub_bob_2',
					metadata: bobTakeoverSession.metadata
				}
			}
		})
		assert.equal(takeoverRes.ok, true)
		assert.equal(takeoverRes.replacedSubscriptionId, 'sub_alice_2')

		const updatedAgent2 = agents.get(agent2.id)
		assert.equal(updatedAgent2.stripe_customer_id, `cus_user_${userB}`)
		assert.equal(updatedAgent2.stripe_subscription_id, 'sub_bob_2')

		// Subsequent customer.subscription.deleted webhook for Alice's superseded subscription is ignored
		const staleDelRes = await billing.handleBillingWebhook({
			id: 'evt_alice_sub_deleted_stale',
			type: 'customer.subscription.deleted',
			data: {
				object: {
					id: 'sub_alice_2',
					customer: `cus_user_${userA}`,
					metadata: { agent_id: agent2.id }
				}
			}
		})
		assert.equal(staleDelRes.ignored, true)
		assert.equal(staleDelRes.reason, 'superseded_subscription')
		assert.equal(agents.get(agent2.id).status, 'active')

		// Now Bob can open the billing portal and Alice cannot
		const bobPortal = await billing.createPortalSession(agent2.id, { userId: userB })
		assert.ok(bobPortal.url)
		await assert.rejects(
			async () => billing.createPortalSession(agent2.id, { userId: userA }),
			{ status: 403 }
		)

		// Cross-tenant phone hijacking check: agent1 cannot checkout or provision with agent2's assigned phone (+15551000002)
		await assert.rejects(
			() => billing.createCheckoutSession(agent1.id, {
				plan: 'starter',
				phoneNumber: '+15551000002',
				userId: userA
			}),
			(err) => err.status === 409 && /phone number is already assigned to another agent/i.test(err.message)
		)
		await assert.rejects(
			() => agents.provisionAgentPhone(agent1.id, '+15551000002'),
			(err) => err.status === 409 && /phone number is already assigned to another agent/i.test(err.message)
		)
	})
})
