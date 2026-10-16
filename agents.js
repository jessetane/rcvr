import crypto from 'crypto'
import db from './db.js'
import {
	normalizePhone,
	isTestPhone,
	provisionPhoneNumber,
	getPhoneNumberSid,
	getPhoneNumberDetails,
	assignEmergencyAddress,
	assignNumberToTrunk,
	configurePhoneNumberSms,
	configurePhoneNumberVoice,
	assignNumberToMessagingService,
	releasePhoneNumber,
	listMessagingServicePhoneNumbers
} from './phone.js'
import { fetchMcpTools, callMcpTool, formatMcpContent, formatMcpError } from './mcp.js'
import { getAppName, parseDate, escapeHtml } from './util.js'
import { notifyChange } from './events.js'
import { setupOrMigrateAgent, getProvider } from './api/voice.js'
import { getPlanConfig, notifyAgentAdmins, cancelSubscription, reportMeterEvent } from './api/stripe.js'
import * as interactions from './api/interactions.js'
import * as sms from './api/sms.js'

export {
	buildSipConfig,
	enrichAgentTeam,
	formatAgentTeamPrompt,
	getEscalationTarget,
	getAgent,
	listAgents,
	provisionAgentPhone,
	releaseAgentPhone,
	activateAgent,
	cancelAgentPhone,
	reconcileExpiredPhones,
	syncVoiceTools,
	syncInfrastructure,
	getUsage,
	checkUsageAlerts,
	recordBillableUsage,
	listMcpServers,
	addMcpServer,
	removeMcpServer,
	getAgentMcpToken,
	getMcpServers,
	inCallTools,
	executeInCallTool,
	getTools,
	executeTool
}

function buildSipConfig (providerName) {
	const envPrefix = (providerName || 'retell').toUpperCase()
	return {
		termination_uri: process.env[`${envPrefix}_SIP_TERMINATION_URI`] || 'dummy.sip.twilio.com',
		username: process.env[`${envPrefix}_SIP_USERNAME`] || 'dummy',
		password: process.env[`${envPrefix}_SIP_PASSWORD`] || 'dummy',
		trunkSid: process.env[`TWILIO_${envPrefix}_TRUNK_SID`]
	}
}

function enrichAgentTeam (agent) {
	const allMembers = db.prepare(`
		SELECT at.display_name as name, COALESCE(at.phone, '') as phone, at.email, at.description, at.on_call
		FROM agent_team at
		WHERE at.agent_id = ?
	`).all(agent.id)
	agent.all_members = allMembers
	agent.on_call_members = allMembers.filter(m => m.on_call === 1)
	return agent
}

function formatAgentTeamPrompt (members = []) {
	if (!members || members.length === 0) return ''
	const staffList = members.map(m => {
		const name = m.name || m.display_name || m.phone || 'Unnamed Staff'
		const status = m.on_call ? '[ON-CALL]' : '[OFF-DUTY]'
		let line = `- ${name} (${m.phone}) ${status}`
		if (m.email) line += ` - Email: ${m.email}`
		if (m.description) line += ` - Specialties: ${m.description}`
		return line
	}).join('\n')
	return `## Agent Team\n${staffList}`
}

function getEscalationTarget (agentId, emergencyPhone = null) {
	const onCallMember = db.prepare(`
		SELECT COALESCE(at.phone, '') as phone, COALESCE(NULLIF(at.display_name, ''), at.phone) as display_name
		FROM agent_team at
		WHERE at.agent_id = ? AND at.on_call = 1 AND at.phone IS NOT NULL AND at.phone != ''
		LIMIT 1
	`).get(agentId)
	if (onCallMember?.phone) {
		try {
			return { phone: normalizePhone(onCallMember.phone), name: onCallMember.display_name || onCallMember.phone }
		} catch (e) {}
	}
	if (emergencyPhone) {
		try {
			return { phone: normalizePhone(emergencyPhone), name: 'Emergency Line' }
		} catch (e) {}
	}
	return null
}

