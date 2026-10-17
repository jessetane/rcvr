import fs from 'fs'
import db from './db.js'
import { getAppName, getAppDescription } from './util.js'

const packageJson = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const version = packageJson.version || '1.0.0'

const ROLE_CAPABILITIES = {
	admin: ['*'],
	developer: [
		'agent:*',
		'members:read',
		'notes:*',
		'interactions:read',
		'interactions:write',
		'mcp:*',
		'voice:read'
	],
	staff: [
		'agent:read',
		'members:read',
		'notes:*',
		'interactions:read',
		'interactions:write',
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

export function addRoute (method, path, handler, options = {}) {
	const paramNames = []
	const regexStr = '^' + path.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
		paramNames.push(name)
		return '([^\\/]+)'
	}).replace(/\/$/, '') + '\\/?$'
	const regex = new RegExp(regexStr)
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

export async function dispatchApiRequest ({ method = 'GET', url = '', body = {}, session = null, userId = null, headers = {}, req = null, res = null, matched = null }) {
	const parsedUrl = new URL(url.startsWith('/') ? url : `/${url}`, 'http://localhost')
	const pathname = parsedUrl.pathname
	const query = Object.fromEntries(parsedUrl.searchParams.entries())
	const effectiveUserId = userId || session?.user_id || null
	const normMethod = (method || 'GET').toUpperCase()
	const resolved = matched || matchRoute(normMethod, pathname)
	if (resolved) {
		const { route, params } = resolved
		const agentId = params.agentId || null
		checkCapability({
			userId: effectiveUserId,
			agentId,
			capability: route.capability,
			targetUserId: params.userId,
			session
		})
		return await route.handler({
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
		const pathParams = (route.path.match(/:([a-zA-Z0-9_]+)/g) || []).map(p => ({
			name: p.slice(1),
			in: 'path',
			required: true,
			schema: { type: 'string' }
		}))
		const queryParams = Object.entries(route.parameters?.query || {}).map(([name, schema]) => ({
			name,
			in: 'query',
			required: schema.required || false,
			schema
		}))
		const op = {
			summary: route.summary || '',
			description: route.description || '',
			'x-required-capability': route.capability,
			security: route.capability === 'public' ? [] : [{ SessionCookie: [] }, { BearerAuth: [] }],
			parameters: [...pathParams, ...queryParams]
		}
		if (route.parameters?.body) {
			op.requestBody = {
				required: true,
				content: {
					'application/json': {
						schema: route.parameters.body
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
