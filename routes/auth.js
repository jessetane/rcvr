import { addRoute, getApiSpec, version } from '../router.js'
import * as auth from '../api/auth.js'
import * as account from '../api/account.js'
import * as sessions from '../api/sessions.js'
import { parseCookies, getBaseUrl } from '../util.js'
import { getProtectedResourceMetadata, getAuthServerMetadata, registerOAuthClientMetadata } from '../oauth.js'

export function buildSessionCookie (req, value, maxAgeSeconds) {
	const secure = getBaseUrl(req).startsWith('https://') ? '; Secure' : ''
	return `session_id=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
}

export function registerAuthRoutes () {
	addRoute('GET', '/api/version', async () => version, {
		summary: 'Get system version',
		description: 'Returns the current running version string of the server.'
	})
	addRoute('GET', '/api/spec', async () => getApiSpec(), {
		summary: 'Get OpenAPI API Specification',
		description: 'Returns the full OpenAPI 3.0 specification for the REST API.'
	})
	addRoute('POST', '/api/auth', async ({ body, req, headers }) => {
		const identifier = body.identifier || body.phone || body.email || null
		const identity = body.identity || body.identity_id || null
		const ua = req?.headers?.['user-agent'] || headers?.['user-agent']
		const ip = req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.socket?.remoteAddress || null
		const result = await auth.createChallenge({
			identifier,
			identity,
			userAgent: ua,
			ip,
			returnTo: body.return_to,
			remember: body.remember,
			session_id: body.session_id,
			channel: body.channel || 'sms'
		})
		return {
			ok: true,
			isEmail: result.isEmail,
			provider: result.provider,
			identifier: result.identifier,
			session_id: result.session_id
		}
	}, {
		summary: 'Initiate authentication challenge',
		description: 'Initiates a login challenge by sending a verification code or magic link to an email address or phone number.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					identifier: { type: 'string', description: 'Email address or E.164 phone number' },
					identity: { type: 'string', description: 'Identity ID or identifier for factor selection' },
					identity_id: { type: 'string', description: 'Identity ID for factor selection' },
					phone: { type: 'string', description: 'Phone number (alternative to identifier)' },
					email: { type: 'string', description: 'Email address (alternative to identifier)' },
					channel: { type: 'string', enum: ['sms', 'call'], description: 'Verification channel for phone numbers (sms or call)' },
					session_id: { type: 'string', description: 'Optional existing challenge session ID' },
					return_to: { type: 'string', description: 'Optional destination URL path after verification' },
					remember: { type: 'boolean', description: 'Whether to keep session active' }
				}
			}
		}
	})
	addRoute('GET', '/api/auth', async ({ session, req, res, query, headers }) => {
		if (query?.token) {
			const inspection = auth.inspectMagicOtp(query.token)
			if (!inspection) {
				const err = new Error('invalid or expired sign-in link')
				err.status = 400
				throw err
			}
			return {
				token: query.token,
				email: inspection.email,
				device: inspection.device,
				ip: inspection.ip,
				isLink: inspection.isLink,
				willMerge: inspection.willMerge,
				targetUser: inspection.targetUser ? {
					id: inspection.targetUser.id,
					display_name: inspection.targetUser.display_name,
					identifier: inspection.targetUser.identifier
				} : null
			}
		}
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const callerSessionId = session?.id || cookies.session_id || null
		const target = query?.session_id || callerSessionId
		const status = auth.getAuthStatus(target, { isCookieSession: Boolean(callerSessionId && callerSessionId === target) })
		if (res && status.authenticated && status.complete && status.setCookie && status.session_id) {
			res.setHeader('Set-Cookie', buildSessionCookie(req, status.session_id, 30 * 24 * 60 * 60))
		}
		delete status.setCookie
		return status
	}, {
		summary: 'Inspect authentication challenge status',
		description: 'Returns the active challenge or session state.',
		parameters: {
			query: {
				session_id: { type: 'string', description: 'Session or challenge ID' }
			}
		}
	})
	addRoute('PATCH', '/api/auth', async ({ body, session, req, res, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const callerSessionId = session?.id || cookies.session_id || null
		const ua = req?.headers?.['user-agent'] || headers?.['user-agent']
		const ip = req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.socket?.remoteAddress || null
		const isMagicTokenApproval = Boolean(body.token && !body.code && !body.identity && !body.identity_id && !body.resend)
		const targetSessionId = body.session_id || callerSessionId
		const result = await auth.answerChallenge(targetSessionId || body, body, ua, ip, session?.user_id || null)
		if (result.complete && res && !isMagicTokenApproval) {
			if (result.session?.id) {
				res.setHeader('Set-Cookie', buildSessionCookie(req, result.session.id, 30 * 24 * 60 * 60))
			} else if (result.consent_token) {
				res.setHeader('Set-Cookie', buildSessionCookie(req, '', 0))
			}
		}
		return result
	}, {
		summary: 'Answer or advance authentication challenge',
		description: 'Advances the active challenge by verifying a code or token, or selecting an identity factor.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					code: { type: 'string', description: '6-digit verification code' },
					token: { type: 'string', description: 'Magic link token' },
					session_id: { type: 'string', description: 'Challenge session ID' },
					identity: { type: 'string', description: 'Identity ID or identifier to send or resend factor OTP' },
					identity_id: { type: 'string', description: 'Alternative to identity' },
					resend: { type: 'boolean', description: 'Whether to resend code to active factor' },
					channel: { type: 'string', enum: ['sms', 'call'], description: 'Verification channel' },
					return_to: { type: 'string', description: 'Optional return URL' },
					remember: { type: 'boolean', description: 'Whether to keep session active' }
				}
			}
		}
	})
	addRoute('DELETE', '/api/auth', async ({ session, userId, req, query, body, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetId = query?.session_id || body?.session_id || cookies.session_id || null
		return auth.cancelChallenge(targetId, userId || session?.user_id || null)
	}, {
		summary: 'Cancel authentication challenge',
		description: 'Cancels the active login or merge challenge without destroying an authenticated session.',
		parameters: {
			query: {
				session_id: { type: 'string', description: 'Optional challenge session ID' }
			}
		}
	})
	addRoute('POST', '/oauth/register', async ({ body, res }) => {
		const registered = registerOAuthClientMetadata(body)
		if (res) {
			res.statusCode = 201
		}
		return registered
	}, {
		capability: 'public',
		spec: false,
		summary: 'OAuth dynamic client registration endpoint',
		description: 'Registers a new OAuth 2.0 client dynamically (RFC 7591).'
	})
	addRoute('GET', '/oauth/authorize', async ({ query, session }) => auth.prepareOAuthAuthorize(query, session), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization endpoint',
		description: 'Prepares an OAuth authorization session and returns client/user details.'
	})
	addRoute('POST', '/oauth/authorize/consent', async ({ body, session }) => auth.approveOAuthConsent(body?.consent_token, session?.user_id || null), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization consent endpoint',
		description: 'Approves OAuth consent and returns authorization code redirect URL or access token.'
	})
	addRoute('POST', '/oauth/token', async ({ body, res }) => {
		const tokenRes = auth.exchangeOAuthToken(body)
		if (res) {
			res.setHeader('Cache-Control', 'no-store')
			res.setHeader('Pragma', 'no-cache')
		}
		return tokenRes
	}, {
		capability: 'public',
		spec: false,
		summary: 'OAuth token endpoint',
		description: 'Exchanges an authorization code or refresh token for a bearer token.'
	})
	addRoute('POST', '/oauth/revoke', async ({ body }) => {
		if (!body?.token) {
			const err = new Error('Missing token parameter')
			err.code = 'invalid_request'
			err.status = 400
			throw err
		}
		sessions.revokeToken(body.token)
		return { ok: true }
	}, {
		capability: 'public',
		spec: false,
		summary: 'OAuth token revocation endpoint',
		description: 'Revokes a bearer token.'
	})
	addRoute('GET', '/.well-known/oauth-protected-resource/*', async ({ req }) => getProtectedResourceMetadata(getBaseUrl(req)), {
		capability: 'public',
		spec: false,
		summary: 'OAuth protected resource metadata',
		description: 'Returns RFC 9728 OAuth 2.0 Protected Resource Metadata.'
	})
	addRoute('GET', '/.well-known/oauth-authorization-server/*', async ({ req }) => getAuthServerMetadata(getBaseUrl(req)), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization server metadata',
		description: 'Returns RFC 8414 OAuth 2.0 Authorization Server Metadata.'
	})
	addRoute('GET', '/.well-known/openid-configuration/*', async ({ req }) => getAuthServerMetadata(getBaseUrl(req)), {
		capability: 'public',
		spec: false,
		summary: 'OpenID Connect discovery metadata',
		description: 'Returns OpenID Connect / RFC 8414 Authorization Server Metadata.'
	})
	addRoute('GET', '/api/account', async ({ userId, session }) => account.getAccount(userId, session?.id), {
		capability: 'account:read',
		summary: 'Get current user account and sessions',
		description: 'Retrieves profile information, linked identities, security settings, and active sessions for the authenticated user.',
		mcp: {
			tool: 'account',
			action: 'get',
			toolDescription: 'Inspect and manage the signed-in user account, security settings, and linked identities'
		}
	})
	addRoute('PATCH', '/api/account/security', async ({ userId, body }) => account.updateSecuritySettings(userId, body), {
		capability: 'account:write',
		summary: 'Update security settings and display name',
		description: 'Updates required authentication factors (MFA) or user display name.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					required_factors: { type: 'integer', description: 'Number of verified factors required for authentication (>= 1)' },
					display_name: { type: 'string', description: 'User display name' }
				}
			}
		},
		mcp: {
			tool: 'account',
			action: 'update_security'
		}
	})
	addRoute('GET', '/api/account/identities', async ({ userId }) => account.listIdentities(userId), {
		capability: 'account:read',
		summary: 'List linked authentication identities',
		description: 'Lists all verified authentication identities (email, phone, oauth) linked to this account.',
		mcp: {
			tool: 'account',
			action: 'list_identities'
		}
	})
	addRoute('POST', '/api/account/identities/request', async ({ userId, body, req, headers }) => {
		const ua = req?.headers?.['user-agent'] || headers?.['user-agent']
		const ip = req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.socket?.remoteAddress || null
		return account.requestIdentityLink(userId, {
			provider: body.provider,
			identifier: body.identifier,
			channel: body.channel || 'sms',
			userAgent: ua,
			ip,
			returnTo: body.return_to
		})
	}, {
		capability: 'account:write',
		summary: 'Request linking an identity',
		description: 'Initiates linking a new phone number or email address to the current user account by sending a challenge.',
		parameters: {
			body: {
				type: 'object',
				required: ['provider', 'identifier'],
				properties: {
					provider: { type: 'string', enum: ['email', 'phone'], description: 'Identity provider type' },
					identifier: { type: 'string', description: 'Email address or phone number to link' },
					channel: { type: 'string', enum: ['sms', 'call'], description: 'Verification channel for phone numbers (sms or call)' },
					return_to: { type: 'string', description: 'Optional return URL' }
				}
			}
		},
		mcp: {
			tool: 'account',
			action: 'request_identity_link'
		}
	})
	addRoute('POST', '/api/account/identities/verify', async ({ userId, body, session, req, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetSessionId = session?.id || cookies.session_id || null
		return account.verifyIdentityLink(userId, body, targetSessionId)
	}, {
		capability: 'account:write',
		summary: 'Verify and link an identity',
		description: 'Completes identity linking with the verification code. Merges accounts if the identity belongs to another user.',
		parameters: {
			body: {
				type: 'object',
				required: ['provider', 'identifier'],
				properties: {
					provider: { type: 'string', enum: ['email', 'phone'] },
					identifier: { type: 'string', description: 'Email address or phone number' },
					code: { type: 'string', description: '6-digit verification code' }
				}
			}
		},
		mcp: {
			tool: 'account',
			action: 'verify_identity_link'
		}
	})
	addRoute('DELETE', '/api/account/identities/:identityId', async ({ userId, params }) => account.unlinkIdentity(userId, params.identityId), {
		capability: 'account:write',
		summary: 'Unlink an identity',
		description: 'Removes an authentication identity from the account.',
		params: {
			identityId: { type: 'string', description: 'ID of the linked identity to remove' }
		},
		mcp: {
			tool: 'account',
			action: 'unlink_identity'
		}
	})
	addRoute('PATCH', '/api/account/identities/:identityId', async ({ userId, params, body }) => account.updateIdentity(userId, params.identityId, body), {
		capability: 'account:write',
		summary: 'Update identity preferences',
		description: 'Updates is_contact and is_profile flags for a linked identity.',
		params: {
			identityId: { type: 'string', description: 'ID of the linked identity to update' }
		},
		parameters: {
			body: {
				type: 'object',
				properties: {
					is_contact: { type: 'boolean', description: 'Whether this identity receives outbound communications for its provider' },
					is_profile: { type: 'boolean', description: 'Whether this identity is used as the primary display handle' }
				}
			}
		},
		mcp: {
			tool: 'account',
			action: 'update_identity'
		}
	})
	addRoute('GET', '/api/sessions', async ({ userId, session }) => sessions.listSessions(userId, session?.id), {
		capability: 'sessions:read',
		summary: 'List active sessions',
		description: 'Returns all active login sessions and device information for the authenticated user.',
		mcp: {
			tool: 'sessions',
			action: 'list',
			toolDescription: 'Inspect and revoke active authentication sessions and tokens'
		}
	})
	addRoute('DELETE', '/api/sessions/current', async ({ session, req, res, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetSessionId = session?.id || cookies.session_id
		if (targetSessionId) {
			sessions.logout(targetSessionId)
		}
		if (res) {
			res.setHeader('Set-Cookie', buildSessionCookie(req, '', 0))
		}
		return { ok: true }
	}, {
		capability: 'public',
		summary: 'Log out current session',
		description: 'Revokes and destroys the active session for the authenticated user.'
	})
	addRoute('DELETE', '/api/sessions/:sessionId', async ({ params, userId, session, req, res }) => {
		sessions.deleteSession(params.sessionId, userId, session?.id)
		if (res && (session?.id === params.sessionId || params.sessionId === 'current')) {
			res.setHeader('Set-Cookie', buildSessionCookie(req, '', 0))
		}
		return { ok: true }
	}, {
		capability: 'sessions:write',
		summary: 'Revoke specific session',
		description: 'Revokes and deletes a specific session by ID.',
		params: {
			sessionId: { type: 'string', description: 'ID of the session to revoke' }
		},
		mcp: {
			tool: 'sessions',
			action: 'revoke'
		}
	})
	addRoute('DELETE', '/api/sessions', async ({ userId, session }) => {
		sessions.deleteOtherSessions(userId, session?.id)
		return { ok: true }
	}, {
		capability: 'sessions:write',
		summary: 'Revoke other active sessions',
		description: 'Revokes all active sessions for the current user except the current active session.',
		mcp: {
			tool: 'sessions',
			action: 'revoke_others'
		}
	})
}
