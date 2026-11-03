import crypto from 'crypto'
import { parsePhoneNumberWithError } from 'libphonenumber-js'
import { request } from './util.js'

const {
	TWILIO_ACCOUNT_SID,
	TWILIO_AUTH_TOKEN
} = process.env
const auth = TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
	? Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')
	: null

export function verifyTwilioSignature (url, params = {}, signature = '', authToken = process.env.TWILIO_AUTH_TOKEN) {
	if (!authToken) {
		return Boolean(process.env.NODE_TEST_CONTEXT) && !signature
	}
	if (!signature || typeof signature !== 'string') return false
	const sortedKeys = Object.keys(params || {}).sort()
	let data = url
	for (const key of sortedKeys) {
		data += key + (params[key] ?? '')
	}
	const expected = crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64')
	try {
		const bufA = Buffer.from(signature)
		const bufB = Buffer.from(expected)
		if (bufA.length !== bufB.length) return false
		return crypto.timingSafeEqual(bufA, bufB)
	} catch {
		return false
	}
}

/**
 * Checks if a phone number matches dummy/test patterns (e.g. 555 exchange).
 * @param {string} phone - The phone number string.
 * @returns {boolean} True if the phone number is a test number.
 */
export function isTestPhone (phone) {
	if (!phone) return false
	const digits = String(phone).replace(/\D/g, '')
	return /^\+?1?\d{3}555\d{4}$/.test(phone) || /^\+?1?555/.test(phone) || digits.startsWith('555') || digits.startsWith('1555')
}

/**
 * Derives a consistent +1555XXXXXXX test phone number from a seed or client attributes.
 * @param {string} seed - Seed string (e.g. userId, agentId, or session ID).
 * @returns {string} E.164 formatted test phone number.
 */
export function generateTestPhone (seed) {
	if (!seed) {
		const randomDigits = Math.floor(1000000 + Math.random() * 9000000)
		return `+1555${randomDigits}`
	}
	let hash = 0
	const str = String(seed)
	for (let i = 0; i < str.length; i++) {
		hash = ((hash << 5) - hash) + str.charCodeAt(i)
		hash |= 0
	}
	const positive = Math.abs(hash)
	const suffix = 1000000 + (positive % 9000000)
	return `+1555${suffix}`
}

/**
 * Normalizes a given phone number string to E.164 format.
 * Assumes US ('US') as the default country if no country code is provided.
 * @param {string} phone - The phone number string to normalize.
 * @returns {string} The normalized E.164 phone number.
 * @throws {Error} If the phone number is invalid.
 */
