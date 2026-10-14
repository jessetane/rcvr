import * as api from '../api/index.js'
import {
	tools as builtInTools,
	getAgentMcpToken,
	executeTool as executeServerTool,
	handleAgentMcp,
	handleMcp
} from './server.js'
import {
	fetchMcpTools,
	callMcpTool,
	discoverOAuth,
	generatePkce,
	exchangeOAuthCode
} from './client.js'
import {
	handleProtectedResourceMetadata,
	handleAuthServerMetadata,
	handleAuthorize,
	handleAuthorizeConsent,
	handleToken,
	handleRevoke,
	isAllowedRedirectUri,
	verifyCodeChallenge
} from './oauth.js'

export * as server from './server.js'
export * as client from './client.js'
export * as oauth from './oauth.js'
export {
	builtInTools as tools,
	getAgentMcpToken,
	handleAgentMcp,
	handleMcp,
	discoverOAuth,
	generatePkce,
	exchangeOAuthCode,
	fetchMcpTools,
	callMcpTool,
	getMcpServers,
	getTools,
	executeTool,
	handleProtectedResourceMetadata,
	handleAuthServerMetadata,
	handleAuthorize,
	handleAuthorizeConsent,
	handleToken,
	handleRevoke,
	isAllowedRedirectUri,
	verifyCodeChallenge
}

function getMcpServers (agentId) {
	const servers = api.mcp.listServers(agentId)
	const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
	if (appUrl) {
		servers.unshift({
			id: 'builtin',
			agent_id: agentId,
			name: 'builtin',
			url: `${appUrl}/api/agents/${agentId}/mcp?caller_phone={{system__caller_id}}`,
			token: getAgentMcpToken(agentId),
			created_at: new Date().toISOString()
		})
	}
	return servers
}

async function getTools (agentId) {
	const servers = getMcpServers(agentId)
	const toolMap = {}
	for (const tool of builtInTools) {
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
	return toolMap
}

async function executeTool (agentId, toolName, args = {}, callerPhone = null, extraContext = {}) {
	const isBuiltIn = builtInTools.some(t => t.name === toolName)
	if (isBuiltIn) {
		const result = await executeServerTool(toolName, args, { ...extraContext, agentId, callerPhone })
		if (result?.isError) {
			const errMsg = result.content?.[0]?.text || 'Tool execution failed'
			throw new Error(errMsg)
		}
		const text = result.content?.[0]?.text
		if (text) {
			try {
				return JSON.parse(text)
			} catch (e) {
				return text
			}
		}
		return result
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
