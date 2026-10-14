import { parsePhoneNumberWithError } from 'libphonenumber-js'
import { request } from './util.js'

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
 * Provisions a new phone number in the given area code.
 * @param {string} areaCode - The area code to search for numbers in.
 * @returns {Promise<Object>} The purchased phone number object from Twilio.
 */
export async function provisionPhoneNumber (areaCode = '617') {
	if (!auth) throw new Error('TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required')
	// 1. Find a number
	const searchUrl = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/AvailablePhoneNumbers/US/Local.json?AreaCode=${areaCode}&Limit=1`
	const searchRes = await request(searchUrl, {
		headers: { 'Authorization': `Basic ${auth}` }
	})
	const searchData = await searchRes.json()
	const phoneNumber = searchData.available_phone_numbers?.[0]?.phone_number
	if (!phoneNumber) throw new Error(`No numbers available in area code ${areaCode}`)
	// 2. Buy the number
	const buyUrl = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/IncomingPhoneNumbers.json`
	const buyRes = await request(buyUrl, {
		method: 'POST',
		headers: {
			'Authorization': `Basic ${auth}`,
			'Content-Type': 'application/x-www-form-urlencoded'
		},
		body: new URLSearchParams({ PhoneNumber: phoneNumber })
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
 * Sends an outbound SMS message via Twilio.
 * @param {string} to - Destination phone number.
 * @param {string} from - Sender (agent) phone number.
 * @param {string} body - Text content of the SMS.
 */
export async function sendSms (to, from, body) {
	const normalizedTo = normalizePhone(to)
	const normalizedFrom = normalizePhone(from)
	if (isTestPhone(normalizedTo) || isTestPhone(normalizedFrom)) {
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

