import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as templates from '../api/templates.js'
import * as agents from '../api/agents.js'
import * as voice from '../api/voice.js'
import { dispatchApiRequest } from '../api/router.js'

test('Starter Templates & Self-Serve Defaults Test Suite', async (t) => {
	await t.test('listTemplates returns the 4 core starter templates', () => {
		const list = templates.listTemplates()
		assert.equal(list.length, 4)
		const ids = list.map(item => item.id).sort()
		assert.deepEqual(ids, ['clinical', 'dispatch', 'front-desk', 'receiver'])
		const defaultTemplate = list.find(item => item.is_default)
		assert.ok(defaultTemplate)
		assert.equal(defaultTemplate.id, 'receiver')
	})

	await t.test('getTemplate returns full metadata, parsed schema, and prompt', () => {
		for (const id of ['receiver', 'front-desk', 'dispatch', 'clinical']) {
			const tpl = templates.getTemplate(id)
			assert.ok(tpl, `Template ${id} should exist`)
			assert.equal(tpl.id, id)
			assert.ok(tpl.name)
			assert.ok(tpl.description)
			assert.ok(tpl.first_message)
			assert.ok(tpl.system_prompt)
			assert.equal(typeof tpl.schema, 'object')
			assert.equal(tpl.voice_provider, 'retell')
			assert.equal(typeof tpl.voice_settings, 'object')
			const hasCategory = Object.values(tpl.schema).some(field => field.role === 'category')
			const hasSummary = Object.keys(tpl.schema).includes('summary')
			assert.ok(hasCategory, `${id} schema must have category role field`)
			assert.ok(hasSummary, `${id} schema must have summary field`)
		}
		assert.equal(templates.getTemplate('nonexistent'), null)
	})

	await t.test('applyTemplate preserves {{agent.name}} and voice provider resolves it dynamically without stripping runtime variables', () => {
		const applied = templates.applyTemplate({
			name: 'Apex Plumbing & Heating',
			description: '24/7 commercial and residential emergency plumbing dispatch'
		}, 'dispatch')
		assert.ok(applied.first_message.includes('{{agent.name}}'))
		assert.ok(applied.system_prompt.includes('{{agent.name}}'))
		assert.equal(applied.voice_provider, 'retell')
		const provider = voice.getProvider('retell')
		const builtGreeting = provider.buildFirstMessage(applied)
		const builtPrompt = provider.buildSystemPrompt({
			...applied,
			system_prompt: `${applied.system_prompt}\n\nCaller: {{caller_phone}}\nNotes: {{team_notes}}`
		})
		assert.ok(builtGreeting.includes('Apex Plumbing & Heating'))
		assert.ok(!builtGreeting.includes('{{agent.name}}'))
		assert.ok(builtPrompt.includes('Apex Plumbing & Heating'))
		assert.ok(!builtPrompt.includes('{{agent.name}}'))
		assert.ok(builtPrompt.includes('{{caller_phone}}'))
		assert.ok(builtPrompt.includes('{{team_notes}}'))
		assert.ok(builtPrompt.includes('{{interaction_history}}'))
	})

	await t.test('agents.create populates default template and creates admin team member', async () => {
		const dummyUserId = 'test_user_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Template Tester')`).run(dummyUserId)
		const agent = await agents.create({
			name: 'Downtown Dental Clinic',
			template: 'clinical'
		}, dummyUserId)
		assert.ok(agent.id)
		assert.equal(agent.name, 'Downtown Dental Clinic')
		assert.equal(agent.status, 'sandbox')
		assert.equal(agent.voice_provider, 'retell')
		assert.ok(agent.first_message.includes('{{agent.name}}'))
		assert.ok(agent.system_prompt.includes('{{agent.name}}'))
		assert.ok(agent.schema.includes('urgency'))
		const team = db.prepare('SELECT * FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agent.id, dummyUserId)
		assert.ok(team)
		assert.equal(team.role, 'admin')
		db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(agent.id)
		db.prepare('DELETE FROM agents WHERE id = ?').run(agent.id)
		db.prepare('DELETE FROM users WHERE id = ?').run(dummyUserId)
	})

	await t.test('REST endpoints GET /api/templates and POST /api/agents work via router', async () => {
		const listRes = await dispatchApiRequest({
			method: 'GET',
			url: '/api/templates'
		})
		assert.equal(listRes.length, 4)
		const singleRes = await dispatchApiRequest({
			method: 'GET',
			url: '/api/templates/receiver'
		})
		assert.equal(singleRes.id, 'receiver')
		assert.equal(singleRes.voice_provider, 'retell')
		await assert.rejects(
			() => dispatchApiRequest({ method: 'GET', url: '/api/templates/nonexistent' }),
			{ status: 404, message: 'template not found' }
		)
		const dummyUserId = 'test_user_' + Math.random().toString(36).slice(2, 8)
		db.prepare(`INSERT INTO users (id, display_name) VALUES (?, 'Router Tester')`).run(dummyUserId)
		const createdAgent = await dispatchApiRequest({
			method: 'POST',
			url: '/api/agents',
			userId: dummyUserId,
			body: {
				name: 'Sunset Lodge',
				template: 'front-desk'
			}
		})
		assert.ok(createdAgent.id)
		assert.equal(createdAgent.name, 'Sunset Lodge')
		assert.ok(createdAgent.schema.includes('booking'))
		db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(createdAgent.id)
		db.prepare('DELETE FROM agents WHERE id = ?').run(createdAgent.id)
		db.prepare('DELETE FROM users WHERE id = ?').run(dummyUserId)
	})
})
