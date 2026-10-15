import crypto from 'crypto'
import db from '../db.js'
import { request, getAppName, resolveTemplate } from '../util.js'
import { normalizePhone, isTestPhone } from '../phone.js'
import { getTools, getMcpServers, getAgentMcpToken } from '../mcp/index.js'
import { getFormattedRecentHistory } from './interactions.js'
import { notifyChange } from '../events.js'
import { list as listNotes, formatNotesPrompt } from './notes.js'
import { getUsage } from './agents.js'

export {
	VoiceProvider,
	ElevenLabsProvider,
	RetellProvider,
	getProvider,
	getProviderMetadata,
	setupOrMigrateAgent,
	startWebCall,
	handleIncomingVoiceCall
}

class VoiceProvider {
	apiKeyEnvName = null

	async listVoices () {
		return []
	}

	getSettingsSchema () {
		return []
	}

	normalizeSpeed (speedVal) {
		return 1.0
	}

	getApiKey () {
		const key = process.env[this.apiKeyEnvName]
		if (!key) throw new Error(`${this.apiKeyEnvName} missing`)
		return key
	}

	getAgentContext (options) {
		return {
			agent: {
				name: options.name || 'this service',
				description: options.description || '',
				phone: options.phone || '',
				emergency_phone: options.emergency_phone || '',
				timezone: options.timezone || 'America/New_York'
			}
		}
	}

	buildFirstMessage (options) {
		return resolveTemplate(options.first_message || '', this.getAgentContext(options), { preserveUnknown: true })
	}

