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
	listMessagingServicePhoneNumbers,
	sendSms
} from './phone.js'
import { sendMail } from './email.js'
import { fetchMcpTools, callMcpTool, formatMcpContent, formatMcpError, getPrincipalTools, interactionTools } from './mcp.js'
import { discoverOAuth, registerOAuthClient, generatePkce, exchangeOAuthCode, revokeOAuthToken } from './oauth.js'
import { getAppName, parseDate, escapeHtml, validateAndNormalizeIdentifier } from './util.js'
import { notifyChange } from './events.js'
import { setupOrMigrateAgent, getProvider } from './voice.js'
import { getPlanConfig, notifyAgentAdmins, cancelSubscription, reportMeterEvent, getBillingAccountInfo } from './billing.js'
import { getUserByIdentifier } from './api/account.js'
import { saveOAuthState, consumeOAuthState } from './api/sessions.js'
import { applyTemplate } from './api/templates.js'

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
	startMcpServerOAuth,
	completeMcpServerOAuth,
	buildSipConfig,
	enrichAgentTeam,
	formatAgentTeamPrompt,
	getEscalationTarget,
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
	MAX_SANDBOX_AGENTS,
	TEST_VOICE_MAX_CALLS,
	TEST_VOICE_MAX_SECONDS,
	TEST_VOICE_MAX_CALL_SECONDS,
	TEST_SMS_MAX_MESSAGES_24H,
	listMcpServers,
	addMcpServer,
	removeMcpServer,
	removeAllMcpServers,
	getAgentMcpToken,
	getMcpServers,
	getTools,
	executeTool
}

const MAX_SANDBOX_AGENTS = 3
const TEST_VOICE_MAX_CALLS = 5
const TEST_VOICE_MAX_SECONDS = 600
const TEST_VOICE_MAX_CALL_SECONDS = 180
const TEST_SMS_MAX_MESSAGES_24H = 100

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

function get (agentId) {
	return db.prepare(`SELECT * FROM agents WHERE id = ?`).get(agentId)
}

function list (userId) {
	return db.prepare(`
		SELECT a.*
		FROM agents a
		JOIN agent_team at ON a.id = at.agent_id
		WHERE at.user_id = ?
			AND NOT (a.status = 'canceled' AND a.phone IS NULL)
	`).all(userId)
}

