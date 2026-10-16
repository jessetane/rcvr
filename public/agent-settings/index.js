import hb from 'hyperbind'
import state from '../state.js'
import { request } from '../util.js'
import '../agent-activation/index.js'

function formatSpeedLabel (val) {
	const num = Number(val) || 0
	if (Math.abs(num) < 0.02) return 'Normal (1.0x)'
	if (num < 0) return `Slower (${num.toFixed(2)})`
	return `Faster (+${num.toFixed(2)})`
}

function calculatePlaybackRate (speedVal, provider = 'elevenlabs') {
	const val = Math.max(-1, Math.min(1, Number(speedVal) || 0))
	if (provider === 'retell') {
		if (val < 0) return Number((1.0 + val * 0.5).toFixed(3))
		if (val > 0) return Number((1.0 + val * 1.0).toFixed(3))
		return 1.0
	}
	if (val < 0) return Number((1.0 + val * 0.3).toFixed(3))
	if (val > 0) return Number((1.0 + val * 0.2).toFixed(3))
	return 1.0
}

function renderVoiceSchema (container, schema, currentProvider, savedSettings) {
	container.innerHTML = ''
	if (!schema || schema.length === 0) {
		const empty = document.createElement('div')
		empty.className = 'small muted'
		empty.textContent = 'No advanced settings for this provider.'
		container.appendChild(empty)
		return
	}
	for (const item of schema) {
		const val = savedSettings?.[currentProvider]?.[item.key] ?? item.default
		const field = document.createElement('div')
		field.className = 'field schema-item'
		if (item.type === 'slider') {
			const row = document.createElement('div')
			row.className = 'row centerY'
			const label = document.createElement('label')
			label.htmlFor = `vs_${item.key}`
			label.textContent = item.label
			const valSpan = document.createElement('span')
			valSpan.className = 'small muted schema-slider-val'
			valSpan.style.marginLeft = 'auto'
			valSpan.textContent = val
			row.appendChild(label)
			row.appendChild(valSpan)
			const input = document.createElement('input')
			input.type = 'range'
			input.id = `vs_${item.key}`
			input.dataset.provider = currentProvider
			input.dataset.key = item.key
			input.className = 'schema-slider'
			input.min = item.min
			input.max = item.max
			input.step = item.step
			input.value = val
			const desc = document.createElement('div')
			desc.className = 'small muted'
			desc.textContent = item.description
			field.appendChild(row)
			field.appendChild(input)
			field.appendChild(desc)
		} else if (item.type === 'checkbox') {
			const label = document.createElement('label')
			label.className = 'row centerY tight pointer'
			const input = document.createElement('input')
			input.type = 'checkbox'
			input.id = `vs_${item.key}`
			input.dataset.provider = currentProvider
			input.dataset.key = item.key
			input.checked = !!val
			const span = document.createElement('span')
			span.className = 'bold'
			span.textContent = item.label
			label.appendChild(input)
			label.appendChild(span)
			const desc = document.createElement('div')
			desc.className = 'small muted'
			desc.textContent = item.description
			field.appendChild(label)
			field.appendChild(desc)
		} else if (item.type === 'select') {
			const label = document.createElement('label')
			label.htmlFor = `vs_${item.key}`
			label.textContent = item.label
			const select = document.createElement('select')
			select.id = `vs_${item.key}`
			select.dataset.provider = currentProvider
			select.dataset.key = item.key
			for (const opt of (item.options || [])) {
				const optEl = document.createElement('option')
				optEl.value = opt.value
				optEl.textContent = opt.label
				if (opt.value === val) optEl.selected = true
				select.appendChild(optEl)
			}
			const desc = document.createElement('div')
			desc.className = 'small muted'
			desc.textContent = item.description
			field.appendChild(label)
			field.appendChild(select)
			field.appendChild(desc)
		}
		container.appendChild(field)
	}
}

