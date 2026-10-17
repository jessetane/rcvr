import hb from 'hyperbind'
import state from '../state.js'
import Modal from '../modal/index.js'
import { parseDate, fmtTime, fmtDuration, fmtPhone, fmtTermination, resolveTemplate, resolveFieldFallback } from '../util.js'
import '../interaction-detail/index.js'

class InteractionsIndex extends HTMLElement {
	constructor () {
		super()
	}

	connectedCallback () {
		this.innerHTML = `
			<div id="list-view" class="column top">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<h1 id=title>Interactions</h1>
				<div id=controls class="row tightX">
					<div id="search-wrapper" class="row wrap tight small muted centerY">
						<div class="column tight centerY">
							<label for="search">Search</label>
							<input type="text" id="search" placeholder="Search interactions..." autocomplete=off class=small>
						</div>
					</div>
					<div id="filters" class="row wrap tight small muted centerY">
						<div class="column tight centerY">
							<label for="filter-channel">Channel</label>
							<select id="filter-channel" class="small">
								<option value="all">All</option>
								<option value="voice">Voice</option>
								<option value="sms">SMS</option>
							</select>
						</div>
						<div class="column tight centerY">
							<label for="filter-assignment">Assignment</label>
							<select id="filter-assignment" class="small">
								<option value="all">All</option>
								<option value="mine">Mine</option>
								<option value="unassigned">Unassigned</option>
							</select>
						</div>
						<div class="column tight centerY">
							<label for="filter-status">Status</label>
							<select id="filter-status" class="small">
								<option value="all">All</option>
								<option value="active">Active</option>
								<option value="resolved">Resolved</option>
							</select>
						</div>
						<div class="column tight centerY">
							<label for="sort">Sort</label>
							<select id="sort" class="small">
								<option value="newest">Newest</option>
								<option value="oldest">Oldest</option>
							</select>
						</div>
					</div>
				</div>
				<div id=index-header class="row tight small caps muted"></div>
				<div id=index class="column tight"></div>
			</div>
		`
		this.querySelector('#search').addEventListener('input', e => {
			this.q = e.target.value.trim()
			if (this.q) {
				clearTimeout(this.searchTimer)
				this.searchTimer = setTimeout(this.onsearch, 300)
			} else {
				this.searchResults = null
				this.render()
			}
		})
		this.querySelector('#filter-channel').addEventListener('change', e => {
			state.url.query({ channel: e.target.value })
		})
		this.querySelector('#filter-assignment').addEventListener('change', e => {
			state.url.query({ assignment: e.target.value })
		})
		this.querySelector('#filter-status').addEventListener('change', e => {
			state.url.query({ status: e.target.value })
		})
		this.querySelector('#sort').addEventListener('change', e => {
			state.url.query({ sort: e.target.value })
		})
		this.querySelector('#index').addEventListener('click', e => {
			const row = e.target.closest('.index-row')
			if (!row || e.target.nodeName === 'A') return
			const i = row.item
			state.url.query({ interaction: i.id, test: null })
		})
		this.onTrayClose = () => {
			if (state.url.params?.interaction) {
				state.url.query({ interaction: null })
			}
		}
		state.tray.addEventListener('close', this.onTrayClose)
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
		state.tray.removeEventListener('close', this.onTrayClose)
		if (state.tray.classList.contains('show') && state.tray.inner?.querySelector('x-interaction-detail')) {
			state.tray.close()
		}
		this.currentInteractionId = null
	}

	onsearch = async () => {
		const agentId = this.agentId || state.params.agentId
		const res = await fetch(`/api/agents/${agentId}/interactions/search?q=${encodeURIComponent(this.q)}`)
		this.searchResults = await res.json()
		this.render()
	}

