import fs from 'fs'
import db from './db.js'
import { notifyChange } from './events.js'
import { getAppName, getAppDescription, parseCookies, getBaseUrl } from './util.js'
import { fetchMcpTools } from './mcp.js'
import { discoverOAuth, getProtectedResourceMetadata, getAuthServerMetadata } from './oauth.js'
import * as auth from './api/auth.js'
import * as account from './api/account.js'
import * as sessions from './api/sessions.js'
import * as agents from './api/agents.js'
import * as notes from './api/notes.js'
import * as templates from './api/templates.js'
import * as interactions from './interactions.js'
import * as voice from './voice.js'
import * as sms from './sms.js'
import * as billing from './billing.js'
import {
	getUsage,
	listMcpServers,
	addMcpServer,
	removeMcpServer,
	syncVoiceTools
} from './agents.js'
import { searchAvailableNumbers } from './phone.js'

export {
	ROLE_CAPABILITIES,
	userHasCapability,
	getAgentCapabilities,
	checkCapability,
	routes,
	dispatchApiRequest,
	getApiSpec
}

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

const routes = [
	{
		method: 'GET',
		path: '/api/version',
		capability: 'public',
		summary: 'Get system version',
		description: 'Returns the current running version string of the server.',
		handler: async () => version
	},
	{
		method: 'GET',
		path: '/api/spec',
		capability: 'public',
		summary: 'Get OpenAPI API Specification',
		description: 'Returns the full OpenAPI 3.0 specification for the REST API.',
		handler: async () => getApiSpec()
	},
	{
		method: 'POST',
		path: '/api/auth',
		capability: 'public',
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
		},
		handler: async ({ body, req, headers }) => {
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
		}
	},
	{
		method: 'GET',
		path: '/api/auth',
		capability: 'public',
		summary: 'Inspect authentication challenge status',
		description: 'Returns the active challenge or session state.',
		parameters: {
			query: {
				session_id: { type: 'string', description: 'Session or challenge ID' }
			}
		},
		handler: async ({ session, req, res, query, headers }) => {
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
		}
	},
	{
		method: 'PATCH',
		path: '/api/auth',
		capability: 'public',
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
		},
		handler: async ({ body, session, req, res, headers }) => {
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
		}
	},
	{
		method: 'DELETE',
		path: '/api/auth',
		capability: 'public',
		summary: 'Cancel authentication challenge',
		description: 'Cancels the active login or merge challenge without destroying an authenticated session.',
		parameters: {
			query: {
				session_id: { type: 'string', description: 'Optional challenge session ID' }
			}
		},
		handler: async ({ session, userId, req, query, body, headers }) => {
			const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
			const targetId = query?.session_id || body?.session_id || cookies.session_id || null
			return auth.cancelChallenge(targetId, userId || session?.user_id || null)
		}
	},
	{
		method: 'GET',
		path: '/oauth/authorize',
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization endpoint',
		description: 'Prepares an OAuth authorization session and returns client/user details.',
		handler: async ({ query, session }) => auth.prepareOAuthAuthorize(query, session)
	},
	{
		method: 'POST',
		path: '/oauth/authorize/consent',
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization consent endpoint',
		description: 'Approves OAuth consent and returns authorization code redirect URL or access token.',
		handler: async ({ body, session }) => auth.approveOAuthConsent(body?.consent_token, session?.user_id || null)
	},
	{
		method: 'POST',
		path: '/oauth/token',
		capability: 'public',
		spec: false,
		summary: 'OAuth token endpoint',
		description: 'Exchanges an authorization code or refresh token for a bearer token.',
		handler: async ({ body }) => auth.exchangeOAuthToken(body)
	},
	{
		method: 'POST',
		path: '/oauth/revoke',
		capability: 'public',
		spec: false,
		summary: 'OAuth token revocation endpoint',
		description: 'Revokes a bearer token.',
		handler: async ({ body }) => {
			if (!body?.token) {
				const err = new Error('Missing token parameter')
				err.code = 'invalid_request'
				err.status = 400
				throw err
			}
			sessions.revokeToken(body.token)
			return { ok: true }
		}
	},
	{
		method: 'GET',
		path: '/.well-known/oauth-protected-resource',
		capability: 'public',
		spec: false,
		summary: 'OAuth protected resource metadata',
		description: 'Returns RFC 9728 OAuth 2.0 Protected Resource Metadata.',
		handler: async ({ req }) => getProtectedResourceMetadata(getBaseUrl(req))
	},
	{
		method: 'GET',
		path: '/.well-known/oauth-authorization-server',
		capability: 'public',
		spec: false,
		summary: 'OAuth authorization server metadata',
		description: 'Returns RFC 8414 OAuth 2.0 Authorization Server Metadata.',
		handler: async ({ req }) => getAuthServerMetadata(getBaseUrl(req))
	},
	{
		method: 'GET',
		path: '/api/account',
		capability: 'account:read',
		summary: 'Get current user account and sessions',
		description: 'Retrieves profile information, linked identities, security settings, and active sessions for the authenticated user.',
		handler: async ({ userId, session }) => account.getAccount(userId, session?.id)
	},
	{
		method: 'PATCH',
		path: '/api/account/security',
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
		handler: async ({ userId, body }) => account.updateSecuritySettings(userId, body)
	},
	{
		method: 'GET',
		path: '/api/account/identities',
		capability: 'account:read',
		summary: 'List linked authentication identities',
		description: 'Lists all verified authentication identities (email, phone, oauth) linked to this account.',
		handler: async ({ userId }) => account.listIdentities(userId)
	},
	{
		method: 'POST',
		path: '/api/account/identities/request',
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
		handler: async ({ userId, body, req, headers }) => {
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
		}
	},
	{
		method: 'POST',
		path: '/api/account/identities/verify',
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
		handler: async ({ userId, body, session, req, headers }) => {
			const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
			const targetSessionId = session?.id || cookies.session_id || null
			return account.verifyIdentityLink(userId, body, targetSessionId)
		}
	},
	{
		method: 'DELETE',
		path: '/api/account/identities/:identityId',
		capability: 'account:write',
		summary: 'Unlink an identity',
		description: 'Removes an authentication identity from the account.',
		handler: async ({ userId, params }) => account.unlinkIdentity(userId, params.identityId)
	},
	{
		method: 'PATCH',
		path: '/api/account/identities/:identityId',
		capability: 'account:write',
		summary: 'Update identity preferences',
		description: 'Updates is_contact and is_profile flags for a linked identity.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					is_contact: { type: 'boolean', description: 'Whether this identity receives outbound communications for its provider' },
					is_profile: { type: 'boolean', description: 'Whether this identity is used as the primary display handle' }
				}
			}
		},
		handler: async ({ userId, params, body }) => account.updateIdentity(userId, params.identityId, body)
	},
	{
		method: 'GET',
		path: '/api/sessions',
		capability: 'sessions:read',
		summary: 'List active sessions',
		description: 'Returns all active login sessions and device information for the authenticated user.',
		handler: async ({ userId, session }) => sessions.listSessions(userId, session?.id)
	},
	{
		method: 'DELETE',
		path: '/api/sessions/current',
		capability: 'public',
		summary: 'Log out current session',
		description: 'Revokes and destroys the active session for the authenticated user.',
		handler: async ({ session, req, res, headers }) => {
			const cookies = parseCookies(req?.headers?.cookie || headers?.cookie || '')
			const targetSessionId = session?.id || cookies.session_id
			if (targetSessionId) {
				sessions.logout(targetSessionId)
			}
			if (res) {
				res.setHeader('Set-Cookie', 'session_id=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
			}
			return { ok: true }
		}
	},
	{
		method: 'DELETE',
		path: '/api/sessions/:sessionId',
		capability: 'sessions:write',
		summary: 'Revoke specific session',
		description: 'Revokes and deletes a specific session by ID.',
		handler: async ({ params, userId, session, res }) => {
			sessions.deleteSession(params.sessionId, userId, session?.id)
			if (res && (session?.id === params.sessionId || params.sessionId === 'current')) {
				res.setHeader('Set-Cookie', 'session_id=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
			}
			return { ok: true }
		}
	},
	{
		method: 'DELETE',
		path: '/api/sessions',
		capability: 'sessions:write',
		summary: 'Revoke other active sessions',
		description: 'Revokes all active sessions for the current user except the current active session.',
		handler: async ({ userId, session }) => {
			sessions.deleteOtherSessions(userId, session?.id)
			return { ok: true }
		}
	},
	{
		method: 'GET',
		path: '/api/templates',
		capability: 'public',
		summary: 'List agent starter templates',
		description: 'Returns all available pre-defined agent starter templates.',
		handler: async () => templates.listTemplates()
	},
	{
		method: 'GET',
		path: '/api/templates/:templateId',
		capability: 'public',
		summary: 'Get agent starter template',
		description: 'Retrieves full template metadata, prompt, voice settings, and extraction schema.',
		parameters: {
			path: {
				templateId: { type: 'string', description: 'Template identifier' }
			}
		},
		handler: async ({ params }) => {
			const template = templates.getTemplate(params.templateId)
			if (!template) {
				const err = new Error('template not found')
				err.status = 404
				throw err
			}
			return template
		}
	},
	{
		method: 'GET',
		path: '/api/phone-numbers',
		capability: 'user',
		summary: 'Search available local phone numbers',
		description: 'Searches for available local US phone numbers by area code before agent checkout or provisioning.',
		parameters: {
			query: {
				area_code: { type: 'string', description: '3-digit US area code (e.g. 617, 415, 212)' },
				limit: { type: 'integer', description: 'Maximum number of candidate numbers to return (default 10, max 30)' }
			}
		},
		handler: async ({ query }) => {
			const areaCode = query?.area_code || query?.areacode || query?.areaCode || '617'
			const limit = query?.limit ? Number(query.limit) : 10
			return searchAvailableNumbers(areaCode, { limit })
		}
	},
	{
		method: 'POST',
		path: '/api/agents',
		capability: 'user',
		summary: 'Create new agent',
		description: 'Creates a new sandbox agent with defaults or from a selected starter template.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					name: { type: 'string', description: 'Agent name' },
					description: { type: 'string', description: 'Agent description' },
					template: { type: 'string', description: 'Optional template identifier (e.g. receiver, front-desk, dispatch, clinical)' },
					template_id: { type: 'string', description: 'Alias for template' },
					system_prompt: { type: 'string', description: 'Custom system prompt override' },
					first_message: { type: 'string', description: 'Custom first message greeting override' },
					schema: { type: 'string', description: 'Custom JSON extraction schema' },
					emergency_phone: { type: 'string', description: 'Emergency callback phone' },
					timezone: { type: 'string', description: 'Agent timezone' }
				}
			}
		},
		handler: async ({ body, userId }) => agents.create(body, userId)
	},
	{
		method: 'GET',
		path: '/api/agents',
		capability: 'agent:list',
		summary: 'List agents',
		description: 'Returns all agents that the authenticated user belongs to.',
		handler: async ({ userId }) => agents.list(userId)
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId',
		capability: 'agent:read',
		summary: 'Get agent details',
		description: 'Retrieves configuration, voice settings, and metadata for a specific agent.',
		handler: async ({ params }) => {
			const agent = agents.get(params.agentId)
			if (!agent) {
				const err = new Error('agent not found')
				err.status = 404
				throw err
			}
			return agent
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId',
		capability: 'agent:write',
		summary: 'Update agent details',
		description: 'Updates agent configuration (prompt, name, phone, voice provider, tools, routing).',
		parameters: {
			body: { type: 'object', description: 'Agent fields to update' }
		},
		handler: async ({ params, body, userId }) => {
			await agents.update(params.agentId, body, userId)
			return { ok: true }
		}
	},
	{
		method: 'DELETE',
		path: '/api/agents/:agentId',
		capability: 'agent:billing',
		summary: 'Cancel agent subscription and initiate phone release',
		description: 'Cancels the active Stripe subscription and initiates agent cancellation with a 3-day disaster recovery grace period before phone release and sandbox transition.',
		handler: async ({ params, userId }) => {
			await agents.deleteAgent(params.agentId, userId)
			return { ok: true }
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/checkout',
		capability: 'agent:billing',
		summary: 'Create Stripe Checkout session for agent subscription',
		description: 'Creates a Stripe Checkout Session to subscribe the agent to Starter, Pro, or Business plan with a selected phone number.',
		parameters: {
			body: {
				type: 'object',
				required: ['phone_number'],
				properties: {
					plan: { type: 'string', enum: ['starter', 'pro', 'business'], default: 'starter', description: 'Subscription tier' },
					phone_number: { type: 'string', description: 'Selected E.164 phone number to purchase on successful checkout' },
					allow_overages: { type: 'boolean', description: 'Whether to allow metered overages beyond included quota' },
					return_path: { type: 'string', description: 'Optional relative path to return to after checkout' }
				}
			}
		},
		handler: async ({ params, body, userId }) => {
			const plan = body?.plan || 'starter'
			const phoneNumber = body?.phone_number || body?.phoneNumber || null
			const allowOverages = body?.allow_overages !== undefined ? Boolean(body.allow_overages) : (body?.allowOverages !== undefined ? Boolean(body.allowOverages) : undefined)
			const returnPath = body?.return_path || body?.returnPath || null
			return billing.createCheckoutSession(params.agentId, {
				plan,
				phoneNumber,
				allowOverages,
				userId,
				returnPath
			})
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/billing-portal',
		capability: 'agent:billing',
		summary: 'Create Billing Customer Portal session',
		description: 'Generates a billing Customer Portal session URL for managing payment methods and invoices.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					return_path: { type: 'string', description: 'Optional relative path to return to from portal' }
				}
			}
		},
		handler: async ({ params, body }) => {
			const returnPath = body?.return_path || body?.returnPath || null
			return billing.createPortalSession(params.agentId, {
				returnPath
			})
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/usage',
		capability: 'agent:read',
		summary: 'Get agent interaction usage and allowance',
		description: 'Returns the current billing cycle interaction count, plan allowance, overage permissions, and cap status for the agent.',
		handler: async ({ params }) => {
			const usage = await getUsage(params.agentId)
			if (!usage) {
				const err = new Error('agent not found')
				err.status = 404
				throw err
			}
			return usage
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/members',
		capability: 'members:read',
		summary: 'List agent team members',
		description: 'Returns all users and roles assigned to an agent.',
		handler: async ({ params }) => agents.listMembers(params.agentId)
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/members',
		capability: 'members:write',
		summary: 'Add agent team member',
		description: 'Invites or adds a user to the agent team with role admin, staff, or developer.',
		parameters: {
			body: {
				type: 'object',
				required: ['identifier'],
				properties: {
					identifier: { type: 'string', description: 'User phone or email' },
					role: { type: 'string', enum: ['admin', 'staff', 'developer'], default: 'staff' }
				}
			}
		},
		handler: async ({ params, body, userId }) => {
			agents.addMember(params.agentId, body, userId)
			return { ok: true }
		}
	},
	{
		method: 'PUT',
		path: '/api/agents/:agentId/members/:userId',
		capability: 'members:write',
		summary: 'Update member',
		description: 'Updates the role and configuration of a team member on an agent.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					role: { type: 'string', enum: ['admin', 'staff', 'developer'] },
					display_name: { type: 'string', description: 'Display name' },
					email: { type: 'string', description: 'Alert email' },
					phone: { type: 'string', description: 'Call transfer phone number' },
					on_call: { type: 'boolean', description: 'Whether the member is on call' },
					description: { type: 'string', description: 'Role or job functions' }
				}
			}
		},
		handler: async ({ params, body, userId }) => {
			await agents.updateMember(params.agentId, params.userId, body, userId)
			return { ok: true }
		}
	},
	{
		method: 'DELETE',
		path: '/api/agents/:agentId/members/:userId',
		capability: 'members:write',
		summary: 'Remove member from agent',
		description: 'Removes a team member from an agent.',
		handler: async ({ params, userId }) => {
			agents.removeMember(params.agentId, params.userId, userId)
			return { ok: true }
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/notes',
		capability: 'notes:read',
		summary: 'List active agent notes',
		description: 'Returns dynamic instructions and active context notes for the agent.',
		handler: async ({ params }) => notes.list(params.agentId)
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/notes',
		capability: 'notes:write',
		summary: 'Create an agent note',
		description: 'Adds a dynamic note or temporary instruction for an agent.',
		parameters: {
			body: {
				type: 'object',
				required: ['content'],
				properties: {
					content: { type: 'string', description: 'Note content or instruction text' },
					expires_at: { type: 'string', description: 'Optional ISO timestamp when note expires' }
				}
			}
		},
		handler: async ({ params, body, userId }) => notes.create(params.agentId, body, userId)
	},
	{
		method: 'DELETE',
		path: '/api/agents/:agentId/notes/:noteId',
		capability: 'notes:write',
		summary: 'Delete an agent note',
		description: 'Removes an active note from an agent.',
		handler: async ({ params, userId }) => {
			await notes.remove(params.agentId, params.noteId, userId)
			return { ok: true }
		}
	},
	{
		method: 'PATCH',
		path: '/api/agents/:agentId/notes/:noteId',
		capability: 'notes:write',
		summary: 'Update an agent note',
		description: 'Updates note content or expiration.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					content: { type: 'string' },
					expires_at: { type: 'string' }
				}
			}
		},
		handler: async ({ params, body, userId }) => notes.update(params.agentId, params.noteId, body, userId)
	},
	{
		method: 'PUT',
		path: '/api/agents/:agentId/notes/:noteId',
		capability: 'notes:write',
		summary: 'Replace an agent note',
		description: 'Updates or replaces note content and expiration.',
		handler: async ({ params, body, userId }) => notes.update(params.agentId, params.noteId, body, userId)
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/mcp-servers',
		capability: 'mcp:read',
		summary: 'List connected MCP servers',
		description: 'Lists all third-party Model Context Protocol tool servers connected to this agent.',
		handler: async ({ params }) => {
			const servers = listMcpServers(params.agentId)
			return servers.map(({ token, ...server }) => ({
				...server,
				has_token: !!token
			}))
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/mcp-servers/discover',
		capability: 'mcp:read',
		summary: 'Discover MCP OAuth metadata',
		description: 'Probes .well-known oauth endpoints for a given MCP server URL.',
		parameters: {
			body: {
				type: 'object',
				required: ['url'],
				properties: {
					url: { type: 'string', description: 'MCP server URL' }
				}
			}
		},
		handler: async ({ body }) => {
			if (!body.url) {
				const err = new Error('url required')
				err.status = 400
				throw err
			}
			const oauthInfo = await discoverOAuth(body.url)
			return oauthInfo || { hasOAuth: false }
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/mcp-servers',
		capability: 'mcp:write',
		summary: 'Connect an MCP server',
		description: 'Attaches an external MCP tool server to the agent and synchronizes tool definitions with the voice provider.',
		parameters: {
			body: {
				type: 'object',
				required: ['url'],
				properties: {
					url: { type: 'string', description: 'MCP server endpoint URL' },
					token: { type: 'string', description: 'Optional Bearer token' },
					name: { type: 'string', description: 'Optional display name' }
				}
			}
		},
		handler: async ({ params, body }) => {
			const { url: mcpUrl, token, name } = body
			if (!mcpUrl) {
				const err = new Error('url required')
				err.status = 400
				throw err
			}
			await fetchMcpTools(mcpUrl, token)
			const serverEntry = addMcpServer(params.agentId, { url: mcpUrl, token, name })
			await syncVoiceTools(params.agentId)
			return { ok: true, server: serverEntry }
		}
	},
	{
		method: 'DELETE',
		path: '/api/agents/:agentId/mcp-servers/:serverId',
		capability: 'mcp:write',
		summary: 'Disconnect an MCP server',
		description: 'Removes an MCP server from the agent and updates voice provider tool bindings.',
		handler: async ({ params }) => {
			removeMcpServer(params.agentId, params.serverId)
			await syncVoiceTools(params.agentId)
			return { ok: true }
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/mcp-servers/oauth/start',
		capability: '*',
		summary: 'Initiate MCP OAuth flow',
		description: 'Initiates OAuth PKCE authorization flow for a third-party MCP server.',
		parameters: {
			query: {
				url: { type: 'string', required: true, description: 'MCP server URL' }
			}
		},
		handler: async ({ params, query, req, res }) => {
			const mcpUrl = query?.url
			const { redirectUrl } = await agents.startMcpServerOAuth(params.agentId, mcpUrl, getBaseUrl(req))
			if (res) {
				res.statusCode = 302
				res.setHeader('Location', redirectUrl)
				res.end()
				return null
			}
			return { redirectUrl }
		}
	},
	{
		method: 'GET',
		path: '/api/mcp/oauth/callback',
		capability: 'public',
		summary: 'Complete MCP OAuth flow',
		description: 'Completes OAuth token exchange from third-party MCP server callback.',
		parameters: {
			query: {
				code: { type: 'string' },
				state: { type: 'string' },
				error: { type: 'string' }
			}
		},
		handler: async ({ query, res }) => {
			const { redirectPath } = await agents.completeMcpServerOAuth({
				code: query?.code,
				state: query?.state,
				error: query?.error
			})
			if (res) {
				res.statusCode = 302
				res.setHeader('Location', redirectPath)
				res.end()
				return null
			}
			return { redirectPath }
		}
	},
	{
		method: 'GET',
		path: '/api/plans',
		capability: 'public',
		summary: 'List subscription plans and pricing',
		description: 'Returns available subscription tiers, monthly prices, included interaction quotas, and overage rates.',
		handler: async () => billing.getCatalog()
	},
	{
		method: 'GET',
		path: '/api/voice/providers/:provider',
		capability: 'voice:read',
		summary: 'Get voice provider metadata',
		description: 'Lists available voices and schema for a voice provider (defaults to retell).',
		handler: async ({ params }) => voice.getProviderMetadata(params.provider)
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/interactions',
		capability: 'interactions:read',
		summary: 'List agent interactions',
		description: 'Retrieves chronological call and SMS interactions for the agent.',
		parameters: {
			query: {
				limit: { type: 'integer', default: 100 },
				offset: { type: 'integer', default: 0 }
			}
		},
		handler: async ({ params, query }) => {
			const limit = parseInt(query.limit) || 100
			const offset = parseInt(query.offset) || 0
			return interactions.list(params.agentId, { limit, offset })
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/interactions/search',
		capability: 'interactions:read',
		summary: 'Search interactions',
		description: 'Performs full-text search across transcripts, caller notes, and extracted records.',
		parameters: {
			query: {
				q: { type: 'string', description: 'Search term' },
				query: { type: 'string', description: 'Search term alias' },
				limit: { type: 'integer', default: 50 },
				offset: { type: 'integer', default: 0 }
			}
		},
		handler: async ({ params, query }) => {
			const q = query.q || query.query || ''
			const limit = parseInt(query.limit) || 50
			const offset = parseInt(query.offset) || 0
			return interactions.search(params.agentId, { query: q, limit, offset })
		}
	},
	{
		method: 'GET',
		path: '/api/agents/:agentId/interactions/:interactionId',
		capability: 'interactions:read',
		summary: 'Get interaction details',
		description: 'Retrieves full transcript messages, extracted fields, and tool calls for a single interaction.',
		handler: async ({ params }) => {
			const interaction = interactions.get(params.agentId, params.interactionId)
			if (!interaction) {
				const err = new Error('not found')
				err.status = 404
				throw err
			}
			return interaction
		}
	},
	{
		method: 'DELETE',
		path: '/api/agents/:agentId/interactions/:interactionId',
		capability: 'interactions:delete',
		summary: 'Delete an interaction',
		description: 'Permanently deletes an interaction and its transcript records.',
		handler: async ({ params, userId }) => {
			interactions.remove(params.agentId, params.interactionId, userId)
			notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
			return { ok: true }
		}
	},
	{
		method: 'PATCH',
		path: '/api/agents/:agentId/interactions/:interactionId',
		capability: 'interactions:write',
		summary: 'Update interaction fields',
		description: 'Partially updates extracted data or metadata on an interaction.',
		parameters: {
			body: { type: 'object', description: 'Fields to update' }
		},
		handler: async ({ params, body, userId }) => {
			interactions.update(params.agentId, params.interactionId, body, userId)
			notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
			return { ok: true }
		}
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/interactions/:interactionId/nudge',
		capability: 'interactions:write',
		summary: 'Nudge SMS interaction',
		description: 'Triggers manual AI continuation / response generation on a pending SMS thread.',
		handler: async ({ params }) => sms.nudge(params.agentId, params.interactionId)
	},
	{
		method: 'POST',
		path: '/api/agents/:agentId/interactions',
		capability: 'interactions:write',
		summary: 'Create or continue an in-browser test interaction',
		description: 'Creates a new in-browser voice call session (channel="voice") or sends an in-browser SMS message turn (channel="sms") with billable=0.',
		parameters: {
			body: {
				type: 'object',
				properties: {
					channel: { type: 'string', enum: ['voice', 'sms'], description: 'Interaction channel (defaults to "sms" if message is provided, otherwise "voice")' },
					message: { type: 'string', description: 'Message text to send when channel is "sms"' },
					caller_phone: { type: 'string', description: 'Optional simulated +1555... test caller phone number' }
				}
			}
		},
		handler: async ({ params, body, userId }) => {
			const channel = body?.channel || (body?.message ? 'sms' : 'voice')
			const callerPhone = body?.caller_phone || body?.callerPhone || null
			if (channel === 'sms') {
				if (!body?.message || typeof body.message !== 'string' || !body.message.trim()) {
					const err = new Error('message text is required')
					err.status = 400
					throw err
				}
				const result = await sms.handleInboundSms({
					agent_id: params.agentId,
					message: body.message,
					caller_phone: callerPhone,
					user_id: userId
				}, { waitForReply: true })
				if (!result.ok) {
					const err = new Error(result.error || 'Failed to process SMS turn')
					err.status = result.error === 'agent_not_found' ? 404 : 400
					throw err
				}
				return result
			}
			if (channel === 'voice') {
				return voice.startWebCall(params.agentId, {
					callerPhone,
					userId
				})
			}
			const err = new Error(`invalid channel "${channel}"`)
			err.status = 400
			throw err
		}
	}
]

const compiledRoutes = routes.map(route => {
	const paramNames = []
	const pattern = route.path.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
		paramNames.push(name)
		return '([^/]+)'
	})
	const regex = new RegExp(`^${pattern}$`)
	return {
		...route,
		regex,
		paramNames
	}
})

async function dispatchApiRequest ({ method = 'GET', url = '', body = {}, session = null, userId = null, headers = {}, req = null, res = null }) {
	const parsedUrl = new URL(url.startsWith('/') ? url : `/${url}`, 'http://localhost')
	const pathname = parsedUrl.pathname
	const query = Object.fromEntries(parsedUrl.searchParams.entries())
	const effectiveUserId = userId || session?.user_id || null
	const normMethod = (method || 'GET').toUpperCase()
	for (const route of compiledRoutes) {
		if (route.method !== normMethod) continue
		const match = route.regex.exec(pathname)
		if (!match) continue
		const params = {}
		route.paramNames.forEach((name, idx) => {
			params[name] = decodeURIComponent(match[idx + 1])
		})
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

function getApiSpec () {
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
	const appName = getAppName()
	return {
		openapi: '3.0.0',
		info: {
			title: `${appName} API`,
			version,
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