export function normalizePhone (phone) {
	if (!phone) throw new Error('Phone number is required')
	if (isTestPhone(phone)) {
		const digits = String(phone).replace(/\D/g, '')
		if (digits.length === 10) return `+1${digits}`
		if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`
		if (digits.length > 0) return `+${digits}`
	}
	const phoneNumber = parsePhoneNumberWithError(phone, 'US')
	if (!phoneNumber.isValid()) {
		throw new Error('Invalid phone number')
	}
	return phoneNumber.format('E.164')
}

/**
 * Searches for available local US phone numbers by area code.
 * @param {string} areaCode - 3-digit US area code.
 * @param {Object} options - Search options.
 * @param {number} options.limit - Max numbers to return (default 10).
 * @returns {Promise<Array<Object>>} List of available phone numbers.
 */
export async function searchAvailableNumbers (areaCode = '617', { limit = 10 } = {}) {
	const cleanAreaCode = String(areaCode).replace(/\D/g, '')
	if (!/^\d{3}$/.test(cleanAreaCode)) {
		const err = new Error('Valid 3-digit US area code is required')
		err.status = 400
		throw err
	}
	const safeLimit = Math.max(1, Math.min(30, Number(limit) || 10))
	if (!auth || cleanAreaCode === '555') {
		const mockList = []
		for (let i = 1; i <= safeLimit; i++) {
			const suffix = String(i).padStart(4, '0')
			mockList.push({
				phone_number: `+1${cleanAreaCode}555${suffix}`,
				friendly_name: `(${cleanAreaCode}) 555-${suffix}`,
				locality: 'Testville',
				region: 'MA',
				postal_code: '02138',
				capabilities: { voice: true, SMS: true, MMS: true }
			})
		}
		return mockList
	}
	const searchUrl = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/AvailablePhoneNumbers/US/Local.json?AreaCode=${cleanAreaCode}&VoiceEnabled=true&SmsEnabled=true&MmsEnabled=true&PageSize=${safeLimit}`
	const res = await request(searchUrl, {
		headers: { 'Authorization': `Basic ${auth}` }
	})
	const data = await res.json()
	return (data.available_phone_numbers || []).map(p => ({
		phone_number: p.phone_number,
		friendly_name: p.friendly_name || p.phone_number,
		locality: p.locality || '',
		region: p.region || '',
		postal_code: p.postal_code || '',
		capabilities: p.capabilities || { voice: true, SMS: true, MMS: true }
	}))
}

/**
 * Purchases a specific phone number via Twilio.
 * @param {string} phoneNumber - E.164 phone number.
 * @returns {Promise<Object>} The purchased phone number object from Twilio.
 */
export async function purchasePhoneNumber (phoneNumber) {
	const normalized = normalizePhone(phoneNumber)
	if (isTestPhone(normalized) || !auth) {
		const mockSid = `PN_mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
		return {
			sid: mockSid,
			phone_number: normalized,
			status: 'in-use'
		}
	}
	const buyUrl = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json`
	const buyRes = await request(buyUrl, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({ PhoneNumber: normalized })
	})
	const buyData = await buyRes.json()
	if (process.env.TWILIO_MESSAGING_SERVICE_SID && buyData.sid) {
		try {
			await assignNumberToMessagingService(buyData.sid)
		} catch (err) {}
	}
	return buyData
}

/**
 * Provisions a phone number given an exact phone number or an area code.
 * @param {string} phoneOrAreaCode - Exact phone number or 3-digit area code.
 * @returns {Promise<Object>} The purchased phone number object from Twilio.
 */
export async function provisionPhoneNumber (phoneOrAreaCode = '617') {
	const val = String(phoneOrAreaCode).trim()
	const isAreaCode = /^\d{3}$/.test(val)
	if (isAreaCode) {
		const available = await searchAvailableNumbers(val, { limit: 1 })
		const candidate = available[0]?.phone_number
		if (!candidate) throw new Error(`No numbers available in area code ${val}`)
		return await purchasePhoneNumber(candidate)
	}
	const normalized = normalizePhone(val)
	try {
		return await purchasePhoneNumber(normalized)
	} catch (err) {
		const areaCode = normalized.replace(/^\+1/, '').slice(0, 3)
		const available = await searchAvailableNumbers(areaCode, { limit: 5 })
		const fallbackNumber = available.find(n => n.phone_number !== normalized)?.phone_number
		if (!fallbackNumber) {
			throw new Error(`Phone number ${normalized} was unavailable and no alternative numbers found in area code ${areaCode}`)
		}
		return await purchasePhoneNumber(fallbackNumber)
	}
}

/**
 * Assigns a phone number to an Elastic SIP Trunk.
 * @param {string} trunkSid - The Twilio Trunk SID (starts with TK).
 * @param {string} phoneNumberSid - The Twilio Phone Number SID (starts with PN).
 */
export async function assignNumberToTrunk (trunkSid, phoneNumberSid) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const url = `https://trunking.twilio.com/v1/Trunks/${trunkSid}/PhoneNumbers`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({ PhoneNumberSid: phoneNumberSid })
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to assign number to trunk: ${err.message || res.statusText}`)
	}
}

/**
 * Assigns a phone number to a Twilio Messaging Service pool.
 * @param {string} phoneNumberSid - The Twilio Phone Number SID (starts with PN).
 * @param {string} messagingServiceSid - The Messaging Service SID (starts with MG). Defaults to TWILIO_MESSAGING_SERVICE_SID.
 */
export async function assignNumberToMessagingService (phoneNumberSid, messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	if (!messagingServiceSid) return
	const url = `https://messaging.twilio.com/v1/Services/${messagingServiceSid}/PhoneNumbers`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({ PhoneNumberSid: phoneNumberSid })
	})
	if (!res.ok) {
		const err = await res.json()
		if (err.code === 21618 || (err.message && err.message.includes('already exists'))) {
			return
		}
		throw new Error(`Failed to assign number to messaging service: ${err.message || res.statusText}`)
	}
}

/**
 * Lists phone number SIDs currently in a Twilio Messaging Service pool.
 * @param {string} messagingServiceSid - The Messaging Service SID.
 * @returns {Promise<string[]>} Array of Phone Number SIDs.
 */
export async function listMessagingServicePhoneNumbers (messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID) {
	if (!auth || !messagingServiceSid) return []
	const url = `https://messaging.twilio.com/v1/Services/${messagingServiceSid}/PhoneNumbers?PageSize=100`
	const res = await request(url, {
		headers: { 'Authorization': `Basic ${auth}` }
	})
	if (!res.ok) return []
	const data = await res.json()
	return (data.phone_numbers || []).map(p => p.sid)
}

/**
 * Gets Twilio incoming phone number record for an existing number.
 * @param {string} phoneNumber - The E.164 phone number.
 * @returns {Promise<Object>} The incoming phone number record.
 */