function getAgent (agentId) {
	return db.prepare(`SELECT * FROM agents WHERE id = ?`).get(agentId)
}

function listAgents (userId) {
	return db.prepare(`
		SELECT a.*
		FROM agents a
		JOIN agent_team at ON a.id = at.agent_id
		WHERE at.user_id = ?
	`).all(userId)
}

async function provisionAgentPhone (agentId, phoneOrAreaCode, options = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) throw new Error(`Agent ${agentId} not found`)
	const val = String(phoneOrAreaCode || '').trim()
	if (!val) throw new Error('phoneOrAreaCode is required')
	const isAreaCode = /^\d{3}$/.test(val)
	let phone = null
	let phoneSid = agent.twilio_phone_sid || null
	const hasTwilioAuth = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN)
	if (!isAreaCode && agent.phone === normalizePhone(val) && phoneSid) {
		phone = agent.phone
	} else {
		if (!isAreaCode) {
			const norm = normalizePhone(val)
			if (hasTwilioAuth && !isTestPhone(norm)) {
				try {
					phoneSid = await getPhoneNumberSid(norm)
					phone = norm
				} catch (e) {}
			}
		}
		if (!phone) {
			const purchased = await provisionPhoneNumber(val)
			phone = purchased.phone_number
			phoneSid = purchased.sid
		}
	}
	if (hasTwilioAuth && phoneSid && !isTestPhone(phone)) {
		try {
			await assignEmergencyAddress(phoneSid)
		} catch (err) {
			console.warn(`[Phone] Warning: Could not assign emergency address to ${phone}:`, err.message)
		}
		if (options.trunkSid) {
			try {
				await assignNumberToTrunk(options.trunkSid, phoneSid)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not assign ${phone} to trunk ${options.trunkSid}:`, err.message)
			}
		}
		const appUrl = (options.appUrl || process.env.APP_URL || '').replace(/\/+$/, '')
		if (appUrl) {
			const smsUrl = options.smsUrl || `${appUrl}/webhook/sms`
			const voiceUrl = options.voiceUrl || `${appUrl}/webhook/voice/incoming`
			try {
				await configurePhoneNumberSms(phoneSid, smsUrl)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not configure SMS webhook for ${phone}:`, err.message)
			}
			try {
				await configurePhoneNumberVoice(phoneSid, voiceUrl)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not configure Voice webhook for ${phone}:`, err.message)
			}
		}
		if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
			try {
				await assignNumberToMessagingService(phoneSid)
			} catch (err) {}
		}
	}
	db.prepare(`
		UPDATE agents
		SET phone = ?, twilio_phone_sid = ?, updated_at = datetime('now')
		WHERE id = ?
	`).run(phone, phoneSid, agentId)
	return { phone, twilio_phone_sid: phoneSid }
}

async function releaseAgentPhone (agentId) {
	const agent = db.prepare('SELECT id, phone, twilio_phone_sid FROM agents WHERE id = ?').get(agentId)
	if (!agent) return false
	let sid = agent.twilio_phone_sid
	const hasTwilioAuth = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN)
	if (!sid && agent.phone && hasTwilioAuth && !isTestPhone(agent.phone)) {
		try {
			sid = await getPhoneNumberSid(agent.phone)
		} catch (e) {}
	}
	if (sid && hasTwilioAuth && !sid.startsWith('PN_mock_') && !isTestPhone(agent.phone)) {
		const otherAgentsUsingPhone = db.prepare('SELECT COUNT(*) as count FROM agents WHERE phone = ? AND id != ?').get(agent.phone, agentId)
		if (!otherAgentsUsingPhone || otherAgentsUsingPhone.count === 0) {
			await releasePhoneNumber(sid)
		}
	}
	db.prepare(`
		UPDATE agents
		SET phone = NULL, twilio_phone_sid = NULL, updated_at = datetime('now')
		WHERE id = ?
	`).run(agentId)
	return true
}

async function syncVoiceTools (agentId) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent || !agent.voice_agent_id) return
	enrichAgentTeam(agent)
	try {
		await setupOrMigrateAgent(agent, agent.voice_provider)
	} catch (err) {
		console.error('[MCP Sync] Failed to sync agent voice tools:', err)
	}
}

async function syncInfrastructure () {
	const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
	if (!appUrl) {
		console.log('[Infra Sync] APP_URL is not set, skipping infrastructure sync.')
		return
	}
	console.log(`[Infra Sync] Starting infrastructure sync against host: ${appUrl}`)
	if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
		const distinctRows = db.prepare(`
			SELECT DISTINCT phone
			FROM agents
			WHERE phone IS NOT NULL AND trim(phone) != ''
		`).all()
		const expectedSmsUrl = `${appUrl}/webhook/sms`
		let messagingServiceSids = []
		if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
			try {
				messagingServiceSids = await listMessagingServicePhoneNumbers(process.env.TWILIO_MESSAGING_SERVICE_SID)
			} catch (err) {
				console.warn('[Infra Sync] Could not list messaging service numbers:', err.message)
			}
		}
		for (const row of distinctRows) {
			const phone = row.phone
			try {
				const details = await getPhoneNumberDetails(phone)
				if (details.sms_url !== expectedSmsUrl) {
					console.log(`[Infra Sync] Updating Twilio SMS webhook for ${phone} (${details.sid}) -> ${expectedSmsUrl}...`)
					await configurePhoneNumberSms(details.sid, expectedSmsUrl)
					console.log(`[Infra Sync] Updated SMS webhook for ${phone}`)
				} else {
					console.log(`[Infra Sync] Twilio SMS webhook for ${phone} is up to date`)
				}
				db.prepare(`UPDATE agents SET twilio_phone_sid = ? WHERE phone = ? AND (twilio_phone_sid IS NULL OR trim(twilio_phone_sid) = '')`).run(details.sid, phone)
				if (process.env.TWILIO_MESSAGING_SERVICE_SID && !messagingServiceSids.includes(details.sid)) {
					console.log(`[Infra Sync] Adding ${phone} (${details.sid}) to Twilio Messaging Service...`)
					await assignNumberToMessagingService(details.sid)
					messagingServiceSids.push(details.sid)
					console.log(`[Infra Sync] Added ${phone} to Messaging Service`)
				}
			} catch (err) {
				console.error(`[Infra Sync] Error checking/updating phone ${phone}:`, err.message)
			}
		}
	} else {
		console.log('[Infra Sync] Twilio credentials not configured, skipping Twilio phone sync.')
	}
	const agentRows = db.prepare(`
		SELECT *
		FROM agents
		WHERE voice_agent_id IS NOT NULL AND voice_provider IS NOT NULL
	`).all()
	for (const agent of agentRows) {
		try {
			const allMembers = db.prepare(`
				SELECT at.display_name as name, COALESCE(ui.identifier, '') as phone, at.email, at.description, at.on_call
				FROM agent_team at
				JOIN users u ON at.user_id = u.id
				LEFT JOIN user_identities ui ON ui.user_id = u.id AND ui.provider = 'phone' AND ui.is_contact = 1
				WHERE at.agent_id = ?
			`).all(agent.id)
			agent.all_members = allMembers
			agent.on_call_members = allMembers.filter(m => m.on_call === 1)
			const providerName = agent.voice_provider || 'elevenlabs'
			const sipConfig = buildSipConfig(providerName)
			await setupOrMigrateAgent(agent, providerName, sipConfig)
			console.log(`[Infra Sync] Synced voice agent "${agent.name}" (${providerName})`)
		} catch (err) {
			console.warn(`[Infra Sync] Could not sync voice agent "${agent.name}":`, err.message)
		}
	}
	console.log('[Infra Sync] Infrastructure sync complete.')
}

async function activateAgent (agentId, { phone = null, plan = null, allowOverages = undefined, stripeCustomerId = null, stripeSubscriptionId = null, periodStart = null, periodEnd = null } = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	const providerName = agent.voice_provider || 'retell'
	const sipConfig = buildSipConfig(providerName)
	const targetPhone = phone || agent.phone
	let provisionedPhone = agent.phone
	let twilioPhoneSid = agent.twilio_phone_sid
	if (targetPhone) {
		const prov = await provisionAgentPhone(agent.id, targetPhone, { trunkSid: sipConfig.trunkSid })
		provisionedPhone = prov.phone
		twilioPhoneSid = prov.twilio_phone_sid
	}
	let parsedVoiceSettings = {}
	try {
		parsedVoiceSettings = typeof agent.voice_settings === 'string' ? JSON.parse(agent.voice_settings) : (agent.voice_settings || {})
	} catch (e) {}
	const updatedAgent = enrichAgentTeam({
		...agent,
		phone: provisionedPhone,
		twilio_phone_sid: twilioPhoneSid,
		voice_settings: parsedVoiceSettings
	})
	let voiceAgentId = agent.voice_agent_id
	const provider = getProvider(providerName)
	if (process.env[provider.apiKeyEnvName]) {
		const setupRes = await setupOrMigrateAgent(updatedAgent, providerName, sipConfig)
		if (setupRes?.agentId) {
			voiceAgentId = setupRes.agentId
		}
	}
	const effectiveStart = periodStart || db.prepare(`SELECT datetime('now') as now`).get().now
	const effectiveEnd = periodEnd || db.prepare(`SELECT datetime(?, '+30 days') as end`).get(effectiveStart).end
	const nextPlan = plan || agent.plan || 'starter'
	const nextAllowOverages = allowOverages !== undefined ? (allowOverages ? 1 : 0) : (agent.allow_overages ?? 0)
	const row = db.prepare(`
		UPDATE agents
		SET status = 'active',
			plan = ?,
			allow_overages = ?,
			phone = COALESCE(?, phone),
			twilio_phone_sid = COALESCE(?, twilio_phone_sid),
			voice_agent_id = COALESCE(?, voice_agent_id),
			stripe_customer_id = COALESCE(?, stripe_customer_id),
			stripe_subscription_id = COALESCE(?, stripe_subscription_id),
			period_start = ?,
			period_end = ?,
			last_alert = NULL,
			updated_at = datetime('now')
		WHERE id = ?
		RETURNING *
	`).get(
		nextPlan,
		nextAllowOverages,
		provisionedPhone,
		twilioPhoneSid,
		voiceAgentId,
		stripeCustomerId,
		stripeSubscriptionId,
		effectiveStart,
		effectiveEnd,
		agent.id
	)
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Activate] Activated agent ${row.id} (${row.name}) on plan=${row.plan} with phone=${row.phone || '(none)'}`)
	}
	return row
}

