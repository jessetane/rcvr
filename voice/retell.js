import crypto from 'crypto'
import { normalizePhone } from '../phone.js'
import { VoiceProvider } from './base.js'

export { RetellProvider }

class RetellProvider extends VoiceProvider {
	id = 'retell'
	sipUri = 'sip:sip.retellai.com;transport=tcp'
	apiKeyEnvName = 'RETELL_API_KEY'
	voicesCache = null
	voicesCacheTime = 0

	getSettingsSchema () {
		return [
			{
				key: 'responsiveness',
				label: 'Responsiveness',
				type: 'slider',
				min: 0,
				max: 1,
				step: 0.05,
				default: 1.0,
				description: 'Controls how quickly the agent responds after the caller finishes speaking.'
			},
			{
				key: 'interruption_sensitivity',
				label: 'Interruption Sensitivity',
				type: 'slider',
				min: 0,
				max: 1,
				step: 0.05,
				default: 1.0,
				description: 'Controls how sensitive the agent is to caller interruptions.'
			},
			{
				key: 'enable_dynamic_voice_speed',
				label: 'Dynamic Voice Speed',
				type: 'checkbox',
				default: false,
				description: 'Automatically adjust speaking speed based on caller pacing.'
			},
			{
				key: 'enable_backchannel',
				label: 'Enable Backchanneling',
				type: 'checkbox',
				default: false,
				description: 'Agent makes natural listening sounds (e.g. "mhm", "yeah") while user speaks.'
			},
			{
				key: 'ambient_sound',
				label: 'Ambient Background Sound',
				type: 'select',
				default: '',
				options: [
					{ value: '', label: 'None' },
					{ value: 'coffee-shop', label: 'Coffee Shop' },
					{ value: 'convention-hall', label: 'Convention Hall' },
					{ value: 'summer-outdoor', label: 'Summer Outdoor' },
					{ value: 'building-construction', label: 'Building Construction' }
				],
				description: 'Adds realistic ambient background noise to phone calls.'
			}
		]
	}

	normalizeSpeed (v = 0) {
		const val = Math.max(-1, Math.min(1, Number(v) || 0))
		if (val < 0) return Number((1.0 + val * 0.5).toFixed(3))
		if (val > 0) return Number((1.0 + val * 1.0).toFixed(3))
		return 1.0
	}

	denormalizeSpeed (apiSpeed) {
		if (apiSpeed == null) return 0.0
		const num = Number(apiSpeed)
		if (Math.abs(num - 1.0) < 0.01) return 0.0
		if (num < 1.0) return Number(Math.max(-1, Math.min(0, (num - 1.0) / 0.5)).toFixed(2))
		return Number(Math.max(0, Math.min(1, (num - 1.0) / 1.0)).toFixed(2))
	}

	async pullAgentSettings (voiceAgentId) {
		const agent = await this.apiRequest(`https://api.retellai.com/get-agent/${voiceAgentId}`, 'GET')
		const voiceId = agent.voice_id || null
		const speed = this.denormalizeSpeed(agent.voice_speed)
		const settings = {}
		if (agent.responsiveness !== undefined && agent.responsiveness !== null) settings.responsiveness = Number(agent.responsiveness)
		if (agent.interruption_sensitivity !== undefined && agent.interruption_sensitivity !== null) settings.interruption_sensitivity = Number(agent.interruption_sensitivity)
		if (agent.enable_dynamic_voice_speed !== undefined && agent.enable_dynamic_voice_speed !== null) settings.enable_dynamic_voice_speed = Boolean(agent.enable_dynamic_voice_speed)
		if (agent.enable_backchannel !== undefined && agent.enable_backchannel !== null) settings.enable_backchannel = Boolean(agent.enable_backchannel)
		if (agent.ambient_sound !== undefined && agent.ambient_sound !== null) settings.ambient_sound = agent.ambient_sound || ''
		return {
			voice_id: voiceId,
			voice_speed: speed,
			voice_settings: settings
		}
	}

