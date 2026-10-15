#!/usr/bin/env node

import 'dotenv/config'
import { stripeRequest, METER_EVENT_NAME, DEFAULT_PLANS, clearCatalogCache } from '../api/stripe.js'
import { getAppName } from '../util.js'

if (!process.env.STRIPE_SECRET_KEY) {
	console.error('Error: STRIPE_SECRET_KEY is required in .env')
	process.exit(1)
}

const isLive = process.env.STRIPE_SECRET_KEY.startsWith('sk_live_')
const modeLabel = isLive ? 'LIVE' : 'TEST (Sandbox)'
const appName = getAppName()
const webhookArgIdx = process.argv.indexOf('--webhook-url')
const explicitWebhookUrl = webhookArgIdx !== -1 ? process.argv[webhookArgIdx + 1] : null
const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
const targetWebhookUrl = explicitWebhookUrl || (appUrl && !appUrl.includes('localhost') && !appUrl.includes('127.0.0.1') ? `${appUrl}/webhook/stripe` : null)

console.log(`Configuring Stripe billing resources in ${modeLabel} mode...\n`)

// 1. Ensure Billing Meter exists
console.log(`1. Checking Billing Meter (${METER_EVENT_NAME})...`)
const metersRes = await stripeRequest('/billing/meters', { params: { status: 'active' } })
let meter = (metersRes.data || []).find(m => m.event_name === METER_EVENT_NAME)
if (meter) {
	console.log(`   Found existing Billing Meter: ${meter.id} (${meter.display_name})`)
} else {
	meter = await stripeRequest('/billing/meters', {
		method: 'POST',
		params: {
			display_name: `${appName} Billable Interactions`,
			event_name: METER_EVENT_NAME,
			default_aggregation: {
				formula: 'sum'
			},
			customer_mapping: {
				event_payload_key: 'stripe_customer_id',
				type: 'by_id'
			},
			value_settings: {
				event_payload_key: 'value'
			}
		}
	})
	console.log(`   Created Billing Meter: ${meter.id} (${meter.display_name})`)
}

// 2. Fetch existing Products and Prices
console.log('\n2. Synchronizing Products and Prices...')
const existingProductsRes = await stripeRequest('/products', { params: { active: true, limit: 100 } })
const existingProducts = existingProductsRes.data || []
const existingPricesRes = await stripeRequest('/prices', { params: { active: true, limit: 100 } })
const existingPrices = existingPricesRes.data || []

for (const plan of DEFAULT_PLANS) {
	const productName = `${appName} ${plan.name}`
	let product = existingProducts.find(p => p.metadata?.plan === plan.id || p.name === productName)
	const productParams = {
		name: productName,
		description: `${plan.description} (${plan.included_interactions} interactions/mo included)`,
		metadata: {
			plan: plan.id,
			included_interactions: String(plan.included_interactions),
			sort_order: String(plan.sort_order)
		}
	}
	if (product) {
		product = await stripeRequest(`/products/${product.id}`, {
			method: 'POST',
			params: productParams
		})
		console.log(`   Updated Product [${plan.id}]: ${product.id} (${product.name})`)
	} else {
		product = await stripeRequest('/products', {
			method: 'POST',
			params: productParams
		})
		console.log(`   Created Product [${plan.id}]: ${product.id} (${product.name})`)
	}
	let basePrice = existingPrices.find(pr => pr.lookup_key === plan.base_lookup_key && pr.unit_amount === plan.monthly_price_cents && pr.product === product.id)
	if (basePrice) {
		console.log(`   Found Base Price [${plan.base_lookup_key}]: ${basePrice.id} ($${plan.monthly_price_dollars}/mo)`)
	} else {
		basePrice = await stripeRequest('/prices', {
			method: 'POST',
			params: {
				product: product.id,
				currency: 'usd',
				unit_amount: plan.monthly_price_cents,
				nickname: `${plan.name} Monthly Base`,
				lookup_key: plan.base_lookup_key,
				transfer_lookup_key: true,
				recurring: {
					interval: 'month',
					usage_type: 'licensed'
				},
				metadata: {
					plan: plan.id,
					type: 'base',
					included_interactions: String(plan.included_interactions)
				}
			}
		})
		console.log(`   Created Base Price [${plan.base_lookup_key}]: ${basePrice.id} ($${plan.monthly_price_dollars}/mo)`)
	}
	let overagePrice = existingPrices.find(pr => pr.lookup_key === plan.overage_lookup_key && pr.unit_amount === plan.overage_price_cents && pr.product === product.id && pr.recurring?.meter === meter.id)
	if (overagePrice) {
		console.log(`   Found Overage Price [${plan.overage_lookup_key}]: ${overagePrice.id} ($${plan.overage_price_dollars}/interaction)`)
	} else {
		overagePrice = await stripeRequest('/prices', {
			method: 'POST',
			params: {
				product: product.id,
				currency: 'usd',
				unit_amount: plan.overage_price_cents,
				nickname: `${plan.name} Interaction Overage`,
				lookup_key: plan.overage_lookup_key,
				transfer_lookup_key: true,
				billing_scheme: 'per_unit',
				recurring: {
					interval: 'month',
					usage_type: 'metered',
					meter: meter.id
				},
				metadata: {
					plan: plan.id,
					type: 'overage'
				}
			}
		})
		console.log(`   Created Overage Price [${plan.overage_lookup_key}]: ${overagePrice.id} ($${plan.overage_price_dollars}/interaction)`)
	}
}

