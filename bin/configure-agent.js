#!/usr/bin/env node

import 'dotenv/config'
import db from '../db.js'
import { provisionAgentPhone } from '../phone.js'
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
		VALUES (?, ?, ?, ?, ?, ?, ?, 'sandbox')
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

// 2. Provision / Configure Twilio Phone
const phoneToUse = areaCodeOrPhone || agent.phone
if (!phoneToUse) {
	throw new Error('No phone number provided or existing. Please provide an area code or phone number.')
}
console.log(`Provisioning/configuring phone for agent ${agent.id} using "${phoneToUse}"...`)
const { phone, twilio_phone_sid } = await provisionAgentPhone(agent.id, phoneToUse, { trunkSid })
console.log(`Assigned phone: ${phone} (SID: ${twilio_phone_sid})`)

// 3. Update agent object for voice setup
agent.phone = phone
const allMembers = db.prepare(`
	SELECT at.display_name as name, COALESCE(at.phone, '') as phone, at.email, at.description, at.on_call
	FROM agent_team at
	WHERE at.agent_id = ?
`).all(agent.id)
agent.all_members = allMembers
agent.on_call_members = allMembers.filter(m => m.on_call === 1)

// 4. Setup or Migrate Voice Agent
const { agentId } = await setupOrMigrateAgent(agent, voiceProvider, {
	termination_uri: sipTerminationUri,
	username: sipUsername,
	password: sipPassword,
	trunkSid
})

// 5. Final DB Update
db.prepare(`
	UPDATE agents
	SET voice_agent_id = ?, voice_provider = ?, updated_at = datetime('now')
	WHERE id = ?
`).run(agentId, voiceProvider, agent.id)

console.log('\nSuccessfully configured agent.')
console.log(`Agent: ${agent.name}`)
console.log(`Phone:  ${twilioNumber.phone_number}`)
console.log(`Agent:  ${agentId} (${voiceProvider})`)
