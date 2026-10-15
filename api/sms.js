import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import { GoogleGenerativeAI } from '@google/generative-ai'
import db from '../db.js'
import { parseDate, getAppName, resolveTemplate } from '../util.js'
import { summarizeInteraction, getFormattedRecentHistory, getActiveVoiceInteraction, insertMessage, getMessages, compileTranscript, isLatest } from './interactions.js'
import { sendSms as twilioSendSms, bridgeCall, normalizePhone, fetchTwilioMedia, generateTestPhone, isTestPhone } from '../phone.js'
import { getTools, executeTool } from '../mcp/index.js'
import { notifyChange } from '../events.js'
import { list as listNotes, formatNotesPrompt } from './notes.js'
import { getUsage, checkUsageAlerts } from './agents.js'
import { reportMeterEvent } from './stripe.js'

export {
	sendSms,
	handleInboundSms,
	describeImage,
	formatComplianceMessage,
	hasSentComplianceDisclosure,
	sendCourteousUnavailableSms,
	nudge
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, '..', 'data', 'media')

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
const SMS_SESSION_TTL_SECONDS = Number(process.env.SMS_SESSION_TTL_SECONDS) || (60 * 15) // default 15m, configurable
const SMS_DEBOUNCE_MS = Number(process.env.SMS_DEBOUNCE_MS) || 2000 // 2 seconds debounce
const SMS_SUMMARY_DEBOUNCE_MS = Number(process.env.SMS_SUMMARY_DEBOUNCE_MS) || 5000 // 5 seconds debounce
const SMS_MAX_ITERATIONS = Number(process.env.SMS_MAX_ITERATIONS) || 15

// In-memory debounce queues
const debounceQueue = new Map()
const summaryDebounceQueue = new Map()
const activeTurns = new Set()

async function generateWithRetry (model, payload, retries = 3, delays = [1000, 2000, 4000]) {
	try {
		return await model.generateContent(payload)
	} catch (err) {
		const isRateLimit = err.status === 429 || err.message?.includes('429') || err.message?.includes('Resource has been exhausted')
		if (isRateLimit && retries > 0) {
			const delay = delays[delays.length - retries] || 4000
			console.warn(`[SMS] Gemini rate limited. Retrying in ${delay}ms... (${retries} left)`)
			await new Promise(r => setTimeout(r, delay))
			return generateWithRetry(model, payload, retries - 1, delays)
		}
		throw err
	}
}

function getExtensionFromMime (mimeType = '') {
	const clean = mimeType.split(';')[0].trim().toLowerCase()
	switch (clean) {
		case 'image/jpeg':
		case 'image/jpg':
			return '.jpg'
		case 'image/png':
			return '.png'
		case 'image/gif':
			return '.gif'
		case 'image/webp':
			return '.webp'
		case 'image/heic':
			return '.heic'
		case 'image/svg+xml':
			return '.svg'
		default:
			return '.jpg'
	}
}

