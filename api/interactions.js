import db from '../db.js'
import summarize from '../summarize.js'
import { parseDate } from '../util.js'
import { normalizePhone, isTestPhone } from '../phone.js'
import { getProvider } from './voice.js'
import { notifyChange } from '../events.js'
import { getUsage, checkUsageAlerts } from './agents.js'
import { reportMeterEvent } from './stripe.js'

export {
	list,
	search,
	get,
	update,
	remove,
	listRecent,
	listActiveSms,
	searchInteractions,
	getInteractionForCaller,
	getFormattedRecentHistory,
	formatHistoryText,
	handlePostInteraction,
	summarizeInteraction,
	getMessages,
	insertMessage,
	compileTranscript,
	getActiveVoiceInteraction,
	reconcilePendingSummaries,
	isLatest
}

function list (agentId, { limit = 100, offset = 0 } = {}) {
	const rows = db.prepare(`
		SELECT 
			interactions.*,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds ASC, created_at ASC, rowid ASC LIMIT 1) AS first_message,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds DESC, created_at DESC, rowid DESC LIMIT 1) AS last_message
		FROM interactions
		WHERE agent_id = ? AND (resolved_at IS NULL OR created_at >= datetime('now', '-48 hours'))
		ORDER BY created_at DESC LIMIT ? OFFSET ?
	`).all(agentId, limit, offset)
	return rows.map(r => ({
		...r,
		extracted_data: r.extracted_data ? JSON.parse(r.extracted_data) : {}
	}))
}

function search (agentId, { query = '', limit = 50, offset = 0 } = {}) {
	const likeQ = '%' + query + '%'
	const rows = db.prepare(`
		SELECT 
			interactions.*,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds ASC, created_at ASC, rowid ASC LIMIT 1) AS first_message,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds DESC, created_at DESC, rowid DESC LIMIT 1) AS last_message
		FROM interactions
		WHERE agent_id = ?
		AND (
			caller_phone LIKE ? OR
			internal_notes LIKE ? OR
			EXISTS (
				SELECT 1 FROM interaction_messages
				WHERE interaction_messages.interaction_id = interactions.id
				AND interaction_messages.content LIKE ?
			) OR
			(json_valid(extracted_data) AND EXISTS (
				SELECT 1 FROM json_each(extracted_data)
				WHERE json_each.value LIKE ?
			))
		)
		ORDER BY created_at DESC LIMIT ? OFFSET ?
	`).all(agentId, likeQ, likeQ, likeQ, likeQ, limit, offset)
	return rows.map(r => ({
		...r,
		extracted_data: r.extracted_data ? JSON.parse(r.extracted_data) : {}
	}))
}

function isLatest (agentId, callerPhone, interactionId) {
	if (!callerPhone) return false
	let normPhone = callerPhone
	try {
		normPhone = normalizePhone(callerPhone)
	} catch (e) {}
	const latest = db.prepare(`
		SELECT id FROM interactions
		WHERE agent_id = ? AND (caller_phone = ? OR caller_phone = ?)
		ORDER BY created_at DESC, rowid DESC LIMIT 1
	`).get(agentId, normPhone, callerPhone)
	return latest?.id === interactionId
}

function get (agentId, interactionId) {
	const row = db.prepare(`
		SELECT * FROM interactions WHERE id = ? AND agent_id = ?
	`).get(interactionId, agentId)
	if (!row) return null
	return {
		...row,
		is_latest: isLatest(agentId, row.caller_phone, row.id),
		extracted_data: row.extracted_data ? JSON.parse(row.extracted_data) : {},
		messages: getMessages(row.id)
	}
}


