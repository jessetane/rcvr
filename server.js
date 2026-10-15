import 'dotenv/config'
import http from 'http'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import crypto from 'crypto'
import ecstatic from 'ecstatic'
import { WebSocketServer } from 'ws'
import RpcEngine from 'rpc-engine'
import * as api from './api/index.js'
import db from './db.js'
import { normalizePhone } from './phone.js'
import { runMigrations } from './migrate.js'
import {
	handleAgentMcp,
	handleMcp,
	getAgentMcpToken,
	discoverOAuth,
	generatePkce,
	exchangeOAuthCode,
	fetchMcpTools,
	handleProtectedResourceMetadata,
	handleAuthServerMetadata,
	handleAuthorize,
	handleAuthorizeConsent,
	handleToken,
	handleRevoke
} from './mcp/index.js'
import { onChange, notifyChange } from './events.js'
import {
	parseUA,
	getClientIp,
	safeReturnTo,
	escapeHtml,
	getBaseUrl,
	getAppName,
	getAppDescription,
	getCompanyName,
	getCompanyShortName,
	getCompanyUrl,
	getCompanyEmail
} from './util.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, 'data', 'media')
const indexTemplate = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')

await runMigrations()
await api.interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Startup Error]', e))
setInterval(() => api.interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Interval Error]', e)), 5 * 60 * 1000)
await api.agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Startup Error]', e))
setInterval(() => api.agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Interval Error]', e)), 60 * 60 * 1000)

const PORT = process.env.PORT || 8080
const { version } = JSON.parse(fs.readFileSync('./package.json', 'utf8'))

const statics = ecstatic('public', {
	cache: 'no-cache',
	mime: {
		'application/javascript': ['js', 'mjs']
	}
})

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

function parseCookies (req) {
	const list = {}
	const rc = req.headers.cookie
	rc && rc.split(';').forEach(cookie => {
		const parts = cookie.split('=')
		list[parts.shift().trim()] = decodeURI(parts.join('='))
	})
	return list
}

