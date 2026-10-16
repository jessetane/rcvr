import crypto from 'crypto'
import db from '../db.js'
import { normalizePhone, isTestPhone, generateTestPhone, getPhoneNumberSid, assignNumberToTrunk } from '../phone.js'
import { VoiceProvider, ElevenLabsProvider, RetellProvider, getProvider } from '../voice/index.js'
import { getFormattedRecentHistory } from './interactions.js'
import { notifyChange } from '../events.js'
import { list as listNotes, formatNotesPrompt } from './notes.js'
import { getUsage, getTools, getMcpServers, getAgentMcpToken, getEscalationTarget } from '../agents.js'

export {
	VoiceProvider,
	ElevenLabsProvider,
	RetellProvider,
	getProvider,
	getProviderMetadata,
	setupOrMigrateAgent,
	startWebCall,
	handleAgentInitiation,
	handleIncomingVoiceCall
}

async function getProviderMetadata (name = 'retell') {
	const provider = getProvider(name)
	let voices = []
	try {
		voices = await provider.listVoices()
	} catch (err) {}
	const schema = provider.getSettingsSchema()
	const defaultVoiceId = process.env[provider.id === 'elevenlabs' ? 'ELEVENLABS_VOICE_ID' : 'RETELL_VOICE_ID'] || voices[0]?.id || null
	return {
		id: provider.id,
		voices,
		schema,
		default_voice_id: defaultVoiceId
	}
}

async function setupOrMigrateAgent (agent, newProviderName, sipConfig) {
	const oldProviderName = agent.voice_provider
	const effectiveProviderName = newProviderName || oldProviderName || 'retell'
	const providerChanged = newProviderName && newProviderName !== oldProviderName
	const newProvider = getProvider(effectiveProviderName)
	let currentAgentId = agent.voice_agent_id
	const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
	const webhookUrl = appUrl ? `${appUrl}/webhook/voice/${newProvider.id}` : undefined
	const inboundWebhookUrl = appUrl ? `${appUrl}/api/agents/${agent.id}/initiation` : undefined
	const mcpServers = agent.mcpServers !== undefined ? agent.mcpServers : (agent.id ? getMcpServers(agent.id) : [])
	const tools = agent.tools !== undefined ? agent.tools : (agent.id ? await getTools(agent.id) : {})
	const mcpToken = agent.mcpToken !== undefined ? agent.mcpToken : (agent.id ? getAgentMcpToken(agent.id) : null)
	if (currentAgentId && !providerChanged) {
		try {
			await newProvider.updateAgent(currentAgentId, {
				...agent,
				mcpServers,
				tools,
				mcpToken,
				webhook_url: webhookUrl
			})
			if (agent.phone && sipConfig) {
				await newProvider.linkSipNumber(currentAgentId, {
					...sipConfig,
					phone_number: agent.phone,
					inbound_webhook_url: inboundWebhookUrl
				}).catch(err => console.error('Failed to update phone number config:', err))
			}
			return { agentId: currentAgentId, providerName: effectiveProviderName }
		} catch (err) {
			const isNotFound = err.code === 404 || err.status === 404 || err.message?.includes('not_found') || err.message?.includes('not found')
			if (!isNotFound) throw err
			console.warn(`[Voice] Agent ${currentAgentId} not found at ${effectiveProviderName}. Re-creating from scratch...`)
			currentAgentId = null
		}
	}
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`${agent.voice_agent_id && providerChanged ? 'Migrating' : 'Setting up'} ${effectiveProviderName} agent...`)
	}
	const oldAgentId = agent.voice_agent_id
	currentAgentId = await newProvider.createAgent({
		...agent,
		mcpServers,
		tools,
		mcpToken,
		first_message: agent.first_message || 'After hours line, how can I help?',
		system_prompt: agent.system_prompt || 'You are a helpful after-hours line call operator',
		webhook_url: webhookUrl
	})
	if (agent.phone && sipConfig) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`Linking phone number ${agent.phone} to new agent ${currentAgentId}...`)
		}
		await newProvider.linkSipNumber(currentAgentId, {
			...sipConfig,
			phone_number: agent.phone,
			inbound_webhook_url: inboundWebhookUrl
		}).catch(err => console.error('Failed to link phone number to new agent:', err))
		if (providerChanged && sipConfig.trunkSid) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`Moving phone number ${agent.phone} to new trunk ${sipConfig.trunkSid}...`)
			}
			try {
				const phoneNumberSid = await getPhoneNumberSid(agent.phone)
				await assignNumberToTrunk(sipConfig.trunkSid, phoneNumberSid)
			} catch (err) {
				console.error('Failed to move phone number to new trunk:', err)
			}
		}
	}
	if (providerChanged && oldAgentId) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`Deleting old ${oldProviderName} agent (${oldAgentId})...`)
		}
		const oldProvider = getProvider(oldProviderName)
		await oldProvider.deleteAgent(oldAgentId, agent).catch(err => console.error('Failed to delete old agent:', err))
		if (agent.phone) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`Deleting phone number ${agent.phone} from old provider...`)
			}
			await oldProvider.deletePhoneNumber(agent.phone).catch(err => console.error('Failed to delete old phone number:', err))
		}
	}
	return { agentId: currentAgentId, providerName: effectiveProviderName }
}

