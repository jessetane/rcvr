#!/usr/bin/env node

import 'dotenv/config'
import db from '../db.js'
import { getProvider } from '../api/voice.js'

async function syncAgentVoiceSettings (agent) {
	if (!agent.voice_agent_id) {
		console.log(`[Skip] Agent "${agent.name}" (${agent.id}) has no voice_agent_id.`)
		return false
	}
	const providerName = agent.voice_provider || 'elevenlabs'
	const provider = getProvider(providerName)
	console.log(`[Sync] Fetching settings for "${agent.name}" (${agent.id}) from ${providerName} (agent_id: ${agent.voice_agent_id})...`)
	try {
		const remote = await provider.pullAgentSettings(agent.voice_agent_id)
		let existingSettings = {}
		if (agent.voice_settings) {
			try {
				existingSettings = typeof agent.voice_settings === 'string' ? JSON.parse(agent.voice_settings) : agent.voice_settings
			} catch (e) {
				existingSettings = {}
			}
		}
		const mergedSettings = {
			...existingSettings,
			[providerName]: {
				...(existingSettings[providerName] || {}),
				...(remote.voice_settings || {})
			}
		}
		const voiceId = remote.voice_id || agent.voice_id
		const voiceSpeed = remote.voice_speed !== undefined ? remote.voice_speed : (agent.voice_speed ?? 0.0)
		db.prepare(`
			UPDATE agents
			SET voice_id = ?,
					voice_speed = ?,
					voice_settings = ?,
					updated_at = datetime('now')
			WHERE id = ?
		`).run(voiceId, voiceSpeed, JSON.stringify(mergedSettings), agent.id)
		console.log(`[Success] Updated "${agent.name}": voice_id=${voiceId}, speed=${voiceSpeed}, settings=${JSON.stringify(mergedSettings[providerName])}`)
		return true
	} catch (err) {
		console.warn(`[Warning] Could not pull settings for "${agent.name}" (${agent.voice_agent_id}):`, err.message)
		return false
	}
}

const target = process.argv[2]
let agents = []
if (target) {
	const match = db.prepare('SELECT * FROM agents WHERE id = ? OR name = ?').get(target, target)
	if (!match) {
		console.error(`Agent "${target}" not found in database.`)
		process.exit(1)
	}
	agents = [match]
} else {
	agents = db.prepare('SELECT * FROM agents WHERE voice_agent_id IS NOT NULL').all()
}

if (agents.length === 0) {
	console.log('No agents with voice_agent_id found in database.')
	process.exit(0)
}

console.log(`Found ${agents.length} agent(s) to inspect.\n`)
for (const agent of agents) {
	await syncAgentVoiceSettings(agent)
}
console.log('\nFinished syncing voice settings.')
