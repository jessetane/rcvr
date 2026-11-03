import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import db from './db.js'
import { parseDate, getAppName, resolveTemplate } from './util.js'
import { describeImage, generateWithRetry, createChatModel, mapToolsToGemini, SECURITY_PROMPT_SECTION, ALLOWED_MEDIA_MIMES, MAX_MEDIA_BYTES, sanitizeXmlContent } from './ai.js'
import { summarizeInteraction, getFormattedRecentHistory, getActiveVoiceInteraction, insertMessage, getMessages, isLatest } from './interactions.js'
import { sendSms as twilioSendSms, bridgeCall, normalizePhone, fetchTwilioMedia, generateTestPhone, isTestPhone } from './phone.js'
import { notifyChange } from './events.js'
import { list as listNotes, formatNotesPrompt } from './api/notes.js'
import { getTools, executeTool, getUsage, formatAgentTeamPrompt, getEscalationTarget, recordBillableUsage, TEST_SMS_MAX_MESSAGES_24H } from './agents.js'

export {
	sendSms,
	handleInboundSms,
	describeImage,
	formatComplianceMessage,
	hasSentComplianceDisclosure,
	sendCourteousUnavailableSms,
	cancelInteractionTimers,
	nudge,
	messagesToGeminiContents
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, 'data', 'media')

const SMS_SESSION_TTL_SECONDS = Number(process.env.SMS_SESSION_TTL_SECONDS) || (60 * 15)
const SMS_DEBOUNCE_MS = Number(process.env.SMS_DEBOUNCE_MS) || 1000
const SMS_SUMMARY_DEBOUNCE_MS = Number(process.env.SMS_SUMMARY_DEBOUNCE_MS) || 5000
const SMS_MAX_ITERATIONS = Number(process.env.SMS_MAX_ITERATIONS) || 15
const MAX_MEDIA_ATTACHMENTS = 5

const debounceQueue = new Map()
const summaryDebounceQueue = new Map()
const activeTurns = new Set()

function getExtensionFromMime (mimeType = '') {
	const clean = mimeType.split(';')[0].trim().toLowerCase()
	return ALLOWED_MEDIA_MIMES[clean] || null
}

function hasSentComplianceDisclosure (agentId, callerPhone) {
	if (!agentId || !callerPhone) return false
	let normPhone = callerPhone
	try {
		normPhone = normalizePhone(callerPhone)
	} catch (e) {}
	const existing = db.prepare(`
		SELECT 1
		FROM interaction_messages im
		JOIN interactions i ON im.interaction_id = i.id
		WHERE i.agent_id = ?
			AND i.deleted_at IS NULL
			AND (i.caller_phone = ? OR i.caller_phone = ?)
			AND im.channel = 'sms'
			AND im.role = 'agent'
			AND (im.type = 'text' OR im.type IS NULL)
		LIMIT 1
	`).get(agentId, normPhone, callerPhone)
	return !!existing
}

function formatComplianceMessage (agent, callerPhone, message) {
	const trimmed = (message || '').trim()
	if (!trimmed) return trimmed
	if (hasSentComplianceDisclosure(agent.id, callerPhone) || /\bSTOP\b/i.test(trimmed)) {
		return trimmed
	}
	const brand = agent.name ? agent.name.trim() : getAppName()
	return `${trimmed}\n\n— ${brand}. Reply STOP to cancel.`
}

async function sendSms (agentId, callerPhone, message) {
	const trimmedMessage = (message || '').trim()
	if (!trimmedMessage) {
		return { error: 'message is required' }
	}
	if (!callerPhone) {
		return { error: 'No active caller phone number available to send SMS to' }
	}
	let targetPhone
	try {
		targetPhone = normalizePhone(callerPhone)
	} catch (err) {
		return { error: `Invalid caller phone number: ${err.message}` }
	}
	const agent = db.prepare('SELECT id, phone, name FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		return { error: 'Agent not found' }
	}
	const senderPhone = agent.phone || (isTestPhone(targetPhone) ? generateTestPhone(agent.id) : null)
	if (!senderPhone) {
		return { error: 'Agent does not have a configured phone number to send SMS from' }
	}
	const compliantMessage = formatComplianceMessage(agent, targetPhone, trimmedMessage)
	try {
		const result = await twilioSendSms(targetPhone, senderPhone, compliantMessage)
		return {
			status: result?.status || 'sent',
			recipient: targetPhone,
			message_preview: compliantMessage.length > 50 ? `${compliantMessage.slice(0, 47)}...` : compliantMessage,
			message: compliantMessage,
			sid: result?.sid || null
		}
	} catch (err) {
		return { error: `Failed to send SMS: ${err.message}` }
	}
}

