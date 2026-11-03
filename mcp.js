import RpcEngine from 'rpc-engine'
import { getAppName, validateExternalUrl } from './util.js'
import { executeRoute, getApiSpec, getMcpToolBags } from './router.js'
import * as interactions from './interactions.js'

export {
	fetchMcpTools,
	callMcpTool,
	getPrincipalTools,
	interactionTools,
	dispatchMcp,
	formatMcpContent,
	formatMcpError
}

const interactionTools = [
	{
		name: 'send_sms',
		description: 'Sends an SMS text message directly to the caller on the line (e.g. sending a portal link, intake form, address, or confirmation).',
		capability: 'interactions:write',
		inputSchema: {
			type: 'object',
			properties: {
				message: {
					type: 'string',
					description: 'The text message body to send to the caller.'
				}
			},
			required: ['message']
		},
		handler: (args, context) => interactions.sendCallerSms(args, context)
	},
	{
		name: 'list_sms',
		description: 'Retrieves all SMS/MMS messages (texts and photo descriptions) sent by the caller during the active call.',
		capability: 'interactions:read',
		inputSchema: {
			type: 'object',
			properties: {}
		},
		handler: (args, context) => interactions.listCallerSms(args, context)
	},
	{
		name: 'search_interactions',
		description: 'Searches previous interaction history and extracted records for this caller by keyword or topic.',
		capability: 'interactions:read',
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
		},
		handler: (args, context) => interactions.searchCallerInteractions(args, context)
	},
	{
		name: 'get_interaction',
		description: 'Retrieves the full detail of one previous interaction for this caller (all messages, images as descriptions, and tool calls). Use an id returned by search_interactions.',
		capability: 'interactions:read',
		inputSchema: {
			type: 'object',
			properties: {
				id: {
					type: 'string',
					description: 'The interaction id string from a search_interactions result.'
				}
			},
			required: ['id']
		},
		handler: (args, context) => interactions.getCallerInteraction(args, context)
	}
]

function getPrincipalTools (context = {}) {
	if (context.agentId) {
		return interactionTools.map(t => ({
			name: t.name,
			description: t.description,
			inputSchema: t.inputSchema
		}))
	}
	if (context.userId) {
		return getMcpToolBags().map(({ _actions, ...publicTool }) => publicTool)
	}
	return []
}

function formatMcpContent (result) {
	return [{
		type: 'text',
		text: typeof result === 'string' ? result : JSON.stringify(result, null, '\t')
	}]
}

function formatMcpError (err) {
	return {
		isError: true,
		content: [{ type: 'text', text: err.message || String(err) }]
	}
}

