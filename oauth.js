import crypto from 'crypto'
import { getAppName, validateExternalUrl } from './util.js'

export {
	generatePkce,
	verifyCodeChallenge,
	isAllowedRedirectUri,
	validateAuthorizeParams,
	discoverOAuth,
	registerOAuthClient,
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

function parseWwwAuthenticate (header) {
	if (!header) return {}
	const matchResource = header.match(/resource_metadata="([^"]+)"/i) || header.match(/resource_metadata=([^, ]+)/i)
	const matchAuthUri = header.match(/authorization_uri="([^"]+)"/i) || header.match(/authorization_uri=([^, ]+)/i)
	const matchScope = header.match(/scope="([^"]+)"/i) || header.match(/scope=([^, ]+)/i)
	return {
		resourceMetadata: matchResource ? matchResource[1] : null,
		authorizationUri: matchAuthUri ? matchAuthUri[1] : null,
		scope: matchScope ? matchScope[1] : null
	}
}

async function fetchAuthServerMetadata (authServerUrl) {
	const parsed = validateExternalUrl(authServerUrl)
	const origin = parsed.origin
	const pathname = parsed.pathname.replace(/\/+$/, '')
	const candidateUrls = []
	if (pathname && pathname !== '') {
		candidateUrls.push(`${origin}/.well-known/oauth-authorization-server${pathname}`)
		candidateUrls.push(`${origin}/.well-known/openid-configuration${pathname}`)
		candidateUrls.push(`${authServerUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`)
		candidateUrls.push(`${authServerUrl.replace(/\/+$/, '')}/.well-known/openid-configuration`)
	}
	candidateUrls.push(`${origin}/.well-known/oauth-authorization-server`)
	candidateUrls.push(`${origin}/.well-known/openid-configuration`)
	for (const url of candidateUrls) {
		try {
			validateExternalUrl(url)
			const res = await fetch(url)
			if (!res.ok) continue
			const contentType = res.headers.get('content-type') || ''
			if (contentType.includes('application/json') || contentType.includes('application/jwt')) {
				const data = await res.json()
				if (data && (data.authorization_endpoint || data.token_endpoint)) {
					return data
				}
			}
		} catch (err) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.warn(`[oauth] Failed to fetch authorization server metadata from ${url}:`, err.message)
			}
		}
	}
	return null
}

