import crypto from 'crypto'
import { request, getAppName } from '../util.js'
import { normalizePhone } from '../phone.js'
import { VoiceProvider } from './base.js'

export { ElevenLabsProvider }

class ElevenLabsProvider extends VoiceProvider {
	id = 'elevenlabs'
	sipUri = 'sip:sip.rtc.elevenlabs.io;transport=tcp'
	apiKeyEnvName = 'ELEVENLABS_API_KEY'
	voicesCache = null
	voicesCacheTime = 0

	getSettingsSchema () {
		return [
			{
				key: 'stability',
				label: 'Stability',
				type: 'slider',
				min: 0,
				max: 1,
				step: 0.05,
				default: 0.5,
				description: 'Higher values make speech steady and predictable; lower values increase emotional variety.'
			},
			{
				key: 'similarity_boost',
				label: 'Similarity Boost',
				type: 'slider',
				min: 0,
				max: 1,
				step: 0.05,
				default: 0.8,
				description: 'Enhances voice clarity and likeness to the original voice recording.'
			},
			{
				key: 'style',
				label: 'Style Exaggeration',
				type: 'slider',
				min: 0,
				max: 1,
				step: 0.05,
				default: 0.0,
				description: 'Amplifies speaker emotion and vocal style.'
			}
		]
	}

	normalizeSpeed (v = 0) {
		const val = Math.max(-1, Math.min(1, Number(v) || 0))
		if (val < 0) return Number((1.0 + val * 0.3).toFixed(3))
		if (val > 0) return Number((1.0 + val * 0.2).toFixed(3))
		return 1.0
	}

	denormalizeSpeed (apiSpeed) {
		if (apiSpeed == null) return 0.0
		const num = Number(apiSpeed)
		if (Math.abs(num - 1.0) < 0.01) return 0.0
		if (num < 1.0) return Number(Math.max(-1, Math.min(0, (num - 1.0) / 0.3)).toFixed(2))
		return Number(Math.max(0, Math.min(1, (num - 1.0) / 0.2)).toFixed(2))
	}

	async pullAgentSettings (voiceAgentId) {
		const agent = await this.apiRequest(`https://api.elevenlabs.io/v1/convai/agents/${voiceAgentId}`, 'GET')
		const tts = agent.conversation_config?.tts || {}
		const voiceId = tts.voice_id || null
		const speed = this.denormalizeSpeed(tts.speed)
		const settings = {}
		if (tts.stability !== undefined && tts.stability !== null) settings.stability = Number(tts.stability)
		if (tts.similarity_boost !== undefined && tts.similarity_boost !== null) settings.similarity_boost = Number(tts.similarity_boost)
		if (tts.style !== undefined && tts.style !== null) settings.style = Number(tts.style)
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
		let list = []
		try {
			const res = await this.apiRequest('https://api.elevenlabs.io/v1/voices', 'GET')
			list = Array.isArray(res?.voices) ? res.voices : (Array.isArray(res) ? res : [])
		} catch (err) {}
		if (list.length === 0) {
			try {
				const publicRes = await request('https://api.elevenlabs.io/v1/voices')
				const publicData = await publicRes.json()
				list = Array.isArray(publicData?.voices) ? publicData.voices : []
			} catch (e) {}
		}
		const voices = list.map(v => ({
			id: v.voice_id,
			name: v.name?.split(' - ')[0] || v.name || v.voice_id,
			gender: v.labels?.gender || null,
			accent: v.labels?.accent || null,
			category: v.category || 'elevenlabs',
			preview_url: v.preview_url || null
		}))
		if (voices.length > 0) {
			this.voicesCache = voices
			this.voicesCacheTime = Date.now()
		}
		return voices
	}

