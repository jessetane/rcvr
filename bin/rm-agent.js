#!/usr/bin/env node

import 'dotenv/config'
import db from '../db.js'
import { releaseAgentPhone, removeAllMcpServers } from '../agents.js'
import { getProvider } from '../voice.js'

const args = process.argv.slice(2)
const releasePhone = args.includes('--release-phone')
const idOrName = args.find(arg => !arg.startsWith('--'))

if (!idOrName) {
	console.error('Usage: bin/rm-agent.js <agentIdOrName> [--release-phone]')
	process.exit(1)
}

const agent = db.prepare('SELECT * FROM agents WHERE id = ? OR name = ?').get(idOrName, idOrName)
if (!agent) {
	console.error(`Agent "${idOrName}" not found.`)
	process.exit(1)
}

console.log(`Deleting agent: ${agent.name} (${agent.id})...`)

// 1. Teardown Voice Provider Resources (Always)
if (agent.voice_provider && agent.voice_agent_id) {
	try {
		const provider = getProvider(agent.voice_provider)
		console.log(`Deleting voice agent ${agent.voice_agent_id} from ${agent.voice_provider}...`)
		await provider.deleteAgent(agent.voice_agent_id, agent)
		console.log('Voice agent deleted.')
		
		if (agent.phone) {
			console.log(`Deleting phone number link ${agent.phone} from ${agent.voice_provider}...`)
			await provider.deletePhoneNumber(agent.phone)
			console.log('Voice provider phone number link deleted.')
		}
	} catch (err) {
		console.error(`Warning: Failed to delete resources from voice provider: ${err.message}`)
	}
}

// 2. Teardown Twilio Resources (Optional)
if (releasePhone) {
	if (agent.phone || agent.twilio_phone_sid) {
		console.log(`Releasing phone number ${agent.phone || agent.twilio_phone_sid} from Twilio...`)
		await releaseAgentPhone(agent.id)
		console.log('Phone number released.')
	} else {
		console.log('No phone number associated with this agent to release from Twilio.')
	}
}

// 3. Database Cleanup
await removeAllMcpServers(agent.id)
const deleteAgent = db.transaction((id) => {
	// Delete related records
	db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(id)
	db.prepare('DELETE FROM interactions WHERE agent_id = ?').run(id)
	db.prepare('DELETE FROM notes WHERE agent_id = ?').run(id)
	// Delete the agent itself
	db.prepare('DELETE FROM agents WHERE id = ?').run(id)
})

try {
	deleteAgent(agent.id)
	console.log('Agent and associated data deleted from database.')
} catch (err) {
	console.error(`Error: Failed to delete agent from database: ${err.message}`)
	process.exit(1)
}