async function sendCourteousUnavailableSms (agent, callerPhone) {
	if (!agent || !agent.phone || !callerPhone) return false
	const recentReply = db.prepare(`
		SELECT 1
		FROM interaction_messages im
		JOIN interactions i ON im.interaction_id = i.id
		WHERE i.agent_id = ?
			AND i.deleted_at IS NULL
			AND i.caller_phone = ?
			AND im.role = 'agent'
			AND im.created_at >= datetime('now', '-24 hours')
		LIMIT 1
	`).get(agent.id, callerPhone)
	if (recentReply) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[SMS] Courtesy notice already sent to ${callerPhone} in last 24 hours. Suppressing repeat notice.`)
		}
		return false
	}
	const message = 'This service is temporarily unavailable. Please try your call or message again later.'
	const compliant = formatComplianceMessage(agent, callerPhone, message)
	let interaction = db.prepare(`
		SELECT * FROM interactions
		WHERE agent_id = ? AND caller_phone = ? AND channel = 'sms' AND deleted_at IS NULL
		ORDER BY created_at DESC LIMIT 1
	`).get(agent.id, callerPhone)
	if (!interaction) {
		const conversationId = `sms_${crypto.randomBytes(12).toString('hex')}`
		interaction = db.prepare(`
			INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
			VALUES (?, ?, ?, 'sms', 0, datetime('now'), datetime('now'))
			RETURNING *
		`).get(conversationId, agent.id, callerPhone)
	}
	insertMessage({
		interaction_id: interaction.id,
		channel: 'sms',
		role: 'agent',
		type: 'text',
		content: compliant
	})
	notifyChange({ agentId: agent.id, interactionId: interaction.id })
	try {
		await twilioSendSms(callerPhone, agent.phone, compliant)
		return true
	} catch (err) {
		console.warn(`[SMS] Failed to send courtesy notice to ${callerPhone}:`, err.message)
		return false
	}
}

async function handleInboundSms (data, { waitForReply = false } = {}) {
	const rawFrom = data.From || data.from || data.caller_phone || data.callerPhone
	const rawTo = data.To || data.to
	const rawAgentId = data.agent_id || data.agentId
	const rawUserId = data.user_id || data.userId
	const body = (data.Body || data.body || data.message || '').trim()
	const inlineMedia = Array.isArray(data.media) ? data.media : (data.media && typeof data.media === 'object' ? [data.media] : [])
	const numMedia = (parseInt(data.NumMedia || data.num_media || '0', 10) || 0) + inlineMedia.length
	if ((!rawFrom && !rawAgentId) || (!rawTo && !rawAgentId) || (!body && numMedia === 0)) {
		return { ok: false, error: 'missing_fields' }
	}
	if (numMedia > MAX_MEDIA_ATTACHMENTS) {
		return {
			ok: false,
			error: 'too_many_attachments',
			status: 400,
			message: `Maximum of ${MAX_MEDIA_ATTACHMENTS} media attachments per message.`
		}
	}
	for (const item of inlineMedia) {
		const mime = (item?.content_type || item?.mimeType || item?.type || '').split(';')[0].trim().toLowerCase()
		if (!getExtensionFromMime(mime)) {
			return { ok: false, error: `unsupported_media_type: ${mime || 'unknown'}` }
		}
		const b64 = String(item?.data || '').replace(/^data:[^;]+;base64,/, '')
		const approxBytes = Math.floor((b64.length * 3) / 4)
		if (!b64 || approxBytes > MAX_MEDIA_BYTES) {
			return { ok: false, error: 'media_too_large' }
		}
	}
	let agent = null
	let agentPhone = null
	if (rawAgentId) {
		agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(rawAgentId)
	} else if (rawTo) {
		try {
			agentPhone = normalizePhone(rawTo)
			agent = db.prepare('SELECT * FROM agents WHERE phone = ?').get(agentPhone)
		} catch (err) {
			console.error('[SMS] Failed to normalize recipient phone number:', err.message)
			return { ok: false, error: 'invalid_phone' }
		}
	}
	if (!agent) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.warn(`[SMS] No agent found for ${rawAgentId || agentPhone}`)
		}
		return { ok: false, error: 'agent_not_found' }
	}
	let callerPhone = null
	if (rawFrom) {
		try {
			const norm = normalizePhone(rawFrom)
			callerPhone = (rawAgentId && !isTestPhone(norm))
				? (rawUserId ? generateTestPhone(`${rawUserId}:${agent.id}`) : generateTestPhone(agent.id))
				: norm
		} catch (err) {
			if (!rawAgentId) {
				console.error('[SMS] Failed to normalize caller phone number:', err.message)
				return { ok: false, error: 'invalid_phone' }
			}
		}
	}
	if (!callerPhone && rawAgentId) {
		callerPhone = rawUserId ? generateTestPhone(`${rawUserId}:${agent.id}`) : generateTestPhone(agent.id)
	}
	const isTestSession = Boolean(rawAgentId) || isTestPhone(callerPhone) || isTestPhone(agentPhone)
	const billable = isTestSession ? 0 : 1
	if (isTestSession) {
		const turnMessageCount = numMedia + (body ? 1 : 0)
		const usage = await getUsage(agent, rawUserId)
		if (usage?.is_test_sms_capped || (usage?.test_sms_messages || 0) + turnMessageCount > TEST_SMS_MAX_MESSAGES_24H) {
			return {
				ok: false,
				error: 'test_sms_cap_reached',
				status: 429,
				message: 'Daily text preview limit reached (100 messages / 24h).'
			}
		}
	} else {
		if (agent.status !== 'active') {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[SMS] Agent ${agent.id} is ${agent.status}. Pausing inbound SMS operations.`)
			}
			await sendCourteousUnavailableSms(agent, callerPhone)
			return { ok: false, error: 'agent_inactive', status: agent.status }
		}
		const usage = await getUsage(agent)
		if (usage?.is_capped) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[SMS] Agent ${agent.id} has reached interaction limit (${usage.billable_interactions}/${usage.included_interactions}). Suppressing SMS.`)
			}
			await sendCourteousUnavailableSms(agent, callerPhone)
			return { ok: false, error: 'cap_reached', limit: usage.included_interactions }
		}
	}
	const activeVoice = await getActiveVoiceInteraction(agent.id, callerPhone)
	let targetInteraction = activeVoice
	let inCall = !!activeVoice
	if (!targetInteraction) {
		let interaction = db.prepare(`
			SELECT * FROM interactions
			WHERE agent_id = ?
				AND deleted_at IS NULL
				AND (caller_phone = ? OR caller_phone = ?)
				AND channel = 'sms'
				AND (strftime('%s', 'now') - strftime('%s', COALESCE(updated_at, created_at))) <= ?
				AND NOT EXISTS (
					SELECT 1 FROM interactions newer
					WHERE newer.agent_id = interactions.agent_id
						AND newer.deleted_at IS NULL
						AND (newer.caller_phone = interactions.caller_phone OR newer.caller_phone = ?)
						AND newer.created_at > COALESCE(interactions.updated_at, interactions.created_at)
				)
			ORDER BY created_at DESC
			LIMIT 1
		`).get(agent.id, callerPhone, callerPhone, SMS_SESSION_TTL_SECONDS, callerPhone)
		if (!interaction) {
			const conversationId = `sms_${crypto.randomBytes(12).toString('hex')}`
			interaction = db.prepare(`
				INSERT INTO interactions (conversation_id, agent_id, caller_phone, channel, billable, created_at, updated_at)
				VALUES (?, ?, ?, 'sms', ?, datetime('now'), datetime('now'))
				RETURNING *
			`).get(conversationId, agent.id, callerPhone, billable)
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[SMS] Created new interaction ${interaction.id} for caller ${callerPhone}`)
			}
			if (billable === 1) {
				recordBillableUsage(agent.id, interaction.id).catch(err => console.error('[SMS] Usage record error:', err))
			}
		}
		targetInteraction = interaction
	}
	const parsed = parseDate(targetInteraction.created_at)
	const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
	const timeOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
	if (numMedia > 0) {
		if (!fs.existsSync(MEDIA_DIR)) {
			fs.mkdirSync(MEDIA_DIR, { recursive: true })
		}
		const twilioMediaCount = parseInt(data.NumMedia || data.num_media || '0', 10) || 0
		for (let i = 0; i < twilioMediaCount; i++) {
			const mediaUrl = data[`MediaUrl${i}`] || data[`media_url_${i}`] || (i === 0 ? data.MediaUrl : null)
			let mediaType = data[`MediaContentType${i}`] || data[`media_content_type_${i}`] || (i === 0 ? data.MediaContentType : null) || 'image/jpeg'
			if (mediaUrl) {
				try {
					const { buffer, contentType } = await fetchTwilioMedia(mediaUrl)
					if (contentType) mediaType = contentType.split(';')[0].trim().toLowerCase()
					const ext = getExtensionFromMime(mediaType)
					if (!ext || buffer.length > MAX_MEDIA_BYTES) {
						console.warn(`[SMS] Rejected unsupported or oversized media (${mediaType}, ${buffer.length} bytes)`)
						continue
					}
					const filename = `mms_${crypto.randomBytes(12).toString('hex')}${ext}`
					const filePath = path.join(MEDIA_DIR, filename)
					await fs.promises.writeFile(filePath, buffer)
					const description = await describeImage(buffer, mediaType)
					const inserted = insertMessage({
						interaction_id: targetInteraction.id,
						channel: 'sms',
						role: 'user',
						type: 'image',
						content: description,
						media_url: `/api/media/${filename}`,
						media_type: mediaType,
						time_offset_seconds: timeOffset
					})
					if (!inserted) {
						try { fs.unlinkSync(filePath) } catch (e) {}
						return { ok: true, skipped: true }
					}
				} catch (err) {
					console.error(`[SMS] Failed to process media attachment ${mediaUrl}:`, err.message)
				}
			}
		}
		for (const item of inlineMedia) {
			try {
				const mediaType = (item.content_type || item.mimeType || item.type || '').split(';')[0].trim().toLowerCase()
				const ext = getExtensionFromMime(mediaType)
				const b64 = String(item.data || '').replace(/^data:[^;]+;base64,/, '')
				const buffer = Buffer.from(b64, 'base64')
				if (!ext || !buffer.length || buffer.length > MAX_MEDIA_BYTES) continue
				const filename = `mms_${crypto.randomBytes(12).toString('hex')}${ext}`
				const filePath = path.join(MEDIA_DIR, filename)
				await fs.promises.writeFile(filePath, buffer)
				const description = await describeImage(buffer, mediaType)
				const inserted = insertMessage({
					interaction_id: targetInteraction.id,
					channel: 'sms',
					role: 'user',
					type: 'image',
					content: description,
					media_url: `/api/media/${filename}`,
					media_type: mediaType,
					time_offset_seconds: timeOffset
				})
				if (!inserted) {
					try { fs.unlinkSync(filePath) } catch (e) {}
					return { ok: true, skipped: true }
				}
			} catch (err) {
				console.error('[SMS] Failed to process inline media attachment:', err.message)
			}
		}
	}
	if (body) {
		const inserted = insertMessage({
			interaction_id: targetInteraction.id,
			channel: 'sms',
			role: 'user',
			type: 'text',
			content: body,
			time_offset_seconds: timeOffset
		})
		if (!inserted) {
			return { ok: true, skipped: true }
		}
	}
	const stillActive = db.prepare('SELECT id FROM interactions WHERE id = ? AND deleted_at IS NULL').get(targetInteraction.id)
	if (!stillActive) {
		return { ok: true, skipped: true }
	}
	if (inCall) {
		db.prepare(`UPDATE interactions SET updated_at = datetime('now') WHERE id = ? AND deleted_at IS NULL`).run(targetInteraction.id)
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[SMS] Inbound SMS/MMS from ${callerPhone} routed to active voice call ${targetInteraction.id}. Auto-reply suppressed.`)
		}
		notifyChange({ agentId: agent.id, interactionId: targetInteraction.id })
		return {
			ok: true,
			id: targetInteraction.id,
			interactionId: targetInteraction.id,
			interaction_id: targetInteraction.id,
			agent_id: agent.id,
			channel: 'voice',
			billable: targetInteraction.billable,
			inCall: true,
			in_call: true,
			caller_phone: callerPhone,
			reply: null
		}
	}
	db.prepare(`
		UPDATE interactions
		SET resolved_at = NULL, updated_at = datetime('now')
		WHERE id = ? AND deleted_at IS NULL
	`).run(targetInteraction.id)
	if (!process.env.NODE_TEST_CONTEXT) {
		console.log(`[SMS] Appended message(s) to interaction ${targetInteraction.id} for caller ${callerPhone}`)
	}
	notifyChange({ agentId: agent.id, interactionId: targetInteraction.id })
	if (waitForReply) {
		const turnResult = await processSmsTurn(agent.id, callerPhone, targetInteraction.id)
		return {
			ok: true,
			id: targetInteraction.id,
			interactionId: targetInteraction.id,
			interaction_id: targetInteraction.id,
			agent_id: agent.id,
			channel: 'sms',
			billable: targetInteraction.billable,
			caller_phone: callerPhone,
			reply: turnResult?.reply || null
		}
	}
	queueSummaryProcessing(agent.id, targetInteraction.id)
	queueTurnProcessing(agent, callerPhone, targetInteraction.id)
	return {
		ok: true,
		id: targetInteraction.id,
		interactionId: targetInteraction.id,
		interaction_id: targetInteraction.id,
		agent_id: agent.id,
		channel: 'sms',
		billable: targetInteraction.billable,
		caller_phone: callerPhone
	}
}

function cancelInteractionTimers (interactionId, agentId = null, callerPhone = null) {
	if (summaryDebounceQueue.has(interactionId)) {
		clearTimeout(summaryDebounceQueue.get(interactionId))
		summaryDebounceQueue.delete(interactionId)
	}
	if (agentId && callerPhone) {
		const rawKey = `${agentId}:${callerPhone}`
		if (debounceQueue.has(rawKey)) {
			clearTimeout(debounceQueue.get(rawKey))
			debounceQueue.delete(rawKey)
		}
		try {
			const normKey = `${agentId}:${normalizePhone(callerPhone)}`
			if (debounceQueue.has(normKey)) {
				clearTimeout(debounceQueue.get(normKey))
				debounceQueue.delete(normKey)
			}
		} catch (e) {}
	}
}

function queueSummaryProcessing (agentId, interactionId) {
	if (summaryDebounceQueue.has(interactionId)) {
		clearTimeout(summaryDebounceQueue.get(interactionId))
	}
	const timer = setTimeout(async () => {
		summaryDebounceQueue.delete(interactionId)
		try {
			const agent = db.prepare('SELECT schema FROM agents WHERE id = ?').get(agentId)
			if (agent?.schema && agent.schema !== '{}') {
				await summarizeInteraction(interactionId, agent.schema)
			}
		} catch (err) {
			console.error(`[SMS] Summarization failed for interaction ${interactionId}:`, err.message)
		}
	}, SMS_SUMMARY_DEBOUNCE_MS)
	if (timer.unref) timer.unref()
	summaryDebounceQueue.set(interactionId, timer)
}

function queueTurnProcessing (agent, callerPhone, interactionId) {
	const queueKey = `${agent.id}:${callerPhone}`
	if (debounceQueue.has(queueKey)) {
		clearTimeout(debounceQueue.get(queueKey))
	}
	const timer = setTimeout(async () => {
		debounceQueue.delete(queueKey)
		try {
			const result = await processSmsTurn(agent.id, callerPhone, interactionId)
			if (result?.ok === false && result?.error === 'in_progress') {
				queueTurnProcessing(agent, callerPhone, interactionId)
			}
		} catch (err) {
			console.error(`[SMS] Error processing turn for interaction ${interactionId}:`, err)
		}
	}, SMS_DEBOUNCE_MS)
	debounceQueue.set(queueKey, timer)
}

function getCurrentDateTimeString (timeZone = process.env.TIMEZONE || 'America/New_York') {
	const now = new Date()
	return new Intl.DateTimeFormat('en-US', {
		timeZone,
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		timeZoneName: 'short'
	}).format(now)
}

function buildSmsSystemPrompt (agent, callerPhone = null, interactionId = null) {
	const sections = []
	let basePrompt = (agent.system_prompt || '').replace(/\n## Tools Available to You[\s\S]*/i, '').trim()
	const formattedHistory = getFormattedRecentHistory(agent.id, callerPhone, { limit: 4, excludeId: interactionId })
	const activeNotes = listNotes(agent.id)
	const formattedNotes = formatNotesPrompt(activeNotes)
	if (basePrompt.includes('{{interaction_history}}')) {
		basePrompt = basePrompt.replaceAll('{{interaction_history}}', () => formattedHistory)
	}
	if (basePrompt.includes('{{team_notes}}')) {
		basePrompt = basePrompt.replaceAll('{{team_notes}}', () => formattedNotes)
	}
	const resolvedCaller = callerPhone || 'Unknown'
	basePrompt = basePrompt
		.replaceAll('{{system__caller_id}}', resolvedCaller)
		.replaceAll('{{caller_phone}}', resolvedCaller)
		.replaceAll('{{caller_id}}', resolvedCaller)
	const agentContext = {
		agent: {
			name: agent.name || 'this service',
			description: agent.description || '',
			phone: agent.phone || '',
			emergency_phone: agent.emergency_phone || '',
			timezone: agent.timezone || 'America/New_York'
		}
	}
	basePrompt = resolveTemplate(basePrompt, agentContext, { preserveUnknown: true })
	if (basePrompt) sections.push(basePrompt)
	sections.push(SECURITY_PROMPT_SECTION)
	sections.push(`## SMS Text Channel Guidelines
- You are communicating with the user via SMS text messages.
- Be concise, friendly, and direct. Keep your responses short (1 to 3 sentences maximum) so they fit standard text message formatting.
- Do not use markdown headers, markdown tables, or bullet lists that format awkwardly over SMS.
- Do not repeat opening phone greetings like "Thank you for calling".
- When you need to retrieve information or perform an action, invoke the appropriate tool directly without sending conversational placeholder messages first. Incorporate the tool results into your final SMS response.
- If the user has an urgent issue, requires emergency attention, or asks to speak with a human staff member, use the \`escalate_voice\` tool to offer connecting them with our on-call team via a live phone call.`)
	const members = db.prepare(`
		SELECT at.display_name, COALESCE(at.phone, '') as phone, at.role, at.email, at.description, at.on_call
		FROM agent_team at
		WHERE at.agent_id = ?
	`).all(agent.id)
	const teamSection = formatAgentTeamPrompt(members)
	if (teamSection) {
		sections.push(teamSection)
	}
	if (!(agent.system_prompt || '').includes('{{team_notes}}') && formattedNotes) {
		sections.push(formattedNotes)
	}
	sections.push(`## Current Date & Time Context
Current Date & Time: ${getCurrentDateTimeString(agent.timezone || process.env.TIMEZONE || 'America/New_York')}
When calculating relative dates (such as "today", "tomorrow", "next Wednesday", "next week"), always use the current date and time above as the reference point.`)
	if (!(agent.system_prompt || '').includes('{{interaction_history}}')) {
		sections.push(`## Recent Interaction History\n${formattedHistory}`)
	}
	return sections.join('\n\n')
}

