#!/usr/bin/env node

import db from '../db.js'

const filterAgentId = process.argv[2]

let query = `
	SELECT 
		u.id as user_id,
		COALESCE(ui_phone.identifier, '') as phone,
		COALESCE(ui_email.identifier, '') as email,
		a.id as agent_id,
		a.name as agent_name,
		at.role,
		at.display_name,
		COALESCE(at.phone, '') as team_phone,
		COALESCE(at.email, '') as team_email
	FROM users u
	LEFT JOIN user_identities ui_phone ON ui_phone.id = (
		SELECT id FROM user_identities WHERE user_id = u.id AND provider = 'phone' ORDER BY is_contact DESC, created_at ASC LIMIT 1
	)
	LEFT JOIN user_identities ui_email ON ui_email.id = (
		SELECT id FROM user_identities WHERE user_id = u.id AND provider = 'email' ORDER BY is_contact DESC, created_at ASC LIMIT 1
	)
	LEFT JOIN agent_team at ON u.id = at.user_id
	LEFT JOIN agents a ON at.agent_id = a.id
`
const params = []

if (filterAgentId) {
	query += ` WHERE at.agent_id = ?`
	params.push(filterAgentId)
}

query += ` ORDER BY u.created_at DESC, a.name ASC`

const users = db.prepare(query).all(...params)

if (users.length === 0) {
	console.log('No users found.')
} else {
	console.table(users)
}
