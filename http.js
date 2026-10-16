import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import ecstatic from 'ecstatic'
import * as api from './api/index.js'
import * as agents from './agents.js'
import * as sms from './sms.js'
import * as voice from './voice.js'
import * as interactions from './interactions.js'
import * as stripe from './stripe.js'
import { dispatchMcpRpc } from './mcp.js'
import { getProtectedResourceMetadata, getAuthServerMetadata } from './oauth.js'
import {
	safeReturnTo,
	escapeHtml,
	getAppName,
	getAppDescription,
	getCompanyName,
	getCompanyShortName,
	getCompanyUrl,
	getCompanyEmail
} from './util.js'

export {
	handleHttpRequest,
	getSession,
	getBaseUrl,
	getClientIp,
	handleMcp,
	handleAgentMcp,
	handleProtectedResourceMetadata,
	handleAuthServerMetadata,
	handleAuthorize,
	handleAuthorizeConsent,
	handleToken,
	handleRevoke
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

function getBaseUrl (req) {
	if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '')
	if (req && req.headers?.host) {
		const host = req.headers.host
		const proto = req.headers['x-forwarded-proto'] || (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https')
		return `${proto}://${host}`
	}
	return 'http://localhost:8080'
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

function parseCookies (req) {
	const list = {}
	const rc = req?.headers?.cookie
	rc && rc.split(';').forEach(cookie => {
		const parts = cookie.split('=')
		list[parts.shift().trim()] = decodeURI(parts.join('='))
	})
	return list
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
	const session = api.sessions.getSession(sessionId, { ip, userAgent: ua })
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

async function requireAgentAuth (req, res, agentId, { requireAdmin = false } = {}) {
	const session = await requireSession(req, res)
	if (!session) return null
	const caps = api.router.getAgentCapabilities(session.user_id, agentId)
	if (!caps.length || (requireAdmin && !caps.includes('*'))) {
		send(res, 403, { error: 'forbidden' })
		return null
	}
	return { session }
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

async function handleProtectedResourceMetadata (req, res) {
	const base = getBaseUrl(req)
	const meta = getProtectedResourceMetadata(base)
	res.writeHead(200, {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*'
	})
	res.end(JSON.stringify(meta, null, '\t'))
}

async function handleAuthServerMetadata (req, res) {
	const base = getBaseUrl(req)
	const meta = getAuthServerMetadata(base)
	res.writeHead(200, {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*'
	})
	res.end(JSON.stringify(meta, null, '\t'))
}

async function handleAuthorize (req, res, query, session) {
	let prep
	try {
		prep = api.auth.prepareOAuthAuthorize(query, session)
	} catch (err) {
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: err.code || 'invalid_request', error_description: err.message }))
		return
	}
	if (prep.redirect) {
		res.writeHead(302, { Location: prep.redirect })
		return res.end()
	}
	const { consentToken, clientName, signedInUser } = prep
	const html = `<!doctype html>
<html>
	<head>
		<meta charset=utf-8>
		<meta name=viewport content=width=device-width,initial-scale=1,viewport-fit=cover>
		<link rel=stylesheet href=/index.css>
		<title>Authorize MCP Access</title>
	</head>
	<body>
		<div class="view column" style="max-width:440px;margin:50px auto;padding:24px;border:1px solid var(--border);border-radius:8px;background:var(--bg-2);">
			<h1>Authorize Access</h1>
			<p class="text" style="color:var(--text-2);text-align:center;margin-bottom:1.5rem;">
				<strong>${escapeHtml(clientName)}</strong> is requesting access to configure your agents, notes, team members, and interactions.
			</p>
			<form method="POST" action="/oauth/authorize/consent">
				<input type="hidden" name="consent_token" value="${escapeHtml(consentToken)}">
				<div class="field" style="margin-bottom:1.25rem;">
					<label style="font-size:0.85rem;color:var(--text-muted);">Signed in as</label>
					<div style="font-weight:600;padding:8px 0;">${escapeHtml(signedInUser)}</div>
				</div>
				<button class="positive" type="submit" style="width:100%;margin-bottom:0.75rem;">Authorize & Connect</button>
				<a href="/" style="display:block;text-align:center;color:var(--link-color);font-size:0.9rem;">Cancel</a>
			</form>
		</div>
	</body>
</html>`
	res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
	res.end(html)
}

async function handleAuthorizeConsent (req, res, session, body = {}) {
	let result
	try {
		result = api.auth.approveOAuthConsent(body.consent_token, session?.user_id || null)
	} catch (err) {
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: err.code || 'invalid_request', error_description: err.message }))
		return
	}
	if (result.redirectUrl) {
		res.writeHead(302, { Location: result.redirectUrl })
		return res.end()
	}
	const html = `<!doctype html>
<html>
	<head>
		<meta charset=utf-8>
		<meta name=viewport content=width=device-width,initial-scale=1,viewport-fit=cover>
		<link rel=stylesheet href=/index.css>
		<title>MCP Access Token</title>
	</head>
	<body>
		<div class="view column" style="max-width:480px;margin:50px auto;padding:24px;border:1px solid var(--border);border-radius:8px;background:var(--bg-2);">
			<h1>Access Token Ready</h1>
			<p class="text" style="color:var(--text-2);margin-bottom:1.25rem;">
				Copy this token and provide it to your AI assistant:
			</p>
			<pre style="background:var(--bg-1);padding:14px;border:1px solid var(--border);border-radius:6px;font-family:monospace;font-size:1.05rem;user-select:all;word-break:break-all;white-space:pre-wrap;margin-bottom:1.5rem;">${escapeHtml(result.token)}</pre>
			<a href="/" style="display:block;text-align:center;color:var(--link-color);font-size:0.9rem;">Return to Dashboard</a>
		</div>
	</body>
</html>`
	res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
	res.end(html)
}

