import crypto from 'crypto'
import { getAppName } from './util.js'

export {
	generatePkce,
	verifyCodeChallenge,
	isAllowedRedirectUri,
	validateAuthorizeParams,
	discoverOAuth,
	exchangeOAuthCode,
	getProtectedResourceMetadata,
	getAuthServerMetadata
}

function generatePkce () {
	const verifier = crypto.randomBytes(32).toString('base64url')
	const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
	return { verifier, challenge }
}

function verifyCodeChallenge (verifier, challenge, method) {
	if (typeof verifier !== 'string' || typeof challenge !== 'string') return false
	if (method === 'S256') {
		const hash = crypto.createHash('sha256').update(verifier).digest('base64url')
		const bufHash = Buffer.from(hash)
		const bufChallenge = Buffer.from(challenge)
		if (bufHash.byteLength !== bufChallenge.byteLength) return false
		return crypto.timingSafeEqual(bufHash, bufChallenge)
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

function validateAuthorizeParams (query) {
	if (query.redirect_uri) {
		if (!isAllowedRedirectUri(query.redirect_uri)) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.warn(`[oauth] Unauthorized redirect_uri: "${query.redirect_uri}". Add domain to ALLOWED_REDIRECT_DOMAINS to allow.`)
			}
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

function getProtectedResourceMetadata (baseUrl) {
	const base = (baseUrl || 'http://localhost:8080').replace(/\/+$/, '')
	return {
		resource: `${base}/mcp`,
		authorization_servers: [base],
		authorization_endpoint: `${base}/oauth/authorize`,
		token_endpoint: `${base}/oauth/token`,
		scopes_supported: []
	}
}

function getAuthServerMetadata (baseUrl) {
	const base = (baseUrl || 'http://localhost:8080').replace(/\/+$/, '')
	return {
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
}
