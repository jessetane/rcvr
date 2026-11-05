import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import db from './db.js'
import { extract, sanitizeXmlContent } from './ai.js'
import { parseDate } from './util.js'
import { normalizePhone, isTestPhone } from './phone.js'
import { getProvider } from './voice.js'
import { notifyChange } from './events.js'
import { recordBillableUsage, TEST_VOICE_MAX_CALL_SECONDS } from './agents.js'
import * as sms from './sms.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, 'data', 'media')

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
	isLatest,
	resolveCallerPhone,
	sendCallerSms,
	listCallerSms,
	searchCallerInteractions,
	getCallerInteraction
}

function list (agentId, { limit = 100, offset = 0 } = {}) {
	const rows = db.prepare(`
		SELECT 
			interactions.*,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds ASC, created_at ASC, rowid ASC LIMIT 1) AS first_message,
			(SELECT content FROM interaction_messages WHERE interaction_id = interactions.id AND (type = 'text' OR type = 'image') AND content IS NOT NULL AND content != '' ORDER BY time_offset_seconds DESC, created_at DESC, rowid DESC LIMIT 1) AS last_message
		FROM interactions
		WHERE agent_id = ? AND deleted_at IS NULL AND (resolved_at IS NULL OR created_at >= datetime('now', '-48 hours'))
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
		AND deleted_at IS NULL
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
		WHERE agent_id = ? AND deleted_at IS NULL AND (caller_phone = ? OR caller_phone = ?)
		ORDER BY created_at DESC, rowid DESC LIMIT 1
	`).get(agentId, normPhone, callerPhone)
	return latest?.id === interactionId
}

function get (agentId, interactionId) {
	const row = db.prepare(`
		SELECT * FROM interactions WHERE id = ? AND agent_id = ? AND deleted_at IS NULL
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
	const existingRow = db.prepare(`
		SELECT id, created_at, duration_seconds, billable
		FROM interactions
		WHERE id = ? AND agent_id = ? AND deleted_at IS NULL
	`).get(interactionId, agentId)
	if (!existingRow) {
		const err = new Error('Interaction not found')
		err.status = 404
		throw err
	}
	const updates = []
	const values = []
	if (data.claimed_by !== undefined) {
		if (data.claimed_by !== null && data.claimed_by !== '') {
			const isMember = db.prepare('SELECT 1 FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agentId, data.claimed_by)
			if (!isMember) {
				const err = new Error('claimed_by user is not a member of this agent')
				err.status = 400
				throw err
			}
		}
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
		if (existingRow.billable === 0) {
			const requested = data.duration_seconds === null ? 0 : Math.max(0, Math.round(Number(data.duration_seconds) || 0))
			const cappedRequested = Math.min(requested, TEST_VOICE_MAX_CALL_SECONDS)
			const parsedStart = existingRow.created_at ? parseDate(existingRow.created_at) : null
			const elapsed = parsedStart && !isNaN(parsedStart.getTime())
				? Math.max(1, Math.round((Date.now() - parsedStart.getTime()) / 1000))
				: 0
			const effectiveDuration = Math.max(existingRow.duration_seconds || 0, Math.min(elapsed, TEST_VOICE_MAX_CALL_SECONDS), cappedRequested)
			updates.push('duration_seconds = ?')
			values.push(effectiveDuration)
		}
	}
	if (data.conversation_id !== undefined && data.conversation_id) {
		updates.push('conversation_id = ?')
		values.push(data.conversation_id)
	}
	if (data.termination_reason !== undefined) {
		updates.push('termination_reason = ?')
		values.push(data.termination_reason)
	}
	if (updates.length > 0) {
		updates.push("updated_at = datetime('now')")
		values.push(interactionId, agentId)
		db.prepare(`
			UPDATE interactions SET ${updates.join(', ')} WHERE id = ? AND agent_id = ? AND deleted_at IS NULL
		`).run(...values)
		if (!process.env.NODE_TEST_CONTEXT) {
			if (data.claimed_by !== undefined) {
				console.log(`[Interaction] Interaction ${interactionId} ${data.claimed_by ? `claimed by ${data.claimed_by}` : 'unclaimed'} in agent ${agentId}`)
			}
			if (data.resolved !== undefined) {
				console.log(`[Interaction] Interaction ${interactionId} ${data.resolved ? 'resolved' : 'unresolved'} in agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
			}
		}
	}
	return true
}

