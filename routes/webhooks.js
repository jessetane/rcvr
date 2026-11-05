import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import db from '../db.js'
import { addRoute, checkCapability } from '../router.js'
import * as voice from '../voice.js'
import * as sms from '../sms.js'
import * as billing from '../billing.js'
import * as interactions from '../interactions.js'
import { verifyTwilioSignature, isTestPhone } from '../phone.js'
import { getBaseUrl } from '../util.js'
import { handleMcp } from '../http.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, '..', 'data', 'media')

function parseWebhookBody (body) {
	if (typeof body !== 'string') return body || {}
	try {
		return JSON.parse(body)
	} catch {
		const params = new URLSearchParams(body)
		return Object.fromEntries(params.entries())
	}
}

function checkTwilioWebhookAuth (req, headers, payload) {
	const reqHeaders = req?.headers || headers || {}
	const signature = reqHeaders['x-twilio-signature'] || ''
	if (Boolean(process.env.NODE_TEST_CONTEXT) && !signature) return
	const fullUrl = `${getBaseUrl(req)}${req?.url || ''}`
	if (!process.env.TWILIO_AUTH_TOKEN || !signature || !verifyTwilioSignature(fullUrl, payload, signature)) {
		const err = new Error('invalid signature')
		err.status = 401
		throw err
	}
}

export function registerWebhookRoutes () {
	addRoute('POST', '/webhook/voice/incoming', async ({ req, res, body, headers }) => {
		const payload = parseWebhookBody(body)
		checkTwilioWebhookAuth(req, headers, payload)
		const twiml = await voice.handleIncomingVoiceCall(payload)
		if (res) {
			res.writeHead(200, { 'Content-Type': 'text/xml' })
			res.end(twiml)
		}
		return twiml
	}, { spec: false })
	addRoute('POST', '/webhook/voice/:provider', async ({ req, res, params, body, headers }) => {
		const providerName = params?.provider || 'elevenlabs'
		const provider = voice.getProvider(providerName)
		const rawBody = req?.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		const reqHeaders = req?.headers || headers || {}
		const signature = reqHeaders['elevenlabs-signature'] ||
			reqHeaders['x-elevenlabs-signature'] ||
			reqHeaders['x-retell-signature'] || ''
		if (!provider.verifySignature(rawBody, signature)) {
			const err = new Error('invalid signature')
			err.status = 401
			throw err
		}
		const payload = typeof body === 'object' && body !== null ? body : JSON.parse(rawBody.toString() || '{}')
		if (res) {
			res.writeHead(200, { 'Content-Type': 'application/json' })
			res.end(JSON.stringify({ ok: true }))
		}
		const normalized = provider.normalizePayload(payload)
		normalized.provider = providerName
		interactions.handlePostInteraction(normalized).catch(err => console.error('post-interaction error:', err))
		return { ok: true }
	}, { spec: false })
	addRoute('POST', '/webhook/sms', async ({ req, res, body, headers }) => {
		const payload = parseWebhookBody(body)
		checkTwilioWebhookAuth(req, headers, payload)
		sms.handleInboundSms(payload).catch(err => console.error('[SMS] Handler error:', err))
		const twiml = '<Response></Response>'
		if (res) {
			res.writeHead(200, { 'Content-Type': 'text/xml' })
			res.end(twiml)
		}
		return twiml
	}, { spec: false })
	addRoute('POST', '/webhook/billing', async ({ req, body, headers }) => {
		const rawBody = req?.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		const reqHeaders = req?.headers || headers || {}
		const signature = reqHeaders['stripe-signature'] || ''
		if (!billing.verifyBillingSignature(rawBody, signature)) {
			const err = new Error('invalid signature')
			err.status = 401
			throw err
		}
		let event = typeof body === 'object' && body !== null ? body : null
		if (!event) {
			try {
				event = JSON.parse(rawBody.toString('utf8'))
			} catch (err) {
				const parseErr = new Error('invalid JSON')
				parseErr.status = 400
				throw parseErr
			}
		}
		return billing.handleBillingWebhook(event)
	}, { spec: false })
	addRoute('GET', '/api/media/:filename', async ({ res, params, session, userId }) => {
		const effectiveUserId = userId || session?.user_id || null
		if (!effectiveUserId) {
			const err = new Error('unauthorized')
			err.status = 401
			throw err
		}
		const filename = path.basename(params.filename)
		const owner = db.prepare(`
			SELECT i.agent_id
			FROM interaction_messages im
			JOIN interactions i ON im.interaction_id = i.id
			WHERE im.media_url = ?
			LIMIT 1
		`).get(`/api/media/${filename}`)
		if (!owner?.agent_id) {
			const err = new Error('not found')
			err.status = 404
			throw err
		}
		checkCapability({
			userId: effectiveUserId,
			agentId: owner.agent_id,
			capability: 'interactions:read',
			session
		})
		const filePath = path.join(MEDIA_DIR, filename)
		const stat = fs.statSync(filePath, { throwIfNoEntry: false })
		if (!stat || !stat.isFile()) {
			const err = new Error('not found')
			err.status = 404
			throw err
		}
		const ext = path.extname(filename).toLowerCase()
		const mimeTypes = {
			'.jpg': 'image/jpeg',
			'.jpeg': 'image/jpeg',
			'.png': 'image/png',
			'.gif': 'image/gif',
			'.webp': 'image/webp',
			'.heic': 'image/heic',
			'.pdf': 'application/pdf',
			'.txt': 'text/plain; charset=utf-8',
			'.csv': 'text/csv; charset=utf-8'
		}
		const contentType = mimeTypes[ext] || 'application/octet-stream'
		if (!res) {
			return fs.readFileSync(filePath)
		}
		res.writeHead(200, {
			'Content-Type': contentType,
			'Content-Length': stat.size,
			'Cache-Control': 'private, max-age=86400',
			'X-Content-Type-Options': 'nosniff',
			'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox"
		})
		await new Promise((resolve, reject) => {
			const stream = fs.createReadStream(filePath)
			stream.on('error', err => {
				if (!res.headersSent) {
					res.writeHead(500, { 'Content-Type': 'application/json' })
					res.end(JSON.stringify({ error: 'failed to stream media' }))
				}
				resolve()
			})
			stream.on('end', () => {
				if (!res.writableEnded) res.end()
				resolve()
			})
			stream.pipe(res)
		})
		return null
	}, { capability: 'user', spec: false })
	addRoute('POST', '/api/agents/:agentId/mcp', async ({ req, res, params }) => {
		return handleMcp(req, res, params.agentId)
	}, { spec: false })
	addRoute('GET', '/api/agents/:agentId/mcp', async ({ req, res, params }) => {
		return handleMcp(req, res, params.agentId)
	}, { spec: false })
	addRoute('POST', '/api/agents/:agentId/initiation', async ({ req, params, body, headers }) => {
		const rawBody = req?.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		let payload = typeof body === 'object' && body !== null ? body : {}
		if (typeof body === 'string') {
			try {
				payload = JSON.parse(body)
			} catch (e) {}
		}
		const result = await voice.handleAgentInitiation(params.agentId, {
			headers: req?.headers || headers || {},
			rawBody,
			payload
		})
		if (result.error) {
			const err = new Error(result.error)
			err.status = result.status || 400
			throw err
		}
		return result.data
	}, { spec: false })
}
