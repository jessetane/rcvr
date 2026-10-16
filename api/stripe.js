import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone } from '../phone.js'
import { sendMail } from '../email.js'
import { request, escapeHtml, getAppName, safeReturnTo } from '../util.js'
import { notifyChange } from '../events.js'
import { activateAgent, cancelAgentPhone } from '../agents.js'

const STRIPE_API_BASE = 'https://api.stripe.com/v1'
const METER_EVENT_NAME = 'agent_interactions'

const DEFAULT_PLANS = [
	{
		id: 'starter',
		name: 'Starter',
		description: 'Agent builders, personal AI receivers, smart voicemail, low-volume testing',
		included_interactions: 15,
		monthly_price_cents: 1500,
		monthly_price_dollars: 15,
		overage_price_cents: 125,
		overage_price_dollars: 1.25,
		base_lookup_key: 'starter_base',
		overage_lookup_key: 'starter_overage',
		sort_order: 1,
		base_price_id: null,
		overage_price_id: null,
		product_id: null
	},
	{
		id: 'pro',
		name: 'Pro',
		description: 'Solo practitioners, indie storefronts, property managers, small clinics',
		included_interactions: 100,
		monthly_price_cents: 7900,
		monthly_price_dollars: 79,
		overage_price_cents: 100,
		overage_price_dollars: 1.00,
		base_lookup_key: 'pro_base',
		overage_lookup_key: 'pro_overage',
		sort_order: 2,
		base_price_id: null,
		overage_price_id: null,
		product_id: null
	},
	{
		id: 'business',
		name: 'Business',
		description: 'Busy medical/dental practices, law offices, multi-staff service teams',
		included_interactions: 350,
		monthly_price_cents: 19900,
		monthly_price_dollars: 199,
		overage_price_cents: 80,
		overage_price_dollars: 0.80,
		base_lookup_key: 'business_base',
		overage_lookup_key: 'business_overage',
		sort_order: 3,
		base_price_id: null,
		overage_price_id: null,
		product_id: null
	}
]

let catalogCache = null
let catalogCacheTime = 0
const CATALOG_TTL_MS = 5 * 60 * 1000

export {
	STRIPE_API_BASE,
	METER_EVENT_NAME,
	DEFAULT_PLANS,
	flattenParams,
	stripeRequest,
	getCatalog,
	getPlanConfig,
	clearCatalogCache,
	createCheckoutSession,
	createPortalSession,
	reportMeterEvent,
	cancelSubscription,
	verifyStripeSignature,
	handleStripeWebhook,
	formatSqliteTimestamp,
	notifyAgentAdmins
}

function getSecretKey () {
	return process.env.STRIPE_SECRET_KEY || ''
}

function resolveAppBaseUrl (baseUrl = null) {
	return (baseUrl || process.env.APP_URL || 'http://localhost:8080').replace(/\/+$/, '')
}

function isMockMode () {
	const key = getSecretKey()
	return !key || Boolean(process.env.NODE_TEST_CONTEXT && !process.env.STRIPE_LIVE_TEST)
}

function flattenParams (obj, prefix = '', result = new URLSearchParams()) {
	if (obj === null || obj === undefined) return result
	for (const [key, val] of Object.entries(obj)) {
		if (val === undefined || val === null) continue
		const fullKey = prefix ? `${prefix}[${key}]` : key
		if (Array.isArray(val)) {
			val.forEach((item, idx) => {
				if (typeof item === 'object' && item !== null) {
					flattenParams(item, `${fullKey}[${idx}]`, result)
				} else if (item !== undefined && item !== null) {
					result.append(`${fullKey}[${idx}]`, String(item))
				}
			})
		} else if (typeof val === 'object') {
			flattenParams(val, fullKey, result)
		} else {
			result.append(fullKey, String(val))
		}
	}
	return result
}

async function stripeRequest (path, { method = 'GET', params = null, idempotencyKey = null } = {}) {
	const key = getSecretKey()
	if (!key) {
		const err = new Error('STRIPE_SECRET_KEY is not configured')
		err.status = 500
		throw err
	}
	const headers = {
		'Authorization': `Bearer ${key}`
	}
	if (idempotencyKey) {
		headers['Idempotency-Key'] = idempotencyKey
	}
	let url = `${STRIPE_API_BASE}${path.startsWith('/') ? path : `/${path}`}`
	const fetchOpts = { method, headers }
	if (params && (method === 'GET' || method === 'DELETE')) {
		const qs = flattenParams(params).toString()
		if (qs) url += (url.includes('?') ? '&' : '?') + qs
	} else if (params) {
		headers['Content-Type'] = 'application/x-www-form-urlencoded'
		fetchOpts.body = flattenParams(params).toString()
	}
	const res = await request(url, fetchOpts)
	return await res.json()
}