async function startWebCall (agentId, { callerPhone = null, userId = null } = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	const providerName = agent.voice_provider || 'retell'
	const provider = getProvider(providerName)
	let voiceAgentId = agent.voice_agent_id
	if (!voiceAgentId && process.env[provider.apiKeyEnvName]) {
		const allMembers = db.prepare(`
			SELECT at.display_name as name, COALESCE(at.phone, '') as phone, at.email, at.description, at.on_call
			FROM agent_team at
			WHERE at.agent_id = ?
		`).all(agent.id)
		let parsedVoiceSettings = {}
		try {
			parsedVoiceSettings = typeof agent.voice_settings === 'string' ? JSON.parse(agent.voice_settings) : (agent.voice_settings || {})
		} catch (e) {}
		const setupRes = await setupOrMigrateAgent({
			...agent,
			voice_settings: parsedVoiceSettings,
			all_members: allMembers,
			on_call_members: allMembers.filter(m => m.on_call === 1)
		}, providerName)
		voiceAgentId = setupRes.agentId
		db.prepare(`UPDATE agents SET voice_agent_id = ?, updated_at = datetime('now') WHERE id = ?`).run(voiceAgentId, agent.id)
		agent.voice_agent_id = voiceAgentId
	}
	let simulatedPhone = null
	if (callerPhone) {
		try {
			const norm = normalizePhone(callerPhone)
			if (isTestPhone(norm)) simulatedPhone = norm
		} catch (e) {}
	}
	if (!simulatedPhone) {
		simulatedPhone = userId ? generateTestPhone(`${userId}:${agent.id}`) : generateTestPhone(agent.id)
	}
	let formattedHistory = ''
	try {
		formattedHistory = getFormattedRecentHistory(agent.id, simulatedPhone, { limit: 4 })
	} catch (e) {}
	const activeNotes = listNotes(agent.id)
	const formattedNotes = formatNotesPrompt(activeNotes)
	const dynamicVariables = {
		system__caller_id: simulatedPhone,
		caller_phone: simulatedPhone,
		caller_id: simulatedPhone,
		interaction_history: formattedHistory,
		team_notes: formattedNotes
	}
	const result = await provider.createWebCall(voiceAgentId || agent.id, { dynamic_variables: dynamicVariables })
	const convId = result.call_id || `web_voice_${crypto.randomBytes(12).toString('hex')}`
	let initialInteraction = null
	try {
		initialInteraction = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(convId)
		if (!initialInteraction) {
			initialInteraction = db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, ?, 'voice', 0, datetime('now'), datetime('now'))
				RETURNING *
			`).get(convId, agent.id, simulatedPhone)
		}
		notifyChange({ agentId: agent.id, interactionId: initialInteraction?.id })
	} catch (err) {
		console.warn('[WebCall] Could not record initial interaction:', err.message)
	}
	return {
		...result,
		id: initialInteraction?.id || null,
		interaction_id: initialInteraction?.id || null,
		agent_id: agent.id,
		channel: 'voice',
		billable: 0,
		caller_phone: simulatedPhone,
		dynamic_variables: dynamicVariables
	}
}

async function handleAgentInitiation (agentId, { headers = {}, rawBody = '', payload = {} } = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		return { status: 404, error: 'Agent not found' }
	}
	const providerName = (agent.voice_provider || 'retell').toLowerCase()
	const provider = getProvider(providerName)
	if (providerName === 'elevenlabs') {
		const expectedToken = getAgentMcpToken(agent.id)
		const authHeader = headers.authorization || ''
		if (authHeader !== `Bearer ${expectedToken}`) {
			return { status: 401, error: 'Unauthorized' }
		}
	} else {
		const signature = headers['x-retell-signature'] || ''
		if (!provider.verifySignature(rawBody, signature)) {
			return { status: 401, error: 'invalid signature' }
		}
	}
	const rawCaller = payload.caller_id ||
		payload.caller_phone ||
		payload.from_number ||
		payload.call_inbound?.from_number ||
		payload.user_id ||
		payload.from ||
		payload.dynamic_variables?.system__caller_id ||
		payload.dynamic_variables?.caller_id ||
		payload.dynamic_variables?.caller_phone ||
		payload.conversation_initiation_client_data?.dynamic_variables?.system__caller_id ||
		payload.metadata?.phone_call?.external_number ||
		headers['x-caller-phone'] ||
		null
	let callerPhone = rawCaller
	if (callerPhone) {
		try {
			callerPhone = normalizePhone(callerPhone)
		} catch (e) {
			callerPhone = null
		}
	}
	const isTest = isTestPhone(callerPhone) || isTestPhone(agent.phone)
	if (!isTest) {
		if (agent.status !== 'active') {
			return { status: 403, error: 'Agent is not active' }
		}
		const usage = await getUsage(agent)
		if (usage?.is_capped) {
			return { status: 403, error: 'Interaction limit reached' }
		}
	}
	let convId = payload.conversation_id ||
		payload.call_id ||
		payload.call?.call_id ||
		payload.call_sid ||
		payload.dynamic_variables?.system__conversation_id ||
		payload.dynamic_variables?.system__call_sid ||
		null
	if (!convId && providerName === 'elevenlabs' && agent.voice_agent_id) {
		try {
			const recentCalls = await provider.listCalls(agent.voice_agent_id)
			const inProgress = recentCalls?.filter(c => c.status === 'in-progress' || c.status === 'processing') || []
			for (const c of inProgress) {
				try {
					const details = await provider.getCall(c.conversation_id)
					const callPhone = details?.metadata?.phone_call?.external_number || details?.user_id || details?.metadata?.client_data?.dynamic_variables?.system__caller_id
					let normCallPhone = callPhone
					try { normCallPhone = normalizePhone(callPhone) } catch (e) {}
					if (callerPhone && (callPhone === callerPhone || normCallPhone === callerPhone)) {
						convId = c.conversation_id
						break
					}
				} catch (e) {}
			}
			if (!convId && inProgress.length === 1 && !callerPhone) {
				convId = inProgress[0].conversation_id
			}
		} catch (err) {
			console.warn('[ElevenLabs Initiation] Could not lookup active call ID:', err.message)
		}
	}
	if (!convId) {
		convId = `voice_${crypto.randomBytes(12).toString('hex')}`
	}
	let initialInteraction = null
	try {
		initialInteraction = db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(convId)
		if (!initialInteraction) {
			initialInteraction = db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, created_at, updated_at)
				VALUES (?, ?, ?, 'voice', datetime('now'), datetime('now'))
				RETURNING *
			`).get(convId, agent.id, callerPhone)
		}
		notifyChange({ agentId: agent.id, interactionId: initialInteraction?.id })
	} catch (err) {
		console.warn('[Voice Initiation] Could not record initial interaction:', err.message)
	}
	const formattedHistory = getFormattedRecentHistory(agent.id, callerPhone, { limit: 4, excludeId: initialInteraction?.id })
	const activeNotes = listNotes(agent.id)
	const formattedNotes = formatNotesPrompt(activeNotes)
	const dynamicVariables = {
		interaction_history: formattedHistory,
		team_notes: formattedNotes,
		system__caller_id: callerPhone || '',
		caller_phone: callerPhone || '',
		caller_id: callerPhone || ''
	}
	if (providerName === 'elevenlabs') {
		return {
			status: 200,
			data: {
				type: 'conversation_initiation_client_data',
				dynamic_variables: dynamicVariables
			}
		}
	}
	return {
		status: 200,
		data: {
			dynamic_variables: dynamicVariables,
			retell_llm_dynamic_variables: dynamicVariables
		}
	}
}