// 3. Ensure Customer Portal configuration exists
console.log('\n3. Checking Customer Portal Configuration...')
try {
	const portalConfigs = await stripeRequest('/billing_portal/configurations', { params: { limit: 10 } })
	const activePortal = (portalConfigs.data || []).find(c => c.is_default || c.active)
	if (activePortal) {
		console.log(`   Found Customer Portal configuration: ${activePortal.id}`)
	} else {
		const createdPortal = await stripeRequest('/billing_portal/configurations', {
			method: 'POST',
			params: {
				business_profile: {
					headline: `${appName} Billing & Subscription Management`
				},
				features: {
					customer_update: {
						enabled: true,
						allowed_updates: ['email', 'name', 'address', 'phone']
					},
					invoice_history: { enabled: true },
					payment_method_update: { enabled: true },
					subscription_cancel: {
						enabled: true,
						mode: 'immediately'
					}
				}
			}
		})
		console.log(`   Created Customer Portal configuration: ${createdPortal.id}`)
	}
} catch (err) {
	console.warn(`   Warning: Could not configure Customer Portal: ${err.message}`)
}

// 4. Ensure Webhook Endpoint is registered if targetWebhookUrl is available
if (targetWebhookUrl) {
	console.log(`\n4. Checking Webhook Endpoint (${targetWebhookUrl})...`)
	const enabledEvents = [
		'checkout.session.completed',
		'invoice.paid',
		'invoice.payment_failed',
		'customer.subscription.deleted',
		'customer.subscription.updated'
	]
	const hooksRes = await stripeRequest('/webhook_endpoints', { params: { limit: 100 } })
	const existingHook = (hooksRes.data || []).find(h => h.url === targetWebhookUrl)
	if (existingHook) {
		await stripeRequest(`/webhook_endpoints/${existingHook.id}`, {
			method: 'POST',
			params: {
				enabled_events: enabledEvents,
				disabled: false
			}
		})
		console.log(`   Updated existing Webhook Endpoint: ${existingHook.id}`)
		if (!process.env.STRIPE_WEBHOOK_SECRET) {
			console.log(`   Note: Webhook signing secret was only shown at creation. Pass --reset-webhook to recreate if needed.`)
		}
		if (process.argv.includes('--reset-webhook')) {
			await stripeRequest(`/webhook_endpoints/${existingHook.id}`, { method: 'DELETE' })
			const newHook = await stripeRequest('/webhook_endpoints', {
				method: 'POST',
				params: {
					url: targetWebhookUrl,
					enabled_events: enabledEvents,
					description: `${appName} Billing Webhook`
				}
			})
			console.log(`   Recreated Webhook Endpoint: ${newHook.id}`)
			console.log(`\nAdd this to your .env file:\nSTRIPE_WEBHOOK_SECRET=${newHook.secret}\n`)
		}
	} else {
		const newHook = await stripeRequest('/webhook_endpoints', {
			method: 'POST',
			params: {
				url: targetWebhookUrl,
				enabled_events: enabledEvents,
				description: `${appName} Billing Webhook`
			}
		})
		console.log(`   Created Webhook Endpoint: ${newHook.id}`)
		console.log(`\nAdd this to your .env file:\nSTRIPE_WEBHOOK_SECRET=${newHook.secret}\n`)
	}
}

clearCatalogCache()
console.log('\n✅ Stripe configuration complete!')
