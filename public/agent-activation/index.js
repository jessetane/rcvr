import Modal from '../modal/index.js'
import state from '../state.js'
import { request, fmtPhone } from '../util.js'

class ActivationModal extends Modal {
	agentId = null
	agent = null
	selectedNumber = null
	selectedPlan = 'starter'
	allowOverages = false
	numbers = []
	plans = []
	busy = false

	connectedCallback () {
		super.connectedCallback()
		this.agentId = this.agentId || state.params.agentId
		const agentData = state.data.get(`agent/${this.agentId}`)
		if (agentData) this.agent = agentData
		this.renderModal()
		this.loadInitialData()
	}

	renderModal () {
		const existingPhone = this.agent?.phone
		const isCanceled = this.agent?.status === 'canceled'
		const isTakeover = this.mode === 'takeover'
		const titleText = isTakeover ? 'Take Over Billing' : (isCanceled ? 'Re-Activate Subscription' : 'Activate Phone Number')
		const subtitleText = isTakeover
			? 'Transfer this agent\'s subscription to your billing account without interrupting phone service.'
			: 'Choose a local phone number and subscription tier for this agent.'
		this.inner.innerHTML = `
			<div class="column tight activation-modal" style="max-width: 540px; margin: auto; padding: 0.5rem 0;">
				<h2>${titleText}</h2>
				<p class="small muted" style="margin-bottom: 0.5rem;">${subtitleText}</p>
				${existingPhone ? `
				<div class="column tight" style="margin-bottom: 0.75rem; padding: 0.6rem; border: 1px solid var(--border); border-radius: var(--button-border-radius); background: var(--input-bg);">
					<div class="row centerY spread">
						<span class="bold">Retain Existing Number</span>
						<span class="badge caps">${isCanceled ? 'Grace Period' : 'Current'}</span>
					</div>
					<div class="small muted">Your current number (${fmtPhone(existingPhone)}) is assigned to this agent. Keep it or search below for a new one.</div>
				</div>` : ''}
				<div class="column tight" style="margin-bottom: 0.75rem;">
					<label for="area-code-input" class="bold">1. Phone Number</label>
					<div class="row tight">
						<input type="text" id="area-code-input" placeholder="e.g. 617, 212, 415" maxlength="3" style="max-width: 140px;">
						<button type="button" id="search-numbers-btn" class="short">Search</button>
					</div>
					<div id="numbers-container" class="column tight" style="margin-top: 0.5rem; max-height: 160px; overflow-y: auto;">
						<div class="small muted">Enter an area code to find local numbers.</div>
					</div>
				</div>
				<div class="column tight" style="margin-bottom: 0.75rem;">
					<label class="bold">2. Select Subscription Plan</label>
					<div id="plans-container" class="column tight">
						<div class="small muted">Loading plans...</div>
					</div>
				</div>
				<div class="column tight" style="margin-bottom: 1rem;">
					<label class="row centerY tight pointer">
						<input type="checkbox" id="overages-input">
						<span class="bold">Allow Metered Overages</span>
					</label>
					<div class="small muted" id="overages-help">
						If enabled, interactions exceeding your included quota will be billed at the standard metered rate so callers are never blocked. If disabled, calls gracefully forward or play a courteous fallback message.
					</div>
				</div>
				<div class="row spread centerY tight" style="margin-top: 0.5rem; border-top: 1px solid var(--border); padding-top: 0.75rem;">
					<button type="button" id="cancel-btn" class="short">Cancel</button>
					<button type="button" id="checkout-btn" class="positive short" disabled>Proceed to Checkout</button>
				</div>
			</div>
		`
		this.querySelector('#search-numbers-btn').onclick = () => this.searchNumbers()
		this.querySelector('#area-code-input').onkeydown = e => {
			if (e.key === 'Enter') {
				e.preventDefault()
				this.searchNumbers()
			}
		}
		this.querySelector('#cancel-btn').onclick = () => this.close()
		this.querySelector('#checkout-btn').onclick = () => this.proceedToCheckout()
		const overagesInput = this.querySelector('#overages-input')
		if (this.agent?.allow_overages !== undefined) {
			this.allowOverages = Boolean(this.agent.allow_overages)
			overagesInput.checked = this.allowOverages
		}
		overagesInput.onchange = e => {
			this.allowOverages = e.target.checked
		}
	}

	async loadInitialData () {
		try {
			if (!this.agent) {
				const agentRes = await request(`/api/agents/${this.agentId}`)
				this.agent = await agentRes.json()
			}
			if (this.agent?.plan) {
				this.selectedPlan = this.agent.plan
			}
			if (this.agent?.allow_overages !== undefined) {
				this.allowOverages = Boolean(this.agent.allow_overages)
				const overagesInput = this.querySelector('#overages-input')
				if (overagesInput) overagesInput.checked = this.allowOverages
			}
			const res = await request('/api/plans')
			this.plans = await res.json()
			this.renderPlans()
		} catch (err) {
			console.error('Failed to load initial data:', err)
			const container = this.querySelector('#plans-container')
			if (container) container.innerHTML = '<div class="small muted">Failed to load plan pricing.</div>'
		}
		const existingPhone = this.agent?.phone
		if (existingPhone) {
			this.numbers = [{
				phone_number: existingPhone,
				friendly_name: `${fmtPhone(existingPhone)} (Keep current number)`,
				locality: 'Current',
				region: this.agent?.status === 'canceled' ? 'Reserved' : 'Active'
			}]
			this.selectedNumber = existingPhone
			this.renderNumbers()
		} else {
			const defaultArea = '617'
			const areaInput = this.querySelector('#area-code-input')
			if (areaInput && !areaInput.value) {
				areaInput.value = defaultArea
				await this.searchNumbers(defaultArea)
			}
		}
	}