	buildSystemPrompt (options) {
		const sections = []
		let basePrompt = (options.system_prompt || '').replace(/\n## Tools Available to You[\s\S]*/i, '').trim()
		if (basePrompt) {
			basePrompt = resolveTemplate(basePrompt, this.getAgentContext(options), { preserveUnknown: true })
			sections.push(basePrompt)
		}
		const members = options.all_members || options.on_call_members || []
		if (members.length > 0) {
			const staffList = members.map(m => {
				const name = m.name || m.phone || 'Unnamed Staff'
				const status = m.on_call ? '[ON-CALL]' : '[OFF-DUTY]'
				let line = `- ${name} (${m.phone}) ${status}`
				if (m.email) line += ` - Email: ${m.email}`
				if (m.description) line += ` - Specialties: ${m.description}`
				return line
			}).join('\n')
			sections.push(`## Agent Team\n${staffList}`)
		}
		if (!basePrompt.includes('{{team_notes}}')) {
			const notesSection = this.getTeamNotesSection(options)
			if (notesSection) sections.push(notesSection)
		}
		const timeSection = this.getTimeSection(options)
		if (timeSection) sections.push(timeSection)
		if (!basePrompt.includes('{{interaction_history}}')) {
			const historySection = this.getInteractionHistorySection(options)
			if (historySection) sections.push(historySection)
		}
		return sections.join('\n\n')
	}

	getTimeSection (options) {
		return null
	}

	getTeamNotesSection (options) {
		return `{{team_notes}}`
	}

	getInteractionHistorySection (options) {
		return `## Recent Interaction History\n{{interaction_history}}\n- Use this history to provide personalized, informed context if the caller is following up on a past interaction or message.`
	}

	async apiRequest (url, method, body = null) {
		const apiKey = this.getApiKey()
		const options = {
			method,
			headers: {
				...this.getAuthHeaders(apiKey),
				'Content-Type': 'application/json'
			}
		}
		if (body) options.body = JSON.stringify(body)
		const res = await request(url, options)
		const text = await res.text()
		if (!text) return null
		return JSON.parse(text)
	}

	async deleteAgent (agentId, options = {}) {
		throw new Error('deleteAgent not implemented for this provider')
	}

	async deletePhoneNumber (phoneNumber) {
		throw new Error('deletePhoneNumber not implemented for this provider')
	}

	async listCalls (agentId) {
		throw new Error('listCalls not implemented for this provider')
	}

	async getCall (callId) {
		throw new Error('getCall not implemented for this provider')
	}

	handleInitiation (agent, req, rawBody, payload) {
		throw new Error('handleInitiation not implemented for this provider')
	}
}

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
		} catch (err) {
			console.warn('[ElevenLabs] Authenticated voice list failed, trying public voices:', err.message)
			try {
				const publicRes = await request('https://api.elevenlabs.io/v1/voices')
				const publicData = await publicRes.json()
				list = Array.isArray(publicData?.voices) ? publicData.voices : []
			} catch (e) {
				console.warn('[ElevenLabs] Failed to list public voices:', e.message)
			}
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

	async handleInitiation (agent, req, rawBody, payload = {}) {
		const expectedToken = getAgentMcpToken(agent.id)
		const authHeader = req.headers.authorization
		if (authHeader !== `Bearer ${expectedToken}`) {
			return { status: 401, error: 'Unauthorized' }
		}
		const rawCaller = payload.caller_id ||
											payload.caller_phone ||
											payload.user_id ||
											payload.from ||
											payload.from_number ||
											payload.dynamic_variables?.system__caller_id ||
											payload.dynamic_variables?.caller_id ||
											payload.dynamic_variables?.caller_phone ||
											payload.conversation_initiation_client_data?.dynamic_variables?.system__caller_id ||
											payload.metadata?.phone_call?.external_number ||
											req.headers['x-caller-phone'] ||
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
									payload.call_sid ||
									payload.dynamic_variables?.system__conversation_id ||
									payload.dynamic_variables?.system__call_sid ||
									null
		if (!convId && agent.voice_agent_id) {
			try {
				const recentCalls = await this.listCalls(agent.voice_agent_id)
				const inProgress = recentCalls?.filter(c => c.status === 'in-progress' || c.status === 'processing') || []
				for (const c of inProgress) {
					try {
						const details = await this.getCall(c.conversation_id)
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
		return {
			status: 200,
			data: {
				type: 'conversation_initiation_client_data',
				dynamic_variables: dynamicVariables
			}
		}
	}


	getAuthHeaders (apiKey) {
		return { 'xi-api-key': apiKey }
	}

	getTimeSection (options) {
		return `## Current Date & Time\n- Current UTC Time: {{system__time_utc}}\n- Current Local Time: {{system__time}}\n- Use this real-time reference to accurately resolve relative dates like "today", "tomorrow", "this Friday", or "next Wednesday".`
	}

	verifySignature (rawBody, signature) {
		const secret = process.env.ELEVENLABS_WEBHOOK_SECRET
		if (!secret) {
			console.warn('ELEVENLABS_WEBHOOK_SECRET missing, bypassing verification')
			return true
		}
		if (!signature) return false
		const parts = Object.fromEntries(signature.split(',').map(p => p.split('=')))
		const timestamp = parts.t
		const hash = parts.v0
		if (!timestamp || !hash) return false
		const tolerance = 5 * 60 * 1000 // 5 minutes
		if (Math.abs(Date.now() - Number(timestamp) * 1000) > tolerance) {
			console.error('Webhook timestamp out of tolerance')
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
		const servers = options.desiredServers !== undefined ? options.desiredServers : (options.id ? getMcpServers(options.id) : [])
		const workspaceServers = await this.apiRequest('https://api.elevenlabs.io/v1/convai/mcp-servers', 'GET').catch(err => {
			console.warn('[ElevenLabs] Failed to list MCP servers:', err.message)
			return []
		})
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
			requestHeaders['x-caller-phone'] = '{{system__caller_id}}'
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
					console.log(`[ElevenLabs] Registered isolated MCP server "${serverName}" (${server.url}, ${desiredTransport})`)
				} catch (err) {
					console.error(`[ElevenLabs] Failed to register MCP server ${server.url}:`, err.message)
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
					} catch (err) {
						console.warn(`[ElevenLabs] Failed to update MCP server ${serverName}:`, err.message)
					}
				}
			}
			const mcpServerId = mcpServer?.mcp_server_id || mcpServer?.id
			if (!mcpServerId) {
				console.warn(`[ElevenLabs] No mcp_server_id returned for server "${serverName}"`)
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
			if (sName && sName.startsWith(`mcp_${dbId}`) && !activeNames.includes(sName)) {
				const oldId = oldServer.mcp_server_id || oldServer.id
				if (oldId) {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/mcp-servers/${oldId}`, 'DELETE').catch(err => {
						console.warn(`[ElevenLabs] Failed to delete orphaned MCP server ${oldId}:`, err.message)
					})
				}
			}
		}
		return serverMap
	}

	async syncMcpTools (options, serverMap = {}) {
		const dbId = options.id
		if (!dbId) return []
		const customTools = options.desiredTools !== undefined ? options.desiredTools : (options.id ? await getTools(options.id) : {})
		const toolsResponse = await this.apiRequest('https://api.elevenlabs.io/v1/convai/tools', 'GET').catch(err => {
			console.warn('[ElevenLabs] Failed to list tools:', err.message)
			return { tools: [] }
		})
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
					console.log(`[ElevenLabs] Registered MCP tool "${tool.name}" on server "${mcpServerName}"`)
				} catch (err) {
					console.error(`[ElevenLabs] Failed to register tool "${tool.name}":`, err.message)
					continue
				}
			} else {
				try {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/tools/${toolId}`, 'PATCH', toolPayload)
				} catch (err) {
					console.warn(`[ElevenLabs] Failed to update tool "${tool.name}":`, err.message)
				}
			}
			if (toolId && !toolIds.includes(toolId)) {
				toolIds.push(toolId)
			}
		}
		for (const oldTool of existingTools) {
			const cfg = oldTool.tool_config
			if (cfg?.type === 'mcp' && cfg.mcp_server_name && cfg.mcp_server_name.startsWith(`mcp_${dbId}`)) {
				if (!toolIds.includes(oldTool.id)) {
					await this.apiRequest(`https://api.elevenlabs.io/v1/convai/tools/${oldTool.id}`, 'DELETE').catch(err => {
						console.warn(`[ElevenLabs] Failed to delete orphaned MCP tool ${oldTool.id}:`, err.message)
					})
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
			if (created.webhook_secret) {
				console.log(`\nIMPORTANT: New ElevenLabs webhook created!`)
				console.log(`Please set ELEVENLABS_WEBHOOK_SECRET="${created.webhook_secret}" in your .env file.\n`)
			}
			return created.webhook_id
		} catch (err) {
			console.warn('Failed to ensure workspace webhook in ElevenLabs', err.message)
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
		if (appUrl && options.id) {
			const token = getAgentMcpToken(options.id)
			body.platform_settings.workspace_overrides.conversation_initiation_client_data_webhook = {
				url: `${appUrl}/api/agents/${options.id}/initiation`,
				request_headers: {
					Authorization: `Bearer ${token}`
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
			await this.syncMcpTools({ id: options.id, desiredTools: [] }, {}).catch(err => console.error(`Failed to cleanup ElevenLabs MCP tools for agent ${options.id}:`, err.message))
			await this.syncMcpServers({ id: options.id, desiredServers: [] }).catch(err => console.error(`Failed to cleanup ElevenLabs MCP servers for agent ${options.id}:`, err.message))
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

	async createWebCall (agentId, options = {}) {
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
			const list = Array.isArray(res) ? res : (res?.voices || [])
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
			console.warn('[Retell] Failed to list voices:', err.message)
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

	async handleInitiation (agent, req, rawBody, payload = {}) {
		const signature = req.headers['x-retell-signature'] || ''
		if (!this.verifySignature(rawBody, signature)) {
			return { status: 401, error: 'invalid signature' }
		}
		const rawCaller = payload.from_number ||
											payload.call_inbound?.from_number ||
											payload.caller_phone ||
											payload.caller_id ||
											payload.dynamic_variables?.system__caller_id ||
											payload.dynamic_variables?.caller_id ||
											payload.dynamic_variables?.caller_phone ||
											req.headers['x-caller-phone'] ||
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
		const convId = payload.call_id || payload.call?.call_id || `voice_${crypto.randomBytes(12).toString('hex')}`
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
			console.warn('[Retell Initiation] Could not record initial interaction:', err.message)
		}
		const formattedHistory = getFormattedRecentHistory(agent.id, callerPhone, { limit: 4, excludeId: initialInteraction?.id })
		const activeNotes = listNotes(agent.id)
		const formattedNotes = formatNotesPrompt(activeNotes)
		const dynamicVariables = {
			system__caller_id: callerPhone || '',
			caller_phone: callerPhone || '',
			caller_id: callerPhone || '',
			interaction_history: formattedHistory,
			team_notes: formattedNotes
		}
		const data = {
			dynamic_variables: dynamicVariables,
			retell_llm_dynamic_variables: dynamicVariables
		}
		return {
			status: 200,
			data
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
				console.warn('RETELL_WEBHOOK_SECRET / RETELL_API_KEY missing, bypassing verification')
				return true
			}
		}
		if (!signature) return false
		const parts = Object.fromEntries(signature.split(',').map(p => p.split('=')))
		const timestamp = parts.v
		const hash = parts.d
		if (!timestamp || !hash) return false
		const tolerance = 5 * 60 * 1000 // 5 minutes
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
		const customTools = options.id ? await getTools(options.id) : {}
		for (const [name, tool] of Object.entries(customTools)) {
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
		const servers = options.id ? getMcpServers(options.id) : []
		return servers.map(server => ({
			id: server.id,
			name: server.name || 'mcp',
			url: server.url,
			headers: {
				...(server.token ? { Authorization: `Bearer ${server.token}` } : {}),
				'x-caller-phone': '{{system__caller_id}}'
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
		if (config.webhook_url) {
			agentBody.webhook_url = config.webhook_url
			agentBody.webhook_events = ['call_analyzed']
		}
		if (Object.keys(agentBody).length > 0) {
			await this.apiRequest(`https://api.retellai.com/update-agent/${agentId}`, 'PATCH', agentBody)
		}
	}

	async deleteAgent (agentId, options = {}) {
		let llmId = null
		try {
			const agent = await this.apiRequest(`https://api.retellai.com/get-agent/${agentId}`, 'GET')
			llmId = agent?.response_engine?.llm_id || agent?.llm_id
		} catch (err) {
			console.warn(`Failed to fetch Retell agent ${agentId} for cleanup:`, err.message)
		}
		await this.apiRequest(`https://api.retellai.com/delete-agent/${agentId}`, 'DELETE')
		if (llmId) {
			await this.apiRequest(`https://api.retellai.com/delete-retell-llm/${llmId}`, 'DELETE').catch(err => console.error(`Failed to cleanup Retell LLM ${llmId}:`, err.message))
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
					inbound_agents: [{ agent_id: agentId, weight: 1.0 }],
					outbound_agents: [{ agent_id: agentId, weight: 1.0 }]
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
		const data = await this.apiRequest('https://api.retellai.com/v2/create-web-call', 'POST', body)
		return {
			provider: 'retell',
			call_id: data.call_id,
			access_token: data.access_token
		}
	}
}

const providers = {
	elevenlabs: new ElevenLabsProvider(),
	retell: new RetellProvider()
}

function getProvider (name = 'retell') {
	const provider = providers[name.toLowerCase()]
	if (!provider) throw new Error(`Unknown voice provider: ${name}`)
	return provider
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
	if (currentAgentId && !providerChanged) {
		try {
			await newProvider.updateAgent(currentAgentId, {
				...agent,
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
	console.log(`${agent.voice_agent_id && providerChanged ? 'Migrating' : 'Setting up'} ${effectiveProviderName} agent...`)
	const oldAgentId = agent.voice_agent_id
	currentAgentId = await newProvider.createAgent({
		...agent,
		first_message: agent.first_message || 'After hours line, how can I help?',
		system_prompt: agent.system_prompt || 'You are a helpful after-hours line call operator',
		webhook_url: webhookUrl
	})
	if (agent.phone && sipConfig) {
		console.log(`Linking phone number ${agent.phone} to new agent ${currentAgentId}...`)
		await newProvider.linkSipNumber(currentAgentId, {
			...sipConfig,
			phone_number: agent.phone,
			inbound_webhook_url: inboundWebhookUrl
		}).catch(err => console.error('Failed to link phone number to new agent:', err))
		if (providerChanged && sipConfig.trunkSid) {
			console.log(`Moving phone number ${agent.phone} to new trunk ${sipConfig.trunkSid}...`)
			try {
				const { getPhoneNumberSid, assignNumberToTrunk } = await import('../phone.js')
				const phoneNumberSid = await getPhoneNumberSid(agent.phone)
				await assignNumberToTrunk(sipConfig.trunkSid, phoneNumberSid)
			} catch (err) {
				console.error('Failed to move phone number to new trunk:', err)
			}
		}
	}
	if (providerChanged && oldAgentId) {
		console.log(`Deleting old ${oldProviderName} agent (${oldAgentId})...`)
		const oldProvider = getProvider(oldProviderName)
		await oldProvider.deleteAgent(oldAgentId, agent).catch(err => console.error('Failed to delete old agent:', err))
		if (agent.phone) {
			console.log(`Deleting phone number ${agent.phone} from old provider...`)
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
	const { generateTestPhone, isTestPhone } = await import('../phone.js')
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
		console.log(`[Voice Inbound] Agent ${agent.id} is ${agent.status}. Pausing inbound call operations.`)
		return '<Response><Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say><Hangup/></Response>'
	}
	if (!isTest) {
		const usage = await getUsage(agent)
		if (usage?.is_capped) {
			console.log(`[Voice Inbound] Agent ${agent.id} is capped (${usage.billable_interactions}/${usage.included_interactions}). Checking graceful degradation options...`)
			const onCallMember = db.prepare(`
				SELECT phone, display_name FROM agent_team
				WHERE agent_id = ? AND on_call = 1 AND phone IS NOT NULL AND phone != ''
				LIMIT 1
			`).get(agent.id)
			let destinationPhone = null
			if (onCallMember?.phone) {
				try { destinationPhone = normalizePhone(onCallMember.phone) } catch (e) {}
			}
			if (!destinationPhone && agent.emergency_phone) {
				try { destinationPhone = normalizePhone(agent.emergency_phone) } catch (e) {}
			}
			if (destinationPhone) {
				console.log(`[Voice Inbound] Forwarding capped call to ${destinationPhone} (Caller ID: ${agent.phone})`)
				return `<Response><Dial callerId="${agent.phone}">${destinationPhone}</Dial></Response>`
			}
			console.log(`[Voice Inbound] No on-call member or emergency phone for agent ${agent.id}. Returning unavailable message.`)
			return '<Response><Say voice="Polly.Joanna">This service is currently unavailable. Please try your call again later.</Say><Hangup/></Response>'
		}
	}
	const provider = getProvider(agent.voice_provider || 'retell')
	const sipUri = provider?.sipUri || 'sip:sip.retellai.com;transport=tcp'
	return `<Response><Dial><Sip>${sipUri}</Sip></Dial></Response>`
}

