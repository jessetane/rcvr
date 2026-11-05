export {
	request,
	parseDate,
	fmtTime,
	fmtCurrentTime,
	fmtRelativeTime,
	fmtDob,
	fmtDuration,
	fmtPhone,
	fmtTermination,
	parseUA,
	escapeHtml,
	safeReturnTo,
	validateExternalUrl,
	parseCookies,
	resolveTemplate,
	resolveFieldFallback,
	maskIdentifier,
	validateAndNormalizeIdentifier,
	getAppName,
	getAppDescription,
	getCompanyName,
	getCompanyShortName,
	getCompanyUrl,
	getCompanyEmail,
	getBaseUrl
}

function getAppName () {
	const val = typeof process !== 'undefined' ? process.env?.APP_NAME : document.title
	return val || 'MyApp'
}

function getAppDescription () {
	const val = typeof process !== 'undefined' ? process.env?.APP_DESCRIPTION : document.querySelector('meta[name="description"]')?.content
	return val || 'App Description'
}

function getCompanyName () {
	const val = typeof process !== 'undefined' ? process.env?.COMPANY_NAME : document.querySelector('meta[name="company-name"]')?.content
	return val || 'Example LLC'
}

function getCompanyShortName () {
	const val = typeof process !== 'undefined' ? process.env?.COMPANY_SHORT_NAME : document.querySelector('meta[name="company-short-name"]')?.content
	return val || 'Example'
}

function getCompanyUrl () {
	const val = typeof process !== 'undefined' ? process.env?.COMPANY_URL : document.querySelector('meta[name="company-url"]')?.content
	return val || 'https://example.com'
}

function getCompanyEmail () {
	const val = typeof process !== 'undefined' ? process.env?.COMPANY_EMAIL : document.querySelector('meta[name="company-email"]')?.content
	return val || 'info@example.com'
}

function getBaseUrl (req) {
	if (typeof process !== 'undefined' && process.env?.APP_URL) return process.env.APP_URL.replace(/\/+$/, '')
	if (req && req.headers?.host) {
		const host = req.headers.host
		const proto = req.headers['x-forwarded-proto'] || (host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https')
		return `${proto}://${host}`
	}
	return 'http://localhost:8080'
}

function escapeHtml (str) {
	if (!str) return ''
	return String(str)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

function safeReturnTo (url) {
	if (!url || typeof url !== 'string') return null
	const trimmed = url.trim()
	if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
		return null
	}
	try {
		const parsed = new URL(trimmed, 'http://localhost')
		if (parsed.origin !== 'http://localhost') return null
		return parsed.pathname + parsed.search + parsed.hash
	} catch (e) {
		return null
	}
}

function isPrivateOrLoopbackHost (hostname) {
	const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
	if (!host) return true
	if (host === 'localhost' || host.endsWith('.localhost')) return true
	if (Boolean(process.env.NODE_TEST_CONTEXT) && host === '127.0.0.1') return false
	if (host === '0.0.0.0' || host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') return true
	if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:')) {
		if (host.startsWith('::ffff:')) {
			return isPrivateOrLoopbackHost(host.slice(7))
		}
		return true
	}
	const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
	if (ipv4Match) {
		const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])]
		if (a === 0 || a === 10 || a === 127) return true
		if (a === 169 && b === 254) return true
		if (a === 172 && b >= 16 && b <= 31) return true
		if (a === 192 && b === 168) return true
	}
	if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true
	return false
}

function validateExternalUrl (rawUrl) {
	if (!rawUrl || typeof rawUrl !== 'string') {
		const err = new Error('Invalid external URL')
		err.status = 400
		throw err
	}
	let parsed
	try {
		parsed = new URL(rawUrl)
	} catch (e) {
		const err = new Error(`Invalid external URL: ${rawUrl}`)
		err.status = 400
		throw err
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		const err = new Error(`Unsupported URL protocol: ${parsed.protocol}`)
		err.status = 400
		throw err
	}
	const host = parsed.hostname.toLowerCase()
	if (Boolean(process.env.NODE_TEST_CONTEXT) && (host === 'localhost' || host === '127.0.0.1')) {
		return parsed
	}
	if (isPrivateOrLoopbackHost(host)) {
		const err = new Error(`Blocked internal or loopback URL: ${parsed.hostname}`)
		err.status = 400
		throw err
	}
	return parsed
}

