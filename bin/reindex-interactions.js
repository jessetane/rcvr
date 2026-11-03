import db from '../db.js'
import { summarizeInteraction } from '../interactions.js'

async function reindex () {
	const force = process.argv.includes('--force')
	const query = force
		? `SELECT interactions.* FROM interactions WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM interaction_messages WHERE interaction_messages.interaction_id = interactions.id)`
		: `SELECT interactions.* FROM interactions WHERE deleted_at IS NULL AND EXISTS (SELECT 1 FROM interaction_messages WHERE interaction_messages.interaction_id = interactions.id) AND (extracted_data = '{}' OR extracted_data IS NULL)`
	const interactions = db.prepare(query).all()
	console.log(`Reindexing ${interactions.length} interactions${force ? ' (force mode)' : ''}...`)
	for (const interaction of interactions) {
		const agent = db.prepare('SELECT schema FROM agents WHERE id = ?').get(interaction.agent_id)
		if (!agent || !agent.schema || agent.schema === '{}') {
			console.log(`Skipping interaction ${interaction.id}: No extraction schema for agent ${interaction.agent_id}`)
			continue
		}
		console.log(`Summarizing interaction ${interaction.id}...`)
		try {
			await summarizeInteraction(interaction.id, agent.schema)
		} catch (err) {
			console.error(`Failed to reindex interaction ${interaction.id}:`, err.message)
		}
	}
	console.log('Done.')
}

reindex()
