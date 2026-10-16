import db from '../db.js'
import { normalizePhone } from '../phone.js'
import { parseDate } from '../util.js'
import { notifyChange } from '../events.js'
import * as interactions from '../interactions.js'
import * as sms from '../sms.js'

export {
	resolveCallerPhone,
	sendSms,
	listSms,
	searchInteractions,
	getInteraction
}

function resolveCallerPhone (contextPhone) {
	if (!contextPhone || typeof contextPhone !== 'string' || contextPhone.includes('{{')) return null
	try {
		return normalizePhone(contextPhone.trim())
	} catch (e) {
		return null
	}
}

const noCallerError = { error: 'Caller phone number is unavailable (blocked or unknown caller ID), so this tool cannot be used on this call.' }

async function sendSms (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	const result = await sms.sendSms(agentId, phone, args.message)
	if (!result.error) {
		const activeVoice = await interactions.getActiveVoiceInteraction(agentId, phone)
		if (activeVoice) {
			const parsed = parseDate(activeVoice.created_at)
			const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
			const timeOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
			interactions.insertMessage({
				interaction_id: activeVoice.id,
				channel: 'sms',
				role: 'agent',
				type: 'text',
				content: result.message || args.message,
				time_offset_seconds: timeOffset
			})
			db.prepare(`UPDATE interactions SET updated_at = datetime('now') WHERE id = ?`).run(activeVoice.id)
			notifyChange({ agentId, interactionId: activeVoice.id })
		}
	}
	return result
}

async function listSms (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return await interactions.listActiveSms(agentId, phone)
}

async function searchInteractions (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return interactions.searchInteractions(agentId, phone, {
		query: args.query,
		limit: args.limit,
		...(context.interactionId ? { excludeId: context.interactionId } : {})
	})
}

async function getInteraction (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return interactions.getInteractionForCaller(agentId, phone, args.id)
}