async function request () {
	const res = await fetch(...arguments)
	if (!res.ok) {
		const rawText = await res.text()
		let msg = rawText
		try {
			const parsed = JSON.parse(rawText)
			if (parsed.message) {
				msg = parsed.message
			} else if (parsed.error_description) {
				msg = parsed.error_description
			} else if (parsed.error) {
				if (typeof parsed.error === 'object') {
					msg = parsed.error.message || JSON.stringify(parsed.error)
				} else {
					try {
						const inner = JSON.parse(parsed.error)
						msg = inner.message || parsed.error
					} catch (e) {
						msg = parsed.error
					}
				}
			}
		} catch (e) {}
		const err = new Error(msg)
		err.code = res.status
		throw err
	}
	return res
}

function parseDate (ts) {
	if (!ts) return null
	if (ts instanceof Date) return ts
	if (typeof ts === 'number' || /^\d+$/.test(String(ts).trim())) {
		const num = Number(ts)
		return new Date(num < 1e11 ? num * 1000 : num)
	}
	const str = String(ts).trim().replace(' ', 'T')
	return new Date(/Z|[+-]\d{2}(?::?\d{2})?$/i.test(str) ? str : str + 'Z')
}

function fmtTime (ts) {
	const d = parseDate(ts)
	if (!d || isNaN(d.getTime())) return
	return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })
}

function fmtCurrentTime (timeZone = 'America/New_York', now = new Date()) {
	const d = parseDate(now) || new Date()
	const human = new Intl.DateTimeFormat('en-US', {
		timeZone,
		weekday: 'long',
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		hour12: true,
		timeZoneName: 'short'
	}).format(d).replace(/\s+/g, ' ')
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat('en-US', {
			timeZone,
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hourCycle: 'h23',
			timeZoneName: 'longOffset'
		}).formatToParts(d).map(p => [p.type, p.value])
	)
	const offset = parts.timeZoneName.replace(/^GMT/, '') || '+00:00'
	const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
	return `${human} (${timeZone}, ${iso})`
}

function fmtRelativeTime (ts) {
	const d = parseDate(ts)
	if (!d || isNaN(d.getTime())) return ''
	const diffSec = Math.round((Date.now() - d.getTime()) / 1000)
	if (diffSec < 30) return 'Just now'
	if (diffSec < 60) return `${diffSec}s ago`
	const diffMin = Math.round(diffSec / 60)
	if (diffMin < 60) return `${diffMin}m ago`
	const diffHours = Math.round(diffMin / 60)
	if (diffHours < 24) return `${diffHours}h ago`
	const diffDays = Math.round(diffHours / 24)
	if (diffDays < 30) return `${diffDays}d ago`
	return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function fmtDob (dob) {
	if (!dob) return
	const d = new Date(dob)
	if (isNaN(d.getTime())) return dob
	return d.toLocaleDateString('en-US', { timeZone: 'UTC' })
}

function fmtDuration (s) {
	if (!s) return
	return `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`
}

function fmtPhone (phone) {
	if (!phone) return
	const digits = phone.replace(/\D/g, '')
	const local = digits.length === 11 && digits[0] === '1' ? digits.slice(1) : digits
	if (local.length !== 10) return phone
	return `(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}`
}

const TERMINATION_REASONS = {
	'end_call tool was called.': 'Agent ended call',
	'agent_hangup': 'Agent ended call',
	'transfer_call tool was called.': 'Call transferred',
	'call_transfer': 'Call transferred',
	'user_hangup': 'Caller hung up',
	'timeout': 'Call timeout',
}

function fmtTermination (reason) {
	if (!reason) return
	return TERMINATION_REASONS[reason] ?? reason
}

function parseUA (ua) {
	if (!ua) return 'Unknown'
	let device = 'Unknown Device'
	if (ua.includes('iPhone')) device = 'iPhone'
	else if (ua.includes('iPad')) device = 'iPad'
	else if (ua.includes('Android')) device = 'Android'
	else if (ua.includes('Macintosh')) device = 'Mac'
	else if (ua.includes('Windows')) device = 'Windows'
	else if (ua.includes('Linux')) device = 'Linux'
	let browser = 'Unknown Browser'
	if (ua.includes('Edge')) browser = 'Edge'
	else if (ua.includes('Chrome')) browser = 'Chrome'
	else if (ua.includes('Firefox')) browser = 'Firefox'
	else if (ua.includes('Safari')) browser = 'Safari'
	return `${device} • ${browser}`
}

function resolveTemplate (template, context, { preserveUnknown = false } = {}) {
	if (!template || typeof template !== 'string') return ''
	return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (match, path) => {
		if (path === 'first_message') {
			if (context?.first_message) return context.first_message
			const found = context?.messages?.find(m => (m.type === 'text' || !m.type) && (m.content || m.text))
			if (found) return found.content || found.text || ''
			return preserveUnknown ? match : ''
		}
		if (path === 'last_message') {
			if (context?.last_message) return context.last_message
			const rev = context?.messages ? [...context.messages].reverse() : []
			const found = rev.find(m => (m.type === 'text' || !m.type) && (m.content || m.text))
			if (found) return found.content || found.text || ''
			return preserveUnknown ? match : ''
		}
		if (path.includes('.')) {
			const parts = path.split('.')
			let curr = context
			for (const part of parts) {
				if (curr == null) break
				curr = curr[part]
			}
			if (curr !== undefined && curr !== null) return String(curr)
			return preserveUnknown ? match : ''
		}
		if (context?.[path] !== undefined && context?.[path] !== null) {
			return context[path]
		}
		if (context?.extracted_data?.[path] !== undefined && context?.extracted_data?.[path] !== null) {
			return context.extracted_data[path]
		}
		return preserveUnknown ? match : ''
	}).trim()
}

