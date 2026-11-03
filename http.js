import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import ecstatic from 'ecstatic'
import * as sessions from './api/sessions.js'
import * as agents from './agents.js'
import { dispatchMcp } from './mcp.js'
import { matchRoute, dispatchApiRequest } from './router.js'
import {
	escapeHtml,
	parseCookies,
	getAppName,
	getAppDescription,
	getCompanyName,
	getCompanyShortName,
	getCompanyUrl,
	getCompanyEmail,
	getBaseUrl
} from './util.js'

export {
	handleHttpRequest,
	getSession,
	getBaseUrl,
	getClientIp,
	handleMcp
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const indexTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')

const statics = ecstatic('public', {
	cache: 'no-cache',
	mime: {
		'application/javascript': ['js', 'mjs']
	}
})

function getClientIp (req) {
	if (!req) return ''
	const forwarded = req.headers?.['x-forwarded-for']
	const rawIp = forwarded ? forwarded.split(',')[0].trim() : (req.socket?.remoteAddress || '')
	return rawIp.replace(/^::ffff:/, '')
}

function sendIndexHtml (req, res) {
	const html = indexTemplate
		.replaceAll('{{APP_NAME}}', escapeHtml(getAppName()))
		.replaceAll('{{APP_DESCRIPTION}}', escapeHtml(getAppDescription()))
		.replaceAll('{{COMPANY_NAME}}', escapeHtml(getCompanyName()))
		.replaceAll('{{COMPANY_SHORT_NAME}}', escapeHtml(getCompanyShortName()))
		.replaceAll('{{COMPANY_URL}}', escapeHtml(getCompanyUrl()))
		.replaceAll('{{COMPANY_EMAIL}}', escapeHtml(getCompanyEmail()))
		.replaceAll('{{APP_URL}}', escapeHtml(getBaseUrl(req)))
	res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
	if (req.method === 'HEAD') {
		res.end()
	} else {
		res.end(html)
	}
}

const MAX_BODY_BYTES = 8 * 1024 * 1024

function readBody (req, maxBytes = MAX_BODY_BYTES) {
	return new Promise((resolve, reject) => {
		const chunks = []
		let total = 0
		req.on('data', chunk => {
			total += chunk.length
			if (total > maxBytes) {
				const err = new Error('Payload Too Large')
				err.status = 413
				req.destroy(err)
				return reject(err)
			}
			chunks.push(chunk)
		})
		req.on('end', () => resolve(Buffer.concat(chunks)))
		req.on('error', reject)
	})
}

function send (res, status, body, req = null) {
	const json = JSON.stringify(body)
	res.writeHead(status, { 'Content-Type': 'application/json' })
	if (req?.method === 'HEAD' || res.req?.method === 'HEAD') {
		res.end()
	} else {
		res.end(json)
	}
}

async function getSession (req) {
	const authHeader = req?.headers?.authorization || ''
	let sessionId = null
	let isBearer = false
	if (authHeader.startsWith('Bearer ')) {
		sessionId = authHeader.slice(7).trim()
		isBearer = true
	} else {
		const cookies = parseCookies(req)
		sessionId = cookies.session_id || null
	}
	if (!sessionId) return null
	const ip = getClientIp(req)
	const ua = req?.headers?.['user-agent'] || null
	const session = sessions.getSession(sessionId, { ip, userAgent: ua })
	if (session && isBearer) {
		session.is_mcp = true
	}
	return session
}

async function handleMcp (req, res, agentId = null) {
	if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'HEAD') {
		res.writeHead(405, { 'Content-Type': 'application/json' })
		return res.end(JSON.stringify({ error: 'Method Not Allowed' }))
	}
	let context
	if (agentId) {
		if (req.method !== 'POST') {
			res.writeHead(405, { 'Content-Type': 'application/json' })
			return res.end(JSON.stringify({ error: 'Method Not Allowed' }))
		}
		const expectedToken = agents.getAgentMcpToken(agentId)
		const authHeader = req.headers.authorization
		if (authHeader !== `Bearer ${expectedToken}`) {
			res.writeHead(401, { 'Content-Type': 'application/json' })
			return res.end(JSON.stringify({ error: 'Unauthorized' }))
		}
		const url = new URL(req.url, 'http://localhost')
		let rawCaller = req.headers['x-caller-phone'] || url.searchParams.get('caller_phone') || null
		if (rawCaller && (rawCaller.includes('{{') || rawCaller.trim() === '')) {
			rawCaller = null
		}
		const callerPhone = rawCaller ? rawCaller.trim() : null
		context = { agentId, callerPhone }
	} else {
		const base = getBaseUrl(req)
		const authHeader = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", authorization_uri="${base}/oauth/authorize"`
		const rawAuth = req.headers.authorization || ''
		const token = rawAuth.startsWith('Bearer ') ? rawAuth.slice(7).trim() : null
		if (!token) {
			res.writeHead(401, {
				'Content-Type': 'application/json',
				'WWW-Authenticate': authHeader,
				'Access-Control-Allow-Origin': '*'
			})
			if (req.method === 'HEAD') return res.end()
			return res.end(JSON.stringify({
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
		}
		const sessionToken = sessions.getToken(token)
		if (!sessionToken) {
			res.writeHead(401, {
				'Content-Type': 'application/json',
				'WWW-Authenticate': `${authHeader}, error="invalid_token"`,
				'Access-Control-Allow-Origin': '*'
			})
			if (req.method === 'HEAD') return res.end()
			return res.end(JSON.stringify({
				error: 'Invalid or expired token',
				message: 'Token is invalid or expired. Ask the user to re-authorize at the authorization_url.',
				authorization_url: `${base}/oauth/authorize?client_id=mcp_client&response_type=code`
			}, null, '\t'))
		}
		if (req.method !== 'POST') {
			res.writeHead(405, { 'Content-Type': 'application/json' })
			return res.end(JSON.stringify({ error: 'Method Not Allowed' }))
		}
		sessions.touchToken(token)
		context = { token, userId: sessionToken.user_id, session: sessionToken }
	}
	let body = ''
	if (req.rawBody !== undefined) {
		body = req.rawBody.toString('utf8')
	} else {
		try {
			const raw = await readBody(req)
			body = raw.toString('utf8')
		} catch (err) {
			return send(res, err.status || 400, { error: err.message })
		}
	}
	const rpcRes = await dispatchMcp(body, context)
	res.writeHead(rpcRes.status, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(rpcRes.body)
}

async function handleHttpRequest (req, res) {
	const start = Date.now()
	const ip = getClientIp(req)
	const url = new URL(req.url, 'http://localhost')
	const pathname = url.pathname
	res.on('finish', () => {
		if (!process.env.NODE_TEST_CONTEXT) {
			const duration = Date.now() - start
			console.log(`[HTTP] ${req.method} ${req.url} ${res.statusCode} (${duration}ms) - ${ip}`)
		}
	})
	res.setHeader('X-Content-Type-Options', 'nosniff')
	res.setHeader('X-Frame-Options', 'SAMEORIGIN')
	res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
	if (req.method === 'OPTIONS' && (pathname === '/' || pathname === '/mcp')) {
		res.writeHead(204, {
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Version',
			'Access-Control-Max-Age': '86400'
		})
		return res.end()
	}
	if ((pathname === '/mcp' && (req.method === 'POST' || req.method === 'GET' || req.method === 'HEAD')) ||
		(pathname === '/' && req.method === 'POST')) {
		return handleMcp(req, res)
	}
	const isBrowserOAuthNav = (req.method === 'GET' || req.method === 'HEAD') &&
		pathname === '/oauth/authorize' &&
		req.headers.accept?.includes('text/html') &&
		!req.headers.accept?.includes('application/json')
	const matched = isBrowserOAuthNav ? null : matchRoute(req.method, pathname)
	const isApiNamespace = !isBrowserOAuthNav && (
		pathname.startsWith('/api/') ||
		pathname.startsWith('/webhook/') ||
		pathname.startsWith('/.well-known/') ||
		pathname.startsWith('/oauth/')
	)
	if (matched || isApiNamespace) {
		try {
			const session = await getSession(req)
			let body = {}
			if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
				const raw = await readBody(req)
				req.rawBody = raw
				const str = raw.toString('utf8').trim()
				if (str) {
					if (req.headers['content-type']?.includes('application/json')) {
						try {
							body = JSON.parse(str)
						} catch (err) {
							return send(res, 400, { error: 'invalid JSON' })
						}
					} else {
						try {
							body = Object.fromEntries(new URLSearchParams(str).entries())
						} catch {
							body = str
						}
					}
				}
			}
			const result = await dispatchApiRequest({
				method: req.method,
				url: req.url,
				body,
				session,
				userId: session?.user_id || null,
				headers: req.headers,
				req,
				res,
				matched
			})
			if (res.writableEnded || res.headersSent) return
			if (pathname.startsWith('/.well-known/')) {
				res.writeHead(200, {
					'Content-Type': 'application/json; charset=utf-8',
					'Access-Control-Allow-Origin': '*'
				})
				return res.end(JSON.stringify(result, null, '\t'))
			}
			const status = (typeof res.statusCode === 'number' && res.statusCode !== 200) ? res.statusCode : 200
			return send(res, status, result ?? { ok: true })
		} catch (err) {
			if (res.writableEnded || res.headersSent) return
			if (!process.env.NODE_TEST_CONTEXT) {
				console.error(err)
			}
			const status = (typeof err.status === 'number' && err.status >= 400 && err.status < 600) ? err.status : ((typeof err.code === 'number' && err.code >= 400 && err.code < 600) ? err.code : 400)
			return send(res, status, { error: err.code || 'invalid_request', error_description: err.message, message: err.message })
		}
	}

	// statics & SPA fallback
	if (req.method === 'GET' || req.method === 'HEAD') {
		if (pathname.split('/').some(part => part.startsWith('.') && part !== '.well-known')) {
			return send(res, 404, { error: 'not found' }, req)
		}
		const base = getBaseUrl(req)
		res.setHeader('Link', `<${base}/.well-known/oauth-protected-resource>; rel="oauth-protected-resource", <${base}/mcp>; rel="mcp-server"`)
		const SpaPathnames = {
			'/': true,
			'/index.html': true,
			'/not-found': true,
			'/login': true,
			'/login/verify': true,
			'/auth': true,
			'/oauth/authorize': true,
			'/agents': true,
			'/agents/new': true,
			'/account': true,
			'/privacy': true,
			'/terms': true
		}
		if (pathname in SpaPathnames) {
			return sendIndexHtml(req, res)
		}
		statics(req, res, () => {
			sendIndexHtml(req, res)
		})
		return
	}

	console.warn(`[HTTP] 404 ${req.method} ${pathname}`)
	send(res, 404, { error: 'not found' })
}
