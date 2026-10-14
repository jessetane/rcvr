import hb from 'hyperbind'
import state from '../state.js'

class AgentsIndex extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column narrow top">
				<div class="content">
					<h1 id=title>My Agents</h1>
					<div id="index" class="column tight"></div>
				</div>
			</div>
		`
		state.addEventListener('change', this.render)
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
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
		if (agents?.value && agents.value.length === 1) {
			state.url.push(`/agents/${agents.value[0].id}`, true)
			return
		}
		hb(this, {
			'#index': {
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
