#!/usr/bin/env node

import 'dotenv/config'
import readline from 'readline/promises'
import db from '../db.js'

function printHelp () {
	console.log(`
Usage:
  bin/chat.js [options] [message]

Options:
  -a, --agent <name|id>   Target specific agent (defaults to most recently updated)
  -f, --from <phone>      Caller phone number (defaults to +15555550100)
  -h, --help              Show this help message

Examples:
  node bin/chat.js                               Start interactive chat with default agent
  node bin/chat.js "Hi, I have a question"       Send single message to default agent
  node bin/chat.js -a "Front Desk"               Start interactive chat with "Front Desk"
  node bin/chat.js -a "Front Desk" "Need help"   Send message to "Front Desk"
`)
}

const args = process.argv.slice(2)
let agentSelector = null
let callerPhone = process.env.TEST_CALLER_PHONE || '+15555550100'
const messageParts = []

for (let i = 0; i < args.length; i++) {
	const arg = args[i]
	if (arg === '-h' || arg === '--help') {
		printHelp()
		process.exit(0)
	} else if (arg === '-a' || arg === '--agent') {
		i++
		if (i >= args.length) {
			console.error('Error: Missing value for --agent flag')
			process.exit(1)
		}
		agentSelector = args[i]
	} else if (arg === '-f' || arg === '--from') {
		i++
		if (i >= args.length) {
			console.error('Error: Missing value for --from flag')
			process.exit(1)
		}
		callerPhone = args[i]
	} else {
		messageParts.push(arg)
	}
}

const message = messageParts.length > 0 ? messageParts.join(' ') : null

let agent = null
if (agentSelector) {
	agent = db.prepare('SELECT * FROM agents WHERE id = ? OR name = ?').get(agentSelector, agentSelector)
	if (!agent) {
		console.error(`Error: Agent "${agentSelector}" not found in database.`)
		process.exit(1)
	}
} else {
	agent = db.prepare('SELECT * FROM agents WHERE phone IS NOT NULL ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1').get()
	if (!agent) {
		agent = db.prepare('SELECT * FROM agents ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1').get()
	}
}

if (!agent) {
	console.error('Error: No agents found in database. Create or configure an agent first.')
	process.exit(1)
}

if (!agent.phone) {
	console.error(`Error: Agent "${agent.name}" (${agent.id}) does not have a phone number configured.`)
	process.exit(1)
}

const appUrl = (process.env.APP_URL || `http://localhost:${process.env.PORT || 8080}`).replace(/\/+$/, '')
const webhookUrl = `${appUrl}/webhook/sms`

async function sendWebhook (body) {
	const payload = {
		From: callerPhone,
		To: agent.phone,
		Body: body
	}
	const res = await fetch(webhookUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload)
	})
	if (!res.ok) {
		const text = await res.text()
		throw new Error(`HTTP ${res.status}: ${text}`)
	}
}

if (message) {
	console.log(`Sending SMS to agent "${agent.name}" (${agent.phone}) from ${callerPhone}...`)
	try {
		await sendWebhook(message)
		console.log(`[Sent] "${message}"`)
	} catch (err) {
		console.error(`[Error] Failed to send message:`, err.message)
		process.exit(1)
	}
} else {
	console.log(`========================================`)
	console.log(`SMS Test Chat Session`)
	console.log(`Agent:   ${agent.name} (${agent.phone})`)
	console.log(`Caller:  ${callerPhone}`)
	console.log(`Webhook: ${webhookUrl}`)
	console.log(`========================================`)
	console.log(`Type your message and press Enter (Ctrl+C to exit):\n`)
	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout
	})
	try {
		while (true) {
			const input = await rl.question('> ')
			const trimmed = input.trim()
			if (!trimmed) continue
			try {
				await sendWebhook(trimmed)
				console.log(`[Sent] "${trimmed}"`)
			} catch (err) {
				console.error(`[Error] Failed to send message: ${err.message}`)
			}
		}
	} finally {
		rl.close()
	}
}