async function create (body = {}, userId = null) {
	if (userId) {
		const sandboxCount = db.prepare(`
			SELECT COUNT(*) as count
			FROM agents a
			JOIN agent_team at ON a.id = at.agent_id
			WHERE at.user_id = ? AND at.role = 'admin'
				AND (a.status = 'sandbox' OR (a.status = 'canceled' AND a.phone IS NULL AND datetime(a.created_at) >= datetime('now', '-30 days')))
		`).get(userId)?.count || 0
		if (sandboxCount >= MAX_SANDBOX_AGENTS) {
			const err = new Error(`Maximum of ${MAX_SANDBOX_AGENTS} sandbox agents reached. Activate or remove an existing sandbox agent to create another.`)
			err.status = 429
			throw err
		}
	}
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
	const newAgentId = crypto.randomBytes(16).toString('hex')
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
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Agent] Created new agent ${agent.id} (${agent.name})${userId ? ` by user ${userId}` : ''}`)
	}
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
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Agent] Settings updated for agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
	}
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
	if (!['admin', 'staff', 'developer'].includes(role)) {
		const err = new Error('invalid role')
		err.status = 400
		throw err
	}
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
	const existingMember = db.prepare('SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agentId, user.id)
	if (existingMember?.role === 'admin' && role !== 'admin') {
		const agentRow = db.prepare('SELECT status FROM agents WHERE id = ?').get(agentId)
		if (!agentRow || agentRow.status !== 'active') {
			const err = new Error('cannot demote administrator on an inactive or sandbox agent')
			err.status = 400
			throw err
		}
		const adminCount = db.prepare(`SELECT COUNT(*) as count FROM agent_team WHERE agent_id = ? AND role = 'admin'`).get(agentId).count
		if (adminCount === 1) {
			const err = new Error('cannot demote the last administrator')
			err.status = 400
			throw err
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
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Agent] Member ${cleanIdentifier} (${displayName}) added/updated in agent team ${agentId}${userId ? ` by user ${userId}` : ''}`)
	}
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
	if (role !== undefined && !['admin', 'staff', 'developer'].includes(role)) {
		const err = new Error('invalid role')
		err.status = 400
		throw err
	}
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
			const targetRole = db.prepare(`
				SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?
			`).get(agentId, targetUserId)?.role
			if (targetRole === 'admin') {
				const agent = db.prepare('SELECT status FROM agents WHERE id = ?').get(agentId)
				if (!agent || agent.status !== 'active') {
					const err = new Error('cannot demote administrator on an inactive or sandbox agent')
					err.status = 400
					throw err
				}
				const adminCount = db.prepare(`
					SELECT COUNT(*) as count FROM agent_team WHERE agent_id = ? AND role = 'admin'
				`).get(agentId).count
				if (adminCount === 1) {
					const err = new Error('cannot demote the last administrator')
					err.status = 400
					throw err
				}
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
		const agent = db.prepare('SELECT status FROM agents WHERE id = ?').get(agentId)
		if (!agent || agent.status !== 'active') {
			const err = new Error('cannot remove administrator from an inactive or sandbox agent')
			err.status = 400
			throw err
		}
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
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Agent] Member ${targetUserId} removed from agent team ${agentId}${requestingUserId ? ` by user ${requestingUserId}` : ''}`)
	}
	return true
}

async function remove (agentId, requestingUserId = null) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	if (agent.status === 'sandbox' && !agent.phone && !agent.stripe_subscription_id) {
		if (agent.voice_agent_id && agent.voice_provider) {
			try {
				const provider = getProvider(agent.voice_provider)
				if (process.env[provider.apiKeyEnvName]) {
					await provider.deleteAgent(agent.voice_agent_id, agent)
				}
			} catch (err) {
				if (!process.env.NODE_TEST_CONTEXT) {
					console.warn(`[Delete] Warning: Failed to delete remote sandbox voice agent: ${err.message}`)
				}
			}
		}
		await removeAllMcpServers(agentId)
		const hasInteractions = db.prepare('SELECT 1 FROM interactions WHERE agent_id = ? LIMIT 1').get(agentId)
		if (!hasInteractions) {
			const hardDeleteTx = db.transaction(() => {
				db.prepare('DELETE FROM notes WHERE agent_id = ?').run(agentId)
				db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(agentId)
				db.prepare('DELETE FROM agents WHERE id = ?').run(agentId)
			})
			hardDeleteTx()
			return true
		}
		db.prepare(`
			UPDATE agents
			SET status = 'canceled',
				voice_agent_id = NULL,
				updated_at = datetime('now')
			WHERE id = ?
		`).run(agentId)
		return true
	}
	if (agent.stripe_subscription_id) {
		try {
			await cancelSubscription(agent.stripe_subscription_id)
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[Delete] Canceled Stripe subscription ${agent.stripe_subscription_id} for agent ${agentId}`)
			}
		} catch (err) {
			console.warn(`[Delete] Warning: Failed to cancel Stripe subscription: ${err.message}`)
		}
	}
	await cancelAgentPhone(agentId)
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Delete] Agent ${agentId} (${agent.name}) canceled with 3-day grace period${requestingUserId ? ` by user ${requestingUserId}` : ''}`)
	}
	return true
}

async function startMcpServerOAuth (agentId, mcpUrl, baseUrl = null, userId = null) {
	if (!mcpUrl) {
		const err = new Error('url query param required')
		err.status = 400
		throw err
	}
	const oauthInfo = await discoverOAuth(mcpUrl)
	if (!oauthInfo || !oauthInfo.authorizationEndpoint) {
		const err = new Error('No OAuth authorization endpoint discovered for this server')
		err.status = 400
		throw err
	}
	const { verifier, challenge } = generatePkce()
	const stateToken = crypto.randomBytes(24).toString('hex')
	const appUrl = (process.env.APP_URL || baseUrl || 'http://localhost:8080').replace(/\/+$/, '')
	const redirectUri = `${appUrl}/api/mcp/oauth/callback`
	let clientId = getAppName().toLowerCase()
	let clientSecret = null
	if (oauthInfo.registrationEndpoint) {
		const reg = await registerOAuthClient(oauthInfo.registrationEndpoint, redirectUri)
		if (reg?.clientId) {
			clientId = reg.clientId
			if (reg.clientSecret) clientSecret = reg.clientSecret
		}
	}
	saveOAuthState({
		token: stateToken,
		userId,
		agentId,
		mcpUrl,
		tokenEndpoint: oauthInfo.tokenEndpoint,
		redirectUri,
		codeVerifier: verifier,
		clientId,
		clientSecret
	})
	const authUrl = new URL(oauthInfo.authorizationEndpoint)
	authUrl.searchParams.set('response_type', 'code')
	authUrl.searchParams.set('client_id', clientId)
	authUrl.searchParams.set('client_name', getAppName())
	authUrl.searchParams.set('redirect_uri', redirectUri)
	authUrl.searchParams.set('code_challenge', challenge)
	authUrl.searchParams.set('code_challenge_method', 'S256')
	authUrl.searchParams.set('state', stateToken)
	if (oauthInfo.scopesSupported?.length) {
		authUrl.searchParams.set('scope', oauthInfo.scopesSupported.join(' '))
	}
	if (oauthInfo.resource) {
		authUrl.searchParams.set('resource', oauthInfo.resource)
	}
	return { redirectUrl: authUrl.toString(), state: stateToken }
}

async function completeMcpServerOAuth ({ code, state, error, userId = null }) {
	if (error) {
		const err = new Error(`OAuth authorization failed: ${error}`)
		err.status = 400
		throw err
	}
	if (!code || !state) {
		const err = new Error('Missing code or state parameter')
		err.status = 400
		throw err
	}
	const oauthState = consumeOAuthState(state)
	if (!oauthState) {
		const err = new Error('Invalid or expired OAuth state')
		err.status = 400
		throw err
	}
	if (oauthState.user_id && oauthState.user_id !== userId) {
		const err = new Error('OAuth session mismatch')
		err.status = 403
		throw err
	}
	const token = await exchangeOAuthCode(oauthState.token_endpoint, code, oauthState.redirect_uri, oauthState.code_verifier, oauthState.client_id, oauthState.client_secret)
	try {
		await fetchMcpTools(oauthState.mcp_url, token)
	} catch (err) {
		console.warn('Failed to introspect tools during OAuth callback:', err.message)
	}
	await addMcpServer(oauthState.agent_id, { url: oauthState.mcp_url, token })
	await syncVoiceTools(oauthState.agent_id)
	return { agentId: oauthState.agent_id, redirectPath: `/agents/${oauthState.agent_id}/settings` }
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
	if (!isAreaCode) {
		const norm = normalizePhone(val)
		const conflictingAgent = db.prepare('SELECT id FROM agents WHERE phone = ? AND id != ?').get(norm, agent.id)
		if (conflictingAgent) {
			const err = new Error('phone number is already assigned to another agent')
			err.status = 409
			throw err
		}
		if (agent.phone === norm && phoneSid) {
			phone = agent.phone
		} else if (agent.phone === norm && hasTwilioAuth && !isTestPhone(norm)) {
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
			enrichAgentTeam(agent)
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
		status: 'active',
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

async function getUsage (agentIdOrAgent, requestingUserId = null) {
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
	const billingInfo = await getBillingAccountInfo(agent, requestingUserId)
	let testVoiceCalls = 0
	let testVoiceSeconds = 0
	let testSmsMessages = 0
	const durationExpr = `COALESCE(duration_seconds, MIN(${TEST_VOICE_MAX_CALL_SECONDS}, MAX(0, CAST(strftime('%s', 'now') - strftime('%s', created_at) AS INTEGER))))`
	if (agent.status === 'active') {
		if (periodStart) {
			const voiceRow = db.prepare(`
				SELECT COUNT(*) as calls, COALESCE(SUM(${durationExpr}), 0) as seconds
				FROM interactions
				WHERE agent_id = ? AND billable = 0 AND channel = 'voice' AND created_at >= ?
			`).get(agent.id, periodStart)
			testVoiceCalls = voiceRow?.calls || 0
			testVoiceSeconds = voiceRow?.seconds || 0
		} else {
			const voiceRow = db.prepare(`
				SELECT COUNT(*) as calls, COALESCE(SUM(${durationExpr}), 0) as seconds
				FROM interactions
				WHERE agent_id = ? AND billable = 0 AND channel = 'voice' AND created_at >= datetime('now', '-30 days')
			`).get(agent.id)
			testVoiceCalls = voiceRow?.calls || 0
			testVoiceSeconds = voiceRow?.seconds || 0
		}
		const smsRow = db.prepare(`
			SELECT COUNT(*) as messages
			FROM interaction_messages im
			JOIN interactions i ON im.interaction_id = i.id
			WHERE i.agent_id = ? AND i.billable = 0 AND im.channel = 'sms' AND im.role = 'user' AND datetime(im.created_at) >= datetime('now', '-1 day')
		`).get(agent.id)
		testSmsMessages = smsRow?.messages || 0
	} else {
		const userIdSet = new Set()
		if (requestingUserId) userIdSet.add(requestingUserId)
		const teamUsers = db.prepare(`
			SELECT user_id FROM agent_team WHERE agent_id = ? AND role = 'admin'
		`).all(agent.id)
		for (const row of teamUsers) {
			if (row.user_id) userIdSet.add(row.user_id)
		}
		const targetAgentIds = new Set([agent.id])
		if (userIdSet.size > 0) {
			const placeholders = Array.from(userIdSet).map(() => '?').join(', ')
			const nonActiveRows = db.prepare(`
				SELECT DISTINCT a.id
				FROM agents a
				JOIN agent_team at ON a.id = at.agent_id
				WHERE at.user_id IN (${placeholders}) AND at.role = 'admin' AND a.status != 'active'
			`).all(...userIdSet)
			for (const row of nonActiveRows) {
				targetAgentIds.add(row.id)
			}
		}
		const agentPlaceholders = Array.from(targetAgentIds).map(() => '?').join(', ')
		const voiceRow = db.prepare(`
			SELECT COUNT(*) as calls, COALESCE(SUM(${durationExpr}), 0) as seconds
			FROM interactions
			WHERE agent_id IN (${agentPlaceholders}) AND billable = 0 AND channel = 'voice' AND created_at >= datetime('now', '-30 days')
		`).get(...targetAgentIds)
		testVoiceCalls = voiceRow?.calls || 0
		testVoiceSeconds = voiceRow?.seconds || 0
		const smsRow = db.prepare(`
			SELECT COUNT(*) as messages
			FROM interaction_messages im
			JOIN interactions i ON im.interaction_id = i.id
			WHERE i.agent_id IN (${agentPlaceholders}) AND i.billable = 0 AND im.channel = 'sms' AND im.role = 'user' AND datetime(im.created_at) >= datetime('now', '-1 day')
		`).get(...targetAgentIds)
		testSmsMessages = smsRow?.messages || 0
	}
	const isTestVoiceCapped = testVoiceCalls >= TEST_VOICE_MAX_CALLS || testVoiceSeconds >= TEST_VOICE_MAX_SECONDS
	const isTestSmsCapped = testSmsMessages >= TEST_SMS_MAX_MESSAGES_24H
	return {
		agent_id: agent.id,
		plan: agent.plan || 'starter',
		status: agent.status || 'sandbox',
		allow_overages: Number(agent.allow_overages) === 1,
		included_interactions: included,
		billable_interactions: count,
		percent,
		is_capped: isCapped,
		test_voice_calls: testVoiceCalls,
		test_voice_max_calls: TEST_VOICE_MAX_CALLS,
		test_voice_seconds: testVoiceSeconds,
		test_voice_max_seconds: TEST_VOICE_MAX_SECONDS,
		test_voice_max_call_seconds: TEST_VOICE_MAX_CALL_SECONDS,
		is_test_voice_capped: isTestVoiceCapped,
		test_sms_messages: testSmsMessages,
		test_sms_max_messages: TEST_SMS_MAX_MESSAGES_24H,
		is_test_sms_capped: isTestSmsCapped,
		period_start: periodStart,
		period_end: agent.period_end || null,
		last_alert: agent.last_alert !== null && agent.last_alert !== undefined ? Number(agent.last_alert) : null,
		billing_user_id: billingInfo.billing_user_id,
		billing_name: billingInfo.billing_name,
		billing_email: billingInfo.billing_email,
		is_billing_owner: billingInfo.is_billing_owner
	}
}

async function checkUsageAlerts (agentId) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent || agent.status !== 'active') return null
	const usage = await getUsage(agent)
	if (!usage) return null
	const appName = getAppName()
	const appUrl = (process.env.APP_URL || 'http://localhost:8080').replace(/\/+$/, '')
	const planUrl = `${appUrl}/agents/${agent.id}/plan`
	if (usage.billable_interactions >= usage.included_interactions) {
		const currentAlert = agent.last_alert !== null && agent.last_alert !== undefined ? Number(agent.last_alert) : 0
		if (currentAlert < 1.0) {
			db.prepare(`UPDATE agents SET last_alert = 1.0, updated_at = datetime('now') WHERE id = ?`).run(agent.id)
			const subject = `[Action Required] ${agent.name} reached 100% of plan allowance on ${appName}`
			const text = `Your agent "${agent.name}" has reached 100% of its monthly interaction limit (${usage.billable_interactions} / ${usage.included_interactions} interactions).\n\n` +
				(agent.allow_overages
					? `Overages are enabled, so additional interactions will be billed at the standard metered rate for your plan.`
					: `Operations have been capped to prevent unexpected charges. Incoming calls and messages will receive graceful fallback notices until your next billing period starts or overages are enabled.`) +
				`\n\nManage plan and overage permissions:\n${planUrl}\n`
			const html = `<div style="font-family: sans-serif; line-height: 1.5; color: #111;">\n<h2>${escapeHtml(agent.name)} reached 100% plan allowance</h2>\n<p>Your agent <strong>${escapeHtml(agent.name)}</strong> has reached 100% of its monthly interaction limit (<strong>${usage.billable_interactions} / ${usage.included_interactions}</strong> interactions).</p>\n<p>${agent.allow_overages ? 'Overages are enabled, so additional interactions will be billed at the standard metered rate for your plan.' : 'Operations have been capped to prevent unexpected charges. Incoming calls and messages will receive graceful fallback notices until your next billing period starts or overages are enabled.'}</p>\n<p><a href="${escapeHtml(planUrl)}" style="display: inline-block; padding: 10px 18px; background: #000; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Manage Plan & Usage</a></p>\n</div>`
			const sms = `[${appName}] "${agent.name}" reached 100% of its monthly limit (${usage.billable_interactions}/${usage.included_interactions}). ${agent.allow_overages ? 'Overages active.' : 'Operations capped.'} Manage: ${planUrl}`
			await notifyAgentAdmins(agent.id, { subject, text, html, sms })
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
					: `To ensure uninterrupted service once you reach 100%, consider upgrading your plan or enabling overages.`) +
				`\n\nReview agent plan and usage:\n${planUrl}\n`
			const html = `<div style="font-family: sans-serif; line-height: 1.5; color: #111;">\n<h2>${escapeHtml(agent.name)} reached 80% plan allowance</h2>\n<p>Your agent <strong>${escapeHtml(agent.name)}</strong> has used 80% of its monthly interaction limit (<strong>${usage.billable_interactions} / ${usage.included_interactions}</strong> interactions).</p>\n<p>${agent.allow_overages ? 'Overages are enabled, so service will continue uninterrupted if you exceed your allowance.' : 'To ensure uninterrupted service once you reach 100%, consider upgrading your plan or enabling overages.'}</p>\n<p><a href="${escapeHtml(planUrl)}" style="display: inline-block; padding: 10px 18px; background: #000; color: #fff; text-decoration: none; border-radius: 6px; font-weight: 600;">Review Plan & Usage</a></p>\n</div>`
			const sms = `[${appName}] "${agent.name}" reached 80% of its monthly limit (${usage.billable_interactions}/${usage.included_interactions}). ${agent.allow_overages ? 'Overages enabled.' : 'Enable overages to avoid cap:'} ${planUrl}`
			await notifyAgentAdmins(agent.id, { subject, text, html, sms })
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

