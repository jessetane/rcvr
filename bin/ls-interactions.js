#!/usr/bin/env node

import db from '../db.js'
import { fmtDuration, fmtTime } from '../util.js'

function pad(str, len) {
	const s = String(str || '')
	return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length)
}

const agentId = process.argv[2]
let query = `SELECT * FROM interactions WHERE deleted_at IS NULL`
const params = []
if (agentId) {
	query += ` AND agent_id = ?`
	params.push(agentId)
}
query += ` ORDER BY created_at DESC LIMIT 100`

const interactions = db.prepare(query).all(...params)

console.log('\nTIME                 DURATION   CALLER          DATA')
console.log('-----------------------------------------------------------------------------------------')

if (interactions.length === 0) {
	console.log('No interactions yet.')
} else {
	for (const i of interactions) {
		const time = pad(fmtTime(i.created_at) || '-', 20)
		const dur = pad(fmtDuration(i.duration_seconds) || '-', 10)
		const caller = pad(i.caller_phone || 'unknown', 16)
		const extracted = i.extracted_data ? JSON.parse(i.extracted_data) : {}
		const data = Object.values(extracted).join(' • ') || '-'
		const words = data.split(' ')
		const lines = []
		let line = ''
		for (const w of words) {
			if ((line + ' ' + w).trim().length > 48) {
				lines.push(line.trim())
				line = w
			} else {
				line = (line + ' ' + w).trim()
			}
		}
		if (line) lines.push(line)
		console.log(`${time} ${dur} ${caller} ${lines[0] || '-'}`)
		for (let j = 1; j < lines.length; j++) {
			console.log(`${' '.repeat(48)}${lines[j]}`)
		}
	}
}

console.log()