function update (agentId, interactionId, data = {}, userId = null) {
	const updates = []
	const values = []
	if (data.claimed_by !== undefined) {
		updates.push('claimed_by = ?')
		values.push(data.claimed_by)
		if (!data.claimed_by) {
			updates.push('resolved_at = NULL')
		}
	} else if (data.resolved !== undefined) {
		updates.push(data.resolved ? "resolved_at = datetime('now')" : 'resolved_at = NULL')
	}
	if (data.internal_notes !== undefined) {
		updates.push('internal_notes = ?')
		values.push(data.internal_notes)
	}
	if (data.extracted_data !== undefined) {
		updates.push("extracted_data = json_patch(COALESCE(NULLIF(extracted_data, ''), '{}'), ?)")
		values.push(JSON.stringify(data.extracted_data))
	}
	if (data.duration_seconds !== undefined) {
		updates.push('duration_seconds = ?')
		values.push(data.duration_seconds === null ? null : Math.max(0, Math.round(Number(data.duration_seconds) || 0)))
	}
	if (data.termination_reason !== undefined) {
		updates.push('termination_reason = ?')
		values.push(data.termination_reason)
	}
	if (updates.length > 0) {
		updates.push("updated_at = datetime('now')")
		values.push(interactionId, agentId)
		db.prepare(`
			UPDATE interactions SET ${updates.join(', ')} WHERE id = ? AND agent_id = ?
		`).run(...values)
		if (data.claimed_by !== undefined) {
			console.log(`[Interaction] Interaction ${interactionId} ${data.claimed_by ? `claimed by ${data.claimed_by}` : 'unclaimed'} in agent ${agentId}`)
		}
		if (data.resolved !== undefined) {
			console.log(`[Interaction] Interaction ${interactionId} ${data.resolved ? 'resolved' : 'unresolved'} in agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
		}
	}
	return true
}

function remove (agentId, interactionId, userId = null) {
	db.prepare(`DELETE FROM interactions WHERE id = ? AND agent_id = ?`).run(interactionId, agentId)
	console.log(`[Interaction] Interaction ${interactionId} deleted from agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
	return true
}

function listRecent (agentId, callerPhone, { limit = 4, query = '', excludeId = null } = {}) {
	if (!callerPhone) return { count: 0, interactions: [], note: 'No caller phone number available.' }
	const parsedLimit = Math.min(Math.max(Number(limit) || 4, 1), 10)
	const parsedQuery = (query || '').trim()
	let sql = `
		SELECT id, created_at, updated_at, channel, caller_phone, duration_seconds, extracted_data, resolved_at, termination_reason
		FROM interactions
		WHERE agent_id = ? AND created_at >= datetime('now', '-30 days')
	`
	const params = [agentId]
	if (callerPhone) {
		let normCaller
		try {
			normCaller = normalizePhone(callerPhone)
			sql += ' AND (caller_phone = ? OR caller_phone = ?)'
			params.push(normCaller, callerPhone)
		} catch (err) {
			sql += ' AND caller_phone = ?'
			params.push(callerPhone)
		}
	}
	if (excludeId) {
		sql += ' AND id != ?'
		params.push(excludeId)
	}
	if (parsedQuery) {
		sql += ' AND (EXISTS (SELECT 1 FROM interaction_messages WHERE interaction_messages.interaction_id = interactions.id AND interaction_messages.content LIKE ?) OR extracted_data LIKE ?)'
		params.push(`%${parsedQuery}%`, `%${parsedQuery}%`)
	}
	sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?'
	params.push(parsedLimit)
	const rows = db.prepare(sql).all(...params)
	if (!rows || rows.length === 0) {
		return {
			count: 0,
			interactions: [],
			note: callerPhone ? `No previous interactions found for ${callerPhone}.` : 'No interactions found.'
		}
	}
	const formatted = rows.map(formatInteraction)
	return {
		count: formatted.length,
		interactions: formatted
	}
}

function formatInteraction (r) {
	const smsTtl = Number(process.env.SMS_SESSION_TTL_SECONDS) || (60 * 15)
	let extracted = {}
	try {
		extracted = JSON.parse(r.extracted_data || '{}')
	} catch (e) {}
	const messages = getMessages(r.id).map(m => {
		if (m.channel === 'tool' || m.type === 'tool_call' || m.role === 'tool') {
			let args = m.tool_args
			try {
				if (typeof args === 'string') args = JSON.parse(args)
			} catch (e) {}
			let result = m.tool_result
			try {
				if (typeof result === 'string') result = JSON.parse(result)
			} catch (e) {}
			let truncatedResult = result
			if (typeof result === 'object' && result !== null) {
				const str = JSON.stringify(result)
				if (str.length > 500) {
					truncatedResult = str.slice(0, 497) + '...'
				}
			} else if (typeof result === 'string' && result.length > 500) {
				truncatedResult = result.slice(0, 497) + '...'
			}
			return {
				channel: 'tool',
				role: 'agent',
				name: m.tool_name || undefined,
				args: args || undefined,
				result: truncatedResult !== null && truncatedResult !== undefined ? truncatedResult : undefined
			}
		}
		return {
			channel: m.channel || 'voice',
			role: m.role || 'agent',
			type: m.type || 'text',
			text: m.content || ''
		}
	})
	const isVoiceInProgress = (r.channel || 'voice') === 'voice' && r.duration_seconds == null
	const isSmsInProgress = r.channel === 'sms' && (Date.now() - (parseDate(r.updated_at || r.created_at)?.getTime() || 0)) / 1000 <= smsTtl
	const status = (isVoiceInProgress || isSmsInProgress) ? 'in_progress' : 'completed'
	return {
		id: r.id,
		created_at: r.created_at,
		channel: r.channel || 'voice',
		status,
		duration_seconds: r.duration_seconds ?? undefined,
		summary: Object.keys(extracted).length > 0 ? extracted : undefined,
		messages
	}
}

function getInteractionForCaller (agentId, callerPhone, interactionId) {
	if (!agentId || !callerPhone || !interactionId) {
		return { error: 'interaction id and caller phone are required.' }
	}
	let normCaller = callerPhone
	try {
		normCaller = normalizePhone(callerPhone)
	} catch (e) {}
	const row = db.prepare(`
		SELECT id, created_at, updated_at, channel, duration_seconds, extracted_data
		FROM interactions
		WHERE id = ? AND agent_id = ? AND (caller_phone = ? OR caller_phone = ?)
	`).get(interactionId, agentId, normCaller, callerPhone)
	if (!row) {
		return { error: `No interaction ${interactionId} found for this caller.` }
	}
	return formatInteraction(row)
}

function formatMessage ({ role, channel, type, text }) {
	const ch = channel && channel !== 'voice' ? ` [${channel}]` : ''
	return `${role}${ch}: ${type === 'image' ? `[image: ${text}]` : text}`
}

function formatHistoryText (recentResult) {
	if (!recentResult || !recentResult.interactions || recentResult.interactions.length === 0) {
		return 'No previous interactions found.'
	}
	const lines = []
	for (const item of recentResult.interactions) {
		const channel = (item.channel || 'voice').toUpperCase()
		const date = item.created_at || 'Unknown date'
		const isCurrent = item.status === 'in_progress'
		const hasMessages = Array.isArray(item.messages) && item.messages.some(m => m.text || m.name)
		const hasSummary = item.summary && typeof item.summary === 'object' && Object.keys(item.summary).length > 0
		if (isCurrent && !hasMessages && !hasSummary) {
			continue
		}
		let summaryParts = []
		if (hasSummary) {
			for (const [k, v] of Object.entries(item.summary)) {
				if (v !== null && v !== undefined && v !== '') {
					summaryParts.push(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
				}
			}
		}
		let line = `- [${date}] (${channel})`
		if (summaryParts.length > 0) {
			line += `\n  Summary: ${summaryParts.join('; ')}`
		}
		if (hasMessages) {
			const textMsgs = item.messages
				.map(m => {
					if (m.channel === 'tool') return `[tool: ${m.name}]`
					return formatMessage(m)
				})
				.join(' / ')
			const preview = textMsgs.length > 300 ? `${textMsgs.slice(0, 297)}...` : textMsgs
			line += `\n  Transcript: ${preview}`
		}
		lines.push(line)
	}
	if (lines.length === 0) {
		return 'No previous interactions found.'
	}
	return lines.join('\n')
}

function getFormattedRecentHistory (agentId, callerPhone, options = {}) {
	const recent = listRecent(agentId, callerPhone, options)
	return formatHistoryText(recent)
}

async function listActiveSms (agentId, callerPhone) {
	if (!agentId || !callerPhone) {
		return { count: 0, messages: [], note: 'Caller phone number is required.' }
	}
	const activeVoice = await getActiveVoiceInteraction(agentId, callerPhone)
	const targetInteractionId = activeVoice?.id
	if (!targetInteractionId) {
		return { count: 0, messages: [], note: 'No active call found for this caller. Use search_interactions for earlier messages.' }
	}
	const rows = db.prepare(`
		SELECT id, interaction_id, channel, role, type, content, media_url, media_type, time_offset_seconds, created_at
		FROM interaction_messages
		WHERE interaction_id = ? AND channel = 'sms' AND (type = 'text' OR type = 'image')
		ORDER BY time_offset_seconds ASC, created_at ASC, rowid ASC
	`).all(targetInteractionId)
	const messages = rows.map(m => ({
		role: m.role,
		type: m.type || 'text',
		text: m.content || '',
		media_url: m.media_url || undefined,
		media_type: m.media_type || undefined,
		time_offset_seconds: m.time_offset_seconds,
		created_at: m.created_at
	}))
	return {
		count: messages.length,
		interaction_id: targetInteractionId,
		messages
	}
}

function searchInteractions (agentId, callerPhone, { query = '', limit = 4, excludeId = null } = {}) {
	if (!callerPhone) return { count: 0, interactions: [], note: 'No caller phone number available.' }
	const parsedLimit = Math.min(Math.max(Number(limit) || 4, 1), 10)
	const parsedQuery = (query || '').trim()
	let sql = `
		SELECT id, created_at, updated_at, channel, caller_phone, duration_seconds, extracted_data, resolved_at, termination_reason
		FROM interactions
		WHERE agent_id = ?
	`
	const params = [agentId]
	if (callerPhone) {
		let normCaller
		try {
			normCaller = normalizePhone(callerPhone)
		} catch (err) {
			normCaller = callerPhone
		}
		sql += ' AND (caller_phone = ? OR caller_phone = ?)'
		params.push(normCaller, callerPhone)
	}
	if (excludeId) {
		sql += ' AND id != ?'
		params.push(excludeId)
	}
	if (parsedQuery) {
		sql += ' AND (EXISTS (SELECT 1 FROM interaction_messages WHERE interaction_messages.interaction_id = interactions.id AND interaction_messages.content LIKE ?) OR extracted_data LIKE ? OR internal_notes LIKE ?)'
		params.push(`%${parsedQuery}%`, `%${parsedQuery}%`, `%${parsedQuery}%`)
	}
	sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?'
	params.push(parsedLimit)
	const rows = db.prepare(sql).all(...params)
	if (!rows || rows.length === 0) {
		return {
			count: 0,
			interactions: [],
			note: parsedQuery ? `No interactions found matching "${parsedQuery}".` : 'No previous interactions found.'
		}
	}
	const results = rows.map(r => {
		let extracted = {}
		try {
			extracted = JSON.parse(r.extracted_data || '{}')
		} catch (e) {}
		const rawMessages = getMessages(r.id)
		const textMessages = rawMessages
			.filter(m => (m.type === 'text' || m.type === 'image') && m.content)
			.map(m => formatMessage({ ...m, text: m.content }))
		const preview = textMessages.slice(0, 5).join(' / ')
		return {
			id: r.id,
			created_at: r.created_at,
			channel: r.channel || 'voice',
			duration_seconds: r.duration_seconds ?? undefined,
			summary: Object.keys(extracted).length > 0 ? extracted : undefined,
			transcript_preview: preview.length > 300 ? `${preview.slice(0, 297)}...` : (preview || undefined)
		}
	})
	return {
		count: results.length,
		interactions: results
	}
}

async function summarizeInteraction (interactionId, schemaJson, transcript = null) {
	if (!interactionId) return null
	const schema = typeof schemaJson === 'string' ? (schemaJson ? JSON.parse(schemaJson) : {}) : (schemaJson || {})
	if (Object.keys(schema).length === 0) return null
	const transcriptText = transcript || compileTranscript(getMessages(interactionId))
	if (!transcriptText) return null
	const extractedData = await summarize(transcriptText, schema)
	const interactionRow = db.prepare('SELECT * FROM interactions WHERE id = ?').get(interactionId)
	if (!interactionRow) return null
	for (const [key, schemaVal] of Object.entries(schema)) {
		if (schemaVal.source && interactionRow[schemaVal.source] !== undefined) {
			extractedData[key] = interactionRow[schemaVal.source]
		}
	}
	db.prepare(`
		UPDATE interactions SET
			extracted_data = ?,
			summarized_at = datetime('now')
		WHERE id = ?
	`).run(JSON.stringify(extractedData), interactionId)
	console.log('summarization complete for interaction:', interactionId)
	notifyChange({ agentId: interactionRow?.agent_id, interactionId })
	return extractedData
}

function getMessages (interactionId) {
	if (!interactionId) return []
	return db.prepare(`
		SELECT * FROM interaction_messages
		WHERE interaction_id = ?
		ORDER BY time_offset_seconds ASC, created_at ASC, rowid ASC
	`).all(interactionId)
}

function insertMessage ({ interaction_id, channel = 'voice', role, type = 'text', content = null, media_url = null, media_type = null, tool_name = null, tool_args = null, tool_result = null, time_offset_seconds = 0, created_at = null }) {
	const stmt = db.prepare(`
		INSERT INTO interaction_messages (
			interaction_id, channel, role, type, content, media_url, media_type, tool_name, tool_args, tool_result, time_offset_seconds, created_at
		) VALUES (
			?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		) RETURNING *
	`)
	return stmt.get(
		interaction_id,
		channel,
		role,
		type,
		content,
		media_url,
		media_type,
		tool_name,
		typeof tool_args === 'object' && tool_args !== null ? JSON.stringify(tool_args) : tool_args,
		typeof tool_result === 'object' && tool_result !== null ? JSON.stringify(tool_result) : tool_result,
		time_offset_seconds,
		created_at
	)
}

function compileTranscript (messages = []) {
	return messages
		.filter(m => (m.type === 'text' || m.type === 'image') && m.content)
		.map(m => {
			const channelTag = m.channel && m.channel !== 'voice' ? ` [${m.channel}]` : ''
			return `${m.role}${channelTag}: ${m.content}`
		})
		.join('\n')
}

async function isVoiceCallActive (interaction) {
	if (!interaction || interaction.duration_seconds != null) return false
	const agent = db.prepare('SELECT voice_agent_id, voice_provider FROM agents WHERE id = ?').get(interaction.agent_id)
	const provider = getProvider(agent?.voice_provider || 'elevenlabs')
	let convId = interaction.conversation_id
	if (convId && (convId.startsWith('call_mock_') || (convId.startsWith('web_voice_') && !process.env[provider.apiKeyEnvName]))) {
		const parsed = parseDate(interaction.created_at)
		const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
		return (Date.now() - startTime) / 1000 <= 600
	}
	try {
		if (provider.id === 'elevenlabs') {
			if (!convId || convId.startsWith('voice_') || convId.startsWith('web_voice_')) {
				if (!agent?.voice_agent_id) return false
				const recentCalls = await provider.listCalls(agent.voice_agent_id)
				const inProgress = recentCalls?.filter(c => c.status === 'in-progress' || c.status === 'processing') || []
				let matchedCall = null
				for (const c of inProgress) {
					try {
						const details = await provider.getCall(c.conversation_id)
						const callPhone = details?.metadata?.phone_call?.external_number || details?.user_id || details?.metadata?.client_data?.dynamic_variables?.system__caller_id || details?.conversation_initiation_client_data?.dynamic_variables?.caller_phone
						let normCallPhone = callPhone
						try { normCallPhone = normalizePhone(callPhone) } catch (e) {}
						if (interaction.caller_phone && (callPhone === interaction.caller_phone || normCallPhone === interaction.caller_phone)) {
							matchedCall = c
							break
						}
					} catch (e) {}
				}
				if (!matchedCall && inProgress.length === 1 && !interaction.caller_phone) {
					matchedCall = inProgress[0]
				}
				if (matchedCall?.conversation_id) {
					db.prepare(`UPDATE interactions SET conversation_id = ?, updated_at = datetime('now') WHERE id = ?`).run(matchedCall.conversation_id, interaction.id)
					interaction.conversation_id = matchedCall.conversation_id
					return true
				}
				const parsed = parseDate(interaction.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				if ((Date.now() - startTime) / 1000 > 600) {
					db.prepare(`UPDATE interactions SET duration_seconds = 0, updated_at = datetime('now') WHERE id = ?`).run(interaction.id)
					notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
				}
				return false
			}
			const callData = await provider.getCall(convId)
			const isDone = callData?.status === 'done' || callData?.status === 'failed'
			if (isDone) {
				const normalized = provider.normalizePayload(callData)
				try {
					await handlePostInteraction(normalized)
				} catch (err) {
					console.error('[Voice Recovery] Failed to process missed call:', err)
				}
				return false
			}
			return callData?.status === 'in-progress' || callData?.status === 'processing'
		} else if (provider.id === 'retell') {
			if (!convId || convId.startsWith('voice_') || convId.startsWith('web_voice_')) {
				if (!agent?.voice_agent_id) return false
				const recentCalls = await provider.listCalls(agent.voice_agent_id)
				const inProgress = recentCalls?.filter(c => c.call_status === 'ongoing' || c.call_status === 'registered') || []
				let matchedCall = null
				for (const c of inProgress) {
					try {
						const callPhone = c.from_number || c.caller_phone || c.retell_llm_dynamic_variables?.caller_phone
						let normCallPhone = callPhone
						try { normCallPhone = normalizePhone(callPhone) } catch (e) {}
						if (interaction.caller_phone && (callPhone === interaction.caller_phone || normCallPhone === interaction.caller_phone)) {
							matchedCall = c
							break
						}
					} catch (e) {}
				}
				if (!matchedCall && inProgress.length === 1 && !interaction.caller_phone) {
					matchedCall = inProgress[0]
				}
				if (matchedCall?.call_id) {
					db.prepare(`UPDATE interactions SET conversation_id = ?, updated_at = datetime('now') WHERE id = ?`).run(matchedCall.call_id, interaction.id)
					interaction.conversation_id = matchedCall.call_id
					return true
				}
				const parsed = parseDate(interaction.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				if ((Date.now() - startTime) / 1000 > 600) {
					db.prepare(`UPDATE interactions SET duration_seconds = 0, updated_at = datetime('now') WHERE id = ?`).run(interaction.id)
					notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
				}
				return false
			}
			const callData = await provider.getCall(convId)
			const isDone = callData?.call_status === 'ended' || callData?.call_status === 'error'
			if (isDone) {
				const normalized = provider.normalizePayload(callData)
				try {
					await handlePostInteraction(normalized)
				} catch (err) {
					console.error('[Voice Recovery] Failed to process missed call:', err)
				}
				return false
			}
			return callData?.call_status === 'ongoing' || callData?.call_status === 'registered'
		}
	} catch (err) {
		console.warn(`[Voice Status Check] Could not verify call status for ${interaction.conversation_id}:`, err.message)
		const parsed = parseDate(interaction.created_at)
		const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
		if ((Date.now() - startTime) / 1000 > 7200) {
			db.prepare(`UPDATE interactions SET duration_seconds = 0, updated_at = datetime('now') WHERE id = ?`).run(interaction.id)
			notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
		}
		return false
	}
	return false
}

async function getActiveVoiceInteraction (agentId, callerPhone) {
	if (!agentId || !callerPhone) return null
	let normPhone = callerPhone
	try {
		normPhone = normalizePhone(callerPhone)
	} catch (e) {}
	const candidate = db.prepare(`
		SELECT * FROM interactions
		WHERE agent_id = ?
			AND (caller_phone = ? OR caller_phone = ?)
			AND channel = 'voice'
			AND duration_seconds IS NULL
		ORDER BY created_at DESC
		LIMIT 1
	`).get(agentId, normPhone, callerPhone)
	if (!candidate) return null
	const isActive = await isVoiceCallActive(candidate)
	return isActive ? candidate : null
}

async function handlePostInteraction (data) {
	const { callId, agentId: voiceAgentId, callerPhone: rawPhone, durationSeconds, terminationReason, transcript, turns: normalizedTurns, raw } = data
	let callerPhone = rawPhone
	if (callerPhone) {
		try {
			callerPhone = normalizePhone(callerPhone)
		} catch (err) {
			callerPhone = null
		}
	}
	console.log('post-interaction webhook received:', { callId, callerPhone, durationSeconds, voiceAgentId })
	let interaction = callId ? db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(callId) : null
	const agent = voiceAgentId ? db.prepare('SELECT id FROM agents WHERE voice_agent_id = ? OR id = ?').get(voiceAgentId, voiceAgentId) : null
	if (!interaction && (callerPhone || rawPhone)) {
		if (agent?.id) {
			interaction = db.prepare(`
				SELECT * FROM interactions
				WHERE agent_id = ?
					AND (caller_phone = ? OR caller_phone = ?)
					AND channel = 'voice'
					AND duration_seconds IS NULL
				ORDER BY created_at DESC
				LIMIT 1
			`).get(agent.id, callerPhone || rawPhone, rawPhone || callerPhone)
		} else {
			interaction = db.prepare(`
				SELECT * FROM interactions
				WHERE (caller_phone = ? OR caller_phone = ?)
					AND channel = 'voice'
					AND duration_seconds IS NULL
				ORDER BY created_at DESC
				LIMIT 1
			`).get(callerPhone || rawPhone, rawPhone || callerPhone)
		}
	}
	const turns = normalizedTurns || []
	const duration = durationSeconds !== undefined && durationSeconds !== null ? Math.max(0, Math.round(Number(durationSeconds) || 0)) : (interaction?.duration_seconds ?? 0)
	const userTurns = turns.filter(t => {
		const rawRole = (t.role || '').toLowerCase()
		const isUser = rawRole === 'user' || rawRole === 'caller' || rawRole === 'patient'
		return isUser && typeof t.content === 'string' && t.content.trim().length > 0
	})
	const isWebCall = raw?.call_type === 'web_call' || raw?.call?.call_type === 'web_call' || raw?.metadata?.call_type === 'web_call'
	const isTest = isWebCall || isTestPhone(callerPhone) || isTestPhone(rawPhone)
	const isShortCall = duration < 15 || userTurns.length === 0
	const billable = (isTest || isShortCall) ? 0 : 1
	if (!interaction) {
		interaction = db.prepare(`
			INSERT INTO interactions (conversation_id, agent_id, caller_phone, duration_seconds, termination_reason, channel, billable, updated_at)
			VALUES (?, ?, ?, ?, ?, 'voice', ?, datetime('now'))
			RETURNING *
		`).get(callId, agent?.id, callerPhone, duration, terminationReason, billable)
	} else {
		db.prepare(`
			UPDATE interactions
			SET conversation_id = COALESCE(?, conversation_id),
					agent_id = COALESCE(interactions.agent_id, ?),
					caller_phone = COALESCE(interactions.caller_phone, ?),
					duration_seconds = ?,
					termination_reason = ?,
					billable = CASE WHEN ? = 0 THEN 0 ELSE interactions.billable END,
					updated_at = datetime('now')
			WHERE id = ?
		`).run(callId, agent?.id, callerPhone, duration, terminationReason, billable, interaction.id)
		interaction.agent_id = interaction.agent_id || agent?.id
		interaction.duration_seconds = duration
		interaction.caller_phone = interaction.caller_phone || callerPhone
		if (billable === 0) interaction.billable = 0
	}
	if (Array.isArray(turns) && turns.length > 0) {
		db.prepare(`DELETE FROM interaction_messages WHERE interaction_id = ? AND (channel = 'voice' OR channel = 'tool' OR type = 'tool_call')`).run(interaction.id)
		for (const t of turns) {
			if (t.type === 'tool_call') {
				insertMessage({
					interaction_id: interaction.id,
					channel: 'tool',
					role: 'agent',
					type: 'tool_call',
					tool_name: t.toolName,
					tool_args: t.toolArgs,
					tool_result: t.toolResult,
					time_offset_seconds: t.timeOffset
				})
			} else if (t.content) {
				const rawRole = (t.role || 'agent').toLowerCase()
				const role = (rawRole === 'user' || rawRole === 'caller' || rawRole === 'patient') ? 'user' : 'agent'
				insertMessage({
					interaction_id: interaction.id,
					channel: 'voice',
					role,
					type: 'text',
					content: t.content,
					time_offset_seconds: t.timeOffset
				})
			}
		}
	}
	if (interaction.agent_id && interaction.id) {
		const agent = db.prepare('SELECT schema FROM agents WHERE id = ?').get(interaction.agent_id)
		if (agent?.schema) {
			try {
				await summarizeInteraction(interaction.id, agent.schema)
			} catch (err) {
				console.error(`[Interaction] Summarization failed for interaction ${interaction.id}:`, err.message)
			}
		}
	}
	if (billable === 1 && interaction.agent_id) {
		const agentId = interaction.agent_id
		try {
			await checkUsageAlerts(agentId)
			const agentRow = db.prepare('SELECT id, allow_overages, stripe_customer_id FROM agents WHERE id = ?').get(agentId)
			if (agentRow && agentRow.allow_overages && agentRow.stripe_customer_id) {
				const usage = await getUsage(agentId)
				if (usage && usage.billable_interactions > usage.included_interactions) {
					await reportMeterEvent(agentId, { interactionId: interaction.id })
				}
			}
		} catch (err) {
			console.error('[Interaction] Usage alert/metering error:', err)
		}
	}
	notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
}

async function reconcilePendingSummaries () {
	const pending = db.prepare(`
		SELECT interactions.id, interactions.agent_id, agents.schema
		FROM interactions
		JOIN agents ON interactions.agent_id = agents.id
		WHERE agents.schema IS NOT NULL AND agents.schema != '{}' AND agents.schema != ''
		AND (
			interactions.summarized_at IS NULL
			OR strftime('%s', interactions.summarized_at) < strftime('%s', (
				SELECT MAX(created_at) FROM interaction_messages WHERE interaction_id = interactions.id
			))
		)
		AND (
			(interactions.channel = 'voice' AND interactions.duration_seconds IS NOT NULL)
			OR (strftime('%s', 'now') - strftime('%s', (
				SELECT MAX(created_at) FROM interaction_messages WHERE interaction_id = interactions.id
			))) >= 90
		)
		AND EXISTS (
			SELECT 1 FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != ''
		)
		ORDER BY interactions.created_at DESC
		LIMIT 50
	`).all()
	if (!pending || pending.length === 0) return 0
	console.log(`[Reconcile] Found ${pending.length} pending interaction summary/summaries to reconcile`)
	let count = 0
	for (const item of pending) {
		try {
			await summarizeInteraction(item.id, item.schema)
			count++
		} catch (err) {
			console.error(`[Reconcile] Failed to summarize interaction ${item.id}:`, err.message)
		}
	}
	return count
}


