import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, sendSms, provisionAgentPhone, releaseAgentPhone } from '../phone.js'
import { validateAndNormalizeIdentifier, sendMail, getAppName, escapeHtml } from '../util.js'
import { setupOrMigrateAgent, getProvider } from './voice.js'
import { getUserByIdentifier } from './auth.js'
import { applyTemplate } from './templates.js'
import { getPlanConfig, notifyAgentAdmins, cancelSubscription } from './stripe.js'

export {
	list,
	get,
	create,
	update,
	remove as deleteAgent,
	listMembers,
	addMember,
	updateMember,
	removeMember,
	syncVoiceTools,
	activateAgent,
	cancelAgentPhone,
	reconcileExpiredPhones,
	getUsage,
	checkUsageAlerts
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

function list (userId) {
	return db.prepare(`
		SELECT a.*
		FROM agents a
		JOIN agent_team at ON a.id = at.agent_id
		WHERE at.user_id = ?
	`).all(userId)
}

function get (agentId) {
	return db.prepare(`SELECT * FROM agents WHERE id = ?`).get(agentId)
}

async function create (body = {}, userId = null) {
	const templateId = body.template || body.template_id || undefined
	const templated = applyTemplate(body, templateId)
	const name = (templated.name || '').trim() || 'New Agent'
	const description = (templated.description || '').trim()
	const systemPrompt = templated.system_prompt || ''
	const firstMessage = templated.first_message || ''
	const schema = typeof templated.schema === 'string' ? templated.schema : JSON.stringify(templated.schema || {})
	const timezone = templated.timezone || 'America/New_York'
	const voiceProvider = templated.voice_provider || 'retell'
	const voiceSettings = typeof templated.voice_settings === 'string' ? templated.voice_settings : JSON.stringify(templated.voice_settings || {})
	const emergencyPhone = templated.emergency_phone ? normalizePhone(templated.emergency_phone) : ''
	const newAgentId = (body.id || '').trim() || crypto.randomBytes(16).toString('hex')
	const agent = db.prepare(`
		INSERT INTO agents (
			id, name, description, system_prompt, first_message, schema,
			timezone, voice_provider, voice_settings, emergency_phone, status
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sandbox')
		RETURNING *
	`).get(newAgentId, name, description, systemPrompt, firstMessage, schema, timezone, voiceProvider, voiceSettings, emergencyPhone)
	if (userId) {
		const user = db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId)
		const userPhone = db.prepare(`
			SELECT identifier FROM user_identities WHERE user_id = ? AND provider = 'phone' LIMIT 1
		`).get(userId)?.identifier || ''
		const userEmail = db.prepare(`
			SELECT identifier FROM user_identities WHERE user_id = ? AND provider = 'email' LIMIT 1
		`).get(userId)?.identifier || ''
		db.prepare(`
			INSERT INTO agent_team (agent_id, user_id, role, display_name, phone, email)
			VALUES (?, ?, 'admin', ?, ?, ?)
		`).run(agent.id, userId, user?.display_name || '', userPhone, userEmail)
	}
	try {
		const provider = getProvider(voiceProvider)
		if (process.env[provider.apiKeyEnvName]) {
			const enriched = enrichAgentTeam({
				...agent,
				voice_settings: JSON.parse(voiceSettings || '{}')
			})
			const setupRes = await setupOrMigrateAgent(enriched, voiceProvider)
			if (setupRes?.agentId) {
				db.prepare(`UPDATE agents SET voice_agent_id = ?, updated_at = datetime('now') WHERE id = ?`).run(setupRes.agentId, agent.id)
				agent.voice_agent_id = setupRes.agentId
			}
		}
	} catch (err) {
		console.warn(`[Agent] Could not auto-provision voice provider on create for ${agent.id}:`, err.message)
	}
	console.log(`[Agent] Created new agent ${agent.id} (${agent.name})${userId ? ` by user ${userId}` : ''}`)
	return agent
}

