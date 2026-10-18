import hb from 'hyperbind'
import state from '../state.js'
import '../interaction-detail/index.js'

class InteractionSingle extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column top narrow">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<div class="row spread centerY wrap tight">
					<h1 id=title>Interaction detail</h1>
					<a id=back-to-interactions class="button short small">← Back to Interactions</a>
				</div>
				<x-interaction-detail id="detail-view"></x-interaction-detail>
			</div>
		`
		this.detail = this.querySelector('x-interaction-detail')
		this.detail.addEventListener('delete', () => {
			const agentId = state.params.agentId
			state.url = `/agents/${agentId}`
		})
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	render = () => {
		const agentId = state.params.agentId
		const agentKey = `agent/${agentId}`
		const data = state.data.load([agentKey, 'account'], this)
		const { account } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		if (!data[agentKey]?.loading && data[agentKey]?.error) {
			state.url.push('/agents', true)
			return
		}
		const agent = data[agentKey]?.value
		hb(this, {
			'#agent-name': agent?.name || 'Agent',
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#back-to-interactions': { $attr: { href: `/agents/${agentId}` } }
		})
		this.detail.render()
	}
}

customElements.define('x-interaction-single', InteractionSingle)
