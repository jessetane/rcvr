import crypto from 'crypto'
import RpcEngine from 'rpc-engine'
import db from '../db.js'
import { parseDate, getBaseUrl, getAppName } from '../util.js'
import * as api from '../api/index.js'
import { notifyChange } from '../events.js'
import { normalizePhone } from '../phone.js'

export {
	tools,
	executeTool,
	getAgentMcpToken,
	handleAgentMcp,
	handleMcp
}

const apiHttpTool = {
	name: 'api_http',
	description: 'Make HTTP requests directly to the REST API. Automatically attaches the user\'s authorization credentials.',
	inputSchema: {
		type: 'object',
		properties: {
			url: {
				type: 'string',
				description: 'Relative API path (e.g. "/api/agents", "/api/agents/xyz/notes", "/api/interactions?limit=10").'
			},
			method: {
				type: 'string',
				description: 'HTTP method (GET, POST, PUT, PATCH, DELETE). Defaults to GET.'
			},
			body: {
				type: ['object', 'string'],
				description: 'JSON body object or payload for POST/PUT/PATCH requests.'
			},
			headers: {
				type: 'object',
				description: 'Optional additional HTTP headers to include with the request.'
			}
		},
		required: ['url']
	}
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

const tools = inCallTools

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
		const result = await api.sms.sendSms(agentId, phone, args.message)
		if (!result.error) {
			const activeVoice = await api.interactions.getActiveVoiceInteraction(agentId, phone)
			if (activeVoice) {
				const parsed = parseDate(activeVoice.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				const timeOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
				api.interactions.insertMessage({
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
		return await api.interactions.listActiveSms(agentId, phone)
	},
	async search_interactions (args = {}, { agentId, callerPhone, interactionId }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		return api.interactions.searchInteractions(agentId, phone, {
			query: args.query,
			limit: args.limit,
			...(interactionId ? { excludeId: interactionId } : {})
		})
	},
	async get_interaction (args = {}, { agentId, callerPhone }) {
		const phone = resolveCallerPhone(callerPhone)
		if (!phone) return noCallerError
		return api.interactions.getInteractionForCaller(agentId, phone, args.id)
	}
}

async function executeApiHttp (args = {}, context = {}) {
	const rawUrl = args.url || ''
	if (!rawUrl) {
		throw new Error('url is required')
	}
	const method = (args.method || 'GET').toUpperCase()
	return await api.router.dispatchApiRequest({
		method,
		url: rawUrl,
		body: args.body || {},
		userId: context.userId
	})
}

function getAgentMcpToken (agentId) {
	const secret = process.env.APP_SECRET || process.env.TWILIO_AUTH_TOKEN || 'mcp-secret'
	return crypto.createHmac('sha256', secret).update(String(agentId)).digest('hex')
}

function formatContent (result) {
	return [{
		type: 'text',
		text: typeof result === 'string' ? result : JSON.stringify(result, null, '\t')
	}]
}

function formatError (err) {
	return {
		isError: true,
		content: [{ type: 'text', text: err.message || String(err) }]
	}
}

async function executeTool (name, args = {}, context = {}) {
	if (!name || typeof name !== 'string') {
		console.warn('[mcp] tools/call rejected: Missing tool name')
		return { isError: true, content: [{ type: 'text', text: 'Tool name is required' }] }
	}
	if (name === 'api_http') {
		try {
			const result = await executeApiHttp(args, context)
			return { content: formatContent(result) }
		} catch (err) {
			return formatError(err)
		}
	}
	const handler = inCallToolHandlers[name]
	if (!handler) {
		console.warn(`[mcp] tools/call rejected: Unknown tool "${name}"`)
		return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] }
	}
	try {
		const result = await handler(args, context)
		return { content: formatContent(result) }
	} catch (err) {
		return formatError(err)
	}
}

const inCallRpcMethods = {
	initialize (params) {
		return {
			protocolVersion: '2024-11-05',
			capabilities: { tools: { listChanged: false } },
			serverInfo: { name: getAppName().toLowerCase(), version: '1.0.0' }
		}
	},
	'notifications/initialized' () {
		return {}
	},
	ping () {
		return {}
	},
	'tools/list' () {
		return { tools: inCallTools }
	},
	async 'tools/call' (params, context) {
		const name = params?.name
		const args = { ...params?.arguments }
		return await executeTool(name, args, context)
	}
}

const topLevelRpcMethods = {
	initialize (params) {
		if (process.env.NODE_ENV !== 'test') {
			const client = params?.clientInfo ? `${params.clientInfo.name || 'unknown'}/${params.clientInfo.version || ''}` : 'unknown'
			console.log(`[mcp] initialize (client: ${client}, protocol: ${params?.protocolVersion || 'unknown'})`)
		}
		return {
			protocolVersion: '2024-11-05',
			capabilities: {
				tools: { listChanged: false },
				resources: { listChanged: false, subscribe: false }
			},
			serverInfo: { name: getAppName().toLowerCase(), version: '1.0.0' }
		}
	},
	'notifications/initialized' () {
		return {}
	},
	ping () {
		return {}
	},
	'tools/list' () {
		return { tools: [apiHttpTool] }
	},
	async 'tools/call' (params, context) {
		const name = params?.name
		const args = { ...params?.arguments }
		if (process.env.NODE_ENV !== 'test') {
			console.log(`[mcp] tools/call: name=${name || '(missing)'} args=[${Object.keys(args).join(',')}]`)
		}
		return await executeTool(name, args, context)
	},
	'resources/list' () {
		return {
			resources: [
				{
					uri: 'mcp://api/spec',
					name: 'REST API Specification',
					description: 'OpenAPI 3.0 specification for all REST endpoints accessible via the api_http tool.',
					mimeType: 'application/json'
				}
			]
		}
	},
	'resources/read' (params) {
		const uri = params?.uri
		if (uri === 'mcp://api/spec' || uri === 'mcp://api/openapi.json') {
			return {
				contents: [
					{
						uri,
						mimeType: 'application/json',
						text: JSON.stringify(api.router.getApiSpec(), null, '\t')
					}
				]
			}
		}
		const err = new Error(`Resource not found: ${uri}`)
		err.status = 404
		throw err
	}
}

async function handleAgentMcp (req, res, agentId) {
	if (req.method !== 'POST') {
		res.writeHead(405, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Method Not Allowed' }))
		return
	}
	const expectedToken = getAgentMcpToken(agentId)
	const authHeader = req.headers.authorization
	if (authHeader !== `Bearer ${expectedToken}`) {
		res.writeHead(401, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Unauthorized' }))
		return
	}
	const url = new URL(req.url, 'http://localhost')
	let rawCaller = req.headers['x-caller-phone'] || url.searchParams.get('caller_phone') || null
	if (rawCaller && (rawCaller.includes('{{') || rawCaller.trim() === '')) {
		rawCaller = null
	}
	const callerPhone = rawCaller ? rawCaller.trim() : null
	const context = { agentId, callerPhone }
	const rpc = new RpcEngine({
		objectMode: true,
		deserialize: data => JSON.parse(data),
		serialize: data => {
			data = typeof data === 'object' && !data?.jsonrpc
				? { ...data, jsonrpc: '2.0' }
				: data
			return JSON.stringify(data)
		},
		send: data => {
			if (data) {
				res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
				res.end(data)
			} else {
				res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' })
				res.end(JSON.stringify({ status: 'accepted' }))
			}
		}
	})
	rpc.methods = {
		...inCallRpcMethods,
		'tools/call': params => inCallRpcMethods['tools/call'](params, context)
	}
	const chunks = []
	for await (const chunk of req) {
		chunks.push(chunk)
	}
	const body = Buffer.concat(chunks).toString()
	await rpc.receive(body)
	if (!res.writableEnded) {
		rpc.send()
	}
}

async function handleMcp (req, res, token) {
	const base = getBaseUrl(req)
	const authHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", authorization_uri="${base}/oauth/authorize"`
	if (!token) {
		res.writeHead(401, {
			'Content-Type': 'application/json',
			'WWW-Authenticate': authHeader,
			'Access-Control-Allow-Origin': '*'
		})
		if (req.method === 'HEAD') {
			return res.end()
		}
		res.end(JSON.stringify({
			error: 'Unauthorized',
			message: 'Bearer token required for MCP access.',
			authorization_url: `${base}/oauth/authorize?client_id=mcp_client&response_type=code`,
			token_url: `${base}/oauth/token`,
			pkce_supported: true,
			auth_methods: {
				browser: {
					description: 'Visit authorization_url to approve and copy a Bearer token.',
					url: `${base}/oauth/authorize?client_id=mcp_client&response_type=code`
				},
				oauth_pkce: {
					description: 'OAuth 2.0 Authorization Code flow with PKCE (S256). Supports loopback redirect_uri (http://127.0.0.1:<port>/callback).',
					authorization_endpoint: `${base}/oauth/authorize`,
					token_endpoint: `${base}/oauth/token`
				}
			}
		}, null, '\t'))
		return
	}
	const sessionToken = api.mcp.getToken(token)
	if (!sessionToken) {
		res.writeHead(401, {
			'Content-Type': 'application/json',
			'WWW-Authenticate': `${authHeader}, error="invalid_token"`,
			'Access-Control-Allow-Origin': '*'
		})
		if (req.method === 'HEAD') {
			return res.end()
		}
		res.end(JSON.stringify({
			error: 'Invalid or expired token',
			message: 'Token is invalid or expired. Ask the user to re-authorize at the authorization_url.',
			authorization_url: `${base}/oauth/authorize?client_id=mcp_client&response_type=code`
		}, null, '\t'))
		return
	}
	if (req.method !== 'POST') {
		res.writeHead(405, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Method Not Allowed' }))
		return
	}
	api.mcp.touchToken(token)
	const context = { token, userId: sessionToken.user_id }
	const rpc = new RpcEngine({
		objectMode: true,
		deserialize: data => JSON.parse(data),
		serialize: data => {
			data = typeof data === 'object' && !data?.jsonrpc
				? { ...data, jsonrpc: '2.0' }
				: data
			return JSON.stringify(data)
		},
		send: data => {
			if (data) {
				res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
				res.end(data)
			} else {
				res.writeHead(202, { 'Content-Type': 'application/json; charset=utf-8' })
				res.end(JSON.stringify({ status: 'accepted' }))
			}
		}
	})
	rpc.methods = {
		...topLevelRpcMethods,
		'tools/call': params => topLevelRpcMethods['tools/call'](params, context)
	}
	const chunks = []
	for await (const chunk of req) {
		chunks.push(chunk)
	}
	const body = Buffer.concat(chunks).toString()
	await rpc.receive(body)
	if (!res.writableEnded) {
		rpc.send()
	}
}