export async function getPhoneNumberDetails (phoneNumber) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const normalized = normalizePhone(phoneNumber)
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(normalized)}`
	const res = await request(url, {
		headers: { 'Authorization': `Basic ${auth}` }
	})
	const data = await res.json()
	const record = data.incoming_phone_numbers?.[0]
	if (!record) throw new Error(`Phone number ${normalized} not found in Twilio account`)
	return record
}

/**
 * Gets the SID for an existing phone number in the account.
 * @param {string} phoneNumber - The E.164 phone number.
 * @returns {Promise<string>} The Phone Number SID (starts with PN).
 */
export async function getPhoneNumberSid (phoneNumber) {
	const details = await getPhoneNumberDetails(phoneNumber)
	return details.sid
}

/**
 * Assigns an existing Emergency Address to a Phone Number
 * @param {string} phoneNumberSid - The Twilio Phone Number SID
 * @param {string} addressSid - Optional override for the Address SID. Defaults to TWILIO_EMERGENCY_ADDRESS_SID env var.
 */
export async function assignEmergencyAddress (phoneNumberSid, addressSid = process.env.TWILIO_EMERGENCY_ADDRESS_SID) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	if (!addressSid) {
		return
	}
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers/${phoneNumberSid}.json`
	let res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			EmergencyAddressSid: addressSid,
		})
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to assign emergency address: ${err.message || res.statusText}`)
	}
	res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			EmergencyStatus: 'Active'
		})
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed activate emergency status: ${err.message || res.statusText}`)
	}
}

/**
 * Releases (deletes) a phone number from the Twilio account.
 * @param {string} phoneNumberSid - The Twilio Phone Number SID (starts with PN).
 */
export async function releasePhoneNumber (phoneNumberSid) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers/${phoneNumberSid}.json`
	const res = await request(url, {
		method: 'DELETE',
		headers: { 'Authorization': `Basic ${auth}` }
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to release phone number: ${err.message || res.statusText}`)
	}
}

/**
 * Configures the SMS webhook URL for an incoming phone number.
 * @param {string} phoneNumberSid - The Twilio Phone Number SID.
 * @param {string} smsUrl - The webhook URL for incoming SMS.
 */
export async function configurePhoneNumberSms (phoneNumberSid, smsUrl) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers/${phoneNumberSid}.json`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			SmsUrl: smsUrl,
			SmsMethod: 'POST'
		})
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to configure SMS URL: ${err.message || res.statusText}`)
	}
	return await res.json()
}

/**
 * Configures the Voice webhook URL for an incoming phone number.
 * @param {string} phoneNumberSid - The Twilio Phone Number SID.
 * @param {string} voiceUrl - The webhook URL for incoming voice calls.
 */
export async function configurePhoneNumberVoice (phoneNumberSid, voiceUrl) {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers/${phoneNumberSid}.json`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			VoiceUrl: voiceUrl,
			VoiceMethod: 'POST'
		})
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to configure Voice URL: ${err.message || res.statusText}`)
	}
	return await res.json()
}

/**
 * Sends an outbound SMS message via Twilio.
 * @param {string} to - Destination phone number.
 * @param {string} from - Sender (agent) phone number.
 * @param {string} body - Text content of the SMS.
 */
export async function sendSms (to, from, body) {
	const normalizedTo = normalizePhone(to)
	const normalizedFrom = normalizePhone(from)
	if (isTestPhone(normalizedTo) || isTestPhone(normalizedFrom) || !auth) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[SMS:Mock] Outbound SMS from ${normalizedFrom} to ${normalizedTo}: "${body}"`)
		}
		return { sid: `mock_sms_${Date.now()}`, status: 'delivered' }
	}
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`
	const params = {
		To: normalizedTo,
		From: normalizedFrom,
		Body: body
	}
	if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
		params.MessagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID
	}
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams(params)
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to send SMS: ${err.message || res.statusText}`)
	}
	return await res.json()
}

/**
 * Bridges an outbound phone call connecting the caller to an on-call team member without exposing personal numbers.
 * @param {string} agentPhone - The agent's Twilio number (used as caller ID for both legs).
 * @param {string} callerPhone - The caller's phone number.
 * @param {string} destinationPhone - The on-call staff member or emergency phone number.
 */
export async function bridgeCall (agentPhone, callerPhone, destinationPhone) {
	const normalizedAgent = normalizePhone(agentPhone)
	const normalizedCaller = normalizePhone(callerPhone)
	const normalizedDest = normalizePhone(destinationPhone)
	if (isTestPhone(normalizedCaller) || isTestPhone(normalizedDest) || isTestPhone(normalizedAgent)) {
		if (!process.env.NODE_TEST_CONTEXT) {
			console.log(`[Call:Mock] Skipping Twilio bridgeCall connecting ${normalizedCaller} to ${normalizedDest} (Caller ID: ${normalizedAgent})`)
		}
		return { sid: `mock_call_${Date.now()}`, status: 'in-progress' }
	}
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	const twiml = `<Response><Dial callerId="${normalizedAgent}">${normalizedDest}</Dial></Response>`
	const url = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls.json`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({
			To: normalizedCaller,
			From: normalizedAgent,
			Twiml: twiml
		})
	})
	if (!res.ok) {
		const err = await res.json()
		throw new Error(`Failed to initiate bridge call: ${err.message || res.statusText}`)
	}
	return await res.json()
}