async function cancelAgentPhone (agentId) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	if (agent.voice_provider && agent.phone) {
		try {
			const provider = getProvider(agent.voice_provider)
			if (process.env[provider.apiKeyEnvName]) {
				await provider.deletePhoneNumber(agent.phone)
				if (!process.env.NODE_TEST_CONTEXT) {
					console.log(`[Cancel] Unlinked phone ${agent.phone} from voice provider ${agent.voice_provider}`)
				}
			}
		} catch (err) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.warn(`[Cancel] Warning: Failed to unlink phone from voice provider: ${err.message}`)
			}
		}
	}
	db.prepare(`
		UPDATE agents
		SET status = 'canceled',
			period_end = datetime('now', '+3 days'),
			updated_at = datetime('now')
		WHERE id = ?
	`).run(agentId)
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Cancel] Agent ${agentId} canceled. 3-day grace period started for phone ${agent.phone || '(none)'}`)
	}
	return true
}

async function reconcileExpiredPhones () {
	const expiredAgents = db.prepare(`
		SELECT id, name, phone, twilio_phone_sid, voice_provider
		FROM agents
		WHERE status = 'canceled'
			AND phone IS NOT NULL
			AND period_end IS NOT NULL
			AND period_end <= datetime('now')
	`).all()
	for (const agent of expiredAgents) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[Teardown] Grace period expired for agent ${agent.name} (${agent.id}), releasing phone ${agent.phone}...`)
		}
		if (agent.voice_provider && agent.phone) {
			try {
				const provider = getProvider(agent.voice_provider)
				if (process.env[provider.apiKeyEnvName]) {
					await provider.deletePhoneNumber(agent.phone)
				}
			} catch (err) {}
		}
		try {
			await releaseAgentPhone(agent.id)
			db.prepare(`UPDATE agents SET status = 'sandbox', updated_at = datetime('now') WHERE id = ?`).run(agent.id)
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[Teardown] Successfully released phone for agent ${agent.id} and transitioned to sandbox`)
			}
		} catch (err) {
			console.error(`[Teardown] Failed to release phone for agent ${agent.id}:`, err.message)
		}
	}
}

async function getUsage (agentIdOrAgent) {
	const agent = typeof agentIdOrAgent === 'object' && agentIdOrAgent !== null
		? agentIdOrAgent
		: db.prepare('SELECT * FROM agents WHERE id = ?').get(agentIdOrAgent)
	if (!agent) return null
	const planConfig = await getPlanConfig(agent.plan || 'starter')
	const included = planConfig?.included_interactions || 15
	const periodStart = agent.period_start || null
	let count = 0
	if (periodStart) {
		const row = db.prepare(`
			SELECT COUNT(*) as count
			FROM interactions
			WHERE agent_id = ? AND billable = 1 AND created_at >= ?
		`).get(agent.id, periodStart)
		count = row?.count || 0
	} else {
		const row = db.prepare(`
			SELECT COUNT(*) as count
			FROM interactions
			WHERE agent_id = ? AND billable = 1 AND created_at >= datetime('now', '-30 days')
		`).get(agent.id)
		count = row?.count || 0
	}
	const percent = included > 0 ? (count / included) : 1
	const isCapped = count >= included && Number(agent.allow_overages) === 0
	return {
		agent_id: agent.id,
		plan: agent.plan || 'starter',
		status: agent.status || 'sandbox',
		allow_overages: Number(agent.allow_overages) === 1,
		included_interactions: included,
		billable_interactions: count,
		percent,
		is_capped: isCapped,
		period_start: periodStart,
		period_end: agent.period_end || null,
		last_alert: agent.last_alert !== null && agent.last_alert !== undefined ? Number(agent.last_alert) : null
	}
}

async function checkUsageAlerts (agentId) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent || agent.status !== 'active') return null
	const usage = await getUsage(agent)
	if (!usage) return null
	const appName = getAppName()
	const appUrl = (process.env.APP_URL || 'http://localhost:8080').replace(/\/+$/, '')
	const settingsUrl = `${appUrl}/agents/${agent.id}/settings`
	if (usage.billable_interactions >= usage.included_interactions) {
		const currentAlert = agent.last_alert !== null && agent.last_alert !== undefined ? Number(agent.last_alert) : 0
		if (currentAlert < 1.0) {
			db.prepare(`UPDATE agents SET last_alert = 1.0, updated_at = datetime('now') WHERE id = ?`).run(agent.id)
			const subject = `[Action Required] ${agent.name} reached 100% of plan allowance on ${appName}`
			const text = `Your agent "${agent.name}" has reached 100% of its monthly interaction limit (${usage.billable_interactions} / ${usage.included_interactions} interactions).\n\n` +
				(agent.allow_overages
					? `Overages are enabled, so additional interactions will be billed at the standard metered rate for your plan.`
					: `Operations have been capped to prevent unexpected charges. Incoming calls and messages will receive graceful fallback notices until your next billing period starts or overages are enabled in settings.`) +
				`\n\nManage settings and overage permissions:\n${settingsUrl}\n`
			const html = `<div style="font-family: sans-serif; line-height: 1.5; color: #111;">\n<h2>${escapeHtml(agent.name)} reached 100% plan allowance</h2>\n<p>Your agent <strong>${escapeHtml(agent.name)}</strong> has reached 100% of its monthly interaction limit (<strong>${usage.billable_interactions} / ${usage.included_interactions}</strong> interactions).</p>\n<p>${agent.allow_overages ? 'Overages are enabled, so additional interactions will be billed at the standard metered rate for your plan.' : 'Operations have been capped to prevent unexpected charges. Incoming calls and messages will receive graceful fallback notices until your next billing period starts or overages are enabled in settings.'}</p>\n<p><a href="${escapeHtml(settingsUrl)}" style="display: inline-block; padding: 10px 18px; background: #000; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Manage Agent Settings</a></p>\n</div>`
			await notifyAgentAdmins(agent.id, { subject, text, html })
			return { alerted: 1.0, count: usage.billable_interactions, limit: usage.included_interactions }
		}
	} else if (usage.percent >= 0.8) {
		const currentAlert = agent.last_alert !== null && agent.last_alert !== undefined ? Number(agent.last_alert) : 0
		if (currentAlert < 0.8) {
			db.prepare(`UPDATE agents SET last_alert = 0.8, updated_at = datetime('now') WHERE id = ?`).run(agent.id)
			const subject = `[Notice] ${agent.name} reached 80% of plan allowance on ${appName}`
			const text = `Your agent "${agent.name}" has used 80% of its monthly interaction limit (${usage.billable_interactions} / ${usage.included_interactions} interactions).\n\n` +
				(agent.allow_overages
					? `Overages are enabled, so service will continue uninterrupted if you exceed your allowance.`
					: `To ensure uninterrupted service once you reach 100%, consider upgrading your plan or enabling overages in your agent settings.`) +
				`\n\nReview agent usage:\n${settingsUrl}\n`
			const html = `<div style="font-family: sans-serif; line-height: 1.5; color: #111;">\n<h2>${escapeHtml(agent.name)} reached 80% plan allowance</h2>\n<p>Your agent <strong>${escapeHtml(agent.name)}</strong> has used 80% of its monthly interaction limit (<strong>${usage.billable_interactions} / ${usage.included_interactions}</strong> interactions).</p>\n<p>${agent.allow_overages ? 'Overages are enabled, so service will continue uninterrupted if you exceed your allowance.' : 'To ensure uninterrupted service once you reach 100%, consider upgrading your plan or enabling overages in your agent settings.'}</p>\n<p><a href="${escapeHtml(settingsUrl)}" style="display: inline-block; padding: 10px 18px; background: #000; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Review Agent Settings</a></p>\n</div>`
			await notifyAgentAdmins(agent.id, { subject, text, html })
			return { alerted: 0.8, count: usage.billable_interactions, limit: usage.included_interactions }
		}
	}
	return null
}

