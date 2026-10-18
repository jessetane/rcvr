import { request, resolveTemplate } from '../util.js'
import { SECURITY_PROMPT_SECTION } from '../ai.js'

export { VoiceProvider }

class VoiceProvider {
	apiKeyEnvName = null

	async listVoices () {
		return []
	}

	getSettingsSchema () {
		return []
	}

	normalizeSpeed (speedVal) {
		return 1.0
	}

	getApiKey () {
		const key = process.env[this.apiKeyEnvName]
		if (!key) throw new Error(`${this.apiKeyEnvName} missing`)
		return key
	}

	getAgentContext (options) {
		return {
			agent: {
				name: options.name || 'this service',
				description: options.description || '',
				phone: options.phone || '',
				emergency_phone: options.emergency_phone || '',
				timezone: options.timezone || 'America/New_York'
			}
		}
	}

	buildFirstMessage (options) {
		return resolveTemplate(options.first_message || '', this.getAgentContext(options), { preserveUnknown: true })
	}

	buildSystemPrompt (options) {
		const sections = []
		let basePrompt = (options.system_prompt || '').replace(/\n## Tools Available to You[\s\S]*/i, '').trim()
		if (basePrompt) {
			basePrompt = resolveTemplate(basePrompt, this.getAgentContext(options), { preserveUnknown: true })
			sections.push(basePrompt)
		}
		sections.push(SECURITY_PROMPT_SECTION)
		const members = options.all_members || options.on_call_members || []
		if (members.length > 0) {
			const staffList = members.map(m => {
				const name = m.name || m.display_name || m.phone || 'Unnamed Staff'
				const status = m.on_call ? '[ON-CALL]' : '[OFF-DUTY]'
				let line = `- ${name} (${m.phone}) ${status}`
				if (m.email) line += ` - Email: ${m.email}`
				if (m.description) line += ` - Specialties: ${m.description}`
				return line
			}).join('\n')
			sections.push(`## Agent Team\n${staffList}`)
		}
		if (!basePrompt.includes('{{team_notes}}')) {
			const notesSection = this.getTeamNotesSection(options)
			if (notesSection) sections.push(notesSection)
		}
		const timeSection = this.getTimeSection(options)
		if (timeSection) sections.push(timeSection)
		if (!basePrompt.includes('{{interaction_history}}')) {
			const historySection = this.getInteractionHistorySection(options)
			if (historySection) sections.push(historySection)
		}
		return sections.join('\n\n')
	}

	getTimeSection () {
		return null
	}

	getTeamNotesSection () {
		return `{{team_notes}}`
	}

	getInteractionHistorySection () {
		return `## Recent Interaction History\n{{interaction_history}}\n- Use this history to provide personalized, informed context if the caller is following up on a past interaction or message.`
	}

	async apiRequest (url, method, body = null) {
		const apiKey = this.getApiKey()
		const options = {
			method,
			headers: {
				...this.getAuthHeaders(apiKey),
				'Content-Type': 'application/json'
			}
		}
		if (body) options.body = JSON.stringify(body)
		const res = await request(url, options)
		const text = await res.text()
		if (!text) return null
		return JSON.parse(text)
	}

	async deleteAgent () {
		throw new Error('deleteAgent not implemented for this provider')
	}

	async deletePhoneNumber () {
		throw new Error('deletePhoneNumber not implemented for this provider')
	}

	async listCalls () {
		throw new Error('listCalls not implemented for this provider')
	}

	async getCall () {
		throw new Error('getCall not implemented for this provider')
	}

	async findActiveCallId () {
		return null
	}

	isCallDone () {
		return false
	}

	isCallInProgress () {
		return false
	}

	formatInitiationResponse (dynamicVariables) {
		return { dynamic_variables: dynamicVariables }
	}
}
