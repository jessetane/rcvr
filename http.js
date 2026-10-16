import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import ecstatic from 'ecstatic'
import * as auth from './api/auth.js'
import * as sessions from './api/sessions.js'
import * as rest from './rest.js'
import * as agents from './agents.js'
import * as sms from './sms.js'
import * as voice from './voice.js'
import * as interactions from './interactions.js'
import * as billing from './billing.js'
import { dispatchMcp } from './mcp.js'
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
const MEDIA_DIR = path.join(__dirname, 'data', 'media')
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

function readBody (req) {
	return new Promise((resolve, reject) => {
		const chunks = []
		req.on('data', chunk => chunks.push(chunk))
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

async function readJson (req) {
	const raw = (await readBody(req)).toString('utf8').trim()
	if (!raw) return {}
	return JSON.parse(raw)
}

async function requireSession (req, res) {
	const session = await getSession(req)
	if (!session) {
		send(res, 401, { error: 'unauthorized' })
		return null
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
		context = { token, userId: sessionToken.user_id }
	}
	const chunks = []
	for await (const chunk of req) {
		chunks.push(chunk)
	}
	const body = Buffer.concat(chunks).toString()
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


	// POST /webhook/voice/incoming — Twilio inbound voice call gate & router
	if (req.method === 'POST' && pathname === '/webhook/voice/incoming') {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log('[Webhook] Received POST /webhook/voice/incoming')
		}
		const rawBody = await readBody(req)
		const bodyStr = rawBody.toString()
		let payload = {}
		try {
			if (req.headers['content-type']?.includes('application/json')) {
				payload = JSON.parse(bodyStr)
			} else {
				const params = new URLSearchParams(bodyStr)
				for (const [k, v] of params.entries()) {
					payload[k] = v
				}
			}
		} catch (err) {
			console.error('[Voice Inbound] Failed to parse webhook body:', err)
			res.writeHead(400, { 'Content-Type': 'text/xml' })
			return res.end('<Response><Say>Invalid request.</Say><Hangup/></Response>')
		}
		const twiml = await voice.handleIncomingVoiceCall(payload)
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		return res.end(twiml)
	}

	// POST /webhook/voice/:provider — generic voice webhook
	const matchVoiceWebhook = pathname.match(/^\/webhook\/voice\/([^\/]+)$/)
	if (req.method === 'POST' && matchVoiceWebhook) {
		const providerName = matchVoiceWebhook[1] || 'elevenlabs'
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[Webhook] Received POST /webhook/voice/${providerName}`)
		}
		const provider = voice.getProvider(providerName)
		const rawBody = await readBody(req)
		const signature = req.headers['elevenlabs-signature'] ||
			req.headers['x-elevenlabs-signature'] ||
			req.headers['x-retell-signature'] || ''
		if (!provider.verifySignature(rawBody, signature)) {
			return send(res, 401, { error: 'invalid signature' })
		}
		const payload = JSON.parse(rawBody.toString() || '{}')
		send(res, 200, { ok: true })
		const normalized = provider.normalizePayload(payload)
		interactions.handlePostInteraction(normalized).catch(err => console.error('post-interaction error:', err))
		return
	}

	// POST /webhook/sms — inbound Twilio SMS webhook
	if (req.method === 'POST' && pathname === '/webhook/sms') {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log('[Webhook] Received POST /webhook/sms')
		}
		const rawBody = await readBody(req)
		const bodyStr = rawBody.toString()
		let payload = {}
		try {
			if (req.headers['content-type']?.includes('application/json')) {
				payload = JSON.parse(bodyStr)
			} else {
				const params = new URLSearchParams(bodyStr)
				for (const [k, v] of params.entries()) {
					payload[k] = v
				}
			}
		} catch (err) {
			console.error('[SMS] Failed to parse webhook body:', err)
			res.writeHead(400, { 'Content-Type': 'text/xml' })
			return res.end('<Response></Response>')
		}
		sms.handleInboundSms(payload).catch(err => console.error('[SMS] Handler error:', err))
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		return res.end('<Response></Response>')
	}

	// POST /webhook/billing — Billing & subscription lifecycle webhook
	if (req.method === 'POST' && pathname === '/webhook/billing') {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log('[Webhook] Received POST /webhook/billing')
		}
		const rawBody = await readBody(req)
		const signature = req.headers['stripe-signature'] || ''
		if (!billing.verifyBillingSignature(rawBody, signature)) {
			return send(res, 401, { error: 'invalid signature' })
		}
		let event = null
		try {
			event = JSON.parse(rawBody.toString('utf8'))
		} catch (err) {
			return send(res, 400, { error: 'invalid JSON' })
		}
		try {
			const result = await billing.handleBillingWebhook(event)
			return send(res, 200, result)
		} catch (err) {
			console.error('[Billing Webhook] Error handling event:', err)
			return send(res, err.status || 500, { error: err.message })
		}
	}

	// GET /api/media/:filename — authenticated media endpoint
	const matchMedia = pathname.match(/^\/api\/media\/([^\/]+)$/)
	if (req.method === 'GET' && matchMedia) {
		const session = await requireSession(req, res)
		if (!session) return
		const filename = path.basename(matchMedia[1])
		const filePath = path.join(MEDIA_DIR, filename)
		const stat = fs.statSync(filePath, { throwIfNoEntry: false })
		if (!stat || !stat.isFile()) {
			return send(res, 404, { error: 'not found' })
		}
		const ext = path.extname(filename).toLowerCase()
		const mimeTypes = {
			'.jpg': 'image/jpeg',
			'.jpeg': 'image/jpeg',
			'.png': 'image/png',
			'.gif': 'image/gif',
			'.webp': 'image/webp',
			'.svg': 'image/svg+xml',
			'.heic': 'image/heic'
		}
		const contentType = mimeTypes[ext] || 'application/octet-stream'
		res.writeHead(200, {
			'Content-Type': contentType,
			'Content-Length': stat.size,
			'Cache-Control': 'private, max-age=86400'
		})
		const stream = fs.createReadStream(filePath)
		stream.on('error', err => {
			if (!res.headersSent) {
				send(res, 500, { error: 'failed to stream media' })
			}
		})
		stream.pipe(res)
		return
	}

	// POST /api/agents/:id/mcp — Built-in JSON-RPC MCP server endpoint
	const matchAgentMcp = pathname.match(/^\/api\/agents\/([^\/]+)\/mcp$/)
	if (req.method === 'POST' && matchAgentMcp) {
		const agentId = matchAgentMcp[1]
		return handleMcp(req, res, agentId)
	}

	// POST /api/agents/:id/initiation — Pre-call / conversation initiation webhook
	const matchAgentInitiation = pathname.match(/^\/api\/agents\/([^\/]+)\/initiation$/)
	if (req.method === 'POST' && matchAgentInitiation) {
		const agentId = matchAgentInitiation[1]
		const rawBody = await readBody(req)
		let payload = {}
		try {
			payload = JSON.parse(rawBody.toString() || '{}')
		} catch (e) {}
		const result = await voice.handleAgentInitiation(agentId, {
			headers: req.headers,
			rawBody,
			payload
		})
		if (result.error) {
			return send(res, result.status || 400, { error: result.error })
		}
		return send(res, result.status || 200, result.data)
	}

	// Universal REST & Protocol API dispatcher
	if (pathname.startsWith('/api/') || pathname.startsWith('/.well-known/') || pathname === '/oauth/token' || pathname === '/oauth/revoke' || (req.method === 'POST' && pathname === '/oauth/authorize/consent') || (req.method === 'GET' && pathname === '/oauth/authorize' && req.headers.accept?.includes('application/json'))) {
		const session = await getSession(req)
		let body = {}
		if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE') {
			const raw = (await readBody(req)).toString('utf8').trim()
			if (raw) {
				if (req.headers['content-type']?.includes('application/json')) {
					try {
						body = JSON.parse(raw)
					} catch (err) {
						return send(res, 400, { error: 'invalid JSON' })
					}
				} else {
					body = Object.fromEntries(new URLSearchParams(raw).entries())
				}
			}
		}
		try {
			const result = await rest.dispatchApiRequest({
				method: req.method,
				url: req.url,
				body,
				session,
				userId: session?.user_id,
				headers: req.headers,
				req,
				res
			})
			if (res.writableEnded) return
			if (pathname.startsWith('/.well-known/')) {
				res.writeHead(200, {
					'Content-Type': 'application/json; charset=utf-8',
					'Access-Control-Allow-Origin': '*'
				})
				return res.end(JSON.stringify(result, null, '\t'))
			}
			return send(res, 200, result)
		} catch (err) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.error(err)
			}
			const status = (typeof err.status === 'number' && err.status >= 400 && err.status < 600) ? err.status : ((typeof err.code === 'number' && err.code >= 400 && err.code < 600) ? err.code : 400)
			return send(res, status, { error: err.code || 'invalid_request', error_description: err.message })
		}
	}

	// OPTIONS / and OPTIONS /mcp — CORS preflight for MCP endpoints
	if (req.method === 'OPTIONS' && (pathname === '/' || pathname === '/mcp')) {
		res.writeHead(204, {
			'Access-Control-Allow-Origin': '*',
			'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
			'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Version',
			'Access-Control-Max-Age': '86400'
		})
		return res.end()
	}

	// Top-Level MCP JSON-RPC Server & Protected Resource Endpoint (/mcp and POST /)
	if ((pathname === '/mcp' && (req.method === 'POST' || req.method === 'GET' || req.method === 'HEAD')) ||
		(pathname === '/' && req.method === 'POST')) {
		return handleMcp(req, res)
	}

	// statics
	if (req.method === 'GET' || req.method === 'HEAD') {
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