async function update (agentId, body = {}, userId = null) {
	const agent = db.prepare(`SELECT * FROM agents WHERE id = ?`).get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	let { name, description, system_prompt, first_message, voice_agent_id, voice_provider, emergency_phone, schema, timezone, voice_id, voice_speed, voice_settings, allow_overages } = body
	if (schema !== undefined) {
		if (typeof schema === 'string' && schema.trim() === '') {
			schema = '{}'
		}
		try {
			JSON.parse(schema)
		} catch (err) {
			const e = new Error('invalid schema json')
			e.status = 400
			throw e
		}
	}
	let parsedVoiceSettings = {}
	if (agent.voice_settings) {
		try {
			parsedVoiceSettings = typeof agent.voice_settings === 'string' ? JSON.parse(agent.voice_settings) : agent.voice_settings
		} catch (e) {
			parsedVoiceSettings = {}
		}
	}
	if (voice_settings !== undefined) {
		if (typeof voice_settings === 'string') {
			try {
				parsedVoiceSettings = JSON.parse(voice_settings || '{}')
			} catch (err) {
				const e = new Error('invalid voice_settings json')
				e.status = 400
				throw e
			}
		} else if (typeof voice_settings === 'object' && voice_settings !== null) {
			parsedVoiceSettings = voice_settings
		}
	}
	const normalizedSpeed = voice_speed !== undefined ? Math.max(-1, Math.min(1, Number(voice_speed) || 0)) : (agent.voice_speed ?? 0.0)
	const nextAllowOverages = allow_overages !== undefined ? (allow_overages ? 1 : 0) : (agent.allow_overages ?? 0)
	if (emergency_phone !== undefined && emergency_phone !== null && emergency_phone !== '') {
		try {
			emergency_phone = normalizePhone(emergency_phone)
		} catch (e) {
			const err = new Error('invalid emergency phone number')
			err.status = 400
			throw err
		}
	}
	const oldProviderName = agent.voice_provider
	const newProviderName = voice_provider || oldProviderName
	const updatedAgent = enrichAgentTeam({
		...agent,
		name: name ?? agent.name,
		description: description ?? agent.description,
		system_prompt: system_prompt ?? agent.system_prompt,
		first_message: first_message ?? agent.first_message,
		emergency_phone: emergency_phone ?? agent.emergency_phone,
		timezone: timezone ?? agent.timezone ?? 'America/New_York',
		voice_id: voice_id ?? agent.voice_id,
		voice_speed: normalizedSpeed,
		voice_settings: parsedVoiceSettings
	})
	const result = await setupOrMigrateAgent(updatedAgent, newProviderName, buildSipConfig(newProviderName))
	const currentAgentId = result.agentId
	db.prepare(`
		UPDATE agents
		SET name = ?,
				description = ?,
				system_prompt = ?,
				first_message = ?,
				voice_agent_id = ?,
				voice_provider = ?,
				emergency_phone = ?,
				schema = ?,
				timezone = ?,
				voice_id = ?,
				voice_speed = ?,
				voice_settings = ?,
				allow_overages = ?,
				updated_at = datetime('now')
		WHERE id = ?
	`).run(
		name ?? agent.name,
		description ?? agent.description,
		system_prompt ?? agent.system_prompt,
		first_message ?? agent.first_message,
		currentAgentId,
		newProviderName,
		emergency_phone ?? agent.emergency_phone,
		schema ?? agent.schema,
		timezone ?? agent.timezone ?? 'America/New_York',
		voice_id ?? agent.voice_id,
		normalizedSpeed,
		JSON.stringify(parsedVoiceSettings),
		nextAllowOverages,
		agentId
	)
	console.log(`[Agent] Settings updated for agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
	return true
}

function listMembers (agentId) {
	const members = db.prepare(`
		SELECT u.id,
			COALESCE(at.phone, '') as phone,
			COALESCE(NULLIF(at.email, ''), '') as email,
			at.role, at.display_name, at.description, at.on_call
		FROM agent_team at
		JOIN users u ON at.user_id = u.id
		WHERE at.agent_id = ?
	`).all(agentId)
	const phoneRows = db.prepare(`
		SELECT ui.user_id, ui.identifier
		FROM user_identities ui
		JOIN agent_team at ON at.user_id = ui.user_id
		WHERE at.agent_id = ? AND ui.provider = 'phone'
	`).all(agentId)
	const phonesByUser = {}
	for (const row of phoneRows) {
		if (!phonesByUser[row.user_id]) phonesByUser[row.user_id] = []
		phonesByUser[row.user_id].push(row.identifier)
	}
	return members.map(m => ({ ...m, on_call: !!m.on_call, verified_phones: phonesByUser[m.id] || [] }))
}

function addMember (agentId, { identifier: rawIdentifier, display_name: rawDisplayName, email, phone: rawMemberPhone, role = 'staff', on_call, description }, userId = null) {
	const { provider, identifier: targetIdentifier } = validateAndNormalizeIdentifier(rawIdentifier)
	let cleanIdentifier = targetIdentifier
	if (provider === 'phone') {
		try {
			cleanIdentifier = normalizePhone(targetIdentifier)
		} catch (err) {
			const e = new Error('invalid phone number')
			e.status = 400
			throw e
		}
	}
	let user = getUserByIdentifier(cleanIdentifier)
	if (!user) {
		const newUserId = crypto.randomUUID().replace(/-/g, '')
		user = db.prepare(`INSERT INTO users (id, display_name, required_factors) VALUES (?, '', 1) RETURNING id`).get(newUserId)
		db.prepare(`
			INSERT INTO user_identities (id, user_id, provider, identifier, is_contact, is_profile)
			VALUES (lower(hex(randomblob(16))), ?, ?, ?, 1, 1)
		`).run(user.id, provider, cleanIdentifier)
	}
	const displayName = rawDisplayName || user.display_name || cleanIdentifier
	let memberPhone = rawMemberPhone !== undefined ? String(rawMemberPhone || '').trim() : (provider === 'phone' ? cleanIdentifier : '')
	if (memberPhone) {
		try {
			memberPhone = normalizePhone(memberPhone)
		} catch (err) {
			const e = new Error('invalid phone number')
			e.status = 400
			throw e
		}
		const hasVerifiedPhone = db.prepare(`
			SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'phone' AND identifier = ?
		`).get(user.id, memberPhone)
		if (!hasVerifiedPhone) {
			const e = new Error('phone number must be a verified identity for this user')
			e.status = 400
			throw e
		}
	}
	db.prepare(`
		INSERT INTO agent_team (agent_id, user_id, role, display_name, email, phone, on_call, description)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT (agent_id, user_id) DO UPDATE SET
			role = excluded.role,
			display_name = excluded.display_name,
			email = excluded.email,
			phone = excluded.phone,
			on_call = excluded.on_call,
			description = excluded.description
	`).run(agentId, user.id, role, displayName, email || (provider === 'email' ? cleanIdentifier : ''), memberPhone, on_call ? 1 : 0, description)
	console.log(`[Agent] Member ${cleanIdentifier} (${displayName}) added/updated in agent team ${agentId}${userId ? ` by user ${userId}` : ''}`)
	const agent = db.prepare('SELECT name, phone FROM agents WHERE id = ?').get(agentId)
	const inviter = userId ? db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) : null
	const agentName = agent?.name || 'an agent'
	const appName = getAppName()
	const appUrl = (process.env.APP_URL || 'http://localhost:8080').replace(/\/$/, '')
	const targetUrl = `${appUrl}/agents/${agentId}`
	const inviterLabel = inviter?.display_name ? ` by ${inviter.display_name}` : ''
	if (provider === 'email') {
		sendMail({
			to: cleanIdentifier,
			subject: `You've been added to ${agentName} on ${appName}`,
			text: `You have been added to the team for ${agentName}${inviterLabel} as ${role}.\n\nAccess your dashboard:\n${targetUrl}`,
			html: `<p>You have been added to the team for <strong>${agentName}</strong>${inviterLabel} as <em>${role}</em>.</p><p><a href="${targetUrl}">Access ${agentName} on ${appName}</a></p>`
		}).catch(err => console.error('[Agent] Failed to send team invite email:', err))
	} else if (provider === 'phone' && agent?.phone) {
		sendSms(cleanIdentifier, agent.phone, `You've been added to ${agentName} on ${appName}${inviterLabel}. Access dashboard: ${targetUrl}`)
			.catch(err => console.error('[Agent] Failed to send team invite SMS:', err))
	}
	if (on_call || memberPhone) {
		syncVoiceTools(agentId).catch(err => console.error('Failed to sync agent after member add:', err))
	}
	return true
}