function clearCatalogCache () {
	catalogCache = null
	catalogCacheTime = 0
}

async function getCatalog ({ forceRefresh = false } = {}) {
	if (!forceRefresh && catalogCache && (Date.now() - catalogCacheTime < CATALOG_TTL_MS)) {
		return catalogCache
	}
	if (isMockMode()) {
		return DEFAULT_PLANS.map(p => ({
			...p,
			product_id: p.product_id || `prod_mock_${p.id}`,
			base_price_id: p.base_price_id || `price_mock_${p.id}_base`,
			overage_price_id: p.overage_price_id || `price_mock_${p.id}_overage`
		}))
	}
	const [productsRes, pricesRes] = await Promise.all([
		stripeRequest('/products', { params: { active: true, limit: 100 } }),
		stripeRequest('/prices', { params: { active: true, limit: 100 } })
	])
	const products = productsRes.data || []
	const prices = pricesRes.data || []
	const plansByKey = {}
	for (const def of DEFAULT_PLANS) {
		plansByKey[def.id] = { ...def }
	}
	const appPrefixRegex = new RegExp(`^${getAppName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i')
	for (const prod of products) {
		const planKey = prod.metadata?.plan
		if (!planKey || !plansByKey[planKey]) continue
		const entry = plansByKey[planKey]
		entry.product_id = prod.id
		entry.name = prod.name?.replace(appPrefixRegex, '') || entry.name
		if (prod.description) entry.description = prod.description
		if (prod.metadata?.included_interactions) {
			entry.included_interactions = Number(prod.metadata.included_interactions) || entry.included_interactions
		}
		if (prod.metadata?.sort_order) {
			entry.sort_order = Number(prod.metadata.sort_order) || entry.sort_order
		}
	}
	for (const price of prices) {
		const lookupKey = price.lookup_key
		const planKey = price.metadata?.plan
		for (const entry of Object.values(plansByKey)) {
			const isBase = lookupKey === entry.base_lookup_key || (planKey === entry.id && price.recurring?.usage_type === 'licensed')
			const isOverage = lookupKey === entry.overage_lookup_key || (planKey === entry.id && price.recurring?.usage_type === 'metered')
			if (isBase && (!entry.product_id || price.product === entry.product_id)) {
				entry.base_price_id = price.id
				if (price.unit_amount != null) {
					entry.monthly_price_cents = price.unit_amount
					entry.monthly_price_dollars = Number((price.unit_amount / 100).toFixed(2))
				}
			} else if (isOverage && (!entry.product_id || price.product === entry.product_id)) {
				entry.overage_price_id = price.id
				if (price.unit_amount != null) {
					entry.overage_price_cents = price.unit_amount
					entry.overage_price_dollars = Number((price.unit_amount / 100).toFixed(2))
				}
			}
		}
	}
	const catalog = Object.values(plansByKey).sort((a, b) => a.sort_order - b.sort_order)
	catalogCache = catalog
	catalogCacheTime = Date.now()
	return catalog
}

async function getPlanConfig (planId = 'starter') {
	const catalog = await getCatalog()
	const normalized = String(planId || 'starter').toLowerCase()
	return catalog.find(p => p.id === normalized) || null
}

async function createCheckoutSession (agentId, { plan = 'starter', phoneNumber = null, allowOverages = undefined, userId = null, returnPath = null, baseUrl = null } = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	const targetPlan = String(plan || agent.plan || 'starter').toLowerCase()
	const catalog = await getCatalog()
	const planConfig = catalog.find(p => p.id === targetPlan)
	if (!planConfig) {
		const err = new Error(`invalid plan "${targetPlan}"`)
		err.status = 400
		throw err
	}
	const rawPhone = (phoneNumber || agent.phone || '').trim()
	if (!rawPhone) {
		const err = new Error('phone_number is required for checkout')
		err.status = 400
		throw err
	}
	let targetPhone = rawPhone
	if (!/^\d{3}$/.test(rawPhone)) {
		try {
			targetPhone = normalizePhone(rawPhone)
		} catch (e) {
			const err = new Error('invalid phone_number')
			err.status = 400
			throw err
		}
	}
	if (allowOverages !== undefined) {
		db.prepare(`UPDATE agents SET allow_overages = ?, updated_at = datetime('now') WHERE id = ?`).run(allowOverages ? 1 : 0, agent.id)
	}
	const effectiveBase = resolveAppBaseUrl(baseUrl)
	const cleanReturn = safeReturnTo(returnPath) || `/agents/${agent.id}/settings`
	const sep = cleanReturn.includes('?') ? '&' : '?'
	const successUrl = `${effectiveBase}${cleanReturn}${sep}checkout=success&session_id={CHECKOUT_SESSION_ID}`
	const cancelUrl = `${effectiveBase}${cleanReturn}${sep}checkout=cancel`
	let customerEmail = null
	if (userId) {
		customerEmail = db.prepare(`SELECT identifier FROM user_identities WHERE user_id = ? AND provider = 'email' LIMIT 1`).get(userId)?.identifier || null
	}
	if (!customerEmail) {
		customerEmail = db.prepare(`SELECT email FROM agent_team WHERE agent_id = ? AND role = 'admin' AND email != '' LIMIT 1`).get(agent.id)?.email || null
	}
	const metadata = {
		agent_id: agent.id,
		plan: planConfig.id,
		phone_number: targetPhone
	}
	if (allowOverages !== undefined) {
		metadata.allow_overages = allowOverages ? '1' : '0'
	}
	if (isMockMode()) {
		const mockSessionId = `cs_test_${crypto.randomBytes(12).toString('hex')}`
		return {
			id: mockSessionId,
			url: `${effectiveBase}${cleanReturn}${sep}checkout=success&session_id=${mockSessionId}`,
			metadata,
			plan: planConfig.id,
			phone_number: targetPhone
		}
	}
	if (!planConfig.base_price_id) {
		const refreshed = await getCatalog({ forceRefresh: true })
		const freshPlan = refreshed.find(p => p.id === targetPlan)
		if (freshPlan) Object.assign(planConfig, freshPlan)
	}
	if (!planConfig.base_price_id) {
		const err = new Error(`Stripe price not configured for plan "${planConfig.id}". Run bin/configure-stripe.js first.`)
		err.status = 500
		throw err
	}
	const lineItems = [{ price: planConfig.base_price_id, quantity: 1 }]
	if (planConfig.overage_price_id) {
		lineItems.push({ price: planConfig.overage_price_id })
	}
	const sessionParams = {
		mode: 'subscription',
		line_items: lineItems,
		success_url: successUrl,
		cancel_url: cancelUrl,
		client_reference_id: agent.id,
		metadata,
		subscription_data: {
			metadata
		}
	}
	if (agent.stripe_customer_id) {
		sessionParams.customer = agent.stripe_customer_id
	} else if (customerEmail) {
		sessionParams.customer_email = customerEmail
	}
	const session = await stripeRequest('/checkout/sessions', {
		method: 'POST',
		params: sessionParams
	})
	return {
		id: session.id,
		url: session.url,
		metadata,
		plan: planConfig.id,
		phone_number: targetPhone
	}
}

async function createPortalSession (agentId, { returnPath = null, baseUrl = null } = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	if (!agent.stripe_customer_id) {
		const err = new Error('no billing account associated with this agent')
		err.status = 400
		throw err
	}
	const effectiveBase = resolveAppBaseUrl(baseUrl)
	const cleanReturn = safeReturnTo(returnPath) || `/agents/${agent.id}/settings`
	const returnUrl = `${effectiveBase}${cleanReturn}`
	if (isMockMode()) {
		return {
			id: `bps_test_${crypto.randomBytes(8).toString('hex')}`,
			url: returnUrl
		}
	}
	const session = await stripeRequest('/billing_portal/sessions', {
		method: 'POST',
		params: {
			customer: agent.stripe_customer_id,
			return_url: returnUrl
		}
	})
	return {
		id: session.id,
		url: session.url
	}
}

async function reportMeterEvent (agentId, { interactionId = null, value = 1, timestamp = null } = {}) {
	const agent = db.prepare('SELECT id, stripe_customer_id FROM agents WHERE id = ?').get(agentId)
	if (!agent || !agent.stripe_customer_id) {
		return { ok: false, skipped: true, reason: 'missing_stripe_customer_id' }
	}
	const identifier = interactionId ? `interaction_${interactionId}` : `evt_${agent.id}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
	const payload = {
		event_name: METER_EVENT_NAME,
		identifier,
		payload: {
			stripe_customer_id: agent.stripe_customer_id,
			value: String(value)
		}
	}
	if (timestamp) {
		payload.timestamp = Math.floor(new Date(timestamp).getTime() / 1000)
	}
	if (isMockMode()) {
		return {
			ok: true,
			mock: true,
			identifier,
			event_name: METER_EVENT_NAME,
			stripe_customer_id: agent.stripe_customer_id,
			value
		}
	}
	const res = await stripeRequest('/billing/meter_events', {
		method: 'POST',
		params: payload,
		idempotencyKey: identifier
	})
	return {
		ok: true,
		identifier: res.identifier || identifier,
		event_name: METER_EVENT_NAME
	}
}

async function cancelSubscription (subscriptionId) {
	if (!subscriptionId) return null
	if (isMockMode()) {
		return { id: subscriptionId, status: 'canceled', mock: true }
	}
	return await stripeRequest(`/subscriptions/${subscriptionId}`, {
		method: 'DELETE'
	})
}

function verifyStripeSignature (rawBody, signatureHeader, secret = process.env.STRIPE_WEBHOOK_SECRET, toleranceSeconds = 300) {
	if (!secret) {
		console.error('[Stripe Webhook] STRIPE_WEBHOOK_SECRET is not configured')
		return false
	}
	if (!signatureHeader || typeof signatureHeader !== 'string') {
		return false
	}
	const payloadStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '')
	const parts = signatureHeader.split(',')
	let timestamp = null
	const signatures = []
	for (const part of parts) {
		const [k, v] = part.trim().split('=')
		if (k === 't') timestamp = Number(v)
		if (k === 'v1' && v) signatures.push(v)
	}
	if (!timestamp || isNaN(timestamp) || signatures.length === 0) {
		return false
	}
	if (toleranceSeconds > 0) {
		const nowSec = Math.floor(Date.now() / 1000)
		if (Math.abs(nowSec - timestamp) > toleranceSeconds) {
			console.warn(`[Stripe Webhook] Timestamp outside tolerance window (${nowSec - timestamp}s)`)
			return false
		}
	}
	const signedPayload = `${timestamp}.${payloadStr}`
	const expectedSig = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex')
	const expectedBuf = Buffer.from(expectedSig, 'hex')
	for (const sig of signatures) {
		try {
			const sigBuf = Buffer.from(sig, 'hex')
			if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
				return true
			}
		} catch (e) {}
	}
	return false
}

