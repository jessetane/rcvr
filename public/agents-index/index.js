import hb from 'hyperbind'
import state from '../state.js'

class AgentsIndex extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column narrow top">
				<div class="content">
					<div class="row spread centerY wrap tight" style="margin-bottom:1rem;">
						<h1 id=title>My Agents</h1>
						<a href="/agents/new" class="button positive short">+ New Agent</a>
					</div>
					<div id="empty-state" class="column tight hidden" style="padding:1.5rem; text-align:center; border:1px dashed var(--border); border-radius:var(--button-border-radius);">
						<div class="bold">No agents yet</div>
						<div class="small muted" style="margin-bottom:0.75rem;">Create your first voice & SMS agent in seconds using a starter template.</div>
						<a href="/agents/new" class="button positive short align-center" style="align-self:center;">Create Your First Agent</a>
					</div>
					<div id="index" class="column tight"></div>
				</div>
			</div>
		`
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	render = () => {
		const initialData = state.data.load(['account', 'agents'], this)
		const { account, agents } = initialData
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const agentsList = agents?.value || []
		const memberSources = agentsList.map(a => `members/${a.id}`)
		const data = state.data.load(['account', 'agents', ...memberSources], this)
		const isEmpty = !agents?.loading && agentsList.length === 0
		hb(this, {
			'#empty-state': {
				$class: { hidden: !isEmpty }
			},
			'#index': {
				$class: { hidden: isEmpty },
				$list: {
					key: 'id',
					items: agentsList,
					createElement: () => hb(`<a class="button row">
	<div id=left class="column tight">
		<h3 id="name"></h3>
		<div id="description" class="small muted"></div>
	</div>
	<div id=right class="column tight">
		<div id=member-count></div>
		<div class="small muted">members on-call</div>
	</div>
</a>`),
					each: (el, agent) => {
						el.href = `/agents/${agent.id}`
						const members = data[`members/${agent.id}`]?.value
						const membersOnCall = members ? members.filter(m => m.on_call).length : 0
						const membersTotal = members ? members.length : 0
						hb(el, {
							'#name': agent.name,
							'#description': agent.description,
							'#member-count': members
								? `${membersOnCall} / ${membersTotal}`
								: '...',
						})
					}
				}
			}
		})
	}
}

customElements.define('x-agents-index', AgentsIndex)