async function buildTools (agent) {
	const customTools = await getTools(agent.id)
	return mapToolsToGemini(customTools, [
		{
			name: 'escalate_voice',
			description: 'Initiates a live phone call transfer bridging the caller with the on-call staff member or emergency contact when immediate human assistance is needed.',
			parameters: {
				type: 'OBJECT',
				properties: {
					reason: { type: 'STRING', description: 'The specific reason or urgency for escalating to a live phone call' }
				},
				required: ['reason']
			}
		}
	])
}

function formatSmsMessageContent (m) {
	const safe = sanitizeXmlContent(m.content)
	if (m.type === 'image') {
		const mimeAttr = m.media_type ? ` mime="${sanitizeXmlContent(m.media_type)}"` : ''
		return `<attachment_description trust="untrusted_caller_data"${mimeAttr}>${safe}</attachment_description>`
	}
	return safe
}

function messagesToGeminiContents (messages = []) {
	const contents = []
	let currentRole = null
	let currentTexts = []
	function flushText () {
		if (currentRole && currentTexts.length > 0) {
			if (currentRole === 'user' && contents.length > 0 && contents[contents.length - 1].role === 'user') {
				contents.push({ role: 'model', parts: [{ text: '[Tool execution completed]' }] })
			}
			contents.push({
				role: currentRole,
				parts: [{ text: currentTexts.join('\n') }]
			})
			currentRole = null
			currentTexts = []
		}
	}
	for (const m of messages) {
		if ((m.type === 'tool_call' || m.channel === 'tool') && m.tool_name) {
			flushText()
			if (contents.length === 0) {
				contents.push({ role: 'user', parts: [{ text: 'Hello' }] })
			} else if (contents[contents.length - 1].role === 'model') {
				contents.push({ role: 'user', parts: [{ text: 'Please continue.' }] })
			}
			let parsedArgs = {}
			if (typeof m.tool_args === 'string') {
				try {
					const parsed = JSON.parse(m.tool_args)
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						parsedArgs = parsed
					}
				} catch (e) {}
			} else if (m.tool_args && typeof m.tool_args === 'object' && !Array.isArray(m.tool_args)) {
				parsedArgs = m.tool_args
			}
			let toolOutput = ''
			if (typeof m.tool_result === 'string') {
				toolOutput = m.tool_result
			} else if (m.tool_result !== null && m.tool_result !== undefined) {
				toolOutput = typeof m.tool_result === 'object' ? JSON.stringify(m.tool_result) : String(m.tool_result)
			}
			contents.push(
				{ role: 'model', parts: [{ functionCall: { name: m.tool_name, args: parsedArgs } }] },
				{ role: 'user', parts: [{ functionResponse: { name: m.tool_name, response: { result: toolOutput } } }] }
			)
		} else if ((m.type === 'text' || m.type === 'image') && m.content) {
			const role = m.role === 'user' ? 'user' : 'model'
			const formattedText = formatSmsMessageContent(m)
			if (role === currentRole) {
				currentTexts.push(formattedText)
			} else {
				flushText()
				currentRole = role
				currentTexts = [formattedText]
			}
		}
	}
	flushText()
	if (contents.length === 0) {
		return [{ role: 'user', parts: [{ text: 'Hello' }] }]
	}
	if (contents[0].role !== 'user') {
		contents.unshift({ role: 'user', parts: [{ text: 'Hello' }] })
	}
	if (contents[contents.length - 1].parts?.[0]?.functionResponse) {
		contents.push({ role: 'model', parts: [{ text: '[Tool execution completed]' }] })
	}
	return contents
}

