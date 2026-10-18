import hb from 'hyperbind'
import state from '../state.js'
import { request } from '../util.js'

class AgentNew extends HTMLElement {
	selectedTemplate = 'receiver'
	templates = []
	busy = false

	connectedCallback () {
		this.innerHTML = `
			<div class="column narrow top">
				<div class="column tight settings-section">
					<a href="/agents" class="small muted unstyled">← All Agents</a>
					<h1 id="title">Create New Agent</h1>
					<p class="small muted">
						Configure a voice and SMS AI receptionist in sandbox mode. Test it instantly in your browser before choosing a live phone number.
					</p>
				</div>
				<form id="new-agent-form" class="column settings-section">
					<div class="field">
						<label for="agent-name">Agent Name</label>
						<input type="text" id="agent-name" name="name" placeholder="e.g. Acme Receptionist" required>
					</div>
					<div class="field">
						<label for="agent-description">Description</label>
						<input type="text" id="agent-description" name="description" placeholder="e.g. Inbound message taking and appointment triage">
					</div>
					<div class="field">
						<label>Choose a Starter Template</label>
						<div id="templates-list" class="column tight">
							<div class="small muted">Loading templates...</div>
						</div>
					</div>
					<div id="template-preview" class="details-box column tight">
						<div class="bold" id="preview-title">Template Details</div>
						<div class="small muted" id="preview-desc"></div>
						<div class="small"><strong>First Greeting:</strong> <span id="preview-greeting" class="muted"></span></div>
						<details>
							<summary class="small bold muted pointer">View Default System Prompt</summary>
							<pre id="preview-prompt" class="small muted mono"></pre>
						</details>
					</div>
					<div class="row spread centerY tight">
						<a href="/agents" class="button short">Cancel</a>
						<button type="submit" id="submit-btn" class="positive short">Create Agent</button>
					</div>
				</form>
			</div>
		`
		this.querySelector('form').onsubmit = e => this.handleSubmit(e)
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	render = () => {
		const data = state.data.load(['account', 'templates'], this)
		const { account, templates } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const tList = templates?.value || []
		this.templates = tList
		const container = this.querySelector('#templates-list')
		if (!container) return
		if (!tList.length && templates?.loading) {
			container.innerHTML = '<div class="small muted">Loading starter templates...</div>'
			return
		}
		if (!this.selectedTemplate && tList.length > 0) {
			this.selectedTemplate = tList[0].id
		}
		container.innerHTML = ''
		for (const t of tList) {
			const label = document.createElement('label')
			label.className = 'row centerY spread tight pointer option'
			const left = document.createElement('div')
			left.className = 'row centerY tight'
			const radio = document.createElement('input')
			radio.type = 'radio'
			radio.name = 'template-choice'
			radio.value = t.id
			radio.checked = t.id === this.selectedTemplate
			radio.onchange = () => {
				this.selectedTemplate = t.id
				this.updatePreview()
			}
			const name = document.createElement('span')
			name.className = 'bold'
			name.textContent = t.name
			left.appendChild(radio)
			left.appendChild(name)
			const desc = document.createElement('div')
			desc.className = 'small muted'
			desc.textContent = t.description
			label.appendChild(left)
			label.appendChild(desc)
			container.appendChild(label)
		}
		this.updatePreview()
	}

	updatePreview () {
		const t = this.templates.find(item => item.id === this.selectedTemplate)
		if (!t) return
		hb(this, {
			'#preview-title': `${t.name} Template`,
			'#preview-desc': t.description,
			'#preview-greeting': t.first_message || '(Agent waits for caller to speak first)',
			'#preview-prompt': t.system_prompt || '(Default prompt)'
		})
		const nameInput = this.querySelector('#agent-name')
		if (nameInput && !nameInput.value) {
			nameInput.placeholder = t.name
		}
	}

	async handleSubmit (e) {
		e.preventDefault()
		if (this.busy) return
		const name = (this.querySelector('#agent-name').value || '').trim() || this.templates.find(t => t.id === this.selectedTemplate)?.name || 'New Agent'
		const description = (this.querySelector('#agent-description').value || '').trim()
		this.busy = true
		const submitBtn = this.querySelector('#submit-btn')
		submitBtn.disabled = true
		submitBtn.textContent = 'Creating...'
		try {
			const res = await request('/api/agents', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					name,
					description,
					template: this.selectedTemplate
				})
			})
			const agent = await res.json()
			state.data.invalidate('agents')
			state.url.push(`/agents/${agent.id}?test=1`, true)
		} catch (err) {
			console.error('Failed to create agent:', err)
			state.log.error(`Creation failed: ${err.message}`)
			this.busy = false
			submitBtn.disabled = false
			submitBtn.textContent = 'Create Agent'
		}
	}
}

customElements.define('x-agent-new', AgentNew)
export default AgentNew