async function recordBillableUsage (agentId, interactionId) {
	if (!agentId) return
	try {
		await checkUsageAlerts(agentId)
		const agentRow = db.prepare('SELECT id, allow_overages, stripe_customer_id FROM agents WHERE id = ?').get(agentId)
		if (agentRow && agentRow.allow_overages && agentRow.stripe_customer_id) {
			const usage = await getUsage(agentId)
			if (usage && usage.billable_interactions > usage.included_interactions) {
				await reportMeterEvent(agentId, { interactionId })
			}
		}
	} catch (err) {
		console.error('[Usage] Usage alert/metering error:', err)
	}
}

function listMcpServers (agentId) {
	return db.prepare(`
		SELECT id, agent_id, name, url, token, created_at
		FROM agent_mcp_servers
		WHERE agent_id = ?
		ORDER BY created_at ASC
	`).all(agentId)
}

function addMcpServer (agentId, { url, token = '', name = null }) {
	let serverName = name
	if (!serverName) {
		try {
			serverName = new URL(url).hostname
		} catch (err) {
			serverName = 'mcp-server'
		}
	}
	const existing = db.prepare(`SELECT id FROM agent_mcp_servers WHERE agent_id = ? AND url = ?`).get(agentId, url)
	if (existing) {
		db.prepare(`UPDATE agent_mcp_servers SET name = ?, token = ? WHERE id = ?`).run(serverName, token, existing.id)
		return { id: existing.id, name: serverName, url }
	}
	const result = db.prepare(`
		INSERT INTO agent_mcp_servers (agent_id, name, url, token)
		VALUES (?, ?, ?, ?)
		RETURNING id
	`).get(agentId, serverName, url, token)
	return { id: result.id, name: serverName, url }
}