	async listVoices () {
		if (this.voicesCache && Date.now() - this.voicesCacheTime < 1800000) {
			return this.voicesCache
		}
		try {
			const res = await this.apiRequest('https://api.retellai.com/list-voices', 'GET')
			const list = (Array.isArray(res) ? res : (res?.voices || [])).filter(v => v.provider !== 'xai')
			const voices = list.map(v => ({
				id: v.voice_id,
				name: v.voice_name || v.voice_id,
				gender: v.gender || null,
				accent: v.accent || null,
				category: v.provider || 'retell',
				preview_url: v.preview_audio_url || null
			}))
			if (voices.length > 0) {
				this.voicesCache = voices
				this.voicesCacheTime = Date.now()
			}
			return voices
		} catch (err) {
			return this.voicesCache || []
		}
	}

	applyVoiceConfig (target, options = {}) {
		let voiceSettings = {}
		if (typeof options.voice_settings === 'string') {
			try { voiceSettings = JSON.parse(options.voice_settings) } catch (e) {}
		} else if (typeof options.voice_settings === 'object' && options.voice_settings !== null) {
			voiceSettings = options.voice_settings
		}
		const providerSettings = voiceSettings?.retell || {}
		const voiceId = options.voice_id || process.env.RETELL_VOICE_ID || 'cartesia-Cleo'
		if (voiceId) target.voice_id = voiceId
		if (options.voice_speed !== undefined && options.voice_speed !== null) {
			target.voice_speed = this.normalizeSpeed(options.voice_speed)
		}
		if (providerSettings.responsiveness !== undefined && providerSettings.responsiveness !== null && providerSettings.responsiveness !== '') {
			target.responsiveness = Number(providerSettings.responsiveness)
		}
		if (providerSettings.interruption_sensitivity !== undefined && providerSettings.interruption_sensitivity !== null && providerSettings.interruption_sensitivity !== '') {
			target.interruption_sensitivity = Number(providerSettings.interruption_sensitivity)
		}
		if (providerSettings.enable_dynamic_voice_speed !== undefined && providerSettings.enable_dynamic_voice_speed !== null) {
			target.enable_dynamic_voice_speed = Boolean(providerSettings.enable_dynamic_voice_speed)
		}
		if (providerSettings.enable_backchannel !== undefined && providerSettings.enable_backchannel !== null) {
			target.enable_backchannel = Boolean(providerSettings.enable_backchannel)
		}
		if (providerSettings.ambient_sound !== undefined && providerSettings.ambient_sound !== null) {
			target.ambient_sound = providerSettings.ambient_sound || null
		}
	}

	getAuthHeaders (apiKey) {
		return { 'Authorization': `Bearer ${apiKey}` }
	}

	getTimeSection (options) {
		const tz = options.timezone || 'America/New_York'
		return `## Current Date & Time\n- Current Local Time: {{current_time_${tz}}}\n- Use this real-time reference to accurately resolve relative dates like "today", "tomorrow", "this Friday", or "next Wednesday".`
	}