function resolveFieldFallback (fieldSchema, interaction, key = '') {
	if (!fieldSchema && !key) return '—'
	const schema = fieldSchema || {}
	const channel = interaction?.channel || 'voice'
	const isLiveVoice = channel === 'voice' && interaction?.duration_seconds == null
	if (typeof schema.fallback === 'object' && schema.fallback !== null) {
		const template = schema.fallback[channel] || schema.fallback.default
		if (template) {
			const resolved = resolveTemplate(template, interaction)
			if (resolved) return resolved
		}
	}
	if (typeof schema.fallback === 'string' && schema.fallback) {
		const resolved = resolveTemplate(schema.fallback, interaction)
		if (resolved) return resolved
	}
	const isSummaryOrIndex = schema.index_position !== undefined || key === 'summary' || schema.fallback
	if (isSummaryOrIndex) {
		if (isLiveVoice) return 'Call in progress…'
		if (channel === 'sms' && interaction?.first_message) return interaction.first_message
	}
	return '—'
}

function maskIdentifier (identifier) {
	if (!identifier) return ''
	const clean = String(identifier).trim()
	if (clean.includes('@')) {
		const [local, domain] = clean.split('@')
		if (!domain) return clean
		if (local.length <= 2) {
			return `${local[0]}*@${domain}`
		}
		const masked = local[0] + '*'.repeat(Math.min(local.length - 2, 5)) + local[local.length - 1]
		return `${masked}@${domain}`
	}
	const digits = clean.replace(/\D/g, '')
	if (digits.length >= 7) {
		const last4 = digits.slice(-4)
		const prefix = clean.startsWith('+') ? '+' + digits.slice(0, digits.length - 7) + ' ' : ''
		return `${prefix}•••-•••-${last4}`
	}
	return clean
}

function validateAndNormalizeIdentifier (raw) {
	if (!raw || typeof raw !== 'string') {
		const err = new Error('identifier required')
		err.status = 400
		throw err
	}
	const clean = raw.trim()
	if (!clean) {
		const err = new Error('identifier required')
		err.status = 400
		throw err
	}
	if (clean.includes('@')) {
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
			const err = new Error('invalid email address')
			err.status = 400
			throw err
		}
		return { provider: 'email', identifier: clean.toLowerCase() }
	}
	const digits = clean.replace(/\D/g, '')
	if (digits.length < 10) {
		const err = new Error('invalid identifier: must be a valid email or phone number')
		err.status = 400
		throw err
	}
	return { provider: 'phone', identifier: clean }
}

function parseCookies (cookieHeader = '') {
	const cookies = {}
	if (!cookieHeader) return cookies
	const headerStr = typeof cookieHeader === 'object' && cookieHeader?.headers ? (cookieHeader.headers.cookie || '') : String(cookieHeader)
	headerStr.split(';').forEach(c => {
		const [k, ...v] = c.trim().split('=')
		if (k) {
			try {
				cookies[k] = decodeURIComponent(v.join('='))
			} catch (e) {
				cookies[k] = v.join('=')
			}
		}
	})
	return cookies
}
