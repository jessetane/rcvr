import hb from 'hyperbind'
import state from '../state.js'
import { fmtTime, fmtDuration, fmtPhone } from '../util.js'

class InteractionMeta extends HTMLElement {
	set interaction (val) {
		this._interaction = val
		this.render()
	}

	get interaction () {
		return this._interaction
	}

	set members (val) {
		this._members = val
		this.render()
	}

	set schema (val) {
		this._schema = val
		this.render()
	}

	get schema () {
		return this._schema
	}

	set editable (val) {
		this._editable = val
		this.render()
	}

	get editable () {
		return this._editable
	}

	connectedCallback () {
		this.innerHTML = `
			<div class="row wrap centerY tightY">
				<div id=left class="row wrap centerY tightY">
					<div id=category class="category caps bold"></div>
					<a id=caller class=pre></a>
					<a id=permalink>🔗</a>
					<div id=status class="row tight centerY">
						<div id=test class="badge caps" title="Test Interaction" style="background:#555;color:#fff;font-weight:bold;">Test</div>
						<div id=channel class="badge caps" title="Channel"></div>
						<div id=resolved class="badge resolved caps" title="Resolved">Resolved</div>
						<div id=claimed class="badge claimed caps" title="Claimed"></div>
					</div>
				</div>
				<div id=right class="row tight muted">
					<div id=date></div>
					<div id=bullet>&bull;</div>
					<div id=duration></div>
				</div>
			</div>
		`
		this.querySelector('#permalink').onclick = () => {
			document.querySelector('x-modal')?.close()
		}
		this.querySelector('#category').onclick = (e) => {
			if (!this.editable) return
			const schema = this._schema || {}
			const categoryFieldEntry = Object.entries(schema).find(([key, schemaVal]) => schemaVal.role === 'category')
			if (!categoryFieldEntry || categoryFieldEntry[1].source) return
			e.stopPropagation()
			const i = this._interaction
			this.dispatchEvent(new CustomEvent('edit-field', {
				detail: {
					key: categoryFieldEntry[0],
					schema: categoryFieldEntry[1],
					value: i?.extracted_data?.[categoryFieldEntry[0]]
				},
				bubbles: true,
				composed: true
			}))
		}
		this.render()
	}

	render () {
		if (!this._interaction) return
		const i = this._interaction
		const parts = state.url.pathname.split('/')
		const agentId = parts[2]
		const claimant = this._members?.find(m => m.id === i.claimed_by)
		const initials = claimant ? claimant.display_name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2) : ''
		const isModal = this.closest('x-modal') || this.closest('x-tray')
		const schema = this._schema || {}
		let categoryText = ''
		let categoryColor = ''
		const categoryFieldEntry = Object.entries(schema).find(([key, schemaVal]) => schemaVal.role === 'category')
		let categoryHasSource = false
		if (categoryFieldEntry) {
			const [categoryKey, categorySchema] = categoryFieldEntry
			categoryHasSource = !!categorySchema.source
			const extractedValue = i.extracted_data?.[categoryKey]
			if (extractedValue) {
				const option = categorySchema.options?.find(o => o.value === extractedValue)
				categoryText = option ? option.label : extractedValue
				categoryColor = option ? option.color : ''
			}
		}
		const isEditable = (this.editable || this._editable || false) && !categoryHasSource
		const isSms = i.channel === 'sms'
		const isLiveVoice = (i.channel || 'voice') === 'voice' && i.duration_seconds == null
		const hasDuration = !!i.duration_seconds || isLiveVoice
		hb(this, {
			'#caller': {
				$text: i.caller_phone,
				$attr: { href: `tel:${i.caller_phone}` },
				$class: { hidden: !i.caller_phone },
			},
			'#permalink': {
				$class: { hidden: !isModal },
				$attr: { href: `/agents/${agentId}/interactions/${i.id}` }
			},
			'#category': {
				$class: { hidden: !categoryText, editable: isEditable },
				$text: categoryText,
				$attr: { style: categoryColor ? `color: ${categoryColor}` : '' }
			},
			'#channel': {
				$class: { sms: isSms, hidden: !isSms },
				$text: 'SMS'
			},
			'#test': {
				$class: { hidden: i.billable !== 0 }
			},
			'#status': {
				$class: { hidden: !i.resolved_at && !i.claimed_by && !isSms && i.billable !== 0 }
			},
			'#resolved': {
				$class: { hidden: !i.resolved_at }
			},
			'#claimed': {
				$class: { hidden: !i.claimed_by || i.resolved_at }, // Hide claimed if resolved
				$text: initials,
				$attr: { title: claimant?.display_name ? `Claimed by ${claimant.display_name}` : 'Claimed' }
			},
			'#date': fmtTime(i.created_at),
			'#bullet': { $class: { hidden: !hasDuration } },
			'#duration': {
				$text: isLiveVoice ? 'In call' : (i.duration_seconds ? fmtDuration(i.duration_seconds) : ''),
				$class: { hidden: !hasDuration }
			}
		})
	}
}

customElements.define('x-interaction-meta', InteractionMeta)