	async searchNumbers (areaCodeOverride) {
		const input = this.querySelector('#area-code-input')
		const code = (areaCodeOverride || input?.value || '').trim()
		if (!code || code.length !== 3) {
			state.log.alert('Please enter a 3-digit US area code')
			return
		}
		const container = this.querySelector('#numbers-container')
		const searchBtn = this.querySelector('#search-numbers-btn')
		searchBtn.disabled = true
		container.innerHTML = '<div class="small muted">Searching available numbers...</div>'
		try {
			const res = await request(`/api/phone-numbers?area_code=${encodeURIComponent(code)}&limit=10`)
			this.numbers = await res.json()
			this.renderNumbers()
		} catch (err) {
			console.error('Phone search failed:', err)
			container.innerHTML = `<div class="small muted" style="color:var(--text-negative,#db5d5d);">Error: ${err.message}</div>`
		} finally {
			searchBtn.disabled = false
		}
	}

	renderNumbers () {
		const container = this.querySelector('#numbers-container')
		if (!container) return
		container.innerHTML = ''
		if (!this.numbers || this.numbers.length === 0) {
			container.innerHTML = '<div class="small muted">No numbers available for this area code. Try another.</div>'
			this.selectedNumber = null
			this.updateCheckoutButton()
			return
		}
		if (!this.selectedNumber || !this.numbers.some(n => n.phone_number === this.selectedNumber)) {
			this.selectedNumber = this.numbers[0].phone_number
		}
		for (const n of this.numbers) {
			const label = document.createElement('label')
			label.className = 'row centerY tight pointer option'
			label.style.padding = '0.35rem 0.5rem'
			label.style.borderRadius = 'var(--button-border-radius)'
			const radio = document.createElement('input')
			radio.type = 'radio'
			radio.name = 'phone-selection'
			radio.value = n.phone_number
			radio.checked = n.phone_number === this.selectedNumber
			radio.onchange = () => {
				this.selectedNumber = n.phone_number
				this.updateCheckoutButton()
			}
			const span = document.createElement('span')
			span.className = 'bold'
			span.textContent = n.friendly_name || fmtPhone(n.phone_number)
			const loc = document.createElement('span')
			loc.className = 'small muted'
			loc.style.marginLeft = 'auto'
			loc.textContent = [n.locality, n.region].filter(Boolean).join(', ')
			label.appendChild(radio)
			label.appendChild(span)
			if (loc.textContent) label.appendChild(loc)
			container.appendChild(label)
		}
		this.updateCheckoutButton()
	}

	renderPlans () {
		const container = this.querySelector('#plans-container')
		if (!container) return
		container.innerHTML = ''
		if (!this.plans || this.plans.length === 0) {
			container.innerHTML = '<div class="small muted">No plans available.</div>'
			return
		}
		for (const plan of this.plans) {
			const label = document.createElement('label')
			label.className = 'row centerY spread tight pointer option'
			label.style.padding = '0.4rem 0.5rem'
			label.style.borderRadius = 'var(--button-border-radius)'
			const left = document.createElement('div')
			left.className = 'row centerY tight'
			const radio = document.createElement('input')
			radio.type = 'radio'
			radio.name = 'plan-selection'
			radio.value = plan.id
			radio.checked = plan.id === this.selectedPlan
			radio.onchange = () => {
				this.selectedPlan = plan.id
				this.updateCheckoutButton()
			}
			const name = document.createElement('span')
			name.className = 'bold'
			name.textContent = `${plan.name} ($${plan.monthly_price_dollars}/mo)`
			left.appendChild(radio)
			left.appendChild(name)
			const right = document.createElement('div')
			right.className = 'small muted'
			right.textContent = `${plan.included_interactions} interactions/mo ($${plan.overage_price_dollars.toFixed(2)}/ea over)`
			label.appendChild(left)
			label.appendChild(right)
			container.appendChild(label)
		}
		this.updateCheckoutButton()
	}

	updateCheckoutButton () {
		const btn = this.querySelector('#checkout-btn')
		if (btn) {
			btn.disabled = !this.selectedNumber || !this.selectedPlan || this.busy
		}
	}

	async proceedToCheckout () {
		if (!this.selectedNumber || !this.selectedPlan || this.busy) return
		const btn = this.querySelector('#checkout-btn')
		this.busy = true
		this.updateCheckoutButton()
		btn.textContent = 'Preparing Checkout...'
		try {
			const res = await request(`/api/agents/${this.agentId}/checkout`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					plan: this.selectedPlan,
					phone_number: this.selectedNumber,
					allow_overages: this.allowOverages,
					return_path: `/agents/${this.agentId}/plan`
				})
			})
			const data = await res.json()
			if (data.url) {
				window.location.href = data.url
			} else {
				throw new Error('Checkout session URL not returned')
			}
		} catch (err) {
			console.error('Checkout error:', err)
			state.log.alert(`Checkout failed: ${err.message}`)
			this.busy = false
			this.updateCheckoutButton()
			btn.textContent = 'Proceed to Checkout'
		}
	}
}

customElements.define('x-activation-modal', ActivationModal)
export default ActivationModal
