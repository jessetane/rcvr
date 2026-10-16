import hb from 'hyperbind'
import state from '../state.js'
import { fmtPhone } from '../util.js'

class AgentNav extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="row wrap centerY">
				<a id=phone></a>
				<a id=interactions-link>Interactions</a>
				<a id=test-link>Test</a>
				<a id=team-link>Team</a>
				<a id=notes-link>Notes</a>
				<a id=settings-link>Settings</a>
			</div>
		`
		state.addEventListener('change', this.render)
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
	}

	render = () => {
		const pathname = state.url.pathname
		const agentId = this.agentId || state.url.routeParams?.agentId || pathname.split('/')[2]
		if (!agentId) return
		const agentKey = `agent/${agentId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, membersKey, 'account'], this)
		const agent = data[agentKey]?.value
		const members = data[membersKey]?.value || []
		const account = data.account?.value
		const myMembership = members.find(m => m.id === account?.user?.id)
		const isAdmin = myMembership?.role === 'admin'
		const isStaff = myMembership?.role === 'staff'
		const phone = agent?.phone ? fmtPhone(agent.phone) : ''
		const isTeam = pathname === `/agents/${agentId}/team`
		const isNotes = pathname === `/agents/${agentId}/notes`
		const isSettings = pathname === `/agents/${agentId}/settings`
		const isTest = pathname === `/agents/${agentId}/test`
		const isInteractions = !isTeam && !isNotes && !isSettings && !isTest
		hb(this, {
			'#phone': {
				$class: { hidden: !phone },
				$attr: { href: `tel:${agent?.phone || phone}` },
				$text: phone
			},
			'#interactions-link': {
				$class: { bold: isInteractions },
				$attr: { href: `/agents/${agentId}` }
			},
			'#test-link': {
				$class: { bold: isTest },
				$attr: { href: `/agents/${agentId}/test` }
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
			}
		})
	}
}

customElements.define('x-agent-nav', AgentNav)
