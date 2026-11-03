import fs from 'fs'
import db from './db.js'
import { getAppName, getAppDescription } from './util.js'

const packageJson = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const version = packageJson.version || '1.0.0'

const ROLE_CAPABILITIES = {
	admin: ['*'],
	developer: [
		'agent:read',
		'agent:write',
		'members:read',
		'notes:*',
		'interactions:read',
		'interactions:write',
		'interactions:delete',
		'mcp:*',
		'voice:read'
	],
	staff: [
		'agent:read',
		'members:read',
		'notes:*',
		'interactions:read',
		'interactions:write',
		'interactions:delete',
		'mcp:read',
		'voice:read'
	]
}

function userHasCapability (userCapabilities, requiredCapability) {
	if (!userCapabilities || !userCapabilities.length) return false
	return userCapabilities.some(cap => {
		if (cap === '*' || cap === requiredCapability) return true
		if (cap.endsWith(':*')) {
			const prefix = cap.slice(0, -1)
			return requiredCapability.startsWith(prefix)
		}
		return false
	})
}

function getAgentCapabilities (userId, agentId) {
	if (!userId || !agentId) return []
	const membership = db.prepare('SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agentId, userId)
	if (!membership) return []
	return ROLE_CAPABILITIES[membership.role] || []
}

function checkCapability ({ userId, agentId, capability, targetUserId, session }) {
	if (!capability || capability === 'public') return true
	if (!userId) {
		const err = new Error('unauthorized')
		err.status = 401
		throw err
	}
	if (capability === 'user' || capability === 'agent:list' || capability === 'voice:read' || capability.startsWith('sessions:') || capability.startsWith('account:')) {
		return true
	}
	if (agentId) {
		const userCaps = getAgentCapabilities(userId, agentId)
		if (userHasCapability(userCaps, capability)) {
			return true
		}
		if (capability === 'members:write' && targetUserId && targetUserId === userId) {
			if (userHasCapability(userCaps, 'members:read')) {
				return true
			}
		}
		const err = new Error(`forbidden: missing capability "${capability}"`)
		err.status = 403
		throw err
	}
	const err = new Error('forbidden')
	err.status = 403
	throw err
}

const routes = []

function normalizeFieldSchema (def) {
	if (!def || typeof def !== 'object') return { type: 'string' }
	const schema = { type: def.type || 'string' }
	if (def.description) schema.description = def.description
	if (def.enum) schema.enum = def.enum
	if (def.items) schema.items = def.items
	if (def.default !== undefined) schema.default = def.default
	return schema
}

function buildBodyJsonSchema (bodySchema) {
	if (!bodySchema) return null
	if (bodySchema.type === 'object' && bodySchema.properties) return bodySchema
	if (bodySchema.type === 'object' && !bodySchema.properties) return bodySchema
	const properties = {}
	const required = []
	for (const [k, def] of Object.entries(bodySchema)) {
		properties[k] = normalizeFieldSchema(def)
		if (def?.required) required.push(k)
	}
	const schema = { type: 'object', properties }
	if (required.length > 0) schema.required = required
	return schema
}

export function addRoute (method, path, handler, options = {}) {
	const paramNames = []
	const regexStr = '^' + path.replace(/\/\*/g, '(?:\\/.*)?').replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
		paramNames.push(name)
		return '([^\\/]+)'
	}).replace(/\/$/, '') + '\\/?$'
	const regex = new RegExp(regexStr)
	const paramsSchema = options.params || options.parameters?.params || options.parameters?.path || {}
	const querySchema = options.query || options.parameters?.query || {}
	const bodySchema = options.body || options.parameters?.body || null
	routes.push({
		method: method.toUpperCase(),
		path,
		regex,
		paramNames,
		handler,
		capability: options.capability || 'public',
		summary: options.summary || '',
		description: options.description || '',
		parameters: options.parameters || null,
		paramsSchema,
		querySchema,
		bodySchema,
		mcp: options.mcp || null,
		spec: options.spec !== false
	})
}

export function matchRoute (method, pathname) {
	const normMethod = (method || 'GET').toUpperCase()
	const cleanPath = pathname.replace(/\/$/, '') || '/'
	for (const route of routes) {
		if (route.method !== normMethod && route.method !== '*') continue
		const match = cleanPath.match(route.regex)
		if (match) {
			const params = {}
			route.paramNames.forEach((name, i) => {
				params[name] = decodeURIComponent(match[i + 1])
			})
			return { route, params }
		}
	}
	return null
}

export async function executeRoute (route, reqContext) {
	const effectiveUserId = reqContext.userId || reqContext.session?.user_id || null
	const params = reqContext.params || {}
	const agentId = params.agentId || null
	checkCapability({
		userId: effectiveUserId,
		agentId,
		capability: route.capability,
		targetUserId: params.userId,
		session: reqContext.session || null
	})
	return await route.handler({
		...reqContext,
		params,
		query: reqContext.query || {},
		body: reqContext.body || {},
		userId: effectiveUserId
	})
}

export async function dispatchApiRequest ({ method = 'GET', url = '', body = {}, session = null, userId = null, headers = {}, req = null, res = null, matched = null }) {
	const parsedUrl = new URL(url.startsWith('/') ? url : `/${url}`, 'http://localhost')
	const pathname = parsedUrl.pathname
	const query = Object.fromEntries(parsedUrl.searchParams.entries())
	const effectiveUserId = userId || session?.user_id || null
	const normMethod = (method || 'GET').toUpperCase()
	const resolved = matched || matchRoute(normMethod, pathname)
	if (resolved) {
		const { route, params } = resolved
		return await executeRoute(route, {
			params,
			query,
			body,
			session,
			userId: effectiveUserId,
			headers,
			req,
			res
		})
	}
	const err = new Error(`Endpoint not found: ${normMethod} ${pathname}`)
	err.status = 404
	throw err
}