function formatSqliteTimestamp (unixSeconds) {
	if (!unixSeconds || isNaN(Number(unixSeconds))) return null
	const d = new Date(Number(unixSeconds) * 1000)
	if (isNaN(d.getTime())) return null
	return d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')
}

function resolveAgentFromStripeObject (obj = {}) {
	const metadataAgentId = obj.metadata?.agent_id || obj.subscription_details?.metadata?.agent_id || obj.client_reference_id || null
	if (metadataAgentId) {
		const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(metadataAgentId)
		if (agent) return agent
	}
	const subId = typeof obj.subscription === 'string' ? obj.subscription : (obj.id?.startsWith('sub_') ? obj.id : null)
	if (subId) {
		const agent = db.prepare('SELECT * FROM agents WHERE stripe_subscription_id = ?').get(subId)
		if (agent) return agent
	}
	const custId = typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || null)
	if (custId) {
		const agent = db.prepare('SELECT * FROM agents WHERE stripe_customer_id = ?').get(custId)
		if (agent) return agent
	}
	return null
}

async function notifyAgentAdmins (agentId, { subject, text, html }) {
	const admins = db.prepare(`
		SELECT DISTINCT COALESCE(NULLIF(at.email, ''), ui.identifier) as email
		FROM agent_team at
		LEFT JOIN user_identities ui ON ui.user_id = at.user_id AND ui.provider = 'email'
		WHERE at.agent_id = ? AND at.role = 'admin'
	`).all(agentId)
	const emails = admins.map(a => a.email).filter(Boolean)
	const results = []
	for (const email of emails) {
		try {
			const res = await sendMail({ to: email, subject, text, html })
			results.push({ email, ok: true, res })
		} catch (err) {
			console.error(`[Stripe] Failed to email admin ${email} for agent ${agentId}:`, err.message)
			results.push({ email, ok: false, error: err.message })
		}
	}
	return results
}