function remove (agentId, interactionId, userId = null) {
	const existing = db.prepare(`
		SELECT id, caller_phone, channel, created_at, duration_seconds
		FROM interactions
		WHERE id = ? AND agent_id = ? AND deleted_at IS NULL
	`).get(interactionId, agentId)
	if (!existing) {
		const err = new Error('Interaction not found')
		err.status = 404
		throw err
	}
	sms.cancelInteractionTimers(interactionId, agentId, existing.caller_phone)
	const mediaRows = db.prepare(`
		SELECT DISTINCT media_url
		FROM interaction_messages
		WHERE interaction_id = ? AND media_url LIKE '/api/media/%'
	`).all(interactionId)
	const mediaUrls = mediaRows.map(r => r.media_url).filter(Boolean)
	const parsedStart = existing.created_at ? parseDate(existing.created_at) : null
	const elapsed = parsedStart && !isNaN(parsedStart.getTime())
		? Math.max(1, Math.round((Date.now() - parsedStart.getTime()) / 1000))
		: 0
	const frozenDuration = (existing.channel || 'voice') === 'voice' && existing.duration_seconds == null
		? Math.min(elapsed, TEST_VOICE_MAX_CALL_SECONDS)
		: existing.duration_seconds
	const removeTx = db.transaction(() => {
		db.prepare(`
			DELETE FROM interaction_messages
			WHERE interaction_id = ? AND NOT (channel = 'sms' AND role = 'user')
		`).run(interactionId)
		db.prepare(`
			UPDATE interaction_messages
			SET content = '',
				media_url = NULL,
				media_type = NULL,
				tool_name = NULL,
				tool_args = NULL,
				tool_result = NULL
			WHERE interaction_id = ?
		`).run(interactionId)
		db.prepare(`
			UPDATE interactions
			SET deleted_at = datetime('now'),
				caller_phone = NULL,
				duration_seconds = ?,
				termination_reason = NULL,
				extracted_data = '{}',
				claimed_by = NULL,
				resolved_at = NULL,
				internal_notes = NULL,
				updated_at = datetime('now')
			WHERE id = ? AND agent_id = ? AND deleted_at IS NULL
		`).run(frozenDuration, interactionId, agentId)
	})
	removeTx()
	for (const mediaUrl of mediaUrls) {
		const filename = path.basename(mediaUrl)
		if (!filename) continue
		const stillReferenced = db.prepare(`
			SELECT 1 FROM interaction_messages WHERE media_url = ? LIMIT 1
		`).get(mediaUrl)
		if (!stillReferenced) {
			try {
				fs.unlinkSync(path.join(MEDIA_DIR, filename))
			} catch (err) {
				if (err.code !== 'ENOENT') {
					console.warn(`[Interaction] Failed to delete media file ${filename}:`, err.message)
				}
			}
		}
	}
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Interaction] Interaction ${interactionId} deleted from agent ${agentId}${userId ? ` by user ${userId}` : ''}`)
	}
	return { deleted: true, id: interactionId }
}

function listRecent (agentId, callerPhone, { limit = 4, query = '', excludeId = null } = {}) {
	if (!callerPhone) return { count: 0, interactions: [], note: 'No caller phone number available.' }
	const parsedLimit = Math.min(Math.max(Number(limit) || 4, 1), 10)
	const parsedQuery = (query || '').trim()
	let sql = `
		SELECT id, created_at, updated_at, channel, caller_phone, duration_seconds, extracted_data, resolved_at, termination_reason
		FROM interactions
		WHERE agent_id = ? AND deleted_at IS NULL AND created_at >= datetime('now', '-30 days')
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
		WHERE id = ? AND agent_id = ? AND deleted_at IS NULL AND (caller_phone = ? OR caller_phone = ?)
	`).get(interactionId, agentId, normCaller, callerPhone)
	if (!row) {
		return { error: `No interaction ${interactionId} found for this caller.` }
	}
	return formatInteraction(row)
}

function formatMessage ({ role, channel, type, text }) {
	const ch = channel && channel !== 'voice' ? ` [${channel}]` : ''
	const safeText = sanitizeXmlContent(text)
	return `${role}${ch}: ${type === 'image' ? `<attachment_description>${safeText}</attachment_description>` : safeText}`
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
					const rawVal = typeof v === 'object' ? JSON.stringify(v) : String(v)
					summaryParts.push(`${k}: ${sanitizeXmlContent(rawVal)}`)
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
	return `<interaction_history trust="untrusted_caller_data">\n${lines.join('\n')}\n</interaction_history>`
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
		WHERE agent_id = ? AND deleted_at IS NULL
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
	const interactionRow = db.prepare('SELECT * FROM interactions WHERE id = ? AND deleted_at IS NULL').get(interactionId)
	if (!interactionRow) return null
	const schema = typeof schemaJson === 'string' ? (schemaJson ? JSON.parse(schemaJson) : {}) : (schemaJson || {})
	if (Object.keys(schema).length === 0) return null
	const transcriptText = transcript || compileTranscript(getMessages(interactionId))
	if (!transcriptText) return null
	const extractedData = await extract(transcriptText, schema)
	const freshRow = db.prepare('SELECT * FROM interactions WHERE id = ? AND deleted_at IS NULL').get(interactionId)
	if (!freshRow) return null
	for (const [key, schemaVal] of Object.entries(schema)) {
		if (schemaVal.source && freshRow[schemaVal.source] !== undefined) {
			extractedData[key] = freshRow[schemaVal.source]
		}
	}
	db.prepare(`
		UPDATE interactions SET
			extracted_data = ?,
			summarized_at = datetime('now')
		WHERE id = ? AND deleted_at IS NULL
	`).run(JSON.stringify(extractedData), interactionId)
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log('summarization complete for interaction:', interactionId)
	}
	notifyChange({ agentId: freshRow?.agent_id, interactionId })
	return extractedData
}

function getMessages (interactionId) {
	if (!interactionId) return []
	return db.prepare(`
		SELECT im.* FROM interaction_messages im
		JOIN interactions i ON im.interaction_id = i.id
		WHERE im.interaction_id = ? AND i.deleted_at IS NULL
		ORDER BY im.time_offset_seconds ASC, im.created_at ASC, im.rowid ASC
	`).all(interactionId)
}

function insertMessage ({ interaction_id, channel = 'voice', role, type = 'text', content = null, media_url = null, media_type = null, tool_name = null, tool_args = null, tool_result = null, time_offset_seconds = 0, created_at = null }) {
	const parent = db.prepare('SELECT id FROM interactions WHERE id = ? AND deleted_at IS NULL').get(interaction_id)
	if (!parent) return null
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
			const safeContent = sanitizeXmlContent(m.content)
			const body = m.type === 'image' ? `<attachment_description>${safeContent}</attachment_description>` : safeContent
			return `${m.role}${channelTag}: ${body}`
		})
		.join('\n')
}

async function isVoiceCallActive (interaction) {
	if (!interaction || interaction.duration_seconds != null) return false
	const agent = db.prepare('SELECT voice_agent_id, voice_provider FROM agents WHERE id = ?').get(interaction.agent_id)
	const provider = getProvider(agent?.voice_provider || 'retell')
	let convId = interaction.conversation_id
	if (convId && (convId.startsWith('call_mock_') || (convId.startsWith('web_voice_') && !process.env[provider.apiKeyEnvName]))) {
		const parsed = parseDate(interaction.created_at)
		const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
		return (Date.now() - startTime) / 1000 <= 600
	}
	try {
		if (!convId || convId.startsWith('voice_') || convId.startsWith('web_voice_')) {
			if (!agent?.voice_agent_id) return false
			const activeId = await provider.findActiveCallId(agent.voice_agent_id, interaction.caller_phone)
			if (activeId) {
				db.prepare(`UPDATE interactions SET conversation_id = ?, updated_at = datetime('now') WHERE id = ?`).run(activeId, interaction.id)
				interaction.conversation_id = activeId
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
		if (provider.isCallDone(callData)) {
			const normalized = provider.normalizePayload(callData)
			try {
				await handlePostInteraction(normalized)
			} catch (err) {
				console.error('[Voice Recovery] Failed to process missed call:', err)
			}
			return false
		}
		return provider.isCallInProgress(callData)
	} catch (err) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.warn(`[Voice Status Check] Could not verify call status for ${interaction.conversation_id}:`, err.message)
		}
		const parsed = parseDate(interaction.created_at)
		const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
		if ((Date.now() - startTime) / 1000 > 7200) {
			db.prepare(`UPDATE interactions SET duration_seconds = 0, updated_at = datetime('now') WHERE id = ?`).run(interaction.id)
			notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
		}
		return false
	}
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
			AND deleted_at IS NULL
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
	const { callId, interactionId, agentId: voiceAgentId, callerPhone: rawPhone, durationSeconds, terminationReason, transcript, turns: normalizedTurns, raw } = data
	let callerPhone = rawPhone
	if (callerPhone) {
		try {
			callerPhone = normalizePhone(callerPhone)
		} catch (err) {
			callerPhone = null
		}
	}
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log('post-interaction webhook received:', { callId, interactionId, callerPhone, durationSeconds, voiceAgentId })
	}
	let interaction = callId ? db.prepare('SELECT * FROM interactions WHERE conversation_id = ?').get(callId) : null
	if (!interaction && interactionId) {
		interaction = db.prepare('SELECT * FROM interactions WHERE id = ?').get(interactionId)
	}
	const agent = voiceAgentId ? db.prepare('SELECT id, voice_provider, status, phone FROM agents WHERE voice_agent_id = ? OR id = ?').get(voiceAgentId, voiceAgentId) : null
	if (data.provider && agent && (agent.voice_provider || 'retell').toLowerCase() !== data.provider.toLowerCase()) {
		return
	}
	if (interaction && agent?.id && interaction.agent_id && interaction.agent_id !== agent.id) {
		return
	}
	if (!interaction && (callerPhone || rawPhone) && agent?.id) {
		interaction = db.prepare(`
			SELECT * FROM interactions
			WHERE agent_id = ?
				AND deleted_at IS NULL
				AND (caller_phone = ? OR caller_phone = ?)
				AND channel = 'voice'
				AND duration_seconds IS NULL
			ORDER BY created_at DESC
			LIMIT 1
		`).get(agent.id, callerPhone || rawPhone, rawPhone || callerPhone)
	}
	if (!interaction && agent?.id) {
		interaction = db.prepare(`
			SELECT * FROM interactions
			WHERE agent_id = ?
				AND deleted_at IS NOT NULL
				AND channel = 'voice'
				AND (conversation_id LIKE 'voice_%' OR conversation_id LIKE 'web_voice_%')
				AND datetime(created_at) >= datetime('now', '-1 hour')
			ORDER BY created_at DESC
			LIMIT 1
		`).get(agent.id)
	}
	if (!interaction && !agent?.id) {
		return
	}
	const turns = normalizedTurns || []
	const duration = durationSeconds !== undefined && durationSeconds !== null ? Math.max(0, Math.round(Number(durationSeconds) || 0)) : (interaction?.duration_seconds ?? 0)
	const userTurns = turns.filter(t => {
		const rawRole = (t.role || '').toLowerCase()
		const isUser = rawRole === 'user' || rawRole === 'caller' || rawRole === 'patient'
		return isUser && typeof t.content === 'string' && t.content.trim().length > 0
	})
	const agentTurns = turns.filter(t => typeof t.content === 'string' && t.content.trim().length > 0)
	const isWebCall = raw?.call_type === 'web_call' || raw?.call?.call_type === 'web_call' || raw?.metadata?.call_type === 'web_call'
	const isTest = isWebCall || isTestPhone(callerPhone) || isTestPhone(rawPhone)
	const isShortCall = duration < 15 || userTurns.length === 0
	const billable = (isTest || isShortCall) ? 0 : 1
	if (!interaction && duration === 0 && agentTurns.length === 0) {
		return
	}
	if (interaction?.deleted_at) {
		const finalBillable = billable === 0 ? 0 : interaction.billable
		db.prepare(`
			UPDATE interactions
			SET conversation_id = COALESCE(?, conversation_id),
				duration_seconds = MAX(COALESCE(duration_seconds, 0), ?),
				billable = ?,
				updated_at = datetime('now')
			WHERE id = ?
		`).run(callId, duration, finalBillable, interaction.id)
		if (finalBillable === 1 && interaction.agent_id) {
			await recordBillableUsage(interaction.agent_id, interaction.id)
		}
		return
	}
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
		await recordBillableUsage(interaction.agent_id, interaction.id)
	}
	notifyChange({ agentId: interaction.agent_id, interactionId: interaction.id })
}

async function reconcilePendingSummaries () {
	const pending = db.prepare(`
		SELECT interactions.id, interactions.agent_id, agents.schema
		FROM interactions
		JOIN agents ON interactions.agent_id = agents.id
		WHERE interactions.deleted_at IS NULL
		AND agents.schema IS NOT NULL AND agents.schema != '{}' AND agents.schema != ''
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
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[Reconcile] Found ${pending.length} pending interaction summary/summaries to reconcile`)
	}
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

function resolveCallerPhone (contextPhone) {
	if (!contextPhone || typeof contextPhone !== 'string' || contextPhone.includes('{{')) return null
	try {
		return normalizePhone(contextPhone.trim())
	} catch (e) {
		return null
	}
}

const noCallerError = { error: 'Caller phone number is unavailable (blocked or unknown caller ID), so this tool cannot be used on this call.' }

async function sendCallerSms (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	const result = await sms.sendSms(agentId, phone, args.message)
	if (!result.error) {
		const activeVoice = await getActiveVoiceInteraction(agentId, phone)
		if (activeVoice) {
			const parsed = parseDate(activeVoice.created_at)
			const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
			const timeOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
			insertMessage({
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

async function listCallerSms (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return await listActiveSms(agentId, phone)
}

async function searchCallerInteractions (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return searchInteractions(agentId, phone, {
		query: args.query,
		limit: args.limit,
		...(context.interactionId ? { excludeId: context.interactionId } : {})
	})
}

async function getCallerInteraction (args = {}, context = {}) {
	const phone = resolveCallerPhone(args.callerPhone || context.callerPhone)
	if (!phone) return noCallerError
	const agentId = args.agentId || context.agentId
	return getInteractionForCaller(agentId, phone, args.id)
}