	buildTtsConfig (options = {}) {
		let voiceSettings = {}
		if (typeof options.voice_settings === 'string') {
			try { voiceSettings = JSON.parse(options.voice_settings) } catch (e) {}
		} else if (typeof options.voice_settings === 'object' && options.voice_settings !== null) {
			voiceSettings = options.voice_settings
		}
		const providerSettings = voiceSettings?.elevenlabs || {}
		const voiceId = options.voice_id || process.env.ELEVENLABS_VOICE_ID
		const tts = {}
		if (voiceId) tts.voice_id = voiceId
		if (options.voice_speed !== undefined && options.voice_speed !== null) {
			tts.speed = this.normalizeSpeed(options.voice_speed)
		}
		if (providerSettings.stability !== undefined && providerSettings.stability !== null && providerSettings.stability !== '') {
			tts.stability = Number(providerSettings.stability)
		}
		if (providerSettings.similarity_boost !== undefined && providerSettings.similarity_boost !== null && providerSettings.similarity_boost !== '') {
			tts.similarity_boost = Number(providerSettings.similarity_boost)
		}
		if (providerSettings.style !== undefined && providerSettings.style !== null && providerSettings.style !== '') {
			tts.style = Number(providerSettings.style)
		}
		return Object.keys(tts).length > 0 ? tts : null
	}

	getAuthHeaders (apiKey) {
		return { 'xi-api-key': apiKey }
	}

	getTimeSection () {
		return `## Current Date & Time\n- Current UTC Time: {{system__time_utc}}\n- Current Local Time: {{system__time}}\n- Use this real-time reference to accurately resolve relative dates like "today", "tomorrow", "this Friday", or "next Wednesday".`
	}