export function getApiSpec (title = null, specVersion = version) {
	const paths = {}
	for (const route of routes) {
		if (route.spec === false) continue
		const openApiPath = route.path.replace(/:([a-zA-Z0-9_]+)/g, '{$1}')
		if (!paths[openApiPath]) {
			paths[openApiPath] = {}
		}
		const pathParams = route.paramNames.map(paramName => {
			const def = route.paramsSchema?.[paramName] || {}
			return {
				name: paramName,
				in: 'path',
				required: true,
				schema: normalizeFieldSchema(def),
				description: def.description || `${paramName} identifier`
			}
		})
		const queryParams = Object.entries(route.querySchema || {}).map(([name, schema]) => ({
			name,
			in: 'query',
			required: Boolean(schema?.required),
			schema: normalizeFieldSchema(schema),
			description: schema?.description
		}))
		const op = {
			summary: route.summary || '',
			description: route.description || '',
			'x-required-capability': route.capability,
			security: route.capability === 'public' ? [] : [{ SessionCookie: [] }, { BearerAuth: [] }],
			parameters: [...pathParams, ...queryParams]
		}
		const bodyJsonSchema = buildBodyJsonSchema(route.bodySchema)
		if (bodyJsonSchema) {
			op.requestBody = {
				required: true,
				content: {
					'application/json': {
						schema: bodyJsonSchema
					}
				}
			}
		}
		op.responses = {
			200: { description: 'Successful response' },
			400: { description: 'Bad Request / Validation error' },
			401: { description: 'Unauthorized' },
			403: { description: 'Forbidden' },
			404: { description: 'Not Found' }
		}
		paths[openApiPath][route.method.toLowerCase()] = op
	}
	const appName = title || getAppName()
	return {
		openapi: '3.0.0',
		info: {
			title: `${appName} API`,
			version: specVersion,
			description: getAppDescription()
		},
		paths,
		components: {
			securitySchemes: {
				SessionCookie: {
					type: 'apiKey',
					in: 'cookie',
					name: 'session_id'
				},
				BearerAuth: {
					type: 'http',
					scheme: 'bearer'
				},
				OAuth2: {
					type: 'oauth2',
					description: 'OAuth 2.0 PKCE flow',
					flows: {
						authorizationCode: {
							authorizationUrl: '/oauth/authorize',
							tokenUrl: '/oauth/token',
							scopes: {}
						}
					}
				}
			}
		}
	}
}

export function getMcpToolBags () {
	const bags = new Map()
	for (const r of routes) {
		if (!r.mcp || !r.mcp.tool || !r.mcp.action) continue
		const { tool, action, toolDescription } = r.mcp
		let bag = bags.get(tool)
		if (!bag) {
			bag = {
				name: tool,
				description: toolDescription || `Manage ${tool}`,
				actions: new Map(),
				properties: {},
				actionSummaries: []
			}
			bags.set(tool, bag)
		} else if (toolDescription && bag.description === `Manage ${tool}`) {
			bag.description = toolDescription
		}
		bag.actions.set(action, r)
		const requiredArgs = []
		for (const paramName of r.paramNames) {
			const def = r.paramsSchema?.[paramName] || {}
			bag.properties[paramName] = normalizeFieldSchema({
				...def,
				description: def.description || `${paramName} parameter`
			})
			requiredArgs.push(paramName)
		}
		for (const [k, def] of Object.entries(r.querySchema || {})) {
			bag.properties[k] = normalizeFieldSchema(def)
			if (def?.required) requiredArgs.push(k)
		}
		const bodyJsonSchema = buildBodyJsonSchema(r.bodySchema)
		if (bodyJsonSchema?.properties) {
			const reqSet = new Set(bodyJsonSchema.required || [])
			for (const [k, def] of Object.entries(bodyJsonSchema.properties)) {
				bag.properties[k] = normalizeFieldSchema(def)
				if (reqSet.has(k) || def?.required) requiredArgs.push(k)
			}
		}
		const reqText = requiredArgs.length > 0 ? ` (requires: ${requiredArgs.join(', ')})` : ''
		bag.actionSummaries.push(`- "${action}": ${r.summary || r.description || `${r.method} ${r.path}`}${reqText}`)
	}
	const tools = []
	for (const bag of bags.values()) {
		const actionNames = Array.from(bag.actions.keys())
		const fullDescription = `${bag.description}.\nAvailable actions:\n${bag.actionSummaries.join('\n')}`
		tools.push({
			name: bag.name,
			description: fullDescription,
			inputSchema: {
				type: 'object',
				properties: {
					action: {
						type: 'string',
						enum: actionNames,
						description: `Action to perform on ${bag.name}: ${actionNames.join(', ')}`
					},
					...bag.properties
				},
				required: ['action']
			},
			_actions: bag.actions
		})
	}
	return tools
}

export {
	ROLE_CAPABILITIES,
	userHasCapability,
	getAgentCapabilities,
	checkCapability,
	routes,
	version
}

import { registerRoutes } from './routes/index.js'
registerRoutes()