async function updateMember (agentId, targetUserId, data = {}, requestingUserId = null) {
	const membership = db.prepare(`
		SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?
	`).get(agentId, requestingUserId)
	if (!membership) {
		const err = new Error('forbidden')
		err.status = 403
		throw err
	}
	const isAdmin = membership.role === 'admin'
	const isSelf = requestingUserId === targetUserId
	if (!isAdmin && !isSelf) {
		const err = new Error('forbidden')
		err.status = 403
		throw err
	}
	let { display_name, email, phone, role, on_call, description } = data
	if (phone !== undefined && phone !== null && phone !== '') {
		try {
			phone = normalizePhone(phone)
		} catch (err) {
			const e = new Error('invalid phone number')
			e.status = 400
			throw e
		}
		const hasVerifiedPhone = db.prepare(`
			SELECT 1 FROM user_identities WHERE user_id = ? AND provider = 'phone' AND identifier = ?
		`).get(targetUserId, phone)
		if (!hasVerifiedPhone) {
			const e = new Error('phone number must be a verified identity for this user')
			e.status = 400
			throw e
		}
	}
	if (!isAdmin) {
		db.prepare(`
			UPDATE agent_team
			SET on_call = COALESCE(?, on_call),
					display_name = COALESCE(?, display_name),
					email = COALESCE(?, email),
					phone = COALESCE(?, phone),
					description = COALESCE(?, description)
			WHERE agent_id = ? AND user_id = ?
		`).run(on_call === undefined ? null : (on_call ? 1 : 0), display_name, email, phone, description, agentId, targetUserId)
	} else {
		if (role && role !== 'admin') {
			const adminCount = db.prepare(`
				SELECT COUNT(*) as count FROM agent_team WHERE agent_id = ? AND role = 'admin'
			`).get(agentId).count
			const targetRole = db.prepare(`
				SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?
			`).get(agentId, targetUserId)?.role
			if (adminCount === 1 && targetRole === 'admin') {
				const err = new Error('cannot demote the last administrator')
				err.status = 400
				throw err
			}
		}
		db.prepare(`
			UPDATE agent_team
			SET display_name = COALESCE(?, display_name),
					email = COALESCE(?, email),
					phone = COALESCE(?, phone),
					role = COALESCE(?, role),
					on_call = COALESCE(?, on_call),
					description = COALESCE(?, description)
			WHERE agent_id = ? AND user_id = ?
		`).run(display_name, email, phone, role, on_call === undefined ? null : (on_call ? 1 : 0), description, agentId, targetUserId)
	}
	if (on_call !== undefined || email !== undefined || phone !== undefined || display_name !== undefined || description !== undefined) {
		syncVoiceTools(agentId).catch(err => console.error('Failed to sync agent after member update:', err))
	}
	return true
}

