import { parsePhoneNumberWithError } from 'libphonenumber-js'
import { request } from './util.js'
import db from './db.js'

const {
	TWILIO_ACCOUNT_SID,
	TWILIO_AUTH_TOKEN
} = process.env
const auth = TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
	? Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')
	: null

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
		} catch (err) {
			console.warn(`Warning: Could not assign number to messaging service: ${err.message}`)
		}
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
		console.warn(`[Phone] Exact number ${normalized} purchase failed (${err.message}). Falling back to area code ${areaCode}...`)
		const available = await searchAvailableNumbers(areaCode, { limit: 5 })
		const fallbackNumber = available.find(n => n.phone_number !== normalized)?.phone_number
		if (!fallbackNumber) {
			throw new Error(`Phone number ${normalized} was unavailable and no alternative numbers found in area code ${areaCode}`)
		}
		return await purchasePhoneNumber(fallbackNumber)
	}
}

/**
 * Provisions a phone number for an agent and configures telephony infrastructure.
 * @param {string} agentId - The agent ID.
 * @param {string} phoneOrAreaCode - An exact phone number or 3-digit area code.
 * @param {Object} options - Provisioning options.
 * @returns {Promise<Object>} Object with phone and twilio_phone_sid.
 */
export async function provisionAgentPhone (agentId, phoneOrAreaCode, options = {}) {
	const agent = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId)
	if (!agent) {
		const err = new Error('agent not found')
		err.status = 404
		throw err
	}
	const target = phoneOrAreaCode || agent.phone
	if (!target) {
		throw new Error('No phone number or area code provided')
	}
	let twilioNumber
	const isExistingNumber = (target.startsWith('+') || target.length > 3)
	if (isExistingNumber && options.existingOnly) {
		const normalized = normalizePhone(target)
		let sid = agent.twilio_phone_sid
		if (!sid && auth && !isTestPhone(normalized)) {
			sid = await getPhoneNumberSid(normalized)
		}
		twilioNumber = { phone_number: normalized, sid: sid || `PN_existing_${Date.now()}` }
	} else if (isExistingNumber) {
		const normalized = normalizePhone(target)
		if (auth && !isTestPhone(normalized)) {
			try {
				const existing = await getPhoneNumberDetails(normalized)
				twilioNumber = { phone_number: normalized, sid: existing.sid }
			} catch (e) {
				twilioNumber = await provisionPhoneNumber(normalized)
			}
		} else {
			twilioNumber = await provisionPhoneNumber(normalized)
		}
	} else {
		twilioNumber = await provisionPhoneNumber(target)
	}

	if (twilioNumber.sid && !isTestPhone(twilioNumber.phone_number)) {
		try {
			await assignEmergencyAddress(twilioNumber.sid)
		} catch (err) {
			console.warn(`[Phone] Warning: Could not assign emergency address: ${err.message}`)
		}

		const providerName = agent.voice_provider || 'retell'
		const envPrefix = providerName.toUpperCase()
		const trunkSid = options.trunkSid || process.env[`TWILIO_${envPrefix}_TRUNK_SID`]
		if (trunkSid) {
			try {
				await assignNumberToTrunk(trunkSid, twilioNumber.sid)
			} catch (err) {
				if (!err.message?.includes('already exists') && !err.message?.includes('already assigned')) {
					console.warn(`[Phone] Warning: Could not assign number to trunk: ${err.message}`)
				}
			}
		}

		const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
		const smsUrl = options.smsUrl || (appUrl ? `${appUrl}/webhook/sms` : null)
		if (smsUrl) {
			try {
				await configurePhoneNumberSms(twilioNumber.sid, smsUrl)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not configure SMS webhook: ${err.message}`)
			}
		}

		const voiceUrl = options.voiceUrl || (appUrl ? `${appUrl}/webhook/voice/incoming` : null)
		if (voiceUrl) {
			try {
				await configurePhoneNumberVoice(twilioNumber.sid, voiceUrl)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not configure Voice webhook: ${err.message}`)
			}
		}

		if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
			try {
				await assignNumberToMessagingService(twilioNumber.sid)
			} catch (err) {
				console.warn(`[Phone] Warning: Could not assign to messaging service: ${err.message}`)
			}
		}
	}

	db.prepare('UPDATE agents SET phone = NULL, twilio_phone_sid = NULL WHERE phone = ? AND id != ?').run(twilioNumber.phone_number, agent.id)
	db.prepare(`
		UPDATE agents
		SET phone = ?, twilio_phone_sid = ?, updated_at = datetime('now')
		WHERE id = ?
	`).run(twilioNumber.phone_number, twilioNumber.sid, agent.id)

	return {
		phone: twilioNumber.phone_number,
		twilio_phone_sid: twilioNumber.sid
	}
}

/**
 * Releases an agent's assigned phone number from Twilio and clears it in the database.
 * @param {string} agentId - The agent ID.
 * @returns {Promise<boolean>} True if released or already cleared.
 */
export async function releaseAgentPhone (agentId) {
	const agent = db.prepare('SELECT id, phone, twilio_phone_sid FROM agents WHERE id = ?').get(agentId)
	if (!agent) return false
	if (!agent.phone && !agent.twilio_phone_sid) return true

	const sid = agent.twilio_phone_sid || (agent.phone && auth && !isTestPhone(agent.phone) ? await getPhoneNumberSid(agent.phone).catch(() => null) : null)
	if (sid && auth && !isTestPhone(agent.phone)) {
		try {
			await releasePhoneNumber(sid)
			console.log(`[Phone] Released Twilio number ${agent.phone} (${sid}) for agent ${agentId}`)
		} catch (err) {
			console.warn(`[Phone] Warning: Failed to release Twilio number ${agent.phone} (${sid}): ${err.message}`)
		}
	}

	db.prepare(`
		UPDATE agents
		SET phone = NULL, twilio_phone_sid = NULL, updated_at = datetime('now')
		WHERE id = ?
	`).run(agentId)

	return true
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
		console.warn('Warning: TWILIO_EMERGENCY_ADDRESS_SID is not set. Skipping emergency address assignment.')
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
		console.log(`[SMS:Mock] Outbound SMS from ${normalizedFrom} to ${normalizedTo}: "${body}"`)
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
		console.log(`[Call:Mock] Skipping Twilio bridgeCall connecting ${normalizedCaller} to ${normalizedDest} (Caller ID: ${normalizedAgent})`)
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
	if (!auth || !verifySid) {
		console.warn('Twilio credentials missing, logging OTP to console instead.')
		console.log(`Verify started for ${to} via ${verifyChannel} - check Twilio Verify logs for actual code`)
		return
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
	if (!auth || !verifySid) {
		console.warn('Twilio credentials missing, mocking verify check (always true)')
		return true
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

export async function fetchTwilioMedia (mediaUrl) {
	let currentUrl = mediaUrl
	let headers = {}
	if (auth && currentUrl.includes('api.twilio.com')) {
		headers['Authorization'] = `Basic ${auth}`
	}
	let res = await fetch(currentUrl, { headers, redirect: 'manual' })
	let hops = 0
	while ([301, 302, 303, 307, 308].includes(res.status) && hops < 5) {
		const location = res.headers.get('location')
		if (!location) break
		currentUrl = new URL(location, currentUrl).toString()
		headers = {}
		if (auth && currentUrl.includes('api.twilio.com')) {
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

