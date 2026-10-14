import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { resolveTemplate } from '../util.js'

export {
	listTemplates,
	getTemplate,
	applyTemplate,
	DEFAULT_TEMPLATE_ID
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATES_DIR = path.join(__dirname, '..', 'templates')
const DEFAULT_TEMPLATE_ID = 'receiver'

function loadTemplatesFromDisk () {
	const templates = new Map()
	if (!fs.existsSync(TEMPLATES_DIR)) return templates
	const entries = fs.readdirSync(TEMPLATES_DIR, { withFileTypes: true })
	for (const entry of entries) {
		if (!entry.isDirectory()) continue
		const templateId = entry.name
		const dirPath = path.join(TEMPLATES_DIR, templateId)
		const metaPath = path.join(dirPath, 'meta.json')
		const promptPath = path.join(dirPath, 'prompt.md')
		const schemaPath = path.join(dirPath, 'schema.json')

		if (!fs.existsSync(metaPath) || !fs.existsSync(promptPath) || !fs.existsSync(schemaPath)) {
			continue
		}

		try {
			const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
			const prompt = fs.readFileSync(promptPath, 'utf8').trim()
			const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))
			templates.set(templateId, {
				id: templateId,
				name: meta.name || templateId,
				description: meta.description || '',
				category: meta.category || 'General',
				first_message: meta.first_message || '',
				voice_provider: meta.voice_provider || 'retell',
				voice_settings: meta.voice_settings || {},
				system_prompt: prompt,
				schema
			})
		} catch (err) {
			console.error(`[Templates] Failed to load template "${templateId}":`, err.message)
		}
	}
	return templates
}

let cachedTemplates = null

function getTemplatesMap () {
	if (!cachedTemplates) {
		cachedTemplates = loadTemplatesFromDisk()
	}
	return cachedTemplates
}

function listTemplates () {
	const map = getTemplatesMap()
	return Array.from(map.values()).map(({ id, name, description, category, first_message, voice_provider }) => ({
		id,
		name,
		description,
		category,
		first_message,
		voice_provider,
		is_default: id === DEFAULT_TEMPLATE_ID
	}))
}

function getTemplate (templateId = DEFAULT_TEMPLATE_ID) {
	const map = getTemplatesMap()
	const template = map.get(templateId) || map.get(DEFAULT_TEMPLATE_ID)
	if (!template) {
		return null
	}
	return {
		...template,
		schema: JSON.parse(JSON.stringify(template.schema)),
		voice_settings: JSON.parse(JSON.stringify(template.voice_settings))
	}
}

function applyTemplate (target = {}, templateId = DEFAULT_TEMPLATE_ID) {
	const template = getTemplate(templateId)
	if (!template) return target
	const agentContext = {
		agent: {
			name: target.name || 'this service',
			description: target.description || '',
			phone: target.phone || '',
			emergency_phone: target.emergency_phone || '',
			timezone: target.timezone || 'America/New_York'
		}
	}
	const firstMessage = target.first_message !== undefined
		? target.first_message
		: resolveTemplate(template.first_message, agentContext)
	const systemPrompt = target.system_prompt !== undefined
		? target.system_prompt
		: resolveTemplate(template.system_prompt, agentContext)
	const schema = target.schema !== undefined
		? target.schema
		: JSON.stringify(template.schema)
	const voiceProvider = target.voice_provider || template.voice_provider || 'retell'
	const voiceSettings = target.voice_settings !== undefined
		? target.voice_settings
		: template.voice_settings

	return {
		...target,
		first_message: firstMessage,
		system_prompt: systemPrompt,
		schema: typeof schema === 'string' ? schema : JSON.stringify(schema),
		voice_provider: voiceProvider,
		voice_settings: voiceSettings
	}
}