	render = () => {
		const agentId = this.agentId || state.params.agentId
		if (!agentId) return
		const interactionId = state.url.params?.interaction
		const assignment = state.url.params?.assignment || 'all'
		const status = state.url.params?.status || 'all'
		const channel = state.url.params?.channel || 'all'
		const sort = state.url.params?.sort || 'newest'
		if (interactionId) {
			const existingDetail = state.tray.inner?.querySelector('x-interaction-detail')
			if (!state.tray.classList.contains('show') || !existingDetail || this.currentInteractionId !== interactionId) {
				const detail = document.createElement('x-interaction-detail')
				detail.interactionId = interactionId
				this.currentInteractionId = interactionId
				state.tray.content = detail
				detail.addEventListener('delete', () => {
					if (this.searchResults) this.onsearch()
					state.tray.close()
					this.render()
				})
				detail.addEventListener('change', () => {
					if (this.searchResults) this.onsearch()
					this.render()
				})
			}
		} else {
			if (state.tray.classList.contains('show') && state.tray.inner?.querySelector('x-interaction-detail')) {
				state.tray.close()
			}
			this.currentInteractionId = null
		}
		const agentKey = `agent/${agentId}`
		const interactionsKey = `interactions/${agentId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, interactionsKey, membersKey, 'account'], this)
		const { account } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const user = account?.value?.user
		const agent = data[agentKey]?.value
		let interactions = this.searchResults || data[interactionsKey]?.value || []
		const members = data[membersKey]?.value || []
		const myMembership = members.find(m => m.id === user?.id)
		if (!account?.loading && !data[membersKey]?.loading && !myMembership) {
			state.url.push('/agents', true)
			return
		}
		const isAdmin = myMembership?.role === 'admin'
		const isStaff = myMembership?.role === 'staff'
		if (channel === 'voice') {
			interactions = interactions.filter(i => !i.channel || i.channel === 'voice')
		} else if (channel === 'sms') {
			interactions = interactions.filter(i => i.channel === 'sms')
		}
		if (assignment === 'mine') {
			interactions = interactions.filter(i => i.claimed_by === user?.id)
		} else if (assignment === 'unassigned') {
			interactions = interactions.filter(i => !i.claimed_by)
		}
		if (status === 'active') {
			interactions = interactions.filter(i => !i.resolved_at)
		} else if (status === 'resolved') {
			interactions = interactions.filter(i => i.resolved_at)
		}
		// Sort
		interactions = [...interactions].sort((a, b) => {
			const da = parseDate(a.created_at)?.getTime() || 0
			const db = parseDate(b.created_at)?.getTime() || 0
			return sort === 'newest' ? db - da : da - db
		})
		const phone = agent?.phone || ''
		const agentName = agent?.name || 'Agent'
		let schema = {}
		try {
			schema = agent?.schema ? JSON.parse(agent.schema) : {}
		} catch (e) {
			console.error('Failed to parse schema:', e)
		}
		const indexFields = Object.entries(schema)
			.filter(([key, schemaVal]) => schemaVal.index_position !== undefined)
			.sort((a, b) => a[1].index_position - b[1].index_position)
			.map(([key, schemaVal]) => ({
				key,
				label: key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()),
				layout: schemaVal.index_layout || 'auto',
				source: schemaVal.source,
				schema: schemaVal,
				fallback: schemaVal.fallback
			}))
		hb(this, {
			'#agent-name': agentName,
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#filter-channel': { $prop: { value: channel } },
			'#filter-assignment': { $prop: { value: assignment } },
			'#filter-status': { $prop: { value: status } },
			'#sort': { $prop: { value: sort } },
			'#index-header': {
				$class: { hidden: true },
				$list: {
					key: 'key',
					items: indexFields,
					createElement: () => hb('<div class="index-header-field"></div>'),
					each: (el, field) => {
						hb(el, {
							$text: field.label,
							$attr: { 'data-layout': field.layout }
						})
					}
				}
			},
			'#index': {
				$list: {
					key: 'id',
					items: interactions,
					empty: 'No interactions yet',
					createElement: () => hb(`
						<div class="index-row column">
							<x-interaction-meta id=meta class=small></x-interaction-meta>
							<div id="index-fields" class="row tight"></div>
						</div>
					`),
					each: (el, i) => {
						const extractedData = i.extracted_data || {}
						hb(el, {
							'#meta': { $prop: { interaction: i, members, schema } },
							'#index-fields': {
								$list: {
									key: 'key',
									items: indexFields,
									createElement: () => hb(`
										<div class="index-field detail-row">
											<div class="index-field-value"></div>
										</div>
									`),
									each: (fieldEl, field) => {
										let value = extractedData[field.key]
										if (field.source === 'termination_reason') {
											if (value) value = fmtTermination(value)
										}
										if (value === null || value === undefined || value === '') {
											value = resolveFieldFallback(field.schema || field, i, field.key)
										}
										if (value === null || value === undefined || value === '') value = '—'
										if (Array.isArray(value)) value = value.join(', ') || '—'
										if (typeof value === 'boolean') value = value ? 'Yes' : 'No'
										hb(fieldEl, {
											$attr: { 'data-layout': field.layout },
											'.index-field-value': value
										})
									}
								}
							}
						})
					}
				}
			}
		})
	}
}

customElements.define('x-interactions-index', InteractionsIndex)
