import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'
import { addRoute } from '../router.js'
import * as voice from '../voice.js'
import * as sms from '../sms.js'
import * as billing from '../billing.js'
import * as interactions from '../interactions.js'
import { handleMcp } from '../http.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, '..', 'data', 'media')

export function registerWebhookRoutes () {
	// POST /webhook/voice/incoming — Twilio inbound voice call gate & router
	addRoute('POST', '/webhook/voice/incoming', async ({ req, res, body }) => {
		let payload = body
		if (typeof body === 'string') {
			try {
				payload = JSON.parse(body)
			} catch {
				const params = new URLSearchParams(body)
				payload = Object.fromEntries(params.entries())
			}
		}
		const twiml = await voice.handleIncomingVoiceCall(payload)
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		res.end(twiml)
	}, { spec: false })

	// POST /webhook/voice/:provider — generic voice webhook
	addRoute('POST', '/webhook/voice/:provider', async ({ req, res, params, body }) => {
		const providerName = params?.provider || 'elevenlabs'
		const provider = voice.getProvider(providerName)
		const rawBody = req.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		const signature = req.headers['elevenlabs-signature'] ||
			req.headers['x-elevenlabs-signature'] ||
			req.headers['x-retell-signature'] || ''
		if (!provider.verifySignature(rawBody, signature)) {
			const err = new Error('invalid signature')
			err.status = 401
			throw err
		}
		const payload = typeof body === 'object' && body !== null ? body : JSON.parse(rawBody.toString() || '{}')
		res.writeHead(200, { 'Content-Type': 'application/json' })
		res.end(JSON.stringify({ ok: true }))
		const normalized = provider.normalizePayload(payload)
		interactions.handlePostInteraction(normalized).catch(err => console.error('post-interaction error:', err))
	}, { spec: false })

	// POST /webhook/sms — inbound Twilio SMS webhook
	addRoute('POST', '/webhook/sms', async ({ req, res, body }) => {
		let payload = body
		if (typeof body === 'string') {
			try {
				payload = JSON.parse(body)
			} catch {
				const params = new URLSearchParams(body)
				payload = Object.fromEntries(params.entries())
			}
		}
		sms.handleInboundSms(payload).catch(err => console.error('[SMS] Handler error:', err))
		res.writeHead(200, { 'Content-Type': 'text/xml' })
		res.end('<Response></Response>')
	}, { spec: false })

	// POST /webhook/billing — Billing & subscription lifecycle webhook
	addRoute('POST', '/webhook/billing', async ({ req, body }) => {
		const rawBody = req.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		const signature = req.headers['stripe-signature'] || ''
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

	// GET /api/media/:filename — authenticated media endpoint
	addRoute('GET', '/api/media/:filename', async ({ req, res, params, session, userId }) => {
		if (!userId && !session?.user_id) {
			const err = new Error('unauthorized')
			err.status = 401
			throw err
		}
		const filename = path.basename(params.filename)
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
			'.svg': 'image/svg+xml',
			'.heic': 'image/heic'
		}
		const contentType = mimeTypes[ext] || 'application/octet-stream'
		res.writeHead(200, {
			'Content-Type': contentType,
			'Content-Length': stat.size,
			'Cache-Control': 'private, max-age=86400'
		})
		const stream = fs.createReadStream(filePath)
		stream.on('error', err => {
			if (!res.headersSent) {
				res.writeHead(500, { 'Content-Type': 'application/json' })
				res.end(JSON.stringify({ error: 'failed to stream media' }))
			}
		})
		stream.pipe(res)
	}, { capability: 'user', spec: false })

	// POST /api/agents/:id/mcp — Built-in JSON-RPC MCP server endpoint
	addRoute('POST', '/api/agents/:id/mcp', async ({ req, res, params }) => {
		return handleMcp(req, res, params.id)
	}, { spec: false })

	// POST /api/agents/:id/initiation — Pre-call / conversation initiation webhook
	addRoute('POST', '/api/agents/:id/initiation', async ({ req, res, params, body }) => {
		const rawBody = req.rawBody || Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
		let payload = typeof body === 'object' && body !== null ? body : {}
		if (typeof body === 'string') {
			try {
				payload = JSON.parse(body)
			} catch (e) {}
		}
		const result = await voice.handleAgentInitiation(params.id, {
			headers: req.headers,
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