const mcpToolsCache = new Map()
const MCP_TOOLS_TTL_MS = 10 * 60 * 1000

function invalidateMcpToolsCache (agentId) {
	if (agentId) {
		mcpToolsCache.delete(agentId)
	} else {
		mcpToolsCache.clear()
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

async function revokeServerTokens (servers) {
	await Promise.allSettled(servers.map(async s => {
		if (!s?.url || !s?.token) return
		try {
			await revokeOAuthToken(s.url, s.token)
		} catch (err) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.warn(`[MCP] Warning: Failed to revoke upstream token for ${s.url}: ${err.message}`)
			}
		}
	}))
}

async function addMcpServer (agentId, { url, token = '', name = null }) {
	invalidateMcpToolsCache(agentId)
	let serverName = name
	if (!serverName) {
		try {
			serverName = new URL(url).hostname
		} catch (err) {
			serverName = 'mcp-server'
		}
	}
	const existing = db.prepare(`SELECT id, token FROM agent_mcp_servers WHERE agent_id = ? AND url = ?`).get(agentId, url)
	if (existing) {
		db.prepare(`UPDATE agent_mcp_servers SET name = ?, token = ? WHERE id = ?`).run(serverName, token, existing.id)
		if (existing.token && existing.token !== token) {
			await revokeServerTokens([{ url, token: existing.token }])
		}
		return { id: existing.id, name: serverName, url }
	}
	const result = db.prepare(`
		INSERT INTO agent_mcp_servers (agent_id, name, url, token)
		VALUES (?, ?, ?, ?)
		RETURNING id
	`).get(agentId, serverName, url, token)
	return { id: result.id, name: serverName, url }
}

