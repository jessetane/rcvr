#!/usr/bin/env node

import { addMember } from '../api/agents.js'

const [agentId, rawIdentifier, role = 'staff'] = process.argv.slice(2)
if (!agentId || !rawIdentifier) {
	console.error('Usage: bin/invite-user.js <agent_id> <identifier> [role]')
	process.exit(1)
}

try {
	await addMember(agentId, { identifier: rawIdentifier, role })
	console.log(`User ${rawIdentifier} invited as ${role} to agent ${agentId}`)
} catch (err) {
	console.error(`Error: ${err.message}`)
	process.exit(1)
}