async function dispatchMcp (body, context = {}) {
	const bagDefs = (context.userId && !context.agentId) ? getMcpToolBags() : []
	const bagMap = new Map(bagDefs.map(b => [b.name, b]))
	const tools = getPrincipalTools(context)
	const resources = context.userId ? [
		{
			uri: 'mcp://api/spec',
			name: 'REST API Specification',
			description: 'OpenAPI 3.0 specification for all REST endpoints.',
			mimeType: 'application/json'
		}
	] : null
	return new Promise(async resolve => {
		let sent = false
		const rpc = new RpcEngine({
			objectMode: true,
			deserialize: data => typeof data === 'string' ? JSON.parse(data) : data,
			serialize: data => {
				data = typeof data === 'object' && !data?.jsonrpc
					? { ...data, jsonrpc: '2.0' }
					: data
				return JSON.stringify(data)
			},
			send: data => {
				if (sent) return
				sent = true
				if (data) {
					resolve({ status: 200, body: data })
				} else {
					resolve({ status: 202, body: JSON.stringify({ status: 'accepted' }) })
				}
			}
		})
		const capabilities = { tools: { listChanged: false } }
		if (resources) {
			capabilities.resources = { listChanged: false, subscribe: false }
		}
		const methods = {
			initialize (params) {
				const requestedVersion = params?.protocolVersion
				const supportedVersions = ['2025-03-26', '2024-11-05']
				const protocolVersion = supportedVersions.includes(requestedVersion) ? requestedVersion : '2024-11-05'
				return {
					protocolVersion,
					capabilities,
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
				return { tools }
			},
			async 'tools/call' (params) {
				const toolName = params?.name
				const args = { ...params?.arguments }
				if (!toolName || typeof toolName !== 'string') {
					return { isError: true, content: [{ type: 'text', text: 'Tool name is required' }] }
				}
				try {
					let res
					if (bagMap.has(toolName) && context.userId) {
						const bag = bagMap.get(toolName)
						const action = args.action
						if (!action) {
							throw new Error(`"action" is required for tool "${toolName}". Valid actions: ${Array.from(bag._actions.keys()).join(', ')}`)
						}
						const route = bag._actions.get(action)
						if (!route) {
							throw new Error(`Unknown action "${action}" for tool "${toolName}". Valid actions: ${Array.from(bag._actions.keys()).join(', ')}`)
						}
						const routeParams = {}
						for (const paramName of route.paramNames) {
							if (args[paramName] === undefined || args[paramName] === null || args[paramName] === '') {
								const err = new Error(`"${paramName}" is required for ${toolName}.${action}`)
								err.status = 400
								throw err
							}
							routeParams[paramName] = String(args[paramName])
						}
						const routeQuery = {}
						for (const k of Object.keys(route.querySchema || {})) {
							if (args[k] !== undefined) routeQuery[k] = args[k]
						}
						const routeBody = {}
						for (const [k, v] of Object.entries(args)) {
							if (k === 'action' || route.paramNames.includes(k) || (route.querySchema && k in route.querySchema)) continue
							routeBody[k] = v
						}
						const reqContext = {
							userId: context.userId,
							session: context.session || { id: context.token, user_id: context.userId, is_mcp: true },
							params: routeParams,
							query: routeQuery,
							body: routeBody,
							headers: {}
						}
						res = await executeRoute(route, reqContext)
					} else {
						const tool = interactionTools.find(t => t.name === toolName)
						if (!tool) {
							throw new Error(`Tool "${toolName}" not found`)
						}
						res = await tool.handler(args, context)
					}
					if (res && typeof res === 'object' && (Array.isArray(res.content) || res.isError !== undefined)) {
						return res
					}
					return { content: formatMcpContent(res) }
				} catch (err) {
					return formatMcpError(err)
				}
			}
		}
		if (resources) {
			methods['resources/list'] = () => ({ resources })
			methods['resources/read'] = async params => {
				const uri = params?.uri
				if (uri === 'mcp://api/spec' || uri === 'mcp://api/openapi.json') {
					return {
						contents: [
							{
								uri,
								mimeType: 'application/json',
								text: JSON.stringify(getApiSpec(), null, '\t')
							}
						]
					}
				}
				const err = new Error(`Resource not found: ${uri}`)
				err.status = 404
				throw err
			}
		}
		rpc.methods = methods
		await rpc.receive(body)
		if (!sent) {
			rpc.send()
		}
	})
}

async function sendJsonRpc (url, method, params = {}, token = null) {
	validateExternalUrl(url)
	const headers = {
		'Content-Type': 'application/json'
	}
	if (token) {
		headers['Authorization'] = `Bearer ${token}`
	}
	const body = JSON.stringify({
		jsonrpc: '2.0',
		id: Math.floor(Math.random() * 1000000),
		method,
		params
	})
	const res = await fetch(url, {
		method: 'POST',
		headers,
		body
	})
	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`MCP server HTTP ${res.status}: ${text || res.statusText}`)
	}
	const json = await res.json()
	if (json.error) {
		throw new Error(json.error.message || `RPC Error ${json.error.code}`)
	}
	return json.result
}

function parseMcpToolResult (result) {
	if (result?.isError) {
		let errMsg = 'MCP tool execution failed'
		if (result.content && Array.isArray(result.content)) {
			const textParts = result.content
				.filter(c => c.type === 'text' && typeof c.text === 'string')
				.map(c => c.text)
			if (textParts.length > 0) errMsg = textParts.join('\n')
		}
		throw new Error(errMsg)
	}
	if (result?.content && Array.isArray(result.content)) {
		const textParts = result.content
			.filter(c => c.type === 'text' && typeof c.text === 'string')
			.map(c => c.text)
		if (textParts.length > 0) {
			return textParts.join('\n')
		}
	}
	return result
}

async function fetchMcpToolsHttp (serverUrl, token = null) {
	validateExternalUrl(serverUrl)
	try {
		await sendJsonRpc(serverUrl, 'initialize', {
			protocolVersion: '2024-11-05',
			capabilities: {},
			clientInfo: { name: getAppName().toLowerCase(), version: '1.0.0' }
		}, token)
	} catch (err) {}
	try {
		const headers = { 'Content-Type': 'application/json' }
		if (token) headers['Authorization'] = `Bearer ${token}`
		await fetch(serverUrl, {
			method: 'POST',
			headers,
			body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
		})
	} catch (err) {}
	const listResult = await sendJsonRpc(serverUrl, 'tools/list', {}, token)
	return listResult?.tools || []
}