function extractPeriodBounds (obj = {}) {
	let startSec = obj.current_period_start || null
	let endSec = obj.current_period_end || null
	const lines = obj.lines?.data || []
	if ((!startSec || !endSec) && lines.length > 0) {
		const validLines = lines.filter(l => l.period?.start && l.period?.end && l.period.end > l.period.start)
		const licensedLines = validLines.filter(l => {
			const price = l.price || l.plan
			return price?.recurring?.usage_type !== 'metered' && !(price?.lookup_key || '').endsWith('_overage')
		})
		const candidates = licensedLines.length > 0 ? licensedLines : validLines
		let bestLine = null
		for (const line of candidates) {
			if (!bestLine || line.period.end > bestLine.period.end) {
				bestLine = line
			}
		}
		if (bestLine) {
			startSec = bestLine.period.start
			endSec = bestLine.period.end
		}
		if (!startSec && lines[0]?.period?.start) startSec = lines[0].period.start
		if (!endSec && lines[0]?.period?.end) endSec = lines[0].period.end
	}
	if (!startSec && obj.period_start) startSec = obj.period_start
	if (!endSec && obj.period_end && obj.period_end > (startSec || 0)) endSec = obj.period_end
	return {
		periodStart: formatSqliteTimestamp(startSec),
		periodEnd: formatSqliteTimestamp(endSec)
	}
}