	verifySignature (rawBody, signature) {
		let secret = process.env.RETELL_WEBHOOK_SECRET
		if (!secret) {
			try {
				secret = this.getApiKey()
			} catch (e) {
				return Boolean(process.env.NODE_TEST_CONTEXT)
			}
		}
		if (!secret) {
			return Boolean(process.env.NODE_TEST_CONTEXT)
		}
		if (!signature) return false
		const parts = Object.fromEntries(signature.split(',').map(p => p.split('=')))
		const timestamp = parts.v
		const hash = parts.d
		if (!timestamp || !hash) return false
		const tolerance = 5 * 60 * 1000
		const diff = Math.abs(Date.now() - Number(timestamp))
		if (diff > tolerance) return false
		const rawBodyStr = rawBody.toString('utf8')
		const contentToSign = rawBodyStr + timestamp
		const hmac = crypto.createHmac('sha256', secret)
		hmac.update(contentToSign)
		const expected = hmac.digest('hex')
		try {
			return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(expected))
		} catch (err) {
			return false
		}
	}

	normalizePayload (payload) {
		const call = payload.call || payload
		const rawTurns = call.transcript_with_tool_calls || call.transcript_object || []
		const turns = []
		if (Array.isArray(rawTurns)) {
			const toolResultsMap = new Map()
			for (const t of rawTurns) {
				if (t.role === 'tool_call_result' && t.tool_call_id) {
					let resVal = t.content
					try {
						resVal = JSON.parse(resVal)
					} catch (e) {}
					toolResultsMap.set(t.tool_call_id, resVal)
				}
			}
			for (const t of rawTurns) {
				if (t.role === 'tool_call_result') {
					continue
				}
				if (t.role === 'tool_call_invocation') {
					let args = t.arguments
					try {
						if (typeof args === 'string') args = JSON.parse(args)
					} catch (e) {}
					const resultVal = toolResultsMap.get(t.tool_call_id) ?? null
					const timeOffset = Number(t.time_sec ?? t.time_offset ?? 0)
					turns.push({
						type: 'tool_call',
						role: 'tool',
						toolName: t.name,
						toolArgs: args,
						toolResult: resultVal,
						timeOffset
					})
					continue
				}
				const timeOffset = Number(
					t.words?.[0]?.start ??
					(t.words?.[0]?.start_ms != null ? t.words[0].start_ms / 1000 : null) ??
					(t.time_sec != null ? t.time_sec : null) ??
					0
				) || 0
				const rawRole = (t.role || 'agent').toLowerCase()
				const role = (rawRole === 'user' || rawRole === 'caller' || rawRole === 'patient') ? 'user' : 'agent'
				const content = t.content || t.message
				if (content) {
					turns.push({
						type: 'text',
						role,
						content,
						timeOffset
					})
				}
			}
		}
		return {
			callId: call.call_id,
			interactionId: call.retell_llm_dynamic_variables?.interaction_id || call.dynamic_variables?.interaction_id || null,
			agentId: call.agent_id || payload.agent_id || null,
			callerPhone: call.from_number || call.retell_llm_dynamic_variables?.caller_phone || call.retell_llm_dynamic_variables?.system__caller_id || call.dynamic_variables?.caller_phone || null,
			durationSeconds: call.duration_ms != null ? call.duration_ms / 1000 : 0,
			terminationReason: call.disconnection_reason,
			transcript: call.transcript,
			turns,
			rawTurns,
			raw: payload
		}
	}

	async buildTools (options) {
		const tools = [{
			type: 'end_call',
			name: 'end_call'
		}]
		let transferPrompt = 'Transfer Destinations:\n'
		const destinations = []
		if (options.on_call_members && options.on_call_members.length > 0) {
			for (const member of options.on_call_members) {
				destinations.push(`- If the caller asks to speak with ${member.name} or requests an on-call team member, use ${member.phone}.`)
			}
		}
		if (options.emergency_phone) {
			destinations.push(`- If the caller is experiencing an emergency or requires immediate attention, use ${options.emergency_phone}.`)
		}
		if (destinations.length > 0) {
			transferPrompt += destinations.join('\n')
			tools.push({
				type: 'transfer_call',
				name: 'transfer_to_number',
				transfer_destination: {
					type: 'inferred',
					prompt: transferPrompt
				},
				transfer_option: {
					type: 'cold_transfer',
					cold_transfer_mode: 'sip_refer'
				}
			})
		}
		let customTools = options.tools || {}
		if (typeof customTools === 'string') {
			try { customTools = JSON.parse(customTools) } catch (e) { customTools = {} }
		}
		for (const tool of Object.values(customTools)) {
			if (!tool || typeof tool !== 'object' || !tool.name) continue
			tools.push({
				type: 'mcp',
				mcp_id: tool.serverId,
				name: tool.name,
				description: tool.description || '',
				speak_after_execution: true
			})
		}
		return tools
	}

	buildMcps (options) {
		const servers = options.mcpServers || []
		return servers.map(server => ({
			id: server.id,
			name: server.name || 'mcp',
			url: server.url,
			headers: {
				...(server.token ? { Authorization: `Bearer ${server.token}` } : {}),
				'x-caller-phone': '{{caller_phone}}'
			}
		}))
	}

	async createAgent (options = {}) {
		const [systemPrompt, generalTools] = await Promise.all([
			this.buildSystemPrompt(options),
			this.buildTools(options)
		])
		const llm = await this.apiRequest('https://api.retellai.com/create-retell-llm', 'POST', {
			general_prompt: systemPrompt,
			begin_message: this.buildFirstMessage(options),
			model: options.model || process.env.RETELL_MODEL || 'gemini-2.5-flash',
			start_speaker: 'agent',
			general_tools: generalTools,
			mcps: this.buildMcps(options)
		})
		const agentBody = {
			agent_name: options.name,
			response_engine: {
				type: 'retell-llm',
				llm_id: llm.llm_id
			}
		}
		this.applyVoiceConfig(agentBody, options)
		if (options.max_call_duration_seconds) {
			agentBody.max_call_duration_ms = options.max_call_duration_seconds * 1000
		}
		if (options.webhook_url) {
			agentBody.webhook_url = options.webhook_url
			agentBody.webhook_events = ['call_analyzed']
		}
		const agent = await this.apiRequest('https://api.retellai.com/create-agent', 'POST', agentBody)
		return agent.agent_id
	}

	async updateAgent (agentId, config) {
		const agent = await this.apiRequest(`https://api.retellai.com/get-agent/${agentId}`, 'GET')
		const llmId = agent.response_engine?.llm_id || agent.llm_id
		const [systemPrompt, generalTools] = await Promise.all([
			this.buildSystemPrompt(config),
			this.buildTools(config)
		])
		const llmUpdate = {
			begin_message: this.buildFirstMessage(config),
			general_prompt: systemPrompt,
			general_tools: generalTools,
			mcps: this.buildMcps(config)
		}
		const model = config.model || process.env.RETELL_MODEL
		if (model) llmUpdate.model = model
		await this.apiRequest(`https://api.retellai.com/update-retell-llm/${llmId}`, 'PATCH', llmUpdate)
		const agentBody = {}
		if (config.name) agentBody.agent_name = config.name
		this.applyVoiceConfig(agentBody, config)
		if (config.max_call_duration_seconds) {
			agentBody.max_call_duration_ms = config.max_call_duration_seconds * 1000
		}
		if (config.webhook_url) {
			agentBody.webhook_url = config.webhook_url
			agentBody.webhook_events = ['call_analyzed']
		}
		if (Object.keys(agentBody).length > 0) {
			await this.apiRequest(`https://api.retellai.com/update-agent/${agentId}`, 'PATCH', agentBody)
		}
	}

	async deleteAgent (agentId) {
		let llmId = null
		try {
			const agent = await this.apiRequest(`https://api.retellai.com/get-agent/${agentId}`, 'GET')
			llmId = agent?.response_engine?.llm_id || agent?.llm_id
		} catch (err) {}
		await this.apiRequest(`https://api.retellai.com/delete-agent/${agentId}`, 'DELETE')
		if (llmId) {
			await this.apiRequest(`https://api.retellai.com/delete-retell-llm/${llmId}`, 'DELETE').catch(() => {})
		}
	}

	async linkSipNumber (agentId, sipConfig) {
		const payload = {
			phone_number: sipConfig.phone_number,
			termination_uri: sipConfig.termination_uri,
			inbound_agents: [{ agent_id: agentId, weight: 1.0 }],
			outbound_agents: [{ agent_id: agentId, weight: 1.0 }],
			sip_outbound_trunk_config: {
				termination_uri: sipConfig.termination_uri,
				auth_username: sipConfig.username,
				auth_password: sipConfig.password,
				transport: 'TCP'
			}
		}
		if (sipConfig.inbound_webhook_url) {
			payload.inbound_webhook_url = sipConfig.inbound_webhook_url
		}
		try {
			await this.apiRequest('https://api.retellai.com/import-phone-number', 'POST', payload)
		} catch (err) {
			if (err.message && err.message.includes('already exists')) {
				const updatePayload = {
					termination_uri: sipConfig.termination_uri,
					inbound_agents: [{ agent_id: agentId, weight: 1.0 }],
					outbound_agents: [{ agent_id: agentId, weight: 1.0 }],
					sip_outbound_trunk_config: {
						termination_uri: sipConfig.termination_uri,
						auth_username: sipConfig.username,
						auth_password: sipConfig.password,
						transport: 'TCP'
					}
				}
				if (sipConfig.inbound_webhook_url) {
					updatePayload.inbound_webhook_url = sipConfig.inbound_webhook_url
				}
				await this.apiRequest(`https://api.retellai.com/update-phone-number/${encodeURIComponent(sipConfig.phone_number)}`, 'PATCH', updatePayload)
			} else {
				throw err
			}
		}
		return true
	}

	async deletePhoneNumber (phoneNumber) {
		await this.apiRequest(`https://api.retellai.com/delete-phone-number/${encodeURIComponent(phoneNumber)}`, 'DELETE')
	}

	async listCalls (agentId) {
		const data = await this.apiRequest('https://api.retellai.com/v3/list-calls', 'POST', {
			filter_criteria: { agent_id: [agentId] }
		})
		return data.items || data
	}

	async getCall (callId) {
		return await this.apiRequest(`https://api.retellai.com/v2/get-call/${callId}`, 'GET')
	}

	async findActiveCallId (voiceAgentId, callerPhone) {
		if (!voiceAgentId) return null
		const recentCalls = await this.listCalls(voiceAgentId)
		const inProgress = recentCalls?.filter(c => c.call_status === 'ongoing' || c.call_status === 'registered') || []
		for (const c of inProgress) {
			try {
				const callPhone = c.from_number || c.caller_phone || c.retell_llm_dynamic_variables?.caller_phone
				let normCallPhone = callPhone
				try { normCallPhone = normalizePhone(callPhone) } catch (e) {}
				if (callerPhone && (callPhone === callerPhone || normCallPhone === callerPhone)) {
					return c.call_id || null
				}
			} catch (e) {}
		}
		if (inProgress.length === 1 && !callerPhone) {
			return inProgress[0].call_id || null
		}
		return null
	}

	isCallDone (callData) {
		return callData?.call_status === 'ended' || callData?.call_status === 'error'
	}

	isCallInProgress (callData) {
		return callData?.call_status === 'ongoing' || callData?.call_status === 'registered'
	}

	formatInitiationResponse (dynamicVariables) {
		return {
			dynamic_variables: dynamicVariables,
			retell_llm_dynamic_variables: dynamicVariables
		}
	}

	async createWebCall (agentId, options = {}) {
		const key = process.env.RETELL_API_KEY
		if (!key) {
			const mockCallId = `call_mock_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
			return {
				provider: 'retell',
				call_id: mockCallId,
				access_token: `mock_access_token_${mockCallId}`,
				mock: true
			}
		}
		const body = {
			agent_id: agentId
		}
		if (options.dynamic_variables) {
			body.retell_llm_dynamic_variables = options.dynamic_variables
		}
		const data = await this.apiRequest('https://api.retellai.com/v3/create-web-call', 'POST', body)
		return {
			provider: 'retell',
			call_id: data.call_id,
			access_token: data.access_token,
			transport: data.transport,
			ice_servers: data.ice_servers,
			url: data.url
		}
	}
}
