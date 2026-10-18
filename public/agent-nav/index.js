import hb from 'hyperbind'
import state from '../state.js'
import { fmtPhone } from '../util.js'
import '../agent-test/index.js'

class AgentNav extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div id=breadcrumb class="row tight centerY small">
				<a id=agents-back href=/agents>← All Agents</a>
			</div>
			<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
			<div id=switchboard class="row wrap">
				<a id=phone></a>
				<div id=tabs class="row wrap">
					<a id=interactions-link>Interactions</a>
					<a id=team-link>Team</a>
					<a id=notes-link>Notes</a>
					<a id=settings-link>Settings</a>
					<a id=plan-link>Plan</a>
				</div>
			</div>
		`
		this.querySelector('#phone').addEventListener('click', this.onPhoneClick)
		state.tray.addEventListener('close', this.onTrayClose)
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		this.querySelector('#phone')?.removeEventListener('click', this.onPhoneClick)
		state.tray.removeEventListener('close', this.onTrayClose)
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
		if (state.tray.classList.contains('show') && state.tray.inner?.querySelector('x-agent-test')) {
			state.tray.close()
		}
	}

	onPhoneClick = (evt) => {
		evt.preventDefault()
		const isTestOpen = Boolean(state.url.params?.test)
		state.url.query({
			test: isTestOpen ? null : '1',
			interaction: null
		})
	}

	onTrayClose = () => {
		if (state.url.params?.test) {
			state.url.query({ test: null })
		}
	}

	render = () => {
		const pathname = state.url.pathname
		const agentId = state.params.agentId
		if (!agentId) return
		const isTestOpen = Boolean(state.url.params?.test)
		if (isTestOpen) {
			const existingTest = state.tray.inner?.querySelector('x-agent-test')
			if (!state.tray.classList.contains('show') || !existingTest || existingTest.agentId !== agentId) {
				const testEl = document.createElement('x-agent-test')
				testEl.agentId = agentId
				state.tray.content = testEl
			}
		} else if (state.tray.classList.contains('show') && state.tray.inner?.querySelector('x-agent-test')) {
			state.tray.close()
		}
		const agentKey = `agent/${agentId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, membersKey, 'account'], this)
		const agent = data[agentKey]?.value
		const members = data[membersKey]?.value || []
		const account = data.account?.value
		const myMembership = members.find(m => m.id === account?.user?.id)
		const isAdmin = myMembership?.role === 'admin'
		const isStaff = myMembership?.role === 'staff'
		const isLive = Boolean(agent?.phone && agent?.status !== 'sandbox' && agent?.status !== 'canceled')
		const phone = agent?.phone ? fmtPhone(agent.phone) : '(555) 000-0000'
		const isTeam = pathname === `/agents/${agentId}/team`
		const isNotes = pathname === `/agents/${agentId}/notes`
		const isSettings = pathname === `/agents/${agentId}/settings`
		const isPlan = pathname === `/agents/${agentId}/plan`
		const isInteractions = !isTeam && !isNotes && !isSettings && !isPlan
		hb(this, {
			'#agent-name': agent?.name || 'Agent',
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#phone': {
				$class: {
					bold: isTestOpen,
					live: isLive,
					sandbox: !isLive
				},
				$attr: {
					href: `${pathname}?test=1`,
					title: 'Open Phone & Test Console'
				},
				$text: phone
			},
			'#interactions-link': {
				$class: { bold: isInteractions },
				$attr: { href: `/agents/${agentId}` }
			},
			'#team-link': {
				$class: {
					bold: isTeam,
					hidden: !isAdmin && !isStaff
				},
				$attr: { href: `/agents/${agentId}/team` }
			},
			'#notes-link': {
				$class: {
					bold: isNotes,
					hidden: !isAdmin && !isStaff
				},
				$attr: { href: `/agents/${agentId}/notes` }
			},
			'#settings-link': {
				$class: {
					bold: isSettings,
					hidden: !isAdmin
				},
				$attr: { href: `/agents/${agentId}/settings` }
			},
			'#plan-link': {
				$class: {
					bold: isPlan,
					hidden: !isAdmin
				},
				$attr: { href: `/agents/${agentId}/plan` }
			}
		})
	}
}

customElements.define('x-agent-nav', AgentNav)
