import { addRoute, getApiSpec, version } from '../router.js'
import * as auth from '../api/auth.js'
import * as account from '../api/account.js'
import * as sessions from '../api/sessions.js'
import { parseCookies, getBaseUrl } from '../util.js'
import { getProtectedResourceMetadata, getAuthServerMetadata } from '../oauth.js'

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
		description: 'Initiates a login challenge by sending a verification code or magic link to an email address or phone number.'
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
			res.setHeader('Set-Cookie', `session_id=${status.session_id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 60 * 60}`)
		}
		delete status.setCookie
		return status
	}, {
		summary: 'Inspect authentication challenge status',
		description: 'Returns the active challenge or session state.'
	})

	addRoute('PATCH', '/api/auth', async ({ body, session, req, res, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const callerSessionId = session?.id || cookies.session_id || null
		const ua = req?.headers?.['user-agent'] || headers?.['user-agent']
		const ip = req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.socket?.remoteAddress || null
		const isMagicTokenApproval = Boolean(body.token && !body.code && !body.identity && !body.identity_id && !body.resend)
		const targetSessionId = body.session_id || callerSessionId
		const result = await auth.answerChallenge(targetSessionId || body, body, ua, ip)
		if (result.complete && res && !isMagicTokenApproval) {
			if (result.session?.id) {
				res.setHeader('Set-Cookie', `session_id=${result.session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 24 * 60 * 60}`)
			} else if (result.consent_token) {
				res.setHeader('Set-Cookie', 'session_id=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
			}
		}
		return result
	}, {
		summary: 'Answer or advance authentication challenge',
		description: 'Advances the active challenge by verifying a code or token, or selecting an identity factor.'
	})

	addRoute('DELETE', '/api/auth', async ({ session, userId, req, query, body, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetId = query?.session_id || body?.session_id || cookies.session_id || null
		return auth.cancelChallenge(targetId, userId || session?.user_id || null)
	}, {
		summary: 'Cancel authentication challenge',
		description: 'Cancels the active login or merge challenge without destroying an authenticated session.'
	})

	addRoute('GET', '/oauth/authorize', async ({ query, session }) => auth.prepareOAuthAuthorize(query, session), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization endpoint'
	})

	addRoute('POST', '/oauth/authorize/consent', async ({ body, session }) => auth.approveOAuthConsent(body?.consent_token, session?.user_id || null), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization consent endpoint'
	})

	addRoute('POST', '/oauth/token', async ({ body }) => auth.exchangeOAuthToken(body), {
		capability: 'public',
		spec: false,
		summary: 'OAuth token endpoint'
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
		summary: 'OAuth token revocation endpoint'
	})

	addRoute('GET', '/.well-known/oauth-protected-resource', async ({ req }) => getProtectedResourceMetadata(getBaseUrl(req)), {
		capability: 'public',
		spec: false,
		summary: 'OAuth protected resource metadata'
	})

	addRoute('GET', '/.well-known/oauth-authorization-server', async ({ req }) => getAuthServerMetadata(getBaseUrl(req)), {
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization server metadata'
	})

	addRoute('GET', '/api/account', async ({ userId, session }) => account.getAccount(userId, session?.id), {
		capability: 'account:read',
		summary: 'Get current user account and sessions'
	})

	addRoute('PATCH', '/api/account/security', async ({ userId, body }) => account.updateSecuritySettings(userId, body), {
		capability: 'account:write',
		summary: 'Update security settings and display name'
	})

	addRoute('GET', '/api/account/identities', async ({ userId }) => account.listIdentities(userId), {
		capability: 'account:read',
		summary: 'List linked authentication identities'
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
		summary: 'Request linking an identity'
	})

	addRoute('POST', '/api/account/identities/verify', async ({ userId, body, session, req, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetSessionId = session?.id || cookies.session_id || null
		return account.verifyIdentityLink(userId, body, targetSessionId)
	}, {
		capability: 'account:write',
		summary: 'Verify and link an identity'
	})

	addRoute('DELETE', '/api/account/identities/:identityId', async ({ userId, params }) => account.unlinkIdentity(userId, params.identityId), {
		capability: 'account:write',
		summary: 'Unlink an identity'
	})

	addRoute('PATCH', '/api/account/identities/:identityId', async ({ userId, params, body }) => account.updateIdentity(userId, params.identityId, body), {
		capability: 'account:write',
		summary: 'Update identity preferences'
	})

	addRoute('GET', '/api/sessions', async ({ userId, session }) => sessions.listSessions(userId, session?.id), {
		capability: 'sessions:read',
		summary: 'List active sessions'
	})

	addRoute('DELETE', '/api/sessions/current', async ({ session, req, res, headers }) => {
		const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
		const targetSessionId = session?.id || cookies.session_id
		if (targetSessionId) {
			sessions.logout(targetSessionId)
		}
		if (res) {
			res.setHeader('Set-Cookie', 'session_id=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
		}
		return { ok: true }
	}, {
		capability: 'public',
		summary: 'Log out current session'
	})

	addRoute('DELETE', '/api/sessions/:sessionId', async ({ params, userId, session, res }) => {
		sessions.deleteSession(params.sessionId, userId, session?.id)
		if (res && (session?.id === params.sessionId || params.sessionId === 'current')) {
			res.setHeader('Set-Cookie', 'session_id=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
		}
		return { ok: true }
	}, {
		capability: 'sessions:write',
		summary: 'Revoke specific session'
	})

	addRoute('DELETE', '/api/sessions', async ({ userId, session }) => {
		sessions.deleteOtherSessions(userId, session?.id)
		return { ok: true }
	}, {
		capability: 'sessions:write',
		summary: 'Revoke other active sessions'
	})
}