export async function startVerify (to, channel = 'sms') {
	const verifyChannel = channel === 'call' ? 'call' : 'sms'
	const verifySid = process.env.TWILIO_VERIFY_SERVICE_SID
	if (Boolean(process.env.NODE_TEST_CONTEXT) || isTestPhone(to)) {
		return
	}
	if (!auth || !verifySid) {
		throw new Error('Twilio Verify is not configured')
	}
	const url = `https://verify.twilio.com/v2/Services/${verifySid}/Verifications`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			'Authorization': `Basic ${auth}`
		},
		body: new URLSearchParams({ To: to, Channel: verifyChannel })
	})
	if (!res.ok) {
		const errText = await res.text()
		console.error('Twilio Verify Start Error:', errText)
		let errorMsg = errText
		try {
			const parsed = JSON.parse(errText)
			if (parsed.message) errorMsg = parsed.message
		} catch (e) {}
		throw new Error(errorMsg)
	}
}

export async function checkVerify (to, code) {
	const verifySid = process.env.TWILIO_VERIFY_SERVICE_SID
	if (Boolean(process.env.NODE_TEST_CONTEXT) || isTestPhone(to)) {
		return true
	}
	if (!auth || !verifySid) {
		throw new Error('Twilio Verify is not configured')
	}
	const url = `https://verify.twilio.com/v2/Services/${verifySid}/VerificationCheck`
	const res = await request(url, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			'Authorization': `Basic ${auth}`
		},
		body: new URLSearchParams({ To: to, Code: code })
	})
	if (!res.ok) {
		const errText = await res.text()
		console.error('Twilio Verify Check Error:', errText)
		let errorMsg = errText
		try {
			const parsed = JSON.parse(errText)
			if (parsed.message) errorMsg = parsed.message
		} catch (e) {}
		throw new Error(errorMsg)
	}
	const data = JSON.parse(await res.text())
	return data.status === 'approved'
}

function validateTwilioMediaUrl (rawUrl) {
	let parsed
	try {
		parsed = new URL(rawUrl)
	} catch {
		throw new Error(`Invalid media URL: ${rawUrl}`)
	}
	const host = parsed.hostname.toLowerCase()
	const isLocalTest = Boolean(process.env.NODE_TEST_CONTEXT) && (host === 'localhost' || host === '127.0.0.1') && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
	if (isLocalTest) return parsed
	if (parsed.protocol !== 'https:') {
		throw new Error(`Disallowed media URL protocol: ${parsed.protocol}`)
	}
	const isTwilioHost = host === 'api.twilio.com' || host.endsWith('.twilio.com') || host.endsWith('.twiliocdn.com')
	if (!isTwilioHost) {
		throw new Error(`Disallowed media URL host: ${parsed.hostname}`)
	}
	return parsed
}

export async function fetchTwilioMedia (mediaUrl) {
	let parsed = validateTwilioMediaUrl(mediaUrl)
	let currentUrl = parsed.toString()
	let headers = {}
	if (auth && parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.twilio.com') {
		headers['Authorization'] = `Basic ${auth}`
	}
	let res = await fetch(currentUrl, { headers, redirect: 'manual' })
	let hops = 0
	while ([301, 302, 303, 307, 308].includes(res.status) && hops < 5) {
		const location = res.headers.get('location')
		if (!location) break
		parsed = validateTwilioMediaUrl(new URL(location, currentUrl).toString())
		currentUrl = parsed.toString()
		headers = {}
		if (auth && parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'api.twilio.com') {
			headers['Authorization'] = `Basic ${auth}`
		}
		res = await fetch(currentUrl, { headers, redirect: 'manual' })
		hops++
	}
	if (!res.ok) {
		throw new Error(`Failed to fetch media from ${mediaUrl}: ${res.status} ${res.statusText}`)
	}
	const arrayBuffer = await res.arrayBuffer()
	const buffer = Buffer.from(arrayBuffer)
	const contentType = res.headers.get('content-type') || 'image/jpeg'
	return { buffer, contentType }
}