function removeMcpServer (agentId, serverId) {
	db.prepare(`DELETE FROM agent_mcp_servers WHERE id = ? AND agent_id = ?`).run(serverId, agentId)
	return true
}

function getAgentMcpToken (agentId) {
	const secret = process.env.APP_SECRET || process.env.TWILIO_AUTH_TOKEN || 'mcp-secret'
	return crypto.createHmac('sha256', secret).update(String(agentId)).digest('hex')
}

function getMcpServers (agentId) {
	const servers = listMcpServers(agentId)
	const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
	if (appUrl) {
		servers.unshift({
			id: 'builtin',
			agent_id: agentId,
			name: 'builtin',
			url: `${appUrl}/api/agents/${agentId}/mcp?caller_phone={{system__caller_id}}`,
			token: getAgentMcpToken(agentId),
			created_at: new Date().toISOString()
		})
	}
	return servers
}

const inCallTools = [
	{
		name: 'send_sms',
		description: 'Sends an SMS text message directly to the caller on the line (e.g. sending a portal link, intake form, address, or confirmation).',
		inputSchema: {
			type: 'object',
			properties: {
				message: {
					type: 'string',
					description: 'The text message body to send to the caller.'
				}
			},
			required: ['message']
		}
	},
	{
		name: 'list_sms',
		description: 'Retrieves all SMS/MMS messages (texts and photo descriptions) sent by the caller during the active call.',
		inputSchema: {
			type: 'object',
			properties: {}
		}
	},
	{
		name: 'search_interactions',
		description: 'Searches previous interaction history and extracted records for this caller by keyword or topic.',
		inputSchema: {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					description: 'Search terms or topic to find in previous interactions (e.g. "appointment", "medication refill", "insurance").'
				},
				limit: {
					type: 'integer',
					description: 'Maximum number of past interactions to return (default: 4, max: 10).'
				}
			}
		}
	},
	{
		name: 'get_interaction',
		description: 'Retrieves the full detail of one previous interaction for this caller (all messages, images as descriptions, and tool calls). Use an id returned by search_interactions.',
		inputSchema: {
			type: 'object',
			properties: {
				id: {
					type: 'string',
					description: 'The interaction id string from a search_interactions result.'
				}
			},
			required: ['id']
		}
	}
]

