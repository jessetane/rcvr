import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, sendSms } from '../phone.js'
import { sendMail } from '../email.js'
import { fetchMcpTools } from '../mcp.js'
import { discoverOAuth, generatePkce, exchangeOAuthCode } from '../oauth.js'
import { validateAndNormalizeIdentifier, getAppName } from '../util.js'
import { setupOrMigrateAgent, getProvider } from './voice.js'
import { getUserByIdentifier } from './account.js'
import { saveOAuthState, consumeOAuthState } from './sessions.js'
import { applyTemplate } from './templates.js'
import { cancelSubscription } from './stripe.js'
import * as agentsDomain from '../agents.js'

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
	listMcpServers,
	addMcpServer,
	removeMcpServer,
	listMcpServers as listServers,
	addMcpServer as addServer,
	removeMcpServer as removeServer,
	startMcpServerOAuth,
	completeMcpServerOAuth,
	// Re-exports from root agents domain for backward-compatibility and router access
	buildSipConfig,
	enrichAgentTeam,
	formatAgentTeamPrompt,
	getEscalationTarget,
	provisionAgentPhone,
	releaseAgentPhone,
	syncVoiceTools,
	syncInfrastructure,
	activateAgent,
	cancelAgentPhone,
	reconcileExpiredPhones,
	getUsage,
	checkUsageAlerts,
	recordBillableUsage,
	getAgentMcpToken,
	getMcpServers,
	inCallTools,
	inCallTools as tools,
	executeInCallTool,
	getTools,
	executeTool
}

const {
	buildSipConfig,
	enrichAgentTeam,
	formatAgentTeamPrompt,
	getEscalationTarget,
	provisionAgentPhone,
	releaseAgentPhone,
	syncVoiceTools,
	syncInfrastructure,
	activateAgent,
	cancelAgentPhone,
	reconcileExpiredPhones,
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
} = agentsDomain

function list (userId) {
	return agentsDomain.listAgents(userId)
}

function get (agentId) {
	return agentsDomain.getAgent(agentId)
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

async function startMcpServerOAuth (agentId, mcpUrl, baseUrl = null) {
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
	saveOAuthState({
		token: stateToken,
		agentId,
		mcpUrl,
		tokenEndpoint: oauthInfo.tokenEndpoint,
		redirectUri,
		codeVerifier: verifier
	})
	const authUrl = new URL(oauthInfo.authorizationEndpoint)
	authUrl.searchParams.set('response_type', 'code')
	authUrl.searchParams.set('client_id', getAppName().toLowerCase())
	authUrl.searchParams.set('redirect_uri', redirectUri)
	authUrl.searchParams.set('code_challenge', challenge)
	authUrl.searchParams.set('code_challenge_method', 'S256')
	authUrl.searchParams.set('state', stateToken)
	return { redirectUrl: authUrl.toString(), state: stateToken }
}

async function completeMcpServerOAuth ({ code, state, error }) {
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
	const token = await exchangeOAuthCode(oauthState.token_endpoint, code, oauthState.redirect_uri, oauthState.code_verifier)
	try {
		await fetchMcpTools(oauthState.mcp_url, token)
	} catch (err) {
		console.warn('Failed to introspect tools during OAuth callback:', err.message)
	}
	addMcpServer(oauthState.agent_id, { url: oauthState.mcp_url, token })
	await syncVoiceTools(oauthState.agent_id)
	return { agentId: oauthState.agent_id, redirectPath: `/agents/${oauthState.agent_id}/settings` }
}