async function getSession (req) {
	const authHeader = req.headers.authorization || ''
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
	const session = api.auth.getSession(sessionId)
	if (session) {
		const ip = getClientIp(req)
		const ua = req.headers['user-agent'] || null
		db.prepare(`UPDATE sessions SET last_active_at = datetime('now'), ip = COALESCE(?, ip), user_agent = COALESCE(?, user_agent) WHERE id = ?`).run(ip || null, ua, session.id)
		if (ip) session.ip = ip
		if (ua) session.user_agent = ua
		if (isBearer) session.is_mcp = true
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

async function requireAgentAuth (req, res, agentId, { requireAdmin = false } = {}) {
	const session = await requireSession(req, res)
	if (!session) return null
	const membership = db.prepare('SELECT role FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agentId, session.user_id)
	if (!membership || (requireAdmin && membership.role !== 'admin')) {
		send(res, 403, { error: 'forbidden' })
		return null
	}
	return { session, membership }
}

function renderAuthConfirmationHtml (opts = {}) {
	const { token, email, device, ip, returnTo, isLink, willMerge, targetUser } = opts
	const appName = getAppName()
	const title = isLink ? (willMerge ? 'Merge Account & Link Email' : 'Link Email to Account') : 'Approve Sign-in'
	const userLabel = isLink ? (targetUser?.display_name ? `${targetUser.display_name} (${targetUser.identifier || targetUser.id})` : (targetUser?.identifier || targetUser?.id || 'Your Account')) : (device || 'Unknown Device')
	return `<!doctype html>
<html>
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
	<link rel="stylesheet" href="/index.css">
	<title>${escapeHtml(title)} · ${escapeHtml(appName)}</title>
</head>
<body>
	<div class="auth-page">
		<div class="auth-card">
			<div>
				<h1>${escapeHtml(title)}</h1>
				<p class="text muted" style="margin-top: 0.25rem;">${isLink ? `Link email <strong>${escapeHtml(email)}</strong> to your account` : `Sign-in requested for <strong>${escapeHtml(email)}</strong>`}</p>
			</div>
			<div class="details-box">
				<div><span class="muted">${isLink ? 'Account:' : 'Requesting Device:'}</span> <strong class="bold">${escapeHtml(userLabel)}</strong></div>
				${!isLink && ip ? `<div><span class="muted">IP Address:</span> <strong class="bold">${escapeHtml(ip)}</strong></div>` : ''}
			</div>
			${willMerge ? `
			<div class="warning-box">
				<span>⚠️</span>
				<div>This email is associated with an existing account. Approving will merge all agents, settings, and sessions into your current account.</div>
			</div>` : `
			<div class="warning-box">
				<span>⚠️</span>
				<div>Only approve this request if you initiated it.${isLink ? ' This will add this email as a verified sign-in method.' : ' Approving will immediately sign in the requesting device.'}</div>
			</div>`}
			<div id="auth-actions" class="column tight">
				<button type="button" id="approve-btn" class="positive" style="width: 100%; justify-content: center;">${isLink ? (willMerge ? 'Approve & Merge Accounts' : 'Link Email') : 'Approve Sign-in'}</button>
				<a href="/" style="align-self: center; font-size: 0.85rem; margin-top: 0.25rem;">Cancel / Deny</a>
			</div>
			<div id="auth-result" style="display: none; text-align: center; margin-top: 1rem;"></div>
		</div>
	</div>
	<script>
		document.getElementById('approve-btn').addEventListener('click', async function () {
			const btn = document.getElementById('approve-btn')
			btn.disabled = true
			btn.textContent = 'Approving...'
			try {
				const res = await fetch('/api/auth', {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ token: ${JSON.stringify(token)} })
				})
				const data = await res.json()
				if (!res.ok) throw new Error(data.error || 'Failed to approve request')
				document.getElementById('auth-actions').style.display = 'none'
				const resultEl = document.getElementById('auth-result')
				resultEl.style.display = 'block'
				const returnTo = ${JSON.stringify(returnTo || '')}
				const isLink = ${JSON.stringify(Boolean(isLink))}
				if (isLink && data.requiresMfa && data.session_id) {
					window.location.href = '/login/verify?session_id=' + encodeURIComponent(data.session_id)
					return
				}
				if (isLink && returnTo && data.complete) {
					window.location.href = returnTo
					return
				}
				const successTitle = ${JSON.stringify(isLink)} ? 'Email Linked' : 'Sign-in Approved'
				let msg = ${JSON.stringify(isLink)} ? 'Your email has been successfully linked to your account.' : 'Your requesting device is now signed in. You can close this window and return to your device.'
				if (data.requiresMfa) {
					msg = 'This verification step is complete. Please return to your requesting device to complete remaining verification (' + (data.remainingFactors || 1) + ' factor' + (data.remainingFactors === 1 ? '' : 's') + ' remaining).'
				}
				resultEl.innerHTML = '<div style="font-size: 2rem; margin-bottom: 0.5rem;">✅</div><h3>' + successTitle + '</h3><p class="text muted" style="margin-top: 0.25rem;">' + msg + '</p>' + (returnTo ? '<a href="' + returnTo + '" class="button positive" style="margin-top: 1rem; display: inline-flex;">Continue</a>' : '')
			} catch (err) {
				btn.disabled = false
				btn.textContent = ${JSON.stringify(isLink ? (willMerge ? 'Approve & Merge Accounts' : 'Link Email') : 'Approve Sign-in')}
				alert(err.message || 'Error approving request')
			}
		})
	</script>
</body>
</html>`
}

function renderAuthErrorHtml (message) {
	const appName = getAppName()
	return `<!doctype html>
<html>
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
	<link rel="stylesheet" href="/index.css">
	<title>Sign-in Error · ${escapeHtml(appName)}</title>
</head>
<body>
	<div class="auth-page">
		<div class="auth-card" style="text-align: center; align-items: center;">
			<h1>Invalid Link</h1>
			<p class="text muted">${escapeHtml(message || 'This sign-in link is invalid or has expired.')}</p>
			<a href="/login" style="margin-top: 1rem; font-size: 0.9rem;">Back to Sign In</a>
		</div>
	</div>
</body>
</html>`
}

const server = http.createServer(async (req, res) => {
	const start = Date.now()
	const ip = getClientIp(req)
	const url = new URL(req.url, 'http://localhost')
	const pathname = url.pathname

	res.on('finish', () => {
		const duration = Date.now() - start
		console.log(`[HTTP] ${req.method} ${req.url} ${res.statusCode} (${duration}ms) - ${ip}`)
	})

	// GET /auth — Magic link confirmation screen
	if (req.method === 'GET' && pathname === '/auth') {
		const token = url.searchParams.get('token') || url.searchParams.get('id')
		if (!token) {
			res.writeHead(302, { Location: '/login' })
			return res.end()
		}
		const returnTo = safeReturnTo(url.searchParams.get('return_to'))
		const otp = api.auth.getMagicOtp(token)
		if (!otp) {
			res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
			return res.end(renderAuthErrorHtml('This sign-in link is invalid or has expired.'))
		}
		const device = parseUA(otp.user_agent)
		let targetUser = null
		let willMerge = false
		if (otp.link_user_id) {
			targetUser = api.auth.getUserById(otp.link_user_id)
			const conflict = api.auth.getUserByIdentifier(otp.email)
			if (conflict && conflict.id !== otp.link_user_id) {
				willMerge = true
			}
		}
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
		return res.end(renderAuthConfirmationHtml({
			token,
			email: otp.email,
			device,
			ip: otp.ip,
			returnTo,
			isLink: !!otp.link_user_id,
			willMerge,
			targetUser
		}))
	}

	// POST /webhook/voice/incoming — Twilio inbound voice call gate & router
	if (req.method === 'POST' && pathname === '/webhook/voice/incoming') {
		console.log('[Webhook] Received POST /webhook/voice/incoming')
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
		const twiml = await api.voice.handleIncomingVoiceCall(payload)
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		return res.end(twiml)
	}

	// POST /webhook/voice/:provider — generic voice webhook
	const matchVoiceWebhook = pathname.match(/^\/webhook\/voice\/([^\/]+)$/)
	if (req.method === 'POST' && matchVoiceWebhook) {
		const providerName = matchVoiceWebhook[1] || 'elevenlabs'
		console.log(`[Webhook] Received POST /webhook/voice/${providerName}`)
		const provider = api.voice.getProvider(providerName)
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
		api.interactions.handlePostInteraction(normalized).catch(err => console.error('post-interaction error:', err))
		return
	}

	// POST /webhook/sms — inbound Twilio SMS webhook
	if (req.method === 'POST' && pathname === '/webhook/sms') {
		console.log('[Webhook] Received POST /webhook/sms')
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
		api.sms.handleInboundSms(payload).catch(err => console.error('[SMS] Handler error:', err))
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		return res.end('<Response></Response>')
	}

	// POST /webhook/stripe — Stripe billing & subscription lifecycle webhook
	if (req.method === 'POST' && pathname === '/webhook/stripe') {
		console.log('[Webhook] Received POST /webhook/stripe')
		const rawBody = await readBody(req)
		const signature = req.headers['stripe-signature'] || ''
		if (!api.stripe.verifyStripeSignature(rawBody, signature)) {
			return send(res, 401, { error: 'invalid signature' })
		}
		let event = null
		try {
			event = JSON.parse(rawBody.toString('utf8'))
		} catch (err) {
			return send(res, 400, { error: 'invalid JSON' })
		}
		try {
			const result = await api.stripe.handleStripeWebhook(event)
			return send(res, 200, result)
		} catch (err) {
			console.error('[Stripe Webhook] Error handling event:', err)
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

	// GET /api/agents/:id/mcp-servers/oauth/start — initiate OAuth PKCE flow
	const matchMcpOauthStart = pathname.match(/^\/api\/agents\/([^\/]+)\/mcp-servers\/oauth\/start$/)
	if (req.method === 'GET' && matchMcpOauthStart) {
		const agentId = matchMcpOauthStart[1]
		const auth = await requireAgentAuth(req, res, agentId, { requireAdmin: true })
		if (!auth) return
		const mcpUrl = url.searchParams.get('url')
		if (!mcpUrl) return send(res, 400, { error: 'url query param required' })
		const oauthInfo = await discoverOAuth(mcpUrl)
		if (!oauthInfo || !oauthInfo.authorizationEndpoint) {
			return send(res, 400, { error: 'No OAuth authorization endpoint discovered for this server' })
		}
		const { verifier, challenge } = generatePkce()
		const stateToken = crypto.randomBytes(24).toString('hex')
		const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
		const host = req.headers.host
		const protocol = req.headers['x-forwarded-proto'] || (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https')
		const redirectUri = appUrl ? `${appUrl}/api/mcp/oauth/callback` : `${protocol}://${host}/api/mcp/oauth/callback`
		api.mcp.saveOAuthState({
			token: stateToken,
			agentId,
			mcpUrl,
			tokenEndpoint: oauthInfo.tokenEndpoint,
			redirectUri,
			codeVerifier: verifier
		})
		const authUrl = new URL(oauthInfo.authorizationEndpoint)
		authUrl.searchParams.set('response_type', 'code')
		authUrl.searchParams.set('client_id', getAppName().toLowerCase())
		authUrl.searchParams.set('redirect_uri', redirectUri)
		authUrl.searchParams.set('code_challenge', challenge)
		authUrl.searchParams.set('code_challenge_method', 'S256')
		authUrl.searchParams.set('state', stateToken)
		res.statusCode = 302
		res.setHeader('Location', authUrl.toString())
		return res.end()
	}

	// GET /api/mcp/oauth/callback — handle OAuth callback and token exchange
	if (req.method === 'GET' && pathname === '/api/mcp/oauth/callback') {
		const code = url.searchParams.get('code')
		const stateToken = url.searchParams.get('state')
		const error = url.searchParams.get('error')
		if (error) {
			return send(res, 400, { error: `OAuth authorization failed: ${error}` })
		}
		if (!code || !stateToken) {
			return send(res, 400, { error: 'Missing code or state parameter' })
		}
		const oauthState = api.mcp.consumeOAuthState(stateToken)
		if (!oauthState) {
			return send(res, 400, { error: 'Invalid or expired OAuth state' })
		}
		try {
			const token = await exchangeOAuthCode(oauthState.token_endpoint, code, oauthState.redirect_uri, oauthState.code_verifier)
			try {
				await fetchMcpTools(oauthState.mcp_url, token)
			} catch (err) {
				console.warn('Failed to introspect tools during OAuth callback:', err.message)
			}
			api.mcp.addServer(oauthState.agent_id, { url: oauthState.mcp_url, token })
			await api.agents.syncVoiceTools(oauthState.agent_id)
			res.statusCode = 302
			res.setHeader('Location', `/agents/${oauthState.agent_id}/settings`)
			return res.end()
		} catch (err) {
			console.error('[MCP OAuth Callback] Exchange error:', err)
			return send(res, 500, { error: `Token exchange failed: ${err.message}` })
		}
	}

	// POST /api/agents/:id/mcp — Built-in JSON-RPC MCP server endpoint
	const matchAgentMcp = pathname.match(/^\/api\/agents\/([^\/]+)\/mcp$/)
	if (req.method === 'POST' && matchAgentMcp) {
		const agentId = matchAgentMcp[1]
		return handleAgentMcp(req, res, agentId)
	}

	// POST /api/agents/:id/initiation — Pre-call / conversation initiation webhook
	const matchAgentInitiation = pathname.match(/^\/api\/agents\/([^\/]+)\/initiation$/)
	if (req.method === 'POST' && matchAgentInitiation) {
		const agentId = matchAgentInitiation[1]
		const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
		if (!agent) {
			return send(res, 404, { error: 'Agent not found' })
		}
		const provider = api.voice.getProvider(agent.voice_provider || 'retell')
		const rawBody = await readBody(req)
		let payload = {}
		try {
			payload = JSON.parse(rawBody.toString() || '{}')
		} catch (e) {}
		const result = await provider.handleInitiation(agent, req, rawBody, payload)
		if (result.error) {
			return send(res, result.status || 400, { error: result.error })
		}
		return send(res, result.status || 200, result.data)
	}

	// Universal REST API dispatcher
	if (pathname.startsWith('/api/')) {
		const session = await getSession(req)
		let body = {}
		if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'DELETE') {
			try {
				body = await readJson(req)
			} catch (err) {
				return send(res, 400, { error: 'invalid JSON' })
			}
		}
		try {
			const result = await api.router.dispatchApiRequest({
				method: req.method,
				url: req.url,
				body,
				session,
				userId: session?.user_id,
				headers: req.headers,
				req,
				res
			})
			return send(res, 200, result)
		} catch (err) {
			console.error(err)
			const status = (typeof err.status === 'number' && err.status >= 400 && err.status < 600) ? err.status : ((typeof err.code === 'number' && err.code >= 400 && err.code < 600) ? err.code : 500)
			return send(res, status, { error: err.message })
		}
	}

	// OAuth Metadata
	if (req.method === 'GET' && pathname === '/.well-known/oauth-protected-resource') {
		return handleProtectedResourceMetadata(req, res)
	}
	if (req.method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
		return handleAuthServerMetadata(req, res)
	}

	// OAuth Endpoints
	if (req.method === 'GET' && pathname === '/oauth/authorize') {
		const query = Object.fromEntries(url.searchParams.entries())
		const session = await getSession(req)
		return handleAuthorize(req, res, query, session)
	}
	if (req.method === 'POST' && pathname === '/oauth/authorize/consent') {
		const session = await getSession(req)
		let body = {}
		const rawBody = (await readBody(req)).toString('utf8')
		if (req.headers['content-type']?.includes('application/json')) {
			try { body = JSON.parse(rawBody) } catch (e) {}
		} else {
			body = Object.fromEntries(new URLSearchParams(rawBody).entries())
		}
		return handleAuthorizeConsent(req, res, session, body)
	}
	if (req.method === 'POST' && pathname === '/oauth/token') {
		let body = {}
		const rawBody = (await readBody(req)).toString('utf8')
		if (req.headers['content-type']?.includes('application/json')) {
			try { body = JSON.parse(rawBody) } catch (e) {}
		} else {
			body = Object.fromEntries(new URLSearchParams(rawBody).entries())
		}
		return handleToken(req, res, body)
	}
	if (req.method === 'POST' && pathname === '/oauth/revoke') {
		let body = {}
		const rawBody = (await readBody(req)).toString('utf8')
		if (req.headers['content-type']?.includes('application/json')) {
			try { body = JSON.parse(rawBody) } catch (e) {}
		} else {
			body = Object.fromEntries(new URLSearchParams(rawBody).entries())
		}
		return handleRevoke(req, res, body)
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
		const authHeader = req.headers.authorization || ''
		const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null
		return handleMcp(req, res, token)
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
})

server.listen(PORT, () => {
	console.log(`server listening on port ${PORT}`)
})

const wsServer = new WebSocketServer({ server })
let wsClients = []
wsServer.on('connection', async (socket, req) => {
	const session = await getSession(req)
	if (!session || !session.user_id) {
		socket.close(4401, 'Unauthorized')
		return
	}
	const client = new RpcEngine()
	client.userId = session.user_id
	wsClients.push(client)
	client.serialize = JSON.stringify
	client.deserialize = JSON.parse
	client.methods = {
		ping: async () => {}
	}
	client.send = socket.send.bind(socket)
	socket.on('message', client.receive)
	socket.on('close', () => {
		wsClients = wsClients.filter(c => c !== client)
	})
})

function notifyWsClients (payload) {
	const data = typeof payload === 'object' && payload !== null ? payload : (payload ? { agentId: payload } : {})
	const agentId = data.agentId
	let allowedUserIds = null
	if (agentId) {
		const members = db.prepare('SELECT user_id FROM agent_team WHERE agent_id = ?').all(agentId)
		allowedUserIds = new Set(members.map(m => m.user_id))
	}
	for (const client of wsClients) {
		if (allowedUserIds && !allowedUserIds.has(client.userId)) {
			continue
		}
		try {
			client.call('change', data)
		} catch (err) {
			console.error('failed to dispatch:', err)
		}
	}
}

onChange(notifyWsClients)