function removeMember (agentId, targetUserId, requestingUserId = null) {
	const membership = db.prepare(`
		SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?
	`).get(agentId, requestingUserId)
	if (!membership) {
		const err = new Error('forbidden')
		err.status = 403
		throw err
	}
	const isAdmin = membership.role === 'admin'
	const isSelf = requestingUserId === targetUserId
	if (!isAdmin && !isSelf) {
		const err = new Error('forbidden')
		err.status = 403
		throw err
	}
	const targetRole = db.prepare(`
		SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?
	`).get(agentId, targetUserId)?.role
	if (targetRole === 'admin') {
		const adminCount = db.prepare(`
			SELECT COUNT(*) as count FROM agent_team WHERE agent_id = ? AND role = 'admin'
		`).get(agentId).count
		if (adminCount === 1) {
			const err = new Error('cannot remove the last administrator')
			err.status = 400
			throw err
		}
	}
	db.prepare(`DELETE FROM agent_team WHERE agent_id = ? AND user_id = ?`).run(agentId, targetUserId)
	console.log(`[Agent] Member ${targetUserId} removed from agent team ${agentId}${requestingUserId ? ` by user ${requestingUserId}` : ''}`)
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
	console.log(`[Activate] Activated agent ${row.id} (${row.name}) on plan=${row.plan} with phone=${row.phone || '(none)'}`)
	return row
}