function resolveCallerPhone (contextPhone) {
	if (!contextPhone || typeof contextPhone !== 'string' || contextPhone.includes('{{')) return null
	try {
		return normalizePhone(contextPhone.trim())
	} catch (e) {
		return null
	}
}

const noCallerError = { error: 'Caller phone number is unavailable (blocked or unknown caller ID), so this tool cannot be used on this call.' }

const inCallToolHandlers = {
	async send_sms (args = {}, { agentId, callerPhone }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		const result = await sms.sendSms(agentId, phone, args.message)
		if (!result.error) {
			const activeVoice = await interactions.getActiveVoiceInteraction(agentId, phone)
			if (activeVoice) {
				const parsed = parseDate(activeVoice.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				const timeOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
				interactions.insertMessage({
					interaction_id: activeVoice.id,
					channel: 'sms',
					role: 'agent',
					type: 'text',
					content: result.message || args.message,
					time_offset_seconds: timeOffset
				})
				db.prepare(`UPDATE interactions SET updated_at = datetime('now') WHERE id = ?`).run(activeVoice.id)
				notifyChange({ agentId, interactionId: activeVoice.id })
			}
		}
		return result
	},
	async list_sms (args = {}, { agentId, callerPhone }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		return await interactions.listActiveSms(agentId, phone)
	},
	async search_interactions (args = {}, { agentId, callerPhone, interactionId }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		return interactions.searchInteractions(agentId, phone, {
			query: args.query,
			limit: args.limit,
			...(interactionId ? { excludeId: interactionId } : {})
		})
	},
	async get_interaction (args = {}, { agentId, callerPhone }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		return interactions.getInteractionForCaller(agentId, phone, args.id)
	}
}

async function executeInCallTool (name, args = {}, context = {}) {
	if (!name || typeof name !== 'string') {
		return { isError: true, content: [{ type: 'text', text: 'Tool name is required' }] }
	}
	const handler = inCallToolHandlers[name]
	if (!handler) {
		return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] }
	}
	try {
		const result = await handler(args, context)
		return { content: formatMcpContent(result) }
	} catch (err) {
		return formatMcpError(err)
	}
}

