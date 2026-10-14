import { createHash, timingSafeEqual } from 'crypto'
import * as api from '../api/index.js'
import { escapeHtml, getBaseUrl } from '../util.js'

export {
	handleProtectedResourceMetadata,
	handleAuthServerMetadata,
	handleAuthorize,
	handleAuthorizeConsent,
	handleToken,
	handleRevoke,
	isAllowedRedirectUri,
	verifyCodeChallenge
}

function verifyCodeChallenge (verifier, challenge, method) {
	if (typeof verifier !== 'string' || typeof challenge !== 'string') return false
	if (method === 'S256') {
		const hash = createHash('sha256').update(verifier).digest('base64url')
		const bufHash = Buffer.from(hash)
		const bufChallenge = Buffer.from(challenge)
		if (bufHash.byteLength !== bufChallenge.byteLength) return false
		return timingSafeEqual(bufHash, bufChallenge)
	}
	return false
}

function isAllowedRedirectUri (redirectUri) {
	if (!redirectUri) return false
	let url
	try {
		url = new URL(redirectUri)
	} catch {
		return false
	}
	const envDomains = process.env.ALLOWED_REDIRECT_DOMAINS || 'localhost,127.0.0.1,[::1],chatgpt.com,chat.openai.com,claude.ai,typingmind.com,dify.ai,coze.com,poe.com,mistral.ai,cursor.com,vscode,cursor'
	const allowedDomains = envDomains.split(',').map(d => d.trim().toLowerCase()).filter(Boolean)
	const hostname = url.hostname.toLowerCase()
	const protocol = url.protocol.toLowerCase()
	if (protocol !== 'http:' && protocol !== 'https:') {
		const scheme = protocol.replace(/:$/, '')
		return allowedDomains.includes(scheme) || allowedDomains.includes(`${scheme}:`)
	}
	if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]') {
		return true
	}
	return allowedDomains.some(domain => {
		if (domain.startsWith('*.')) {
			const root = domain.slice(2)
			return hostname === root || hostname.endsWith(`.${root}`)
		}
		return hostname === domain
	})
}

async function handleProtectedResourceMetadata (req, res) {
	const base = getBaseUrl(req)
	const meta = {
		resource: `${base}/mcp`,
		authorization_servers: [base],
		authorization_endpoint: `${base}/oauth/authorize`,
		token_endpoint: `${base}/oauth/token`,
		scopes_supported: []
	}
	res.writeHead(200, {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*'
	})
	res.end(JSON.stringify(meta, null, '\t'))
}

async function handleAuthServerMetadata (req, res) {
	const base = getBaseUrl(req)
	const meta = {
		issuer: base,
		authorization_endpoint: `${base}/oauth/authorize`,
		token_endpoint: `${base}/oauth/token`,
		revocation_endpoint: `${base}/oauth/revoke`,
		response_types_supported: ['code'],
		grant_types_supported: ['authorization_code'],
		token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
		revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
		code_challenge_methods_supported: ['S256'],
		client_id_metadata_document_supported: true
	}
	res.writeHead(200, {
		'Content-Type': 'application/json; charset=utf-8',
		'Access-Control-Allow-Origin': '*'
	})
	res.end(JSON.stringify(meta, null, '\t'))
}

function validateAuthorizeParams (query) {
	if (query.redirect_uri) {
		if (!isAllowedRedirectUri(query.redirect_uri)) {
			console.warn(`[oauth] Unauthorized redirect_uri: "${query.redirect_uri}". Add domain to ALLOWED_REDIRECT_DOMAINS to allow.`)
			const err = new Error(`redirect_uri is not allowed: ${query.redirect_uri}`)
			err.code = 'invalid_request'
			err.status = 400
			throw err
		}
		if (!query.code_challenge) {
			const err = new Error('code_challenge required when redirect_uri is provided')
			err.code = 'invalid_request'
			err.status = 400
			throw err
		}
	}
	if (query.code_challenge_method && !query.code_challenge) {
		const err = new Error('code_challenge_method provided without code_challenge')
		err.code = 'invalid_request'
		err.status = 400
		throw err
	}
	const codeChallenge = query.code_challenge || null
	const codeChallengeMethod = query.code_challenge_method || (codeChallenge ? 'S256' : null)
	if (codeChallengeMethod && codeChallengeMethod !== 'S256') {
		const err = new Error('unsupported code_challenge_method')
		err.code = 'invalid_request'
		err.status = 400
		throw err
	}
	return { codeChallenge, codeChallengeMethod }
}

