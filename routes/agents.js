import { addRoute } from '../router.js'
import * as templates from '../api/templates.js'
import * as agents from '../agents.js'
import * as notes from '../api/notes.js'
import * as billing from '../billing.js'
import { searchAvailableNumbers } from '../phone.js'
import { fetchMcpTools } from '../mcp.js'
import { discoverOAuth } from '../oauth.js'
import { getBaseUrl } from '../util.js'
import { buildSessionCookie } from './auth.js'

export function registerAgentRoutes () {
	addRoute('GET', '/api/templates', async () => templates.listTemplates(), {
		capability: 'public',
		summary: 'List agent starter templates',
		description: 'Returns all available pre-defined agent starter templates.',
		mcp: {
			tool: 'agents',
			action: 'list_templates',
			toolDescription: 'Create, inspect, configure, and manage voice/SMS triage agents, templates, and usage'
		}
	})
	addRoute('GET', '/api/templates/:templateId', async ({ params }) => {
		const template = templates.getTemplate(params.templateId)
		if (!template) {
			const err = new Error('template not found')
			err.status = 404
			throw err
		}
		return template
	}, {
		capability: 'public',
		summary: 'Get agent starter template',
		description: 'Retrieves full template metadata, prompt, voice settings, and extraction schema.',
		parameters: {
			path: {
				templateId: { type: 'string', description: 'Template identifier' }
			}
		},
		mcp: {
			tool: 'agents',
			action: 'get_template'
		}
	})
	addRoute('GET', '/api/phone-numbers', async ({ query }) => {
		const areaCode = query?.area_code || query?.areacode || query?.areaCode || '617'
		const limit = query?.limit ? Number(query.limit) : 10
		return searchAvailableNumbers(areaCode, { limit })
	}, {
		capability: 'user',
		summary: 'Search available local phone numbers',
		description: 'Searches for available local US phone numbers by area code before agent checkout or provisioning.',
		parameters: {
			query: {
				area_code: { type: 'string', description: '3-digit US area code (e.g. 617, 415, 212)' },
				limit: { type: 'integer', description: 'Maximum number of candidate numbers to return (default 10, max 30)' }
			}
		},
		mcp: {
			tool: 'billing',
			action: 'search_phone_numbers',
			toolDescription: 'View subscription plans, search phone numbers, and create Stripe Checkout or Customer Portal sessions'
		}
	})
	addRoute('POST', '/api/agents', async ({ body, userId }) => agents.create(body, userId), {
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
		mcp: {
			tool: 'agents',
			action: 'create'
		}
	})
	addRoute('GET', '/api/agents', async ({ userId }) => agents.list(userId), {
		capability: 'agent:list',
		summary: 'List agents',
		description: 'Returns all agents that the authenticated user belongs to.',
		mcp: {
			tool: 'agents',
			action: 'list'
		}
	})
	addRoute('GET', '/api/agents/:agentId', async ({ params }) => {
		const agent = agents.get(params.agentId)
		if (!agent) {
			const err = new Error('agent not found')
			err.status = 404
			throw err
		}
		return agent
	}, {
		capability: 'agent:read',
		summary: 'Get agent details',
		description: 'Retrieves configuration, voice settings, and metadata for a specific agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'agents',
			action: 'get'
		}
	})
	addRoute('POST', '/api/agents/:agentId', async ({ params, body, userId }) => {
		await agents.update(params.agentId, body, userId)
		return { ok: true }
	}, {
		capability: 'agent:write',
		summary: 'Update agent details',
		description: 'Updates agent configuration (prompt, name, phone, voice provider, tools, routing).',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			body: {
				type: 'object',
				description: 'Agent fields to update',
				properties: {
					name: { type: 'string', description: 'Agent name' },
					description: { type: 'string', description: 'Agent description' },
					system_prompt: { type: 'string', description: 'System prompt' },
					first_message: { type: 'string', description: 'First message greeting' },
					schema: { type: 'string', description: 'JSON extraction schema' },
					emergency_phone: { type: 'string', description: 'Emergency callback phone' },
					timezone: { type: 'string', description: 'Agent timezone' },
					voice_provider: { type: 'string', description: 'Voice provider' },
					voice_id: { type: 'string', description: 'Voice ID' }
				}
			}
		},
		mcp: {
			tool: 'agents',
			action: 'update'
		}
	})
	addRoute('DELETE', '/api/agents/:agentId', async ({ params, userId }) => {
		await agents.deleteAgent(params.agentId, userId)
		return { ok: true }
	}, {
		capability: 'agent:billing',
		summary: 'Cancel agent subscription and initiate phone release',
		description: 'Cancels the active Stripe subscription and initiates agent cancellation with a 3-day disaster recovery grace period before phone release and sandbox transition.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'agents',
			action: 'delete'
		}
	})
	addRoute('POST', '/api/agents/:agentId/checkout', async ({ params, body, userId }) => {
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
	}, {
		capability: 'agent:billing',
		summary: 'Create Stripe Checkout session for agent subscription',
		description: 'Creates a Stripe Checkout Session to subscribe the agent to Starter, Pro, or Business plan with a selected phone number.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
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
		mcp: {
			tool: 'billing',
			action: 'create_checkout'
		}
	})
	addRoute('POST', '/api/agents/:agentId/billing-portal', async ({ params, body, userId }) => {
		const returnPath = body?.return_path || body?.returnPath || null
		return billing.createPortalSession(params.agentId, {
			userId,
			returnPath
		})
	}, {
		capability: 'agent:billing',
		summary: 'Create Billing Customer Portal session',
		description: 'Generates a billing Customer Portal session URL for managing payment methods and invoices.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			body: {
				type: 'object',
				properties: {
					return_path: { type: 'string', description: 'Optional relative path to return to from portal' }
				}
			}
		},
		mcp: {
			tool: 'billing',
			action: 'create_portal'
		}
	})
	addRoute('GET', '/api/agents/:agentId/usage', async ({ params, userId }) => {
		const usage = await agents.getUsage(params.agentId, userId)
		if (!usage) {
			const err = new Error('agent not found')
			err.status = 404
			throw err
		}
		return usage
	}, {
		capability: 'agent:read',
		summary: 'Get agent interaction usage and allowance',
		description: 'Returns the current billing cycle interaction count, plan allowance, overage permissions, and cap status for the agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'agents',
			action: 'get_usage'
		}
	})
	addRoute('GET', '/api/agents/:agentId/members', async ({ params }) => agents.listMembers(params.agentId), {
		capability: 'members:read',
		summary: 'List agent team members',
		description: 'Returns all users and roles assigned to an agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'members',
			action: 'list',
			toolDescription: 'Manage team members, roles, and on-call routing for an agent'
		}
	})
	addRoute('POST', '/api/agents/:agentId/members', async ({ params, body, userId }) => {
		agents.addMember(params.agentId, body, userId)
		return { ok: true }
	}, {
		capability: 'members:write',
		summary: 'Add agent team member',
		description: 'Invites or adds a user to the agent team with role admin, staff, or developer.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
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
		mcp: {
			tool: 'members',
			action: 'add'
		}
	})
	addRoute('PUT', '/api/agents/:agentId/members/:userId', async ({ params, body, userId }) => {
		await agents.updateMember(params.agentId, params.userId, body, userId)
		return { ok: true }
	}, {
		capability: 'members:write',
		summary: 'Update member',
		description: 'Updates the role and configuration of a team member on an agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			userId: { type: 'string', description: 'Team member user ID' }
		},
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
		mcp: {
			tool: 'members',
			action: 'update'
		}
	})
	addRoute('DELETE', '/api/agents/:agentId/members/:userId', async ({ params, userId }) => {
		agents.removeMember(params.agentId, params.userId, userId)
		return { ok: true }
	}, {
		capability: 'members:write',
		summary: 'Remove member from agent',
		description: 'Removes a team member from an agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			userId: { type: 'string', description: 'Team member user ID' }
		},
		mcp: {
			tool: 'members',
			action: 'remove'
		}
	})
	addRoute('GET', '/api/agents/:agentId/notes', async ({ params }) => notes.list(params.agentId), {
		capability: 'notes:read',
		summary: 'List active agent notes',
		description: 'Returns dynamic instructions and active context notes for the agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'notes',
			action: 'list',
			toolDescription: 'Manage dynamic instructions and temporary context notes for an agent'
		}
	})
	addRoute('POST', '/api/agents/:agentId/notes', async ({ params, body, userId }) => notes.create(params.agentId, body, userId), {
		capability: 'notes:write',
		summary: 'Create an agent note',
		description: 'Adds a dynamic note or temporary instruction for an agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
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
		mcp: {
			tool: 'notes',
			action: 'create'
		}
	})
	addRoute('DELETE', '/api/agents/:agentId/notes/:noteId', async ({ params, userId }) => {
		await notes.remove(params.agentId, params.noteId, userId)
		return { ok: true }
	}, {
		capability: 'notes:write',
		summary: 'Delete an agent note',
		description: 'Removes an active note from an agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			noteId: { type: 'string', description: 'Note ID' }
		},
		mcp: {
			tool: 'notes',
			action: 'delete'
		}
	})
	addRoute('PATCH', '/api/agents/:agentId/notes/:noteId', async ({ params, body, userId }) => notes.update(params.agentId, params.noteId, body, userId), {
		capability: 'notes:write',
		summary: 'Update an agent note',
		description: 'Updates note content or expiration.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			noteId: { type: 'string', description: 'Note ID' }
		},
		parameters: {
			body: {
				type: 'object',
				properties: {
					content: { type: 'string' },
					expires_at: { type: 'string' }
				}
			}
		},
		mcp: {
			tool: 'notes',
			action: 'update'
		}
	})
	addRoute('PUT', '/api/agents/:agentId/notes/:noteId', async ({ params, body, userId }) => notes.update(params.agentId, params.noteId, body, userId), {
		capability: 'notes:write',
		summary: 'Replace an agent note',
		description: 'Updates or replaces note content and expiration.'
	})
	addRoute('GET', '/api/agents/:agentId/mcp-servers', async ({ params }) => {
		const servers = agents.listMcpServers(params.agentId)
		return servers.map(({ token, ...server }) => ({
			...server,
			has_token: !!token
		}))
	}, {
		capability: 'mcp:read',
		summary: 'List connected MCP servers',
		description: 'Lists all third-party Model Context Protocol tool servers connected to this agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		mcp: {
			tool: 'mcp_servers',
			action: 'list',
			toolDescription: 'Connect, discover, and manage external MCP tool servers attached to an agent'
		}
	})
	addRoute('POST', '/api/agents/:agentId/mcp-servers/discover', async ({ body }) => {
		if (!body.url) {
			const err = new Error('url required')
			err.status = 400
			throw err
		}
		const oauthInfo = await discoverOAuth(body.url)
		return oauthInfo || { hasOAuth: false }
	}, {
		capability: 'mcp:read',
		summary: 'Discover MCP OAuth metadata',
		description: 'Probes .well-known oauth endpoints for a given MCP server URL.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			body: {
				type: 'object',
				required: ['url'],
				properties: {
					url: { type: 'string', description: 'MCP server URL' }
				}
			}
		},
		mcp: {
			tool: 'mcp_servers',
			action: 'discover'
		}
	})
	addRoute('POST', '/api/agents/:agentId/mcp-servers', async ({ params, body }) => {
		const { url: mcpUrl, token, name } = body
		if (!mcpUrl) {
			const err = new Error('url required')
			err.status = 400
			throw err
		}
		await fetchMcpTools(mcpUrl, token)
		const serverEntry = await agents.addMcpServer(params.agentId, { url: mcpUrl, token, name })
		await agents.syncVoiceTools(params.agentId)
		return { ok: true, server: serverEntry }
	}, {
		capability: 'mcp:write',
		summary: 'Connect an MCP server',
		description: 'Attaches an external MCP tool server to the agent and synchronizes tool definitions with the voice provider.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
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
		mcp: {
			tool: 'mcp_servers',
			action: 'add'
		}
	})
	addRoute('DELETE', '/api/agents/:agentId/mcp-servers/:serverId', async ({ params }) => {
		await agents.removeMcpServer(params.agentId, params.serverId)
		await agents.syncVoiceTools(params.agentId)
		return { ok: true }
	}, {
		capability: 'mcp:write',
		summary: 'Disconnect an MCP server',
		description: 'Removes an MCP server from the agent and updates voice provider tool bindings.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			serverId: { type: 'string', description: 'MCP Server ID' }
		},
		mcp: {
			tool: 'mcp_servers',
			action: 'remove'
		}
	})
	addRoute('GET', '/api/agents/:agentId/mcp-servers/oauth/start', async ({ params, query, req, res, userId, session }) => {
		const mcpUrl = query?.url
		const { redirectUrl } = await agents.startMcpServerOAuth(params.agentId, mcpUrl, getBaseUrl(req), userId)
		if (res) {
			if (session?.id) {
				res.setHeader('Set-Cookie', buildSessionCookie(req, session.id, 30 * 24 * 60 * 60))
			}
			res.statusCode = 302
			res.setHeader('Location', redirectUrl)
			res.end()
			return null
		}
		return { redirectUrl }
	}, {
		capability: 'mcp:write',
		summary: 'Initiate MCP OAuth flow',
		description: 'Initiates OAuth PKCE authorization flow for a third-party MCP server.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			query: {
				url: { type: 'string', required: true, description: 'MCP server URL' }
			}
		},
		mcp: {
			tool: 'mcp_servers',
			action: 'start_oauth'
		}
	})
	addRoute('GET', '/api/mcp/oauth/callback', async ({ query, res, userId, session }) => {
		const { redirectPath } = await agents.completeMcpServerOAuth({
			code: query?.code,
			state: query?.state,
			error: query?.error,
			userId: userId || session?.user_id || null
		})
		if (res) {
			res.statusCode = 302
			res.setHeader('Location', redirectPath)
			res.end()
			return null
		}
		return { redirectPath }
	}, {
		capability: 'public',
		summary: 'Complete MCP OAuth flow',
		description: 'Completes OAuth token exchange from third-party MCP server callback.',
		parameters: {
			query: {
				code: { type: 'string' },
				state: { type: 'string' },
				error: { type: 'string' }
			}
		}
	})
	addRoute('GET', '/api/plans', async () => billing.getCatalog(), {
		capability: 'public',
		summary: 'List subscription plans and pricing',
		description: 'Returns available subscription tiers, monthly prices, included interaction quotas, and overage rates.',
		mcp: {
			tool: 'billing',
			action: 'list_plans'
		}
	})
}
