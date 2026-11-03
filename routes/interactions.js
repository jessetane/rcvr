import { addRoute } from '../router.js'
import * as interactions from '../interactions.js'
import * as voice from '../voice.js'
import * as sms from '../sms.js'
import { notifyChange } from '../events.js'

export function registerInteractionRoutes () {
	addRoute('GET', '/api/voice/providers/:provider', async ({ params }) => voice.getProviderMetadata(params.provider), {
		capability: 'voice:read',
		summary: 'Get voice provider metadata',
		description: 'Lists available voices and schema for a voice provider (defaults to retell).',
		params: {
			provider: { type: 'string', description: 'Voice provider name (e.g. retell, elevenlabs)' }
		},
		mcp: {
			tool: 'agents',
			action: 'list_voices'
		}
	})
	addRoute('GET', '/api/agents/:agentId/interactions', async ({ params, query }) => {
		const limit = parseInt(query.limit) || 100
		const offset = parseInt(query.offset) || 0
		return interactions.list(params.agentId, { limit, offset })
	}, {
		capability: 'interactions:read',
		summary: 'List agent interactions',
		description: 'Retrieves chronological call and SMS interactions for the agent.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			query: {
				limit: { type: 'integer', default: 100, description: 'Maximum number of interactions to return' },
				offset: { type: 'integer', default: 0, description: 'Pagination offset' }
			}
		},
		mcp: {
			tool: 'interactions',
			action: 'list',
			toolDescription: 'List, search, inspect, update, delete, and simulate voice and SMS interactions for an agent'
		}
	})
	addRoute('GET', '/api/agents/:agentId/interactions/search', async ({ params, query }) => {
		const q = query.q || query.query || ''
		const limit = parseInt(query.limit) || 50
		const offset = parseInt(query.offset) || 0
		return interactions.search(params.agentId, { query: q, limit, offset })
	}, {
		capability: 'interactions:read',
		summary: 'Search interactions',
		description: 'Performs full-text search across transcripts, caller notes, and extracted records.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			query: {
				q: { type: 'string', description: 'Search term' },
				query: { type: 'string', description: 'Search term alias' },
				limit: { type: 'integer', default: 50, description: 'Maximum number of results' },
				offset: { type: 'integer', default: 0, description: 'Pagination offset' }
			}
		},
		mcp: {
			tool: 'interactions',
			action: 'search'
		}
	})
	addRoute('GET', '/api/agents/:agentId/interactions/:interactionId', async ({ params }) => {
		const interaction = interactions.get(params.agentId, params.interactionId)
		if (!interaction) {
			const err = new Error('not found')
			err.status = 404
			throw err
		}
		return interaction
	}, {
		capability: 'interactions:read',
		summary: 'Get interaction details',
		description: 'Retrieves full transcript messages, extracted fields, and tool calls for a single interaction.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			interactionId: { type: 'string', description: 'Interaction ID' }
		},
		mcp: {
			tool: 'interactions',
			action: 'get'
		}
	})
	addRoute('DELETE', '/api/agents/:agentId/interactions/:interactionId', async ({ params, userId }) => {
		interactions.remove(params.agentId, params.interactionId, userId)
		notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
		return { ok: true }
	}, {
		capability: 'interactions:delete',
		summary: 'Delete an interaction',
		description: 'Deletes an interaction and permanently scrubs its transcript, media, and sensitive metadata while preserving usage quotas.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			interactionId: { type: 'string', description: 'Interaction ID' }
		},
		mcp: {
			tool: 'interactions',
			action: 'delete'
		}
	})
	addRoute('PATCH', '/api/agents/:agentId/interactions/:interactionId', async ({ params, body, userId }) => {
		interactions.update(params.agentId, params.interactionId, body, userId)
		notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
		return { ok: true }
	}, {
		capability: 'interactions:write',
		summary: 'Update interaction fields',
		description: 'Partially updates extracted data or metadata on an interaction.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			interactionId: { type: 'string', description: 'Interaction ID' }
		},
		parameters: {
			body: {
				type: 'object',
				description: 'Fields to update',
				properties: {
					extracted_data: { type: 'object', description: 'Updated extracted structured fields' },
					notes: { type: 'string', description: 'Staff notes on the interaction' }
				}
			}
		},
		mcp: {
			tool: 'interactions',
			action: 'update'
		}
	})
	addRoute('POST', '/api/agents/:agentId/interactions/:interactionId/nudge', async ({ params }) => sms.nudge(params.agentId, params.interactionId), {
		capability: 'interactions:write',
		summary: 'Nudge SMS interaction',
		description: 'Triggers manual AI continuation / response generation on a pending SMS thread.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' },
			interactionId: { type: 'string', description: 'Interaction ID' }
		},
		mcp: {
			tool: 'interactions',
			action: 'nudge'
		}
	})
	addRoute('POST', '/api/agents/:agentId/interactions', async ({ params, body, userId }) => {
		const hasMedia = Array.isArray(body?.media) ? body.media.length > 0 : Boolean(body?.media && typeof body.media === 'object')
		const channel = body?.channel || ((body?.message || hasMedia) ? 'sms' : 'voice')
		const callerPhone = body?.caller_phone || body?.callerPhone || null
		if (channel === 'sms') {
			const hasMessage = typeof body?.message === 'string' && body.message.trim().length > 0
			if (!hasMessage && !hasMedia) {
				const err = new Error('message text or media attachment is required')
				err.status = 400
				throw err
			}
			const result = await sms.handleInboundSms({
				agent_id: params.agentId,
				message: hasMessage ? body.message : '',
				media: body?.media || undefined,
				caller_phone: callerPhone,
				user_id: userId
			}, { waitForReply: true })
			if (!result.ok) {
				const err = new Error(result.message || result.error || 'Failed to process SMS turn')
				err.status = result.status || (result.error === 'agent_not_found' ? 404 : 400)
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
	}, {
		capability: 'interactions:write',
		summary: 'Create or continue an in-browser test interaction',
		description: 'Creates a new in-browser voice call session (channel="voice") or sends an in-browser SMS/MMS message turn (channel="sms") with billable=0.',
		params: {
			agentId: { type: 'string', description: 'Agent ID' }
		},
		parameters: {
			body: {
				type: 'object',
				properties: {
					channel: { type: 'string', enum: ['voice', 'sms'], description: 'Interaction channel (defaults to "sms" if message or media is provided, otherwise "voice")' },
					message: { type: 'string', description: 'Message text to send when channel is "sms"' },
					media: {
						type: 'array',
						description: 'Optional array of file attachments ({ content_type, data, filename })',
						items: { type: 'object' }
					},
					caller_phone: { type: 'string', description: 'Optional simulated +1555... test caller phone number' }
				}
			}
		},
		mcp: {
			tool: 'interactions',
			action: 'simulate'
		}
	})
}