async function callMcpToolHttp (serverUrl, toolName, args = {}, token = null) {
	const result = await sendJsonRpc(serverUrl, 'tools/call', {
		name: toolName,
		arguments: args
	}, token)
	return parseMcpToolResult(result)
}

async function fetchMcpTools (serverUrl, token = null) {
	try {
		return await fetchMcpToolsHttp(serverUrl, token)
	} catch (err) {
		if (serverUrl.includes('/sse') || err.message.includes('405') || err.message.includes('404')) {
			return await fetchMcpToolsSse(serverUrl, token)
		}
		throw err
	}
}

async function callMcpTool (serverUrl, toolName, args = {}, token = null) {
	try {
		return await callMcpToolHttp(serverUrl, toolName, args, token)
	} catch (err) {
		if (serverUrl.includes('/sse') || err.message.includes('405') || err.message.includes('404')) {
			return await callMcpToolSse(serverUrl, toolName, args, token)
		}
		throw err
	}
}

async function openSseSession (serverUrl, token = null, timeoutMs = 15000) {
	validateExternalUrl(serverUrl)
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(new Error('SSE connection timed out')), timeoutMs)
	const headers = { 'Accept': 'text/event-stream' }
	if (token) headers['Authorization'] = `Bearer ${token}`
	const res = await fetch(serverUrl, { method: 'GET', headers, signal: controller.signal })
	if (!res.ok || !res.body) {
		clearTimeout(timer)
		const text = await res.text().catch(() => '')
		throw new Error(`SSE handshake failed (HTTP ${res.status}): ${text}`)
	}
	const reader = res.body.getReader()
	const decoder = new TextDecoder()
	let buffer = ''
	async function readEvent () {
		while (true) {
			const idx = buffer.indexOf('\n\n')
			if (idx !== -1) {
				const chunk = buffer.slice(0, idx)
				buffer = buffer.slice(idx + 2)
				const lines = chunk.split('\n')
				let type = 'message'
				let data = ''
				for (const line of lines) {
					if (line.startsWith('event:')) type = line.slice(6).trim()
					else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim()
				}
				return { type, data }
			}
			const { value, done } = await reader.read()
			if (done) return null
			buffer += decoder.decode(value, { stream: true })
		}
	}
	let endpointUrl = null
	while (!endpointUrl) {
		const evt = await readEvent()
		if (!evt) {
			clearTimeout(timer)
			throw new Error('SSE stream closed before endpoint was provided')
		}
		if (evt.type === 'endpoint' && evt.data) {
			endpointUrl = new URL(evt.data, serverUrl).toString()
			validateExternalUrl(endpointUrl)
		}
	}
	async function sendRpc (method, params = {}) {
		const id = Math.floor(Math.random() * 1000000)
		const postHeaders = { 'Content-Type': 'application/json' }
		if (token) postHeaders['Authorization'] = `Bearer ${token}`
		const postRes = await fetch(endpointUrl, {
			method: 'POST',
			headers: postHeaders,
			body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
			signal: controller.signal
		})
		if (!postRes.ok) {
			const text = await postRes.text().catch(() => '')
			throw new Error(`SSE POST failed (HTTP ${postRes.status}): ${text}`)
		}
		while (true) {
			const evt = await readEvent()
			if (!evt) throw new Error('SSE stream closed before response arrived')
			if (evt.type === 'message' && evt.data) {
				try {
					const parsed = JSON.parse(evt.data)
					if (parsed.id === id) {
						if (parsed.error) throw new Error(parsed.error.message || `RPC Error ${parsed.error.code}`)
						return parsed.result
					}
				} catch (err) {
					if (err.message.includes('RPC Error')) throw err
				}
			}
		}
	}
	async function close () {
		clearTimeout(timer)
		controller.abort()
	}
	return { sendRpc, close }
}

async function fetchMcpToolsSse (serverUrl, token = null) {
	const session = await openSseSession(serverUrl, token)
	try {
		try {
			await session.sendRpc('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: getAppName().toLowerCase(), version: '1.0.0' }
			})
		} catch (err) {}
		const listResult = await session.sendRpc('tools/list', {})
		return listResult?.tools || []
	} finally {
		await session.close()
	}
}

async function callMcpToolSse (serverUrl, toolName, args = {}, token = null) {
	const session = await openSseSession(serverUrl, token)
	try {
		try {
			await session.sendRpc('initialize', {
				protocolVersion: '2024-11-05',
				capabilities: {},
				clientInfo: { name: getAppName().toLowerCase(), version: '1.0.0' }
			})
		} catch (err) {}
		const result = await session.sendRpc('tools/call', {
			name: toolName,
			arguments: args
		})
		return parseMcpToolResult(result)
	} finally {
		await session.close()
	}
}