async function removeMcpServer (agentId, serverId) {
	invalidateMcpToolsCache(agentId)
	const row = db.prepare(`SELECT url, token FROM agent_mcp_servers WHERE id = ? AND agent_id = ?`).get(serverId, agentId)
	db.prepare(`DELETE FROM agent_mcp_servers WHERE id = ? AND agent_id = ?`).run(serverId, agentId)
	if (row) {
		await revokeServerTokens([row])
	}
	return true
}

async function removeAllMcpServers (agentId) {
	invalidateMcpToolsCache(agentId)
	const rows = db.prepare(`SELECT url, token FROM agent_mcp_servers WHERE agent_id = ?`).all(agentId)
	db.prepare(`DELETE FROM agent_mcp_servers WHERE agent_id = ?`).run(agentId)
	if (rows.length > 0) {
		await revokeServerTokens(rows)
	}
	return true
}

function getAgentMcpToken (agentId) {
	const secret = process.env.APP_SECRET || process.env.TWILIO_AUTH_TOKEN || (process.env.NODE_TEST_CONTEXT ? 'mcp-secret' : '')
	if (!secret) {
		throw new Error('APP_SECRET is required')
	}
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
			url: `${appUrl}/api/agents/${agentId}/mcp?caller_phone={{caller_phone}}`,
			token: getAgentMcpToken(agentId),
			created_at: new Date().toISOString()
		})
	}
	return servers
}

async function getTools (agentId, { forceRefresh = false } = {}) {
	if (!forceRefresh && agentId && mcpToolsCache.has(agentId)) {
		const cached = mcpToolsCache.get(agentId)
		if (Date.now() - cached.time < MCP_TOOLS_TTL_MS) {
			return cached.tools
		}
	}
	const servers = getMcpServers(agentId)
	const toolMap = {}
	const builtins = getPrincipalTools({ agentId })
	for (const tool of builtins) {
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
	if (agentId) {
		mcpToolsCache.set(agentId, { time: Date.now(), tools: toolMap })
	}
	return toolMap
}

async function executeTool (agentId, toolName, args = {}, callerPhone = null, extraContext = {}) {
	const builtins = getPrincipalTools({ agentId })
	const isBuiltIn = builtins.some(t => t.name === toolName)
	if (isBuiltIn) {
		const tool = interactionTools.find(t => t.name === toolName)
		if (!tool) throw new Error(`Tool "${toolName}" not found`)
		return await tool.handler(args, { ...extraContext, agentId, callerPhone })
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