async function resolvePlanFromItems (items = [], fallbackPlan = null) {
	if (!items || items.length === 0) return fallbackPlan
	const catalog = await getCatalog()
	for (const item of items) {
		const price = item.price || item.plan
		if (!price) continue
		if (price.metadata?.plan) return price.metadata.plan
		for (const plan of catalog) {
			if (price.id === plan.base_price_id || price.id === plan.overage_price_id || price.lookup_key === plan.base_lookup_key || price.lookup_key === plan.overage_lookup_key || price.product === plan.product_id) {
				return plan.id
			}
		}
	}
	return fallbackPlan
}

async function handleStripeWebhook (event) {
	if (!event || !event.type) {
		const err = new Error('invalid stripe event payload')
		err.status = 400
		throw err
	}
	const type = event.type
	const obj = event.data?.object || {}
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Stripe Webhook] Processing event ${type} (${event.id || 'no-id'})`)
	}
	if (type === 'checkout.session.completed') {
		const agent = resolveAgentFromStripeObject(obj)
		if (!agent) {
			console.warn('[Stripe Webhook] checkout.session.completed: could not resolve agent from session', obj.id)
			return { ok: true, ignored: true, reason: 'agent_not_found' }
		}
		const customerId = typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || agent.stripe_customer_id)
		const subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription?.id || agent.stripe_subscription_id)
		const plan = obj.metadata?.plan || agent.plan || 'starter'
		const phoneNumber = obj.metadata?.phone_number || agent.phone || null
		const allowOverages = obj.metadata?.allow_overages !== undefined ? Number(obj.metadata.allow_overages) : undefined
		let periodStart = null
		let periodEnd = null
		if (typeof obj.subscription === 'object' && obj.subscription !== null) {
			const bounds = extractPeriodBounds(obj.subscription)
			periodStart = bounds.periodStart
			periodEnd = bounds.periodEnd
		} else if (subscriptionId && !isMockMode()) {
			try {
				const sub = await stripeRequest(`/subscriptions/${subscriptionId}`)
				const bounds = extractPeriodBounds(sub)
				periodStart = bounds.periodStart
				periodEnd = bounds.periodEnd
			} catch (err) {
				console.warn(`[Stripe Webhook] Could not fetch subscription ${subscriptionId} period bounds:`, err.message)
			}
		}
		const updated = await activateAgent(agent.id, {
			phone: phoneNumber,
			plan,
			allowOverages,
			stripeCustomerId: customerId,
			stripeSubscriptionId: subscriptionId,
			periodStart,
			periodEnd
		})
		notifyChange({ agentId: agent.id })
		return { ok: true, type, agentId: agent.id, status: updated.status, phone: updated.phone }
	}
	if (type === 'invoice.paid') {
		const agent = resolveAgentFromStripeObject(obj)
		if (!agent) {
			console.warn('[Stripe Webhook] invoice.paid: could not resolve agent from invoice', obj.id)
			return { ok: true, ignored: true, reason: 'agent_not_found' }
		}
		const customerId = typeof obj.customer === 'string' ? obj.customer : (obj.customer?.id || agent.stripe_customer_id)
		const subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : (obj.subscription?.id || agent.stripe_subscription_id)
		let { periodStart, periodEnd } = extractPeriodBounds(obj)
		if (!periodStart) {
			periodStart = db.prepare(`SELECT datetime('now') as now`).get().now
		}
		if (!periodEnd || periodEnd <= periodStart) {
			periodEnd = db.prepare(`SELECT datetime(?, '+30 days') as end`).get(periodStart).end
		}
		const plan = await resolvePlanFromItems(obj.lines?.data || [], obj.subscription_details?.metadata?.plan || obj.metadata?.plan || agent.plan || 'starter')
		db.prepare(`
			UPDATE agents
			SET status = 'active',
				plan = COALESCE(?, plan),
				stripe_customer_id = COALESCE(?, stripe_customer_id),
				stripe_subscription_id = COALESCE(?, stripe_subscription_id),
				period_start = ?,
				period_end = ?,
				last_alert = NULL,
				updated_at = datetime('now')
			WHERE id = ?
		`).run(plan, customerId, subscriptionId, periodStart, periodEnd, agent.id)
		notifyChange({ agentId: agent.id })
		return { ok: true, type, agentId: agent.id, status: 'active', period_start: periodStart, period_end: periodEnd }
	}
	if (type === 'invoice.payment_failed') {
		const agent = resolveAgentFromStripeObject(obj)
		if (!agent) {
			console.warn('[Stripe Webhook] invoice.payment_failed: could not resolve agent from invoice', obj.id)
			return { ok: true, ignored: true, reason: 'agent_not_found' }
		}
		db.prepare(`
			UPDATE agents
			SET status = 'past_due',
				updated_at = datetime('now')
			WHERE id = ?
		`).run(agent.id)
		const appName = getAppName()
		const baseUrl = resolveAppBaseUrl()
		const billingUrl = `${baseUrl}/agents/${agent.id}/settings`
		const safeAgentName = escapeHtml(agent.name)
		const safeBillingUrl = escapeHtml(billingUrl)
		await notifyAgentAdmins(agent.id, {
			subject: `[Action Required] Payment failed for ${agent.name} on ${appName}`,
			text: `We were unable to process the subscription payment for your agent "${agent.name}".\n\nAgent operations have been temporarily paused (status: past_due). Please update your payment method in the billing portal to restore service immediately:\n${billingUrl}`,
			html: `<p>We were unable to process the subscription payment for your agent <strong>${safeAgentName}</strong>.</p><p>Agent operations have been temporarily paused. Please update your payment method to restore service immediately:</p><p><a href="${safeBillingUrl}">Manage Billing for ${safeAgentName}</a></p>`
		})
		notifyChange({ agentId: agent.id })
		return { ok: true, type, agentId: agent.id, status: 'past_due' }
	}
	if (type === 'customer.subscription.deleted') {
		const agent = resolveAgentFromStripeObject(obj)
		if (!agent) {
			console.warn('[Stripe Webhook] customer.subscription.deleted: could not resolve agent from subscription', obj.id)
			return { ok: true, ignored: true, reason: 'agent_not_found' }
		}
		await cancelAgentPhone(agent.id)
		notifyChange({ agentId: agent.id })
		return { ok: true, type, agentId: agent.id, status: 'canceled' }
	}
	if (type === 'customer.subscription.updated') {
		const agent = resolveAgentFromStripeObject(obj)
		if (!agent) {
			return { ok: true, ignored: true, reason: 'agent_not_found' }
		}
		const plan = await resolvePlanFromItems(obj.items?.data || [], obj.metadata?.plan || agent.plan)
		const { periodStart, periodEnd } = extractPeriodBounds(obj)
		let nextStatus = agent.status
		if (obj.status === 'active' || obj.status === 'trialing') nextStatus = 'active'
		else if (obj.status === 'past_due' || obj.status === 'unpaid') nextStatus = 'past_due'
		else if (obj.status === 'canceled') nextStatus = 'canceled'
		db.prepare(`
			UPDATE agents
			SET status = ?,
				plan = COALESCE(?, plan),
				period_start = COALESCE(?, period_start),
				period_end = COALESCE(?, period_end),
				updated_at = datetime('now')
			WHERE id = ?
		`).run(nextStatus, plan, periodStart, periodEnd, agent.id)
		notifyChange({ agentId: agent.id })
		return { ok: true, type, agentId: agent.id, status: nextStatus, plan }
	}
	return { ok: true, ignored: true, type }
}