class AgentSettings extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column top">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<h1 id="title">Settings</h1>
				<form id="settings-form" class="settings-section">
					<div class="field">
						<label for="name">Agent Name</label>
						<input type="text" id="name" name="name" placeholder="e.g. Mass General Brigham GI">
					</div>
					<div class="field">
						<label for="description">Description</label>
						<input type="text" id="description" name="description" placeholder="e.g. Gastroenterology or Hospitality">
					</div>
					<div class="field">
						<label for="phone">Public Phone Number</label>
						<input type="text" id="phone" name="phone" placeholder="e.g. +1 (555) 000-0000" disabled>
					</div>
					<div class="field">
						<label for="emergency_phone">Emergency Phone Number</label>
						<input type="text" id="emergency_phone" name="emergency_phone" placeholder="e.g. +1 (617) 555-0199">
					</div>
					<div class="field">
						<label for="first_message">First Message</label>
						<input type=text id="first_message" name="first_message" placeholder="The first thing the AI says when a call begins...">
					</div>
					<div class="field">
						<label for="system_prompt">System Prompt</label>
						<textarea id="system_prompt" name="system_prompt" placeholder="Custom instructions for the AI..." rows=15></textarea>
					</div>
					<div class="field">
						<label for="schema">Schema (JSON)</label>
						<textarea id="schema" name="schema" placeholder='{ "field": { "type": "string", "description": "...", "index_layout": "auto", "index_position": 1 } }' rows=15></textarea>
					</div>
					<div id="mcp-servers" class="column tight">
						<label>MCP Servers</label>
						<div id="mcp-list" class="column tight"></div>
						<div class="row tight">
							<input type="url" id="mcp-url" placeholder="https://example.com/mcp">
							<button type="button" id="mcp-add" class="small pre">Add</button>
						</div>
					</div>
					<div class="field">
						<label for="timezone">Timezone</label>
						<select id="timezone" name="timezone"></select>
					</div>
					<div class="field">
						<label for="voice_provider">Voice Provider</label>
						<select id="voice_provider" name="voice_provider"></select>
					</div>
					<div class="field">
						<label for="voice_id">Voice</label>
						<div class="row tight">
							<select id="voice_id" name="voice_id"></select>
							<button type="button" id="voice-preview-btn" class="small pre" title="Play Voice Preview">Play</button>
						</div>
					</div>
					<div class="field">
						<div class="row centerY"><label for="voice_speed">Voice Speed</label><span id="voice-speed-label" class="small muted" style="margin-left:auto;">Normal (1.0x)</span></div>
						<input type="range" id="voice_speed" name="voice_speed" min="-1" max="1" step="0.05" value="0">
					</div>
					<div id="voice-settings-wrapper" class="column tight">
						<details id="voice-advanced-details">
							<summary class="bold pointer muted small">Advanced Voice Settings</summary>
							<div id="voice-schema-container" class="column tight" style="margin-top: 0.75rem;"></div>
						</details>
					</div>
					<div class="actions">
						<button type="submit" class="positive justify-end">Save Settings</button>
					</div>
				</form>

				<div id="billing-section" class="settings-section column tight" style="margin-top:2rem; border-top:1px solid var(--border); padding-top:1.5rem;">
					<h2>Billing & Subscription</h2>
					<div id="billing-status-box" class="row spread centerY wrap tight" style="padding:0.75rem 1rem; border:1px solid var(--border); border-radius:var(--button-border-radius); background:var(--input-bg);">
						<div class="column tight">
							<div class="row centerY tight">
								<span id="billing-plan-badge" class="badge caps">Starter</span>
								<span id="billing-status-text" class="bold">Active</span>
							</div>
							<div id="billing-period-text" class="small muted">Billing period active</div>
						</div>
						<div class="row centerY tight">
							<button type="button" id="billing-activate-btn" class="positive short hidden">Activate Phone Number</button>
							<button type="button" id="billing-portal-btn" class="short">Manage Payment & Invoices</button>
						</div>
					</div>

					<div id="usage-box" class="column tight" style="margin-top:0.75rem; padding:0.75rem 1rem; border:1px solid var(--border); border-radius:var(--button-border-radius);">
						<div class="row spread centerY">
							<span class="bold small">Monthly Usage</span>
							<span id="usage-fraction" class="small muted">0 / 15 interactions</span>
						</div>
						<div style="width:100%; height:8px; background:var(--input-border); border-radius:4px; overflow:hidden; margin:0.35rem 0;">
							<div id="usage-progress-bar" style="height:100%; width:0%; background:var(--button-positive); transition:width 0.3s ease;"></div>
						</div>
						<div class="row spread centerY">
							<span id="usage-percent-text" class="small muted">0% used</span>
							<span id="usage-cap-notice" class="small bold hidden" style="color:var(--text-negative,#db5d5d);">Operations Capped</span>
						</div>
					</div>

					<div class="field" style="margin-top:0.5rem;">
						<label class="row centerY tight pointer">
							<input type="checkbox" id="settings-allow-overages">
							<span class="bold">Allow Metered Overages</span>
						</label>
						<div class="small muted">
							When enabled, calls and SMS beyond your monthly allowance continue uninterrupted at the plan's metered overage rate. When disabled, service gracefully degrades once the limit is reached.
						</div>
					</div>
				</div>

				<div id="danger-zone" class="settings-section column tight" style="margin-top:2rem; border-top:1px solid var(--border); padding-top:1.5rem; margin-bottom:3rem;">
					<h2 style="color:var(--text-negative,#db5d5d);">Danger Zone</h2>
					<div class="row spread centerY wrap tight" style="padding:0.75rem 1rem; border:1px solid var(--border); border-radius:var(--button-border-radius);">
						<div class="column tight">
							<span class="bold">Delete or Cancel Agent</span>
							<div class="small muted">Cancels active subscriptions immediately and starts a 3-day recovery grace period before phone deprovisioning.</div>
						</div>
						<button type="button" id="delete-agent-btn" class="negative short">Delete Agent</button>
					</div>
				</div>
			</div>
		`
		this.addEventListener('submit', this.onsubmit)
		this.addEventListener('click', this.onclick)
		this.addEventListener('keydown', this.onkeydown)
		this.addEventListener('change', this.onchange)
		this.addEventListener('input', this.oninput)
		state.addEventListener('change', this.render)
	}

	get currentAgentId () {
		return this.agentId || state.url.routeParams?.agentId || state.url.pathname.split('/')[2]
	}

	disconnectedCallback () {
		this.stopAudioPreview()
		this.removeEventListener('submit', this.onsubmit)
		this.removeEventListener('click', this.onclick)
		this.removeEventListener('keydown', this.onkeydown)
		this.removeEventListener('change', this.onchange)
		this.removeEventListener('input', this.oninput)
		state.removeEventListener('change', this.render)
	}

	onkeydown = evt => {
		if (evt.key === 'Enter' && evt.target.id === 'mcp-url') {
			evt.preventDefault()
			this.addMcp()
		}
	}

	onchange = evt => {
		if (evt.target.id === 'voice_provider') {
			this.collectCurrentSchemaInputs()
			this.selectedProvider = evt.target.value
			this.stopAudioPreview()
			state.change()
		} else if (evt.target.id === 'voice_id') {
			this.stopAudioPreview()
		} else if (evt.target.id === 'settings-allow-overages') {
			this.toggleOverages(evt.target.checked)
		}
	}

	toggleOverages = async (enabled) => {
		const agentId = this.currentAgentId
		const ok = await state.task(enabled ? 'Enabling overages' : 'Disabling overages', async () => {
			await request(`/api/agents/${agentId}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ allow_overages: enabled })
			})
			return true
		})
		if (ok) {
			state.data.invalidate([`agent/${agentId}`, `usage/${agentId}`])
			state.change()
		}
	}

	oninput = evt => {
		if (evt.target.id === 'voice_speed') {
			const label = this.querySelector('#voice-speed-label')
			if (label) label.textContent = formatSpeedLabel(evt.target.value)
			if (this.audio) {
				const providerSelect = this.querySelector('#voice_provider')
				const currentProvider = this.selectedProvider || providerSelect?.value || 'elevenlabs'
				this.audio.playbackRate = calculatePlaybackRate(evt.target.value, currentProvider)
			}
		} else if (evt.target.classList.contains('schema-slider')) {
			const valSpan = evt.target.parentElement?.querySelector('.schema-slider-val')
			if (valSpan) valSpan.textContent = evt.target.value
		}
	}

	onclick = async evt => {
		if (evt.target.id === 'mcp-add') {
			this.addMcp()
		} else if (evt.target.id === 'voice-preview-btn') {
			this.toggleAudioPreview(this.currentVoices || [])
		} else if (evt.target.id === 'mcp-delete') {
			const item = evt.target.closest('.mcp-row')?.item
			if (!item) return
			if (!confirm(`Disconnect ${item.name || item.url}?`)) return
			const agentId = this.currentAgentId
			const ok = await state.task('Disconnecting MCP server', async () => {
				await request(`/api/agents/${agentId}/mcp-servers/${item.id}`, { method: 'DELETE' })
				return true
			})
			if (ok) {
				state.data.invalidate(`mcpServers/${agentId}`)
				state.data.invalidate(`agent/${agentId}`)
				state.change()
			}
		} else if (evt.target.id === 'billing-activate-btn') {
			this.openActivationModal()
		} else if (evt.target.id === 'billing-portal-btn') {
			this.openBillingPortal()
		} else if (evt.target.id === 'delete-agent-btn') {
			this.confirmDeleteAgent()
		}
	}

	openActivationModal () {
		const agentId = this.currentAgentId
		const modal = document.createElement('x-activation-modal')
		modal.agentId = agentId
		document.body.appendChild(modal)
	}

	openBillingPortal = async () => {
		const agentId = this.currentAgentId
		const ok = await state.task('Opening billing portal', async () => {
			const res = await request(`/api/agents/${agentId}/billing-portal`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ return_path: `/agents/${agentId}/settings` })
			})
			const data = await res.json()
			if (data.url) {
				window.location.href = data.url
				return true
			}
			throw new Error('No portal URL returned')
		})
	}

	confirmDeleteAgent = async () => {
		const agentId = this.currentAgentId
		const agent = this.currentAgent
		const name = agent?.name || 'this agent'
		const hasPhone = !!agent?.phone
		const message = hasPhone
			? `Are you sure you want to delete "${name}"?\n\nThis will immediately cancel any active subscription and initiate a 3-day recovery grace period. Your phone number (${agent.phone}) will be preserved for 3 days before being released.`
			: `Are you sure you want to delete "${name}"?\n\nThis will initiate a 3-day recovery grace period before permanently deprovisioning resources.`
		if (!confirm(message)) return
		const ok = await state.task('Deleting agent', async () => {
			await request(`/api/agents/${agentId}`, { method: 'DELETE' })
			return true
		})
		if (ok) {
			state.data.invalidate(['agents', `agent/${agentId}`])
			state.url.push('/agents', true)
		}
	}

	stopAudioPreview () {
		if (this.audio) {
			this.audio.pause()
			this.audio.currentTime = 0
		}
		const btn = this.querySelector('#voice-preview-btn')
		if (btn) btn.textContent = 'Play'
	}

	async toggleAudioPreview (voices = []) {
		const select = this.querySelector('#voice_id')
		const voiceId = select?.value
		const voice = voices.find(v => v.id === voiceId)
		if (!voice?.preview_url) {
			state.log.alert('No audio preview available for this voice')
			return
		}
		const btn = this.querySelector('#voice-preview-btn')
		const targetUrl = new URL(voice.preview_url, window.location.href).href
		if (this.audio && !this.audio.paused && (this.audio.src === voice.preview_url || this.audio.src === targetUrl)) {
			this.stopAudioPreview()
			return
		}
		if (!this.audio) {
			this.audio = new Audio()
			this.audio.addEventListener('ended', () => {
				const b = this.querySelector('#voice-preview-btn')
				if (b) b.textContent = 'Play'
			})
			this.audio.addEventListener('pause', () => {
				const b = this.querySelector('#voice-preview-btn')
				if (b) b.textContent = 'Play'
			})
		}
		this.audio.src = voice.preview_url
		const speedInput = this.querySelector('#voice_speed')
		const providerSelect = this.querySelector('#voice_provider')
		const currentProvider = this.selectedProvider || providerSelect?.value || 'elevenlabs'
		this.audio.playbackRate = calculatePlaybackRate(speedInput?.value ?? 0, currentProvider)
		try {
			await this.audio.play()
			if (btn) btn.textContent = 'Stop'
		} catch (err) {
			console.warn('Audio playback error:', err)
			state.log.error('Could not play audio preview')
		}
	}

	collectCurrentSchemaInputs () {
		const inputs = this.querySelectorAll('[data-provider][data-key]')
		if (!this.cachedVoiceSettings) {
			this.cachedVoiceSettings = {}
		}
		for (const input of inputs) {
			const prov = input.dataset.provider
			const key = input.dataset.key
			if (!this.cachedVoiceSettings[prov]) this.cachedVoiceSettings[prov] = {}
			if (input.type === 'checkbox') {
				this.cachedVoiceSettings[prov][key] = input.checked
			} else if (input.type === 'range' || input.type === 'number') {
				this.cachedVoiceSettings[prov][key] = Number(input.value)
			} else {
				this.cachedVoiceSettings[prov][key] = input.value
			}
		}
	}

	addMcp = async () => {
		const input = this.querySelector('#mcp-url')
		const url = input.value?.trim()
		if (!url) return
		const agentId = this.currentAgentId
		const ok = await state.task('Connecting MCP server', async () => {
			const discoverRes = await request(`/api/agents/${agentId}/mcp-servers/discover`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			})
			const discovery = await discoverRes.json().catch(() => ({}))
			if (discovery?.authorizationEndpoint) {
				window.location.href = `/api/agents/${agentId}/mcp-servers/oauth/start?url=${encodeURIComponent(url)}`
				return true
			}
			const res = await request(`/api/agents/${agentId}/mcp-servers`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ url })
			})
			if (!res.ok) {
				const data = await res.json().catch(() => ({}))
				throw new Error(data.error || 'Failed to connect MCP server')
			}
			return true
		})
		if (ok) {
			input.value = ''
			state.data.invalidate(`mcpServers/${agentId}`)
			state.data.invalidate(`agent/${agentId}`)
			state.change()
		}
	}

	render = () => {
		const agentId = this.currentAgentId
		if (this.lastAgentId !== agentId) {
			this.lastAgentId = agentId
			this.currentAgent = null
			this.selectedProvider = null
			this.cachedVoiceSettings = null
			this.stopAudioPreview()
		}
		const agentKey = `agent/${agentId}`
		const membersKey = `members/${agentId}`
		const mcpKey = `mcpServers/${agentId}`
		const usageKey = `usage/${agentId}`
		const agentData = state.data.cacheUser?.get?.(this)?.[agentKey]
		const currentAgent = agentData?.value || this.currentAgent
		const selectedProvider = this.selectedProvider || currentAgent?.voice_provider || 'retell'
		const voiceKey = `voiceProvider/${selectedProvider}`
		const data = state.data.load([agentKey, membersKey, mcpKey, voiceKey, usageKey, 'account'], this)
		const { account } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const user = account?.value?.user
		const members = data[membersKey]?.value || []
		const myMembership = members.find(m => m.id === user?.id)
		const isAdmin = myMembership?.role === 'admin'
		if (!account?.loading && !data[membersKey]?.loading && !isAdmin) {
			state.url.push(myMembership ? `/agents/${agentId}` : '/agents', true)
			return
		}
		const agent = data[agentKey]?.value
		if (agent) this.currentAgent = agent
		const mcpServers = data[mcpKey]?.value || []
		const voiceData = data[voiceKey]?.value
		const voices = voiceData?.voices || []
		this.currentVoices = voices
		const schema = voiceData?.schema || []
		const isLoading = agentData?.loading
		const providers = [
			{ id: 'elevenlabs', name: 'ElevenLabs' },
			{ id: 'retell', name: 'Retell' }
		]
		const timezones = (typeof Intl.supportedValuesOf === 'function')
			? Intl.supportedValuesOf('timeZone')
			: ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Europe/London', 'Asia/Tokyo', 'UTC']
		const currentTimezone = agent?.timezone || 'America/New_York'
		if (!isLoading && this.wasLoading) {
			delete this.wasLoading
			const form = this.querySelector('form')
			form.reset()
		} else if (isLoading) {
			this.wasLoading = true
		}
		let schemaVal = ''
		try {
			schemaVal = agent?.schema ? JSON.stringify(JSON.parse(agent.schema), null, '\t') : ''
		} catch (e) {
			schemaVal = agent?.schema || ''
		}
		if (!this.cachedVoiceSettings && agent?.voice_settings) {
			try {
				this.cachedVoiceSettings = typeof agent.voice_settings === 'string' ? JSON.parse(agent.voice_settings) : agent.voice_settings
			} catch (e) {
				this.cachedVoiceSettings = {}
			}
		}
		if (!this.cachedVoiceSettings) this.cachedVoiceSettings = {}
		let currentVoiceId = agent?.voice_provider === selectedProvider ? agent?.voice_id : null
		if (!currentVoiceId && (voiceData?.default_voice_id || voices.length > 0)) {
			currentVoiceId = voiceData?.default_voice_id || voices[0]?.id
		}
		const voiceSpeedVal = agent?.voice_speed ?? 0.0
		const usageData = data[usageKey]?.value
		const isCanceled = agent?.status === 'canceled'
		const isPastDue = agent?.status === 'past_due'
		const isSandbox = !agent?.phone || agent?.status === 'sandbox'
		const canActivate = isSandbox || isCanceled
		const billableCount = usageData?.billable_interactions ?? 0
		const includedCount = usageData?.included_interactions ?? 15
		const percentUsed = usageData?.percent ?? (includedCount > 0 ? billableCount / includedCount : 0)
		const progressWidth = Math.min(100, Math.round(percentUsed * 100))
		const isCapped = !!usageData?.is_capped
		let periodText = 'Standard billing period'
		if (isCanceled && agent?.period_end) {
			periodText = `Grace period ends: ${new Date(agent.period_end.replace(' ', 'T') + 'Z').toLocaleDateString()} (Phone will be released)`
		} else if (agent?.period_end) {
			periodText = `Current period ends: ${new Date(agent.period_end.replace(' ', 'T') + 'Z').toLocaleDateString()}`
		} else if (isSandbox) {
			periodText = 'Sandbox mode — activate with a real phone number anytime.'
		}
		hb(this, {
			'#agent-name': agent?.name,
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#name': { $prop: { value: agent?.name || '' } },
			'#description': { $prop: { value: agent?.description || '' } },
			'#phone': { $prop: { value: agent?.phone || '' } },
			'#emergency_phone': { $prop: { value: agent?.emergency_phone || '' } },
			'#first_message': { $prop: { value: agent?.first_message || '' } },
			'#system_prompt': { $prop: { value: agent?.system_prompt || '' } },
			'#schema': { $prop: { value: schemaVal } },
			'#timezone': {
				$list: {
					key: tz => tz,
					items: timezones,
					createElement: () => document.createElement('option'),
					each: (el, tz) => {
						el.value = tz
						el.textContent = tz
					}
				},
				$prop: { value: currentTimezone }
			},
			'#voice_provider': {
				$list: {
					key: 'id',
					items: providers,
					createElement: () => document.createElement('option'),
					each: (el, item) => {
						el.value = item.id
						el.textContent = item.name
					}
				},
				$prop: { value: selectedProvider }
			},
			'#voice_id': {
				$list: {
					key: 'id',
					items: voices,
					createElement: () => document.createElement('option'),
					each: (el, item) => {
						el.value = item.id
						let label = item.name
						const tags = [item.accent, item.gender].filter(Boolean).join(', ')
						if (tags) label += ` (${tags})`
						el.textContent = label
					}
				},
				$prop: { value: currentVoiceId }
			},
			'#voice_speed': { $prop: { value: voiceSpeedVal } },
			'#voice-speed-label': formatSpeedLabel(voiceSpeedVal),
			'#mcp-list': {
				$list: {
					key: 'id',
					items: mcpServers,
					createElement: () => hb(`<div class="row centerY mcp-row">
	<div class="column tight" style="margin-right:auto;">
		<div id="name" class="bold"></div>
		<div id="url" class="small muted"></div>
	</div>
	<div class="row tight">
		<button id="mcp-delete" type="button" class="small negative pre">Disconnect</button>
	</div>
</div>`),
					each: (el, item) => {
						el.item = item
						hb(el, {
							'#name': item.name || 'MCP Server',
							'#url': item.url
						})
					}
				}
			},
			'#billing-plan-badge': {
				$text: agent?.plan ? agent.plan.toUpperCase() : 'STARTER'
			},
			'#billing-status-text': {
				$text: isCanceled ? 'CANCELED (GRACE PERIOD)' : (isPastDue ? 'PAST DUE' : (isSandbox ? 'SANDBOX' : 'ACTIVE'))
			},
			'#billing-period-text': {
				$text: periodText
			},
			'#billing-activate-btn': {
				$class: { hidden: !canActivate },
				$text: isCanceled ? 'Re-Activate Subscription' : 'Activate Phone Number'
			},
			'#billing-portal-btn': {
				$class: { hidden: isSandbox || !agent?.stripe_customer_id }
			},
			'#usage-fraction': {
				$text: `${billableCount} / ${includedCount} interactions`
			},
			'#usage-progress-bar': {
				$attr: { style: `height:100%; width:${progressWidth}%; background:${isCapped ? 'var(--text-negative,#db5d5d)' : 'var(--button-positive,#27ae60)'}; transition:width 0.3s ease;` }
			},
			'#usage-percent-text': {
				$text: `${Math.round(percentUsed * 100)}% of monthly allowance used`
			},
			'#usage-cap-notice': {
				$class: { hidden: !isCapped }
			},
			'#settings-allow-overages': {
				$prop: { checked: !!agent?.allow_overages }
			}
		})
		const schemaContainer = this.querySelector('#voice-schema-container')
		if (schemaContainer) {
			renderVoiceSchema(schemaContainer, schema, selectedProvider, this.cachedVoiceSettings)
		}
	}

	onsubmit = async evt => {
		evt?.preventDefault()
		if (this.busy) {
			state.log.alert('Busy, please wait...')
			return
		}
		this.busy = true
		this.collectCurrentSchemaInputs()
		const formData = new FormData(this.querySelector('form'))
		const form = Object.fromEntries(formData.entries())
		form.voice_speed = Number(form.voice_speed || 0)
		form.voice_settings = JSON.stringify(this.cachedVoiceSettings || {})
		const agentId = this.currentAgentId
		const ok = await state.task('Updating agent', async () => {
			await request(`/api/agents/${agentId}`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(form)
			})
			return true
		})
		if (ok) {
			state.data.invalidate(`agent/${agentId}`)
			state.change()
		}
		this.busy = false
	}
}

customElements.define('x-agent-settings', AgentSettings)
export default AgentSettings
