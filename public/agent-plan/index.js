import hb from 'hyperbind'
import state from '../state.js'
import { request } from '../util.js'
import '../agent-activation/index.js'

class AgentPlan extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column top">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<h1 id="title">Plan</h1>
				<div id="billing-section" class="settings-section column tight">
					<div id="billing-status-box" class="row spread centerY wrap tight" style="padding:0.75rem 1rem; border:1px solid var(--border); border-radius:var(--button-border-radius); background:var(--input-bg);">
						<div class="column tight">
							<div class="row centerY tight">
								<span id="billing-plan-badge" class="badge caps">Starter</span>
								<span id="billing-status-text" class="bold">Active</span>
							</div>
							<div id="billing-period-text" class="small muted">Billing period active</div>
							<div id="billing-payer-text" class="small muted hidden"></div>
						</div>
						<div class="row centerY tight">
							<button type="button" id="billing-activate-btn" class="positive short hidden">Activate Phone Number</button>
							<button type="button" id="billing-portal-btn" class="short hidden">Manage Payment & Invoices</button>
							<button type="button" id="billing-takeover-btn" class="short hidden">Take Over Billing</button>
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
		this.addEventListener('click', this.onclick)
		this.addEventListener('change', this.onchange)
		state.addEventListener('change', this.render)
		this.render()
	}

	get currentAgentId () {
		return this.agentId || state.params.agentId
	}

	disconnectedCallback () {
		this.removeEventListener('click', this.onclick)
		this.removeEventListener('change', this.onchange)
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	onchange = evt => {
		if (evt.target.id === 'settings-allow-overages') {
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

	onclick = async evt => {
		if (evt.target.id === 'billing-activate-btn') {
			this.openActivationModal('activate')
		} else if (evt.target.id === 'billing-takeover-btn') {
			this.openActivationModal('takeover')
		} else if (evt.target.id === 'billing-portal-btn') {
			this.openBillingPortal()
		} else if (evt.target.id === 'delete-agent-btn') {
			this.confirmDeleteAgent()
		}
	}

	openActivationModal (mode = 'activate') {
		const agentId = this.currentAgentId
		const modal = document.createElement('x-activation-modal')
		modal.agentId = agentId
		modal.mode = mode
		document.body.appendChild(modal)
	}

	openBillingPortal = async () => {
		const agentId = this.currentAgentId
		await state.task('Opening billing portal', async () => {
			const res = await request(`/api/agents/${agentId}/billing-portal`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ return_path: `/agents/${agentId}/plan` })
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

	render = () => {
		const agentId = this.currentAgentId
		const agentKey = `agent/${agentId}`
		const membersKey = `members/${agentId}`
		const usageKey = `usage/${agentId}`
		const data = state.data.load([agentKey, membersKey, usageKey, 'account'], this)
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
		const usageData = data[usageKey]?.value
		const isCanceled = agent?.status === 'canceled'
		const isPastDue = agent?.status === 'past_due'
		const isSandbox = !agent?.phone || agent?.status === 'sandbox'
		const canActivate = isSandbox || isCanceled
		const hasBillingAccount = !isSandbox && !isCanceled && Boolean(agent?.stripe_customer_id)
		const isBillingOwner = usageData?.is_billing_owner !== undefined
			? Boolean(usageData.is_billing_owner)
			: Boolean(user?.stripe_customer_id && user.stripe_customer_id === agent?.stripe_customer_id)
		const billingName = usageData?.billing_name || ''
		const billingEmail = usageData?.billing_email || ''
		let payerText = ''
		if (hasBillingAccount && (billingName || billingEmail)) {
			const label = billingName && billingEmail && billingName !== billingEmail
				? `${billingName} (${billingEmail})`
				: (billingEmail || billingName)
			payerText = isBillingOwner ? `Billed to you (${label})` : `Billed to ${label}`
		}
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
			'#billing-plan-badge': {
				$text: agent?.plan ? agent.plan.toUpperCase() : 'STARTER'
			},
			'#billing-status-text': {
				$text: isCanceled ? 'CANCELED (GRACE PERIOD)' : (isPastDue ? 'PAST DUE' : (isSandbox ? 'SANDBOX' : 'ACTIVE'))
			},
			'#billing-period-text': {
				$text: periodText
			},
			'#billing-payer-text': {
				$class: { hidden: !payerText },
				$text: payerText
			},
			'#billing-activate-btn': {
				$class: { hidden: !canActivate },
				$text: isCanceled ? 'Re-Activate Subscription' : 'Activate Phone Number'
			},
			'#billing-portal-btn': {
				$class: { hidden: !hasBillingAccount || !isBillingOwner }
			},
			'#billing-takeover-btn': {
				$class: { hidden: !hasBillingAccount || isBillingOwner }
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
	}
}

customElements.define('x-agent-plan', AgentPlan)
export default AgentPlan
