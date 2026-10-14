#!/usr/bin/env node

import db from '../db.js'

const agents = db.prepare(`
	SELECT 
		id, 
		name, 
		phone,
		voice_provider as provider,
		voice_agent_id as agent_id,
		CASE
			WHEN schema IS NULL OR schema = '{}' THEN 'None'
			ELSE 'Defined'
		END as schema
	FROM agents 
	ORDER BY created_at DESC
`).all()

if (agents.length === 0) {
	console.log('No agents found.')
} else {
	console.table(agents)
}