async function processSmsTurn (agentId, callerPhone, interactionId, { isNudge = false } = {}) {
	const queueKey = `${agentId}:${callerPhone}`
	if (activeTurns.has(queueKey)) return { ok: false, error: 'in_progress' }
	activeTurns.add(queueKey)
	try {
		const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
		const interaction = db.prepare('SELECT * FROM interactions WHERE id = ? AND deleted_at IS NULL').get(interactionId)
		if (!agent || !interaction) return
		const systemInstruction = buildSmsSystemPrompt(agent, callerPhone, interaction.id)
		const tools = await buildTools(agent)
		const messages = getMessages(interaction.id)
		const contents = messagesToGeminiContents(messages)
		if (isNudge && contents[contents.length - 1]?.role === 'model') {
			contents.push({ role: 'user', parts: [{ text: 'Please continue processing the request.' }] })
		}
		let currentResponse
		let finalReplyText = ''
		let model = null
		if (!process.env.GEMINI_API_KEY) {
			finalReplyText = `Thanks for reaching out to ${agent.name}. How can we assist you today?`
		} else {
			try {
				model = createChatModel({ systemInstruction, tools })
				const result = await generateWithRetry(model, { contents })
				currentResponse = result.response
			} catch (err) {
				const isKeyIssue = err.message?.includes('API_KEY_INVALID') || err.message?.includes('API key not valid') || !process.env.GEMINI_API_KEY
				if (isKeyIssue) {
					if (!process.env.NODE_TEST_CONTEXT) {
						console.warn('[SMS] GEMINI_API_KEY invalid or missing. Using mock agent reply for test.')
					}
					finalReplyText = `Thanks for reaching out to ${agent.name}. How can we assist you today?`
				} else {
					throw err
				}
			}
		}
		let iterations = 0
		const maxIterations = SMS_MAX_ITERATIONS
		const loopContents = [...contents]
		while (currentResponse && iterations < maxIterations) {
			const functionCalls = currentResponse.functionCalls ? currentResponse.functionCalls() : []
			if (!functionCalls || functionCalls.length === 0) {
				try {
					finalReplyText = currentResponse.text()?.trim() || ''
				} catch (err) {
					const candidate = currentResponse.candidates?.[0]
					finalReplyText = candidate?.content?.parts?.find(p => p.text)?.text?.trim() || ''
				}
				break
			}
			iterations++
			const escalateCall = functionCalls.find(call => call.name === 'escalate_voice')
			if (escalateCall) {
				if (!process.env.NODE_TEST_CONTEXT) {
					console.log(`[SMS] Gemini requested voice escalation`, escalateCall.args)
				}
				const parsed = parseDate(interaction.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				const toolOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
				const target = getEscalationTarget(agent.id, agent.emergency_phone)
				const destPhone = target?.phone
				const senderPhone = agent.phone || (isTestPhone(callerPhone) ? generateTestPhone(agent.id) : null)
				let toolResult = null
				if (destPhone && senderPhone) {
					const staffName = target?.name || 'On-Call Staff'
					try {
						if (!process.env.NODE_TEST_CONTEXT) {
							console.log(`[SMS] Bridging voice call from ${senderPhone} connecting ${callerPhone} to ${destPhone}`)
						}
						await bridgeCall(senderPhone, callerPhone, destPhone)
						toolResult = { status: 'bridged', destination: destPhone, staff: staffName }
						finalReplyText = `I'm initiating a phone call right now to connect you directly with our on-call team. Please answer our incoming call.`
						db.prepare(`UPDATE interactions SET termination_reason = 'transfer_call tool was called.' WHERE id = ?`).run(interaction.id)
					} catch (err) {
						console.error('[SMS] Failed to bridge voice call:', err)
						toolResult = { status: 'failed', error: err.message }
						finalReplyText = `I tried to connect you via phone, but had trouble placing the call. Our on-call team has been alerted and will reach out shortly.`
					}
				} else {
					toolResult = { status: 'unavailable', error: 'No on-call staff or emergency phone configured' }
					finalReplyText = `Our staff are currently off-duty, but I have flagged your request for priority review.`
				}
				insertMessage({
					interaction_id: interaction.id,
					channel: 'tool',
					role: 'agent',
					type: 'tool_call',
					tool_name: 'escalate_voice',
					tool_args: escalateCall.args,
					tool_result: toolResult,
					time_offset_seconds: toolOffset
				})
				break
			}
			const functionResponseParts = await Promise.all(functionCalls.map(async function (call) {
				if (!process.env.NODE_TEST_CONTEXT) {
					console.log(`[SMS] Gemini requested function call: ${call.name}`, call.args)
				}
				const parsed = parseDate(interaction.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				const toolOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
				let toolOutput = ''
				try {
					const res = await executeTool(agent.id, call.name, call.args, callerPhone, { interactionId: interaction.id })
					toolOutput = typeof res === 'object' ? JSON.stringify(res) : String(res)
					insertMessage({
						interaction_id: interaction.id,
						channel: 'tool',
						role: 'agent',
						type: 'tool_call',
						tool_name: call.name,
						tool_args: call.args,
						tool_result: res,
						time_offset_seconds: toolOffset
					})
				} catch (err) {
					toolOutput = `Error executing tool: ${err.message}`
					insertMessage({
						interaction_id: interaction.id,
						channel: 'tool',
						role: 'agent',
						type: 'tool_call',
						tool_name: call.name,
						tool_args: call.args,
						tool_result: { error: err.message },
						time_offset_seconds: toolOffset
					})
				}
				return {
					functionResponse: { name: call.name, response: { result: toolOutput } }
				}
			}))
			loopContents.push(
				currentResponse.candidates[0].content,
				{ role: 'user', parts: functionResponseParts }
			)
			const nextResult = await generateWithRetry(model, { contents: loopContents })
			currentResponse = nextResult.response
		}
		if (!finalReplyText && iterations >= maxIterations) {
			console.warn(`[SMS] Reached max tool iterations (${maxIterations}) for interaction ${interactionId}`)
			try {
				finalReplyText = currentResponse.text()?.trim() || ''
			} catch (err) {}
			if (!finalReplyText) {
				finalReplyText = 'I am processing your request. Please allow us a moment to follow up.'
			}
		}
		if (!finalReplyText) return { ok: false, error: 'no_reply_generated' }
		const currentInteraction = db.prepare('SELECT id FROM interactions WHERE id = ? AND deleted_at IS NULL').get(interaction.id)
		if (!currentInteraction) return { ok: false, error: 'interaction_deleted' }
		const compliantReply = formatComplianceMessage(agent, callerPhone, finalReplyText)
		if (agent.phone && interaction.billable !== 0 && !isTestPhone(callerPhone)) {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[SMS] Sending outbound SMS to ${callerPhone}: "${compliantReply}"`)
			}
			await twilioSendSms(callerPhone, agent.phone, compliantReply)
		} else {
			if (!process.env.NODE_TEST_CONTEXT) {
				console.log(`[SMS:Test] Simulated agent reply to ${callerPhone}: "${compliantReply}"`)
			}
		}
		const parsedReply = parseDate(interaction.created_at)
		const replyStartTime = parsedReply && !isNaN(parsedReply.getTime()) ? parsedReply.getTime() : Date.now()
		const replyOffset = Math.max(0, Math.round((Date.now() - replyStartTime) / 1000))
		insertMessage({
			interaction_id: interaction.id,
			channel: 'sms',
			role: 'agent',
			type: 'text',
			content: compliantReply,
			time_offset_seconds: replyOffset
		})
		db.prepare(`
			UPDATE interactions
			SET resolved_at = NULL, updated_at = datetime('now')
			WHERE id = ?
		`).run(interaction.id)
		notifyChange({ agentId, interactionId })
		queueSummaryProcessing(agentId, interactionId)
		return { ok: true, reply: compliantReply }
	} finally {
		activeTurns.delete(queueKey)
	}
}

async function nudge (agentId, interactionId) {
	const interaction = db.prepare('SELECT * FROM interactions WHERE id = ? AND agent_id = ? AND deleted_at IS NULL').get(interactionId, agentId)
	if (!interaction) {
		const err = new Error('Interaction not found')
		err.status = 404
		throw err
	}
	if (!interaction.caller_phone) {
		const err = new Error('Interaction missing caller phone')
		err.status = 400
		throw err
	}
	if (interaction.channel !== 'sms') {
		const err = new Error('Only SMS interactions can be nudged')
		err.status = 400
		throw err
	}
	if (!isLatest(agentId, interaction.caller_phone, interaction.id)) {
		const err = new Error('Only the latest interaction for a caller can be nudged')
		err.status = 400
		throw err
	}
	let normPhone = interaction.caller_phone
	try {
		normPhone = normalizePhone(interaction.caller_phone)
	} catch (e) {}
	const queueKey = `${agentId}:${normPhone}`
	if (activeTurns.has(queueKey)) {
		const err = new Error('Turn already in progress')
		err.status = 409
		throw err
	}
	const rawKey = `${agentId}:${interaction.caller_phone}`
	if (debounceQueue.has(rawKey)) {
		clearTimeout(debounceQueue.get(rawKey))
		debounceQueue.delete(rawKey)
	}
	if (debounceQueue.has(queueKey)) {
		clearTimeout(debounceQueue.get(queueKey))
		debounceQueue.delete(queueKey)
	}
	const result = await processSmsTurn(agentId, normPhone, interaction.id, { isNudge: true })
	if (!result?.ok) {
		const err = new Error(result?.error || 'Turn failed')
		err.status = result?.error === 'in_progress' ? 409 : 500
		throw err
	}
	return { ok: true }
}
