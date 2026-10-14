import test from 'node:test'
import assert from 'node:assert/strict'
import db from '../db.js'
import * as templates from '../api/templates.js'
import * as agents from '../api/agents.js'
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

			// Verify schema has standard category role and summary field
			const hasCategory = Object.values(tpl.schema).some(field => field.role === 'category')
			const hasSummary = Object.keys(tpl.schema).includes('summary')
			assert.ok(hasCategory, `${id} schema must have category role field`)
			assert.ok(hasSummary, `${id} schema must have summary field`)
		}
	})

	await t.test('applyTemplate resolves {{agent.*}} variables naturally', () => {
		const applied = templates.applyTemplate({
			name: 'Apex Plumbing & Heating',
			description: '24/7 commercial and residential emergency plumbing dispatch'
		}, 'dispatch')

		assert.ok(applied.first_message.includes('Apex Plumbing & Heating'))
		assert.ok(applied.system_prompt.includes('Apex Plumbing & Heating'))
		assert.ok(!applied.first_message.includes('{{agent.name}}'))
		assert.ok(!applied.system_prompt.includes('{{agent.name}}'))
		assert.equal(applied.voice_provider, 'retell')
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
		assert.equal(agent.status, 'draft')
		assert.equal(agent.voice_provider, 'retell')
		assert.ok(agent.first_message.includes('Downtown Dental Clinic'))
		assert.ok(agent.system_prompt.includes('Downtown Dental Clinic'))
		assert.ok(agent.schema.includes('urgency'))

		const team = db.prepare('SELECT * FROM agent_team WHERE agent_id = ? AND user_id = ?').get(agent.id, dummyUserId)
		assert.ok(team)
		assert.equal(team.role, 'admin')

		// Clean up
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

		// Clean up
		db.prepare('DELETE FROM agent_team WHERE agent_id = ?').run(createdAgent.id)
		db.prepare('DELETE FROM agents WHERE id = ?').run(createdAgent.id)
		db.prepare('DELETE FROM users WHERE id = ?').run(dummyUserId)
	})
})