	verifySignature (rawBody, signature) {
		const secret = process.env.ELEVENLABS_WEBHOOK_SECRET
		if (!secret) {
			return Boolean(process.env.NODE_TEST_CONTEXT)
		}
		if (!signature) return false
		const parts = Object.fromEntries(signature.split(',').map(p => p.split('=')))
		const timestamp = parts.t
		const hash = parts.v0
		if (!timestamp || !hash) return false
		const tolerance = 5 * 60 * 1000
		if (Math.abs(Date.now() - Number(timestamp) * 1000) > tolerance) {
			return false
		}
		const hmac = crypto.createHmac('sha256', secret)
		hmac.update(`${timestamp}.${rawBody}`)
		const expected = hmac.digest('hex')
		try {
			return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(expected, 'hex'))
		} catch (err) {
			return false
		}
	}

	normalizePayload (payload) {
		const data = payload.data || payload
		const rawTranscript = data.transcript || []
		const turns = []
		if (Array.isArray(rawTranscript)) {
			const toolResultsMap = new Map()
			for (const t of rawTranscript) {
				if (Array.isArray(t.tool_results)) {
					for (const tr of t.tool_results) {
						const val = tr.result_value || tr.result || null
						if (tr.request_id) toolResultsMap.set(tr.request_id, val)
						if (tr.tool_name) toolResultsMap.set(tr.tool_name, val)
					}
				}
			}
			for (const t of rawTranscript) {
				const timeOffset = Number(t.time_in_call_secs ?? t.time_offset ?? 0) || 0
				const rawRole = (t.role || 'agent').toLowerCase()
				const role = (rawRole === 'user' || rawRole === 'caller' || rawRole === 'patient') ? 'user' : 'agent'
				const msg = t.message || t.content
				if (msg) {
					turns.push({
						type: 'text',
						role,
						content: msg,
						timeOffset
					})
				}
				if (Array.isArray(t.tool_calls) && t.tool_calls.length > 0) {
					for (const tc of t.tool_calls) {
						let resultVal = (tc.request_id && toolResultsMap.get(tc.request_id)) || (tc.tool_name && toolResultsMap.get(tc.tool_name)) || null
						if (!resultVal && t.tool_results) {
							const resObj = t.tool_results.find(r => r.request_id === tc.request_id || r.tool_name === tc.tool_name)
							resultVal = resObj?.result_value || resObj?.result || null
						}
						turns.push({
							type: 'tool_call',
							role: 'tool',
							toolName: tc.tool_name,
							toolArgs: tc.params_as_json || tc.args || tc.parameters,
							toolResult: resultVal,
							timeOffset
						})
					}
				}
			}
		}
		return {
			callId: data.conversation_id,
			interactionId: data.conversation_initiation_client_data?.dynamic_variables?.interaction_id || data.metadata?.client_data?.dynamic_variables?.interaction_id || null,
			agentId: data.agent_id || payload.agent_id || null,
			callerPhone: data.metadata?.phone_call?.external_number || data.conversation_initiation_client_data?.dynamic_variables?.caller_phone || data.metadata?.client_data?.dynamic_variables?.caller_phone || data.metadata?.client_data?.dynamic_variables?.system__caller_id || data.user_id || null,
			durationSeconds: data.metadata?.call_duration_secs ?? data.call_duration_secs ?? 0,
			terminationReason: data.metadata?.termination_reason || null,
			transcript: this.buildTranscript(data.transcript || []),
			turns,
			rawTurns: data.transcript || [],
			raw: payload
		}
	}

	buildTranscript (messages) {
		if (!Array.isArray(messages)) return null
		return messages
			.filter(m => m.message || m.content)
			.map(m => `${m.role}: ${m.message || m.content}`)
			.join('\n')
	}

	buildBuiltInTools (options) {
		const tools = {
			end_call: {
				name: 'end_call',
				params: { system_tool_type: 'end_call' }
			}
		}
		const transfers = []
		if (options.on_call_members && options.on_call_members.length > 0) {
			for (const member of options.on_call_members) {
				transfers.push({
					condition: `The caller asks to speak with ${member.name} or requests to be connected to an on-call team member.`,
					transfer_type: 'sip_refer',
					transfer_destination: {
						type: 'phone',
						phone_number: member.phone
					}
				})
			}
		}
		if (options.emergency_phone) {
			transfers.push({
				condition: `The caller is experiencing an emergency or requires immediate attention. Transfer to the emergency line at ${options.emergency_phone}.`,
				transfer_type: 'sip_refer',
				transfer_destination: {
					type: 'phone',
					phone_number: options.emergency_phone
				}
			})
		}
		if (transfers.length > 0) {
			tools.transfer_to_number = {
				name: 'transfer_to_number',
				params: {
					system_tool_type: 'transfer_to_number',
					transfers
				}
			}
		}
		return tools
	}

	async syncMcpServers (options) {
		const dbId = options.id
		if (!dbId) return {}
		const servers = options.desiredServers !== undefined ? options.desiredServers : (options.mcpServers || [])
		const workspaceServers = await this.apiRequest('https://api.elevenlabs.io/v1/convai/mcp-servers', 'GET').catch(() => [])
		const existingServers = Array.isArray(workspaceServers) ? workspaceServers : (workspaceServers?.mcp_servers || workspaceServers?.servers || [])
		const serverMap = {}
		for (const server of servers) {
			const serverName = `mcp_${dbId}_${server.id}`
			const desiredTransport = (server.transport && server.transport.toUpperCase() === 'SSE') || server.url.includes('/sse') ? 'SSE' : 'STREAMABLE_HTTP'
			let mcpServer = existingServers.find(s => s.name === serverName || s.config?.name === serverName)
			if (mcpServer && mcpServer.config?.transport && mcpServer.config.transport !== desiredTransport) {
				const oldId = mcpServer.mcp_server_id || mcpServer.id
				if (oldId) {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/mcp-servers/${oldId}`, 'DELETE').catch(() => {})
				}
				mcpServer = null
			}
			const requestHeaders = {}
			if (server.token) {
				requestHeaders['Authorization'] = `Bearer ${server.token}`
			}
			requestHeaders['x-caller-phone'] = '{{caller_phone}}'
			if (!mcpServer) {
				try {
					mcpServer = await this.apiRequest('https://api.elevenlabs.io/v1/convai/mcp-servers', 'POST', {
						config: {
							url: server.url,
							name: serverName,
							transport: desiredTransport,
							request_headers: requestHeaders
						},
						approval_policy: 'auto_approve_all'
					})
				} catch (err) {
					continue
				}
			} else {
				const mcpServerId = mcpServer?.mcp_server_id || mcpServer?.id
				if (mcpServerId) {
					try {
						await this.apiRequest(`https://api.elevenlabs.io/v1/convai/mcp-servers/${mcpServerId}`, 'PATCH', {
							config: {
								url: server.url,
								name: serverName,
								request_headers: requestHeaders
							}
						})
					} catch (err) {}
				}
			}
			const mcpServerId = mcpServer?.mcp_server_id || mcpServer?.id
			if (!mcpServerId) {
				continue
			}
			try {
				await this.apiRequest(`https://api.elevenlabs.io/v1/convai/mcp-servers/${mcpServerId}/approval-policy`, 'PATCH', {
					approval_policy: 'auto_approve_all'
				})
			} catch (err) {}
			serverMap[server.id] = { id: mcpServerId, name: serverName }
		}
		const activeNames = servers.map(s => `mcp_${dbId}_${s.id}`)
		for (const oldServer of existingServers) {
			const sName = oldServer.name || oldServer.config?.name
			if (sName && sName.startsWith(`mcp_${dbId}_`) && !activeNames.includes(sName)) {
				const oldId = oldServer.mcp_server_id || oldServer.id
				if (oldId) {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/mcp-servers/${oldId}`, 'DELETE').catch(() => {})
				}
			}
		}
		return serverMap
	}

	async syncMcpTools (options, serverMap = {}) {
		const dbId = options.id
		if (!dbId) return []
		const customTools = options.desiredTools !== undefined ? options.desiredTools : (options.tools || {})
		const toolsResponse = await this.apiRequest('https://api.elevenlabs.io/v1/convai/tools', 'GET').catch(() => ({ tools: [] }))
		const existingTools = toolsResponse?.tools || []
		const toolIds = []
		const toolList = Array.isArray(customTools) ? customTools : Object.values(customTools)
		for (const tool of toolList) {
			const server = serverMap[tool.serverId]
			if (!server) continue
			const mcpServerId = server.id
			const mcpServerName = server.name
			const toolPayload = {
				tool_config: {
					type: 'mcp',
					name: tool.name,
					description: tool.description || tool.name,
					integration_type: 'mcp_server',
					mcp_server_id: mcpServerId,
					mcp_server_name: mcpServerName,
					mcp_tool_name: tool.name,
					mcp_tool_description: tool.description || tool.name,
					approval_policy: 'auto_approve_all'
				}
			}
			let existing = existingTools.find(t => {
				const cfg = t.tool_config
				if (cfg?.type !== 'mcp') return false
				return cfg.mcp_tool_name === tool.name && (cfg.mcp_server_id === mcpServerId || cfg.mcp_server_name === mcpServerName)
			})
			let toolId = existing?.id
			if (!toolId) {
				try {
					const created = await this.apiRequest('https://api.elevenlabs.io/v1/convai/tools', 'POST', toolPayload)
					toolId = created.id
				} catch (err) {
					continue
				}
			} else {
				try {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/tools/${toolId}`, 'PATCH', toolPayload)
				} catch (err) {}
			}
			if (toolId && !toolIds.includes(toolId)) {
				toolIds.push(toolId)
			}
		}
		for (const oldTool of existingTools) {
			const cfg = oldTool.tool_config
			if (cfg?.type === 'mcp' && cfg.mcp_server_name && cfg.mcp_server_name.startsWith(`mcp_${dbId}_`)) {
				if (!toolIds.includes(oldTool.id)) {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/tools/${oldTool.id}`, 'DELETE').catch(() => {})
				}
			}
		}
		return toolIds
	}

	async ensureWebhook (url) {
		if (!url) return null
		try {
			const data = await this.apiRequest('https://api.elevenlabs.io/v1/workspace/webhooks', 'GET')
			const match = data.webhooks?.find(w => w.webhook_url === url)
			if (match) return match.webhook_id
			const created = await this.apiRequest('https://api.elevenlabs.io/v1/workspace/webhooks', 'POST', {
				settings: {
					name: getAppName(),
					webhook_url: url,
					auth_type: 'hmac'
				}
			})
			if (created.webhook_secret && !process.env.NODE_TEST_CONTEXT) {
				console.log(`\nIMPORTANT: New ElevenLabs webhook created!`)
				console.log(`Please set ELEVENLABS_WEBHOOK_SECRET="${created.webhook_secret}" in your .env file.\n`)
			}
			return created.webhook_id
		} catch (err) {
			return null
		}
	}

	async applyWebhookConfig (webhookUrl, body, options = {}) {
		const webhookId = await this.ensureWebhook(webhookUrl)
		if (!body.platform_settings) body.platform_settings = {}
		if (!body.platform_settings.workspace_overrides) body.platform_settings.workspace_overrides = {}
		if (webhookId) {
			body.platform_settings.workspace_overrides.webhooks = {
				post_call_webhook_id: webhookId,
				events: ['transcript']
			}
		}
		const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
		if (appUrl && options.id && options.mcpToken) {
			body.platform_settings.workspace_overrides.conversation_initiation_client_data_webhook = {
				url: `${appUrl}/api/agents/${options.id}/initiation`,
				request_headers: {
					Authorization: `Bearer ${options.mcpToken}`
				}
			}
			body.platform_settings.workspace_overrides.enable_conversation_initiation_client_data_from_webhook = true
		}
	}

	async createAgent (options = {}) {
		const serverMap = await this.syncMcpServers(options)
		const toolIds = await this.syncMcpTools(options, serverMap)
		const systemPrompt = await this.buildSystemPrompt(options)
		const mcpServerIds = Object.values(serverMap).map(s => s.id)
		const promptConfig = {
			prompt: systemPrompt,
			built_in_tools: this.buildBuiltInTools(options),
			tool_ids: toolIds,
			mcp_server_ids: mcpServerIds,
			timezone: options.timezone || 'America/New_York'
		}
		const llm = options.model || process.env.ELEVENLABS_MODEL || 'gemini-2.5-flash'
		if (llm) promptConfig.llm = llm
		const body = {
			name: options.name,
			conversation_config: {
				agent: {
					first_message: this.buildFirstMessage(options),
					prompt: promptConfig
				}
			}
		}
		const tts = this.buildTtsConfig(options)
		if (tts) body.conversation_config.tts = tts
		if (options.max_call_duration_seconds) {
			body.conversation_config.conversation = { max_duration_seconds: options.max_call_duration_seconds }
		}
		await this.applyWebhookConfig(options.webhook_url, body, options)
		const data = await this.apiRequest('https://api.elevenlabs.io/v1/convai/agents/create', 'POST', body)
		return data.agent_id
	}

	async updateAgent (agentId, config) {
		const serverMap = await this.syncMcpServers(config)
		const toolIds = await this.syncMcpTools(config, serverMap)
		const systemPrompt = await this.buildSystemPrompt(config)
		const mcpServerIds = Object.values(serverMap).map(s => s.id)
		const promptConfig = {
			prompt: systemPrompt,
			built_in_tools: this.buildBuiltInTools(config),
			tool_ids: toolIds,
			mcp_server_ids: mcpServerIds,
			timezone: config.timezone || 'America/New_York'
		}
		const llm = config.model || process.env.ELEVENLABS_MODEL
		if (llm) promptConfig.llm = llm
		const body = {
			name: config.name,
			conversation_config: {
				agent: {
					first_message: this.buildFirstMessage(config),
					prompt: promptConfig
				}
			}
		}
		const tts = this.buildTtsConfig(config)
		if (tts) body.conversation_config.tts = tts
		if (config.max_call_duration_seconds) {
			body.conversation_config.conversation = { max_duration_seconds: config.max_call_duration_seconds }
		}
		await this.applyWebhookConfig(config.webhook_url, body, config)
		await this.apiRequest(`https://api.elevenlabs.io/v1/convai/agents/${agentId}`, 'PATCH', body)
	}

	async deleteAgent (agentId, options = {}) {
		try {
			await this.apiRequest(`https://api.elevenlabs.io/v1/convai/agents/${agentId}`, 'DELETE')
		} catch (err) {
			if (err.code !== 404 && !err.message?.includes('not_found')) throw err
		}
		if (options.id) {
			await this.syncMcpTools({ id: options.id, desiredTools: [] }, {}).catch(() => {})
			await this.syncMcpServers({ id: options.id, desiredServers: [] }).catch(() => {})
		}
	}

	async linkSipNumber (agentId, sipConfig) {
		const data = await this.apiRequest('https://api.elevenlabs.io/v1/convai/phone-numbers/create', 'POST', {
			phone_number: sipConfig.phone_number,
			provider: 'sip_trunk',
			label: `SIP Number ${sipConfig.phone_number}`,
			termination_uri: sipConfig.termination_uri,
			sip_credentials: {
				username: sipConfig.username,
				password: sipConfig.password
			}
		})
		await this.apiRequest(`https://api.elevenlabs.io/v1/convai/phone-numbers/${data.phone_number_id}`, 'PATCH', {
			agent_id: agentId
		})
		return true
	}

	async deletePhoneNumber (phoneNumber) {
		const data = await this.apiRequest('https://api.elevenlabs.io/v1/convai/phone-numbers', 'GET')
		const list = Array.isArray(data) ? data : data.phone_numbers
		if (!list) return
		const match = list.find(n => n.phone_number === phoneNumber)
		if (match) {
			await this.apiRequest(`https://api.elevenlabs.io/v1/convai/phone-numbers/${match.phone_number_id}`, 'DELETE')
		}
	}

	async listCalls (agentId) {
		const data = await this.apiRequest(`https://api.elevenlabs.io/v1/convai/conversations?agent_id=${agentId}`, 'GET')
		return data.conversations
	}

	async getCall (callId) {
		return await this.apiRequest(`https://api.elevenlabs.io/v1/convai/conversations/${callId}`, 'GET')
	}

	async findActiveCallId (voiceAgentId, callerPhone) {
		if (!voiceAgentId) return null
		const recentCalls = await this.listCalls(voiceAgentId)
		const inProgress = recentCalls?.filter(c => c.status === 'in-progress' || c.status === 'processing') || []
		for (const c of inProgress) {
			try {
				const details = await this.getCall(c.conversation_id)
				const callPhone = details?.metadata?.phone_call?.external_number || details?.user_id || details?.metadata?.client_data?.dynamic_variables?.system__caller_id || details?.conversation_initiation_client_data?.dynamic_variables?.caller_phone
				let normCallPhone = callPhone
				try { normCallPhone = normalizePhone(callPhone) } catch (e) {}
				if (callerPhone && (callPhone === callerPhone || normCallPhone === callerPhone)) {
					return c.conversation_id || null
				}
			} catch (e) {}
		}
		if (inProgress.length === 1 && !callerPhone) {
			return inProgress[0].conversation_id || null
		}
		return null
	}

	isCallDone (callData) {
		return callData?.status === 'done' || callData?.status === 'failed'
	}

	isCallInProgress (callData) {
		return callData?.status === 'in-progress' || callData?.status === 'processing'
	}

	formatInitiationResponse (dynamicVariables) {
		const clientVars = Object.fromEntries(
			Object.entries(dynamicVariables || {}).filter(([k]) => !k.startsWith('system__'))
		)
		return {
			type: 'conversation_initiation_client_data',
			dynamic_variables: clientVars
		}
	}

	async createWebCall (agentId) {
		const key = process.env.ELEVENLABS_API_KEY
		if (!key) {
			return {
				provider: 'elevenlabs',
				signed_url: `wss://mock.elevenlabs.io/v1/convai/conversation?agent_id=${agentId}&mock_token=1`,
				mock: true
			}
		}
		const data = await this.apiRequest(`https://api.elevenlabs.io/v1/convai/conversation/get-signed-url?agent_id=${agentId}`, 'GET')
		return {
			provider: 'elevenlabs',
			signed_url: data.signed_url
		}
	}
}