async function handleToken (req, res, body = {}) {
	try {
		const tokenData = api.auth.exchangeOAuthToken(body)
		res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify(tokenData))
	} catch (err) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.warn(`[oauth] Token exchange failed: ${err.message}`)
		}
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: err.code || 'invalid_grant', error_description: err.message }))
	}
}

async function handleRevoke (req, res, body = {}) {
	const token = body.token
	if (!token) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		return res.end(JSON.stringify({ error: 'invalid_request', error_description: 'Missing token parameter' }))
	}
	api.sessions.revokeToken(token)
	res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(JSON.stringify({ ok: true }))
}

async function handleAgentMcp (req, res, agentId) {
	if (req.method !== 'POST') {
		res.writeHead(405, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ error: 'Method Not Allowed' }))
		return
	}
	const expectedToken = agents.getAgentMcpToken(agentId)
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
	const chunks = []
	for await (const chunk of req) {
		chunks.push(chunk)
	}
	const body = Buffer.concat(chunks).toString()
	const rpcRes = await dispatchMcpRpc(body, {
		name: getAppName().toLowerCase(),
		version: '1.0.0',
		tools: agents.inCallTools,
		executeTool: (name, args) => agents.executeInCallTool(name, args, context)
	})
	res.writeHead(rpcRes.status, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(rpcRes.body)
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
	const sessionToken = api.sessions.getToken(token)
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
	api.sessions.touchToken(token)
	const context = { token, userId: sessionToken.user_id }
	const chunks = []
	for await (const chunk of req) {
		chunks.push(chunk)
	}
	const body = Buffer.concat(chunks).toString()
	const rpcRes = await dispatchMcpRpc(body, {
		name: getAppName().toLowerCase(),
		version: '1.0.0',
		tools: [api.router.apiHttpTool],
		resources: [
			{
				uri: 'mcp://api/spec',
				name: 'REST API Specification',
				description: 'OpenAPI 3.0 specification for all REST endpoints accessible via the api_http tool.',
				mimeType: 'application/json'
			}
		],
		executeTool: (name, args) => api.router.executeTopLevelMcpTool(name, args, context),
		readResource: uri => {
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
	})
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

	// GET /auth — Magic link confirmation screen
	if (req.method === 'GET' && pathname === '/auth') {
		const token = url.searchParams.get('token') || url.searchParams.get('id')
		if (!token) {
			res.writeHead(302, { Location: '/login' })
			return res.end()
		}
		const returnTo = safeReturnTo(url.searchParams.get('return_to'))
		const inspection = api.auth.inspectMagicOtp(token)
		if (!inspection) {
			res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
			return res.end(renderAuthErrorHtml('This sign-in link is invalid or has expired.'))
		}
		res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
		return res.end(renderAuthConfirmationHtml({
			...inspection,
			returnTo
		}))
	}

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

	// POST /webhook/stripe — Stripe billing & subscription lifecycle webhook
	if (req.method === 'POST' && pathname === '/webhook/stripe') {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log('[Webhook] Received POST /webhook/stripe')
		}
		const rawBody = await readBody(req)
		const signature = req.headers['stripe-signature'] || ''
		if (!stripe.verifyStripeSignature(rawBody, signature)) {
			return send(res, 401, { error: 'invalid signature' })
		}
		let event = null
		try {
			event = JSON.parse(rawBody.toString('utf8'))
		} catch (err) {
			return send(res, 400, { error: 'invalid JSON' })
		}
		try {
			const result = await stripe.handleStripeWebhook(event)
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
		try {
			const { redirectUrl } = await api.agents.startMcpServerOAuth(agentId, mcpUrl, getBaseUrl(req))
			res.statusCode = 302
			res.setHeader('Location', redirectUrl)
			return res.end()
		} catch (err) {
			return send(res, err.status || 400, { error: err.message })
		}
	}

	// GET /api/mcp/oauth/callback — handle OAuth callback and token exchange
	if (req.method === 'GET' && pathname === '/api/mcp/oauth/callback') {
		try {
			const { redirectPath } = await api.agents.completeMcpServerOAuth({
				code: url.searchParams.get('code'),
				state: url.searchParams.get('state'),
				error: url.searchParams.get('error')
			})
			res.statusCode = 302
			res.setHeader('Location', redirectPath)
			return res.end()
		} catch (err) {
			console.error('[MCP OAuth Callback] Exchange error:', err)
			return send(res, err.status || 500, { error: err.status === 400 ? err.message : `Token exchange failed: ${err.message}` })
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
}
