#!/usr/bin/env node

import 'dotenv/config'
import db from '../db.js'
import { provisionPhoneNumber, assignNumberToTrunk, getPhoneNumberSid, normalizePhone, assignEmergencyAddress, configurePhoneNumberSms, assignNumberToMessagingService } from '../phone.js'
import { getProvider, setupOrMigrateAgent } from '../api/voice.js'
import { applyTemplate } from '../api/templates.js'

const providerName = process.argv[3] || 'retell'
const envPrefix = providerName.toUpperCase()

const trunkSid = process.env[`TWILIO_${envPrefix}_TRUNK_SID`]
const sipTerminationUri = process.env[`${envPrefix}_SIP_TERMINATION_URI`] || 'dummy.sip.twilio.com'
const sipUsername = process.env[`${envPrefix}_SIP_USERNAME`] || 'dummy'
const sipPassword = process.env[`${envPrefix}_SIP_PASSWORD`] || 'dummy'

if (!trunkSid) {
	throw new Error(`Error: TWILIO_${envPrefix}_TRUNK_SID environment variable missing`)
}

const [idOrName, , areaCodeOrPhone] = process.argv.slice(2)
if (!idOrName) {
	throw new Error('Usage: bin/configure-agent.js <agentIdOrName> [provider] [areaCode or phone number]')
}

let agent = db.prepare('SELECT * FROM agents WHERE id = ? OR name = ?').get(idOrName, idOrName)
if (!agent) {
	console.log(`Agent "${idOrName}" not found. Creating new agent with default template...`)
	const templated = applyTemplate({ name: idOrName, voice_provider: providerName })
	const res = db.prepare(`
		INSERT INTO agents (name, description, system_prompt, first_message, schema, voice_provider, voice_settings, status)
		VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')
		RETURNING *
	`).get(
		templated.name,
		templated.description || '',
		templated.system_prompt || '',
		templated.first_message || '',
		templated.schema || '{}',
		templated.voice_provider || 'retell',
		typeof templated.voice_settings === 'string' ? templated.voice_settings : JSON.stringify(templated.voice_settings || {})
	)
	agent = res
}

console.log(`Configuring agent: ${agent.name} (${agent.id})...`)

// 1. Determine Provider
const voiceProvider = providerName || agent.voice_provider || 'elevenlabs'

// 2. Handle Phone Number First
let twilioNumber
const phoneToUse = areaCodeOrPhone || agent.phone
if (!phoneToUse) {
	throw new Error('No phone number provided or existing. Please provide an area code or phone number.')
}

if (phoneToUse.startsWith('+') || phoneToUse.length > 3) {
	const normalized = normalizePhone(phoneToUse)
	console.log(`Using phone number: ${normalized}...`)
	const sid = await getPhoneNumberSid(normalized)
	twilioNumber = { phone_number: normalized, sid }
} else {
	console.log(`Provisioning new Twilio number in ${phoneToUse}...`)
	twilioNumber = await provisionPhoneNumber(phoneToUse)
	console.log(`Purchased: ${twilioNumber.phone_number} (SID: ${twilioNumber.sid})`)
}

// Ensure emergency address is assigned to the phone number
try {
	console.log('Assigning emergency address to new number...')
	await assignEmergencyAddress(twilioNumber.sid)
} catch (err) {
	console.error(`Warning: Could not assign emergency address: ${err.message}`)
}

// 3. Ensure Trunk Assignment
console.log('Ensuring number is assigned to Twilio SIP Trunk...')
try {
	await assignNumberToTrunk(trunkSid, twilioNumber.sid)
} catch (err) {
	if (err.message.includes('already exists') || err.message.includes('already assigned')) {
		console.log('Number already assigned to trunk.')
	} else {
		throw err
	}
}

// 4. Configure SMS Webhook
if (process.env.APP_URL) {
	const appUrl = process.env.APP_URL.replace(/\/+$/, '')
	const smsUrl = `${appUrl}/webhook/sms`
	console.log(`Configuring SMS webhook: ${smsUrl}...`)
	try {
		await configurePhoneNumberSms(twilioNumber.sid, smsUrl)
	} catch (err) {
		console.error(`Warning: Could not configure SMS webhook: ${err.message}`)
	}
}

// 5. Assign to Messaging Service
if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
	console.log(`Assigning number to Messaging Service: ${process.env.TWILIO_MESSAGING_SERVICE_SID}...`)
	try {
		await assignNumberToMessagingService(twilioNumber.sid)
	} catch (err) {
		console.error(`Warning: Could not assign number to messaging service: ${err.message}`)
	}
}

// 6. Update agent object for agent setup
agent.phone = twilioNumber.phone_number
const allMembers = db.prepare(`
	SELECT at.display_name as name, COALESCE(at.phone, '') as phone, at.email, at.description, at.on_call
	FROM agent_team at
	WHERE at.agent_id = ?
`).all(agent.id)
agent.all_members = allMembers
agent.on_call_members = allMembers.filter(m => m.on_call === 1)

// 6. Setup or Migrate Voice Agent
const { agentId } = await setupOrMigrateAgent(agent, voiceProvider, {
	termination_uri: sipTerminationUri,
	username: sipUsername,
	password: sipPassword,
	trunkSid
})

// 7. Final DB Update
db.prepare('UPDATE agents SET phone = NULL WHERE phone = ? AND id != ?').run(twilioNumber.phone_number, agent.id)
db.prepare(`
	UPDATE agents
	SET phone = ?, voice_agent_id = ?, voice_provider = ?, updated_at = datetime('now')
	WHERE id = ?
`).run(twilioNumber.phone_number, agentId, voiceProvider, agent.id)

console.log('\nSuccessfully configured agent.')
console.log(`Agent: ${agent.name}`)
console.log(`Phone:  ${twilioNumber.phone_number}`)
console.log(`Agent:  ${agentId} (${voiceProvider})`)