async function describeImage (buffer, mimeType = 'image/jpeg', retries = 2) {
	const model = genAI.getGenerativeModel({
		model: process.env.GEMINI_MODEL_SMS || 'gemini-3.8-flash'
	})
	const prompt = `Describe what is depicted in this image concisely in 1-2 factual sentences. Include any legible text, labels, numbers, error codes, damage, or key objects shown. Only describe what is visibly present; do not state what is absent.`
	const cleanMime = mimeType.split(';')[0].trim() || 'image/jpeg'
	const imagePart = {
		inlineData: {
			data: buffer.toString('base64'),
			mimeType: cleanMime
		}
	}
	try {
		const result = await model.generateContent([prompt, imagePart])
		return result.response.text().trim()
	} catch (err) {
		if (err.status === 429 && retries > 0) {
			console.warn(`[SMS:Vision] Gemini rate limited. Retrying in 2000ms... (${retries} left)`)
			await new Promise(r => setTimeout(r, 2000))
			return describeImage(buffer, mimeType, retries - 1)
		}
		console.error('[SMS:Vision] Failed to describe image with Gemini:', err.message)
		return 'Image attachment received.'
	}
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
			AND i.caller_phone = ?
			AND im.role = 'agent'
			AND im.created_at >= datetime('now', '-24 hours')
		LIMIT 1
	`).get(agent.id, callerPhone)
	if (recentReply) {
		console.log(`[SMS] Courtesy notice already sent to ${callerPhone} in last 24 hours. Suppressing repeat notice.`)
		return false
	}
	const message = 'This service is temporarily unavailable. Please try your call or message again later.'
	const compliant = formatComplianceMessage(agent, callerPhone, message)
	let interaction = db.prepare(`
		SELECT * FROM interactions
		WHERE agent_id = ? AND caller_phone = ? AND channel = 'sms'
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
	const numMedia = parseInt(data.NumMedia || data.num_media || '0', 10) || 0
	if ((!rawFrom && !rawAgentId) || (!rawTo && !rawAgentId) || (!body && numMedia === 0)) {
		return { ok: false, error: 'missing_fields' }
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
		console.warn(`[SMS] No agent found for ${rawAgentId || agentPhone}`)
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
	if (!isTestSession) {
		if (agent.status !== 'active') {
			console.log(`[SMS] Agent ${agent.id} is ${agent.status}. Pausing inbound SMS operations.`)
			await sendCourteousUnavailableSms(agent, callerPhone)
			return { ok: false, error: 'agent_inactive', status: agent.status }
		}
		const usage = await getUsage(agent)
		if (usage?.is_capped) {
			console.log(`[SMS] Agent ${agent.id} has reached interaction limit (${usage.billable_interactions}/${usage.included_interactions}). Suppressing SMS.`)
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
				AND (caller_phone = ? OR caller_phone = ?)
				AND channel = 'sms'
				AND (strftime('%s', 'now') - strftime('%s', COALESCE(updated_at, created_at))) <= ?
				AND NOT EXISTS (
					SELECT 1 FROM interactions newer
					WHERE newer.agent_id = interactions.agent_id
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
			console.log(`[SMS] Created new interaction ${interaction.id} for caller ${callerPhone}`)
			if (billable === 1) {
				checkUsageAlerts(agent.id).catch(err => console.error('[SMS] Usage alert error:', err))
				getUsage(agent).then(u => {
					if (u && u.billable_interactions > u.included_interactions && agent.allow_overages && agent.stripe_customer_id) {
						reportMeterEvent(agent.id, { interactionId: interaction.id }).catch(err => console.error('[SMS] Meter report error:', err))
					}
				}).catch(e => {})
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
		for (let i = 0; i < numMedia; i++) {
			const mediaUrl = data[`MediaUrl${i}`] || data[`media_url_${i}`] || (i === 0 ? data.MediaUrl : null)
			let mediaType = data[`MediaContentType${i}`] || data[`media_content_type_${i}`] || (i === 0 ? data.MediaContentType : null) || 'image/jpeg'
			if (mediaUrl) {
				try {
					const { buffer, contentType } = await fetchTwilioMedia(mediaUrl)
					if (contentType) mediaType = contentType
					const ext = getExtensionFromMime(mediaType)
					const filename = `mms_${crypto.randomBytes(12).toString('hex')}${ext}`
					const filePath = path.join(MEDIA_DIR, filename)
					await fs.promises.writeFile(filePath, buffer)
					const description = await describeImage(buffer, mediaType)
					insertMessage({
						interaction_id: targetInteraction.id,
						channel: 'sms',
						role: 'user',
						type: 'image',
						content: description,
						media_url: `/api/media/${filename}`,
						media_type: mediaType,
						time_offset_seconds: timeOffset
					})
				} catch (err) {
					console.error(`[SMS] Failed to process media attachment ${mediaUrl}:`, err.message)
				}
			}
		}
	}
	if (body) {
		insertMessage({
			interaction_id: targetInteraction.id,
			channel: 'sms',
			role: 'user',
			type: 'text',
			content: body,
			time_offset_seconds: timeOffset
		})
	}
	if (inCall) {
		db.prepare(`UPDATE interactions SET updated_at = datetime('now') WHERE id = ?`).run(targetInteraction.id)
		console.log(`[SMS] Inbound SMS/MMS from ${callerPhone} routed to active voice call ${targetInteraction.id}. Auto-reply suppressed.`)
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
		WHERE id = ?
	`).run(targetInteraction.id)
	console.log(`[SMS] Appended message(s) to interaction ${targetInteraction.id} for caller ${callerPhone}`)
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
	if (members.length > 0) {
		const staffList = members.map(m => {
			const name = m.display_name || m.phone || 'Unnamed Staff'
			const status = m.on_call ? '[ON-CALL]' : '[OFF-DUTY]'
			let line = `- ${name} (${m.phone}) ${status}`
			if (m.email) line += ` - Email: ${m.email}`
			if (m.description) line += ` - Specialties: ${m.description}`
			return line
		}).join('\n')
		sections.push(`## Agent Team\n${staffList}`)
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

function mapSchemaTypeToGemini (type) {
	if (!type) return 'STRING'
	const upper = String(type).toUpperCase()
	if (upper === 'STRING' || upper === 'NUMBER' || upper === 'INTEGER' || upper === 'BOOLEAN' || upper === 'ARRAY' || upper === 'OBJECT') {
		return upper
	}
	return 'STRING'
}

function mapPropToGemini (propDef = {}) {
	const mappedType = mapSchemaTypeToGemini(propDef.type)
	const prop = {
		type: mappedType,
		description: propDef.description || ''
	}
	if (Array.isArray(propDef.enum) && propDef.enum.length > 0) {
		prop.enum = propDef.enum
	}
	if (mappedType === 'OBJECT' && propDef.properties) {
		prop.properties = {}
		for (const [key, val] of Object.entries(propDef.properties)) {
			prop.properties[key] = mapPropToGemini(val)
		}
		if (Array.isArray(propDef.required) && propDef.required.length > 0) {
			prop.required = propDef.required
		}
	} else if (mappedType === 'ARRAY') {
		prop.items = propDef.items ? mapPropToGemini(propDef.items) : { type: 'STRING' }
	}
	return prop
}

async function buildTools (agent) {
	const functionDeclarations = [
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
	]
	const customTools = await getTools(agent.id)
	for (const [name, def] of Object.entries(customTools)) {
		if (name === 'send_sms' || name === 'list_sms') continue
		const props = {}
		const schema = def.parameters || def.inputSchema || {}
		for (const [propName, propDef] of Object.entries(schema.properties || {})) {
			props[propName] = mapPropToGemini(propDef)
		}
		const decl = {
			name,
			description: def.description || ''
		}
		if (Object.keys(props).length > 0) {
			decl.parameters = {
				type: 'OBJECT',
				properties: props,
				required: schema.required || []
			}
		}
		functionDeclarations.push(decl)
	}
	return [{ functionDeclarations }]
}

function messagesToGeminiContents (messages = []) {
	const validMessages = messages.filter(m => (m.type === 'text' || m.type === 'image') && m.content)
	if (validMessages.length === 0) {
		return [{ role: 'user', parts: [{ text: 'Hello' }] }]
	}
	const contents = []
	let currentRole = null
	let currentTexts = []
	for (const m of validMessages) {
		const role = m.role === 'user' ? 'user' : 'model'
		if (role === currentRole) {
			currentTexts.push(m.content)
		} else {
			if (currentRole && currentTexts.length > 0) {
				contents.push({
					role: currentRole,
					parts: [{ text: currentTexts.join('\n') }]
				})
			}
			currentRole = role
			currentTexts = [m.content]
		}
	}
	if (currentRole && currentTexts.length > 0) {
		contents.push({
			role: currentRole,
			parts: [{ text: currentTexts.join('\n') }]
		})
	}
	if (contents.length > 0 && contents[0].role !== 'user') {
		contents.unshift({ role: 'user', parts: [{ text: 'Hello' }] })
	}
	return contents
}

async function processSmsTurn (agentId, callerPhone, interactionId, { isNudge = false } = {}) {
	const queueKey = `${agentId}:${callerPhone}`
	if (activeTurns.has(queueKey)) return { ok: false, error: 'in_progress' }
	activeTurns.add(queueKey)
	try {
		const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
		const interaction = db.prepare('SELECT * FROM interactions WHERE id = ?').get(interactionId)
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
		try {
			const model = genAI.getGenerativeModel({
				model: process.env.GEMINI_MODEL_SMS || 'gemini-3.8-flash',
				systemInstruction,
				tools
			})
			const result = await generateWithRetry(model, { contents })
			currentResponse = result.response
		} catch (err) {
			const isKeyIssue = err.message?.includes('API_KEY_INVALID') || err.message?.includes('API key not valid') || !process.env.GEMINI_API_KEY
			if (isKeyIssue) {
				console.warn('[SMS] GEMINI_API_KEY invalid or missing. Using mock agent reply for test.')
				finalReplyText = `Thanks for reaching out to ${agent.name}. How can we assist you today?`
			} else {
				throw err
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
				console.log(`[SMS] Gemini requested voice escalation`, escalateCall.args)
				const parsed = parseDate(interaction.created_at)
				const startTime = parsed && !isNaN(parsed.getTime()) ? parsed.getTime() : Date.now()
				const toolOffset = Math.max(0, Math.round((Date.now() - startTime) / 1000))
				const onCallMember = db.prepare(`
					SELECT COALESCE(at.phone, '') as phone, COALESCE(NULLIF(at.display_name, ''), at.phone) as display_name
					FROM agent_team at
					WHERE at.agent_id = ? AND at.on_call = 1
					LIMIT 1
				`).get(agent.id)
				const destPhone = onCallMember?.phone || agent.emergency_phone
				const senderPhone = agent.phone || (isTestPhone(callerPhone) ? generateTestPhone(agent.id) : null)
				let toolResult = null
				if (destPhone && senderPhone) {
					const staffName = onCallMember ? onCallMember.display_name : (agent.emergency_phone ? 'Emergency Line' : 'On-Call Staff')
					try {
						console.log(`[SMS] Bridging voice call from ${senderPhone} connecting ${callerPhone} to ${destPhone}`)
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
				console.log(`[SMS] Gemini requested function call: ${call.name}`, call.args)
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
		const currentInteraction = db.prepare('SELECT id FROM interactions WHERE id = ?').get(interaction.id)
		if (!currentInteraction) return { ok: false, error: 'interaction_deleted' }
		const compliantReply = formatComplianceMessage(agent, callerPhone, finalReplyText)
		if (agent.phone && interaction.billable !== 0 && !isTestPhone(callerPhone)) {
			console.log(`[SMS] Sending outbound SMS to ${callerPhone}: "${compliantReply}"`)
			await twilioSendSms(callerPhone, agent.phone, compliantReply)
		} else {
			console.log(`[SMS:Test] Simulated agent reply to ${callerPhone}: "${compliantReply}"`)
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
	const interaction = db.prepare('SELECT * FROM interactions WHERE id = ? AND agent_id = ?').get(interactionId, agentId)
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