async function getTools (agentId) {
	const servers = getMcpServers(agentId)
	const toolMap = {}
	for (const tool of inCallTools) {
		toolMap[tool.name] = {
			name: tool.name,
			description: tool.description || '',
			parameters: tool.inputSchema || { type: 'object', properties: {} },
			serverId: 'builtin',
			isBuiltIn: true
		}
	}
	for (const server of servers) {
		if (server.id === 'builtin') continue
		let remoteTools = []
		try {
			remoteTools = await fetchMcpTools(server.url, server.token)
		} catch (err) {
			console.warn(`[MCP] Failed to fetch live tools from ${server.url}:`, err.message)
		}
		for (const tool of remoteTools) {
			if (!tool.name) continue
			if (toolMap[tool.name]) {
				console.warn(`[MCP] Tool collision on agent ${agentId}: "${tool.name}" from server "${server.name || server.url}" overwrites existing tool`)
			}
			toolMap[tool.name] = {
				name: tool.name,
				description: tool.description || '',
				parameters: tool.inputSchema || tool.parameters || { type: 'object', properties: {} },
				serverId: server.id,
				serverUrl: server.url,
				token: server.token
			}
		}
	}
	return toolMap
}

async function executeTool (agentId, toolName, args = {}, callerPhone = null, extraContext = {}) {
	const isBuiltIn = inCallTools.some(t => t.name === toolName)
	if (isBuiltIn) {
		const result = await executeInCallTool(toolName, args, { ...extraContext, agentId, callerPhone })
		if (result?.isError) {
			const errMsg = result.content?.[0]?.text || 'Tool execution failed'
			throw new Error(errMsg)
		}
		const text = result.content?.[0]?.text
		if (text) {
			try {
				return JSON.parse(text)
			} catch (e) {
				return text
			}
		}
		return result
	}
	const allTools = await getTools(agentId)
	const tool = allTools[toolName]
	if (!tool) {
		throw new Error(`Tool "${toolName}" not found on agent ${agentId}`)
	}
	if (!tool.serverUrl) {
		throw new Error(`Tool "${toolName}" has no execution endpoint`)
	}
	return await callMcpTool(tool.serverUrl, toolName, args, tool.token)
}
