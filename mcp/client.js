import crypto from 'crypto'
import { getAppName } from '../util.js'

export {
	discoverOAuth,
	generatePkce,
	exchangeOAuthCode,
	fetchMcpTools,
	callMcpTool
}

function generatePkce () {
	const verifier = crypto.randomBytes(32).toString('base64url')
	const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
	return { verifier, challenge }
}

async function exchangeOAuthCode (tokenEndpoint, code, redirectUri, codeVerifier) {
	const params = new URLSearchParams({
		grant_type: 'authorization_code',
		client_id: getAppName().toLowerCase(),
		code,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier
	})
	const res = await fetch(tokenEndpoint, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: params.toString()
	})
	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Token exchange failed (HTTP ${res.status}): ${text}`)
	}
	const data = await res.json()
	if (!data.access_token) {
		throw new Error('OAuth token response missing required access_token')
	}
	return data.access_token
}

async function discoverOAuth (serverUrl) {
	let origin
	try {
		origin = new URL(serverUrl).origin
	} catch (err) {
		return null
	}
	const endpoints = [
		`${origin}/.well-known/oauth-authorization-server`,
		`${origin}/.well-known/oauth-protected-resource`
	]
	for (const url of endpoints) {
		try {
			const res = await fetch(url)
			if (res.ok) {
				const data = await res.json()
				if (data && data.authorization_endpoint) {
					return {
						authorizationEndpoint: data.authorization_endpoint,
						tokenEndpoint: data.token_endpoint || `${origin}/oauth/token`,
						scopesSupported: data.scopes_supported || []
					}
				}
			}
		} catch (err) {}
	}
	return null
}

async function sendJsonRpc (url, method, params = {}, token = null) {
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

// ---------------------------------------------------------------------------
// Fallback SSE Transport
// ---------------------------------------------------------------------------

async function openSseSession (serverUrl, token = null, timeoutMs = 15000) {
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