async function remove (agentId, requestingUserId = null) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	if (agent.stripe_subscription_id) {
		try {
			await cancelSubscription(agent.stripe_subscription_id)
			console.log(`[Delete] Canceled Stripe subscription ${agent.stripe_subscription_id} for agent ${agentId}`)
		} catch (err) {
			console.warn(`[Delete] Warning: Failed to cancel Stripe subscription: ${err.message}`)
		}
	}
	if (agent.voice_provider && agent.phone) {
		try {
			const provider = getProvider(agent.voice_provider)
			await provider.deletePhoneNumber(agent.phone)
			console.log(`[Delete] Unlinked phone ${agent.phone} from voice provider ${agent.voice_provider}`)
		} catch (err) {}
	}
	if (agent.voice_provider && agent.voice_agent_id) {
		try {
			const provider = getProvider(agent.voice_provider)
			if (typeof provider.deleteAgent === 'function') {
				await provider.deleteAgent(agent.voice_agent_id, agent)
				console.log(`[Delete] Deleted voice provider agent ${agent.voice_agent_id}`)
			}
		} catch (err) {
			console.warn(`[Delete] Warning: Failed to teardown voice agent: ${err.message}`)
		}
	}
	if (agent.phone || agent.twilio_phone_sid) {
		try {
			await releaseAgentPhone(agentId)
			console.log(`[Delete] Released Twilio phone for agent ${agentId}`)
		} catch (err) {
			console.warn(`[Delete] Warning: Failed to release Twilio phone: ${err.message}`)
		}
	}
	db.transaction(() => {
		db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(agentId)
		db.prepare('DELETE FROM notes WHERE agent_id = ?').run(agentId)
		db.prepare('DELETE FROM agent_mcp_servers WHERE agent_id = ?').run(agentId)
		const interactionIds = db.prepare('SELECT id FROM interactions WHERE agent_id = ?').all(agentId).map(r => r.id)
		if (interactionIds.length > 0) {
			db.prepare(`DELETE FROM interaction_messages WHERE interaction_id IN (${interactionIds.map(() => '?').join(',')})`).run(...interactionIds)
			db.prepare('DELETE FROM interactions WHERE agent_id = ?').run(agentId)
		}
		db.prepare('DELETE FROM agents WHERE id = ?').run(agentId)
	})()
	console.log(`[Delete] Agent ${agentId} (${agent.name}) permanently deleted${requestingUserId ? ` by user ${requestingUserId}` : ''}`)
	return true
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
			await provider.deletePhoneNumber(agent.phone)
			console.log(`[Cancel] Unlinked phone ${agent.phone} from voice provider ${agent.voice_provider}`)
		} catch (err) {
			console.warn(`[Cancel] Warning: Failed to unlink phone from voice provider: ${err.message}`)
		}
	}
	db.prepare(`
		UPDATE agents
		SET status = 'canceled',
			period_end = datetime('now', '+3 days'),
			updated_at = datetime('now')
		WHERE id = ?
	`).run(agentId)
	console.log(`[Cancel] Agent ${agentId} canceled. 3-day grace period started for phone ${agent.phone || '(none)'}`)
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
		console.log(`[Teardown] Grace period expired for agent ${agent.name} (${agent.id}), releasing phone ${agent.phone}...`)
		if (agent.voice_provider && agent.phone) {
			try {
				const provider = getProvider(agent.voice_provider)
				await provider.deletePhoneNumber(agent.phone)
			} catch (err) {}
		}
		try {
			await releaseAgentPhone(agent.id)
			db.prepare(`UPDATE agents SET status = 'sandbox', updated_at = datetime('now') WHERE id = ?`).run(agent.id)
			console.log(`[Teardown] Successfully released phone for agent ${agent.id} and transitioned to sandbox`)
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