async function handleIncomingVoiceCall (payload = {}) {
	const rawTo = payload.To || payload.to || ''
	const rawFrom = payload.From || payload.from || ''
	let agentPhone = null
	try {
		agentPhone = normalizePhone(rawTo)
	} catch (e) {
		return '<Response><Say voice="Polly.Joanna">This service is currently unavailable.</Say><Hangup/></Response>'
	}
	const agent = db.prepare('SELECT * FROM agents WHERE phone = ?').get(agentPhone)
	if (!agent) {
		return '<Response><Say voice="Polly.Joanna">This service is currently unavailable. Please check the number and try again.</Say><Hangup/></Response>'
	}
	const isTest = isTestPhone(rawFrom) || isTestPhone(agentPhone)
	if (!isTest && agent.status !== 'active') {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[Voice Inbound] Agent ${agent.id} is ${agent.status}. Pausing inbound call operations.`)
		}
		return '<Response><Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say><Hangup/></Response>'
	}
	if (!isTest) {
		const usage = await getUsage(agent)
		if (usage?.is_capped) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[Voice Inbound] Agent ${agent.id} is capped (${usage.billable_interactions}/${usage.included_interactions}). Checking graceful degradation options...`)
			}
			const target = getEscalationTarget(agent.id, agent.emergency_phone)
			if (target?.phone) {
				if (!process.env.NODE_TEST_CONTEXT) {
					console.log(`[Voice Inbound] Forwarding capped call to ${target.phone} (Caller ID: ${agent.phone})`)
				}
				return `<Response><Dial callerId="${agent.phone}">${target.phone}</Dial></Response>`
			}
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[Voice Inbound] No on-call member or emergency phone for agent ${agent.id}. Returning unavailable message.`)
			}
			return '<Response><Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say><Hangup/></Response>'
		}
	}
	const provider = getProvider(agent.voice_provider || 'retell')
	const sipUri = provider?.sipUri || 'sip:sip.retellai.com;transport=tcp'
	return `<Response><Dial><Sip>${sipUri}</Sip></Dial></Response>`
}