async function discoverOAuth (serverUrl) {
	const parsedUrl = validateExternalUrl(serverUrl)
	const origin = parsedUrl.origin
	const pathname = parsedUrl.pathname.replace(/\/+$/, '')
	let headerResourceMetadata = null
	let headerAuthUri = null
	let headerScope = null
	let probeRes = await fetch(serverUrl, { method: 'GET' })
	if (probeRes.status === 405) {
		probeRes = await fetch(serverUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
		})
	}
	const wwwAuth = probeRes.headers?.get?.('www-authenticate')
	if (wwwAuth) {
		const parsedAuth = parseWwwAuthenticate(wwwAuth)
		headerResourceMetadata = parsedAuth.resourceMetadata
		headerAuthUri = parsedAuth.authorizationUri
		headerScope = parsedAuth.scope
	}
	const prmEndpoints = []
	if (headerResourceMetadata) {
		prmEndpoints.push(headerResourceMetadata)
	}
	if (pathname && pathname !== '') {
		prmEndpoints.push(`${origin}/.well-known/oauth-protected-resource${pathname}`)
		prmEndpoints.push(`${serverUrl.replace(/\/+$/, '')}/.well-known/oauth-protected-resource`)
	}
	prmEndpoints.push(`${origin}/.well-known/oauth-protected-resource`)
	let prmData = null
	for (const url of prmEndpoints) {
		try {
			validateExternalUrl(url)
			const res = await fetch(url)
			if (!res.ok) continue
			const contentType = res.headers.get('content-type') || ''
			if (contentType.includes('application/json') || contentType.includes('application/jwt')) {
				const json = await res.json()
				if (json && (json.authorization_servers || json.authorization_endpoint || json.resource)) {
					prmData = json
					break
				}
			}
		} catch (err) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.warn(`[oauth] Failed to probe protected resource metadata from ${url}:`, err.message)
			}
		}
	}
	if (prmData) {
		if (prmData.authorization_endpoint) {
			validateExternalUrl(prmData.authorization_endpoint)
			const tokenEp = prmData.token_endpoint || `${origin}/oauth/token`
			validateExternalUrl(tokenEp)
			if (prmData.registration_endpoint) validateExternalUrl(prmData.registration_endpoint)
			return {
				authorizationEndpoint: prmData.authorization_endpoint,
				tokenEndpoint: tokenEp,
				registrationEndpoint: prmData.registration_endpoint || null,
				scopesSupported: prmData.scopes_supported || (headerScope ? [headerScope] : []),
				resource: prmData.resource || serverUrl
			}
		}
		if (Array.isArray(prmData.authorization_servers)) {
			for (const authServer of prmData.authorization_servers) {
				const authMeta = await fetchAuthServerMetadata(authServer)
				if (authMeta?.authorization_endpoint) {
					validateExternalUrl(authMeta.authorization_endpoint)
					const tokenEp = authMeta.token_endpoint || `${new URL(authServer).origin}/oauth/token`
					validateExternalUrl(tokenEp)
					if (authMeta.registration_endpoint) validateExternalUrl(authMeta.registration_endpoint)
					return {
						authorizationEndpoint: authMeta.authorization_endpoint,
						tokenEndpoint: tokenEp,
						registrationEndpoint: authMeta.registration_endpoint || null,
						scopesSupported: prmData.scopes_supported || authMeta.scopes_supported || (headerScope ? [headerScope] : []),
						resource: prmData.resource || serverUrl
					}
				}
			}
		}
	}
	const authMeta = await fetchAuthServerMetadata(serverUrl)
	if (authMeta?.authorization_endpoint) {
		validateExternalUrl(authMeta.authorization_endpoint)
		const tokenEp = authMeta.token_endpoint || `${origin}/oauth/token`
		validateExternalUrl(tokenEp)
		if (authMeta.registration_endpoint) validateExternalUrl(authMeta.registration_endpoint)
		return {
			authorizationEndpoint: authMeta.authorization_endpoint,
			tokenEndpoint: tokenEp,
			registrationEndpoint: authMeta.registration_endpoint || null,
			scopesSupported: authMeta.scopes_supported || (headerScope ? [headerScope] : []),
			resource: serverUrl
		}
	}
	if (headerAuthUri) {
		validateExternalUrl(headerAuthUri)
		return {
			authorizationEndpoint: headerAuthUri,
			tokenEndpoint: `${origin}/oauth/token`,
			registrationEndpoint: null,
			scopesSupported: headerScope ? [headerScope] : [],
			resource: serverUrl
		}
	}
	return null
}

async function registerOAuthClient (registrationEndpoint, redirectUri) {
	validateExternalUrl(registrationEndpoint)
	const res = await fetch(registrationEndpoint, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			client_name: getAppName(),
			redirect_uris: [redirectUri],
			grant_types: ['authorization_code'],
			response_types: ['code'],
			token_endpoint_auth_method: 'none'
		})
	})
	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Dynamic client registration failed (HTTP ${res.status}): ${text || res.statusText}`)
	}
	const data = await res.json()
	if (!data?.client_id) {
		throw new Error('Dynamic client registration response missing client_id')
	}
	return {
		clientId: data.client_id,
		clientSecret: data.client_secret || null
	}
}

async function exchangeOAuthCode (tokenEndpoint, code, redirectUri, codeVerifier, clientId = null, clientSecret = null) {
	validateExternalUrl(tokenEndpoint)
	const params = new URLSearchParams({
		grant_type: 'authorization_code',
		client_id: clientId || getAppName().toLowerCase(),
		code,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier
	})
	const headers = {
		'Content-Type': 'application/x-www-form-urlencoded'
	}
	if (clientSecret) {
		headers['Authorization'] = `Basic ${Buffer.from(`${clientId || getAppName().toLowerCase()}:${clientSecret}`).toString('base64')}`
	}
	const res = await fetch(tokenEndpoint, {
		method: 'POST',
		headers,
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