async function handleAuthorize (req, res, query, session) {
	let validation
	try {
		validation = validateAuthorizeParams(query)
	} catch (err) {
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: err.code || 'invalid_request', error_description: err.message }))
		return
	}
	let consent = null
	if (query.consent_token) {
		consent = api.mcp.getConsentSession(query.consent_token, { consume: false })
	}
	const effectiveUserId = consent?.userId || session?.user_id
	const returnUrl = `/oauth/authorize?${new URLSearchParams(query).toString()}`
	if (!effectiveUserId) {
		res.writeHead(302, { Location: `/login?return_to=${encodeURIComponent(returnUrl)}` })
		return res.end()
	}
	const consentToken = consent ? consent.id : api.mcp.createConsentSession({
		userId: effectiveUserId,
		clientId: query.client_id || 'mcp_client',
		redirectUri: query.redirect_uri || null,
		state: query.state || null,
		codeChallenge: validation.codeChallenge,
		codeChallengeMethod: validation.codeChallengeMethod
	})
	const user = api.auth.getUserById(effectiveUserId)
	const clientName = query.client_id || consent?.clientId || 'AI Assistant / MCP Client'
	const signedInUser = user?.display_name ? (user.identifier ? `${user.display_name} (${user.identifier})` : user.display_name) : (user?.identifier || 'User')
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
	const consentToken = body.consent_token
	if (!consentToken) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: 'invalid_request', error_description: 'Missing consent_token' }))
		return
	}
	const consent = api.mcp.getConsentSession(consentToken, { consume: true })
	if (!consent) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or expired consent token' }))
		return
	}
	if (session?.user_id && consent.userId !== session.user_id) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Consent token user mismatch' }))
		return
	}
	try {
		validateAuthorizeParams({
			redirect_uri: consent.redirectUri,
			code_challenge: consent.codeChallenge,
			code_challenge_method: consent.codeChallengeMethod
		})
	} catch (err) {
		res.writeHead(err.status || 400, { 'Content-Type': 'application/json; charset=utf-8' })
		res.end(JSON.stringify({ error: err.code || 'invalid_request', error_description: err.message }))
		return
	}
	const code = api.mcp.createAuthCode({
		userId: consent.userId,
		clientId: consent.clientId || 'mcp_client',
		redirectUri: consent.redirectUri || null,
		codeChallenge: consent.codeChallenge,
		codeChallengeMethod: consent.codeChallengeMethod
	})
	if (consent.redirectUri) {
		const redirectUrl = new URL(consent.redirectUri)
		redirectUrl.searchParams.set('code', code)
		if (consent.state) {
			redirectUrl.searchParams.set('state', consent.state)
		}
		res.writeHead(302, { Location: redirectUrl.toString() })
		return res.end()
	}
	const mcpToken = api.mcp.createToken({
		userId: consent.userId,
		clientId: consent.clientId || 'mcp_client',
		name: `${consent.clientId || 'MCP'} Session`
	})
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
			<pre style="background:var(--bg-1);padding:14px;border:1px solid var(--border);border-radius:6px;font-family:monospace;font-size:1.05rem;user-select:all;word-break:break-all;white-space:pre-wrap;margin-bottom:1.5rem;">${escapeHtml(mcpToken.token)}</pre>
			<a href="/" style="display:block;text-align:center;color:var(--link-color);font-size:0.9rem;">Return to Dashboard</a>
		</div>
	</body>
</html>`
	res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
	res.end(html)
}

async function handleToken (req, res, body = {}) {
	const code = body.code
	const redirectUri = body.redirect_uri
	const codeVerifier = body.code_verifier
	if (!code) {
		console.warn('[oauth] Token exchange failed: Missing code')
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		return res.end(JSON.stringify({ error: 'invalid_request', error_description: 'Missing code' }))
	}
	const authCode = api.mcp.consumeAuthCode(code)
	if (!authCode) {
		console.warn('[oauth] Token exchange failed: Invalid or expired authorization code')
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }))
	}
	if (authCode.redirect_uri && authCode.redirect_uri !== redirectUri) {
		console.warn(`[oauth] Token exchange failed: redirect_uri mismatch (expected "${authCode.redirect_uri}", got "${redirectUri}")`)
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }))
	}
	if (authCode.code_challenge) {
		if (!codeVerifier) {
			console.warn('[oauth] Token exchange failed: Missing code_verifier')
			res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
			return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Missing code_verifier' }))
		}
		if (typeof codeVerifier !== 'string' || codeVerifier.length < 43 || codeVerifier.length > 128) {
			console.warn(`[oauth] Token exchange failed: code_verifier length invalid (${codeVerifier?.length})`)
			res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
			return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid code_verifier' }))
		}
		if (!verifyCodeChallenge(codeVerifier, authCode.code_challenge, authCode.code_challenge_method)) {
			console.warn('[oauth] Token exchange failed: PKCE verification failed')
			res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
			return res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid code_verifier' }))
		}
	}
	const mcpToken = api.mcp.createToken({
		userId: authCode.user_id,
		clientId: authCode.client_id || 'mcp_client',
		name: `${authCode.client_id || 'MCP'} Session`
	})
	res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(JSON.stringify({
		access_token: mcpToken.token,
		token_type: 'Bearer',
		expires_in: 365 * 24 * 60 * 60
	}))
}

async function handleRevoke (req, res, body = {}) {
	const token = body.token
	if (!token) {
		res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
		return res.end(JSON.stringify({ error: 'invalid_request', error_description: 'Missing token parameter' }))
	}
	api.mcp.revokeToken(token)
	res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
	res.end(JSON.stringify({ ok: true }))
}
