import { addRoute } from '../router.js'
import * as interactions from '../interactions.js'
import * as voice from '../voice.js'
import * as sms from '../sms.js'
import { notifyChange } from '../events.js'

export function registerInteractionRoutes () {
	addRoute('GET', '/api/voice/providers/:provider', async ({ params }) => voice.getProviderMetadata(params.provider), {
		capability: 'voice:read',
		summary: 'Get voice provider metadata',
		description: 'Lists available voices and schema for a voice provider (defaults to retell).'
	})
	addRoute('GET', '/api/agents/:agentId/interactions', async ({ params, query }) => {
		const limit = parseInt(query.limit) || 100
		const offset = parseInt(query.offset) || 0
		return interactions.list(params.agentId, { limit, offset })
	}, {
		capability: 'interactions:read',
		summary: 'List agent interactions',
		description: 'Retrieves chronological call and SMS interactions for the agent.',
		parameters: {
			query: {
				limit: { type: 'integer', default: 100 },
				offset: { type: 'integer', default: 0 }
			}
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
		parameters: {
			query: {
				q: { type: 'string', description: 'Search term' },
				query: { type: 'string', description: 'Search term alias' },
				limit: { type: 'integer', default: 50 },
				offset: { type: 'integer', default: 0 }
			}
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
		description: 'Retrieves full transcript messages, extracted fields, and tool calls for a single interaction.'
	})
	addRoute('DELETE', '/api/agents/:agentId/interactions/:interactionId', async ({ params, userId }) => {
		interactions.remove(params.agentId, params.interactionId, userId)
		notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
		return { ok: true }
	}, {
		capability: 'interactions:delete',
		summary: 'Delete an interaction',
		description: 'Permanently deletes an interaction and its transcript records.'
	})
	addRoute('PATCH', '/api/agents/:agentId/interactions/:interactionId', async ({ params, body, userId }) => {
		interactions.update(params.agentId, params.interactionId, body, userId)
		notifyChange({ agentId: params.agentId, interactionId: params.interactionId })
		return { ok: true }
	}, {
		capability: 'interactions:write',
		summary: 'Update interaction fields',
		description: 'Partially updates extracted data or metadata on an interaction.',
		parameters: {
			body: { type: 'object', description: 'Fields to update' }
		}
	})
	addRoute('POST', '/api/agents/:agentId/interactions/:interactionId/nudge', async ({ params }) => sms.nudge(params.agentId, params.interactionId), {
		capability: 'interactions:write',
		summary: 'Nudge SMS interaction',
		description: 'Triggers manual AI continuation / response generation on a pending SMS thread.'
	})
	addRoute('POST', '/api/agents/:agentId/interactions', async ({ params, body, userId }) => {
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
	}, {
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
		}
	})
}
