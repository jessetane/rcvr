import hb from 'hyperbind'
import state from '../state.js'
import { parseDate, fmtTime, fmtDob, fmtDuration, fmtPhone, fmtTermination, resolveTemplate, resolveFieldFallback, request } from '../util.js'
import '../field-editor/index.js'

class InteractionDetail extends HTMLElement {
	get currentAgentId () {
		return this.agentId || state.params.agentId
	}

	get currentInteractionId () {
		return this.interactionId || state.params.interactionId
	}

	get interaction () {
		const agentId = this.currentAgentId
		const interactionId = this.currentInteractionId
		const interactionKey = `interaction/${agentId}/${interactionId}`
		const data = state.data.load([interactionKey], this)
		return data[interactionKey]
	}

	connectedCallback () {
		this.innerHTML = `
			<div class="column centerY detail-header">
				<x-interaction-meta id=meta class=small></x-interaction-meta>
				<div class="row tight detail-actions wrap">
					<select id="claim-select" class="small"></select>
					<button id="resolve-toggle" class="small hidden"></button>
					<button id="nudge" class="small hidden">Nudge</button>
					<button id="delete" class="small negative">Delete</button>
				</div>
			</div>
			<div id="detail-rows" class="column">
				<div id="row-notes" class=detail-row>
					<label for="internal-notes">Internal Notes</label>
					<textarea id="internal-notes" rows=3></textarea>
					<button id="save-notes" class="small align-start">Save Notes</button>
				</div>
				<div id="dynamic-rows" class="row wrap"></div>
			</div>
			<div class="transcript-section">
				<div id=transcript-wrapper class="column">
					<div id=header class="row spread centerY">
						<span class="role agent">Agent</span>
						<span class="role user">Caller</span>
					</div>
					<div id="transcript" class="column tight"></div>
				</div>
			</div>
		`
		this.querySelector('#claim-select').onchange = async (e) => {
			const claimed_by = e.target.value || null
			await this.patchInteraction({ claimed_by })
		}
		this.querySelector('#resolve-toggle').onclick = async () => {
			const interaction = this.interaction?.value
			const resolved = !interaction.resolved_at
			await this.patchInteraction({ resolved })
		}
		this.querySelector('#nudge').onclick = async () => {
			if (!confirm('Are you sure you want to nudge this interaction?')) return
			const agentId = this.currentAgentId
			const interactionId = this.currentInteractionId
			const btn = this.querySelector('#nudge')
			if (btn.disabled) return
			btn.disabled = true
			try {
				const ok = await state.task('Nudging agent', async () => {
					await request(`/api/agents/${agentId}/interactions/${interactionId}/nudge`, { method: 'POST' })
					return true
				})
				if (!ok) return
				const interactionKey = `interaction/${agentId}/${interactionId}`
				const interactionsKey = `interactions/${agentId}`
				state.data.invalidate([interactionsKey, interactionKey])
				this.dispatchEvent(new Event('change'))
				this.render()
			} finally {
				btn.disabled = false
			}
		}
		this.querySelector('#save-notes').onclick = async () => {
			const internal_notes = this.querySelector('#internal-notes').value
			await this.patchInteraction({ internal_notes }, 'PATCH', 'Saving notes')
		}
		this.querySelector('#delete').onclick = async () => {
			if (!confirm('Are you sure you want to delete this interaction?')) return
			await this.patchInteraction(null, 'DELETE')
		}
		this.addEventListener('edit-field', (e) => {
			const { key, schema, value } = e.detail
			this.editField(key, schema, value)
		})
		this.querySelector('#dynamic-rows').addEventListener('click', (e) => {
			const valueEl = e.target.closest('.value.editable')
			if (!valueEl) return
			const rowEl = valueEl.closest('.detail-row')
			if (!rowEl || !rowEl.item) return
			const { key, schema, rawValue } = rowEl.item
			this.editField(key, schema, rawValue)
		})
		this.querySelector('#transcript').addEventListener('click', (e) => {
			if (e.target.closest('.tool-result')) return
			const toolEl = e.target.closest('.tool.has-result')
			if (!toolEl) return
			const resultEl = toolEl.querySelector('.tool-result')
			if (resultEl) {
				resultEl.classList.toggle('hidden')
				toolEl.classList.toggle('is-expanded')
			}
		})
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	async patchInteraction (updates, method = 'PATCH', label) {
		const agentId = this.currentAgentId
		const interactionId = this.currentInteractionId
		if (!label) label = method === 'DELETE' ? 'Deleting interaction' : 'Updating interaction'
		const ok = await state.task(label, async () => {
			await request(`/api/agents/${agentId}/interactions/${interactionId}`, {
				method,
				body: JSON.stringify(updates)
			})
			return true
		})
		if (!ok) return
		const interactionKey = `interaction/${agentId}/${interactionId}`
		const interactionsKey = `interactions/${agentId}`
		state.data.invalidate([interactionsKey])
		if (method === 'DELETE') {
			state.removeEventListener('change', this.render)
			state.data.unwatchSource(interactionKey)
			this.dispatchEvent(new Event('delete'))
			return
		}
		Object.assign(this.interaction?.value || {}, updates)
		this.dispatchEvent(new Event('change'))
		this.render()
	}

	render = () => {
		const agentId = this.currentAgentId
		const interactionId = this.currentInteractionId
		if (!agentId || !interactionId) return
		const agentKey = `agent/${agentId}`
		const interactionKey = `interaction/${agentId}/${interactionId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, interactionKey, membersKey], this)
		const agent = data[agentKey]?.value || {}
		const interaction = data[interactionKey]?.value || {}
		const members = data[membersKey]?.value || []
		let schema = {}
		try {
			schema = agent.schema ? JSON.parse(agent.schema) : {}
		} catch (e) {
			console.error('Failed to parse schema:', e)
		}
		const extractedData = interaction.extracted_data || {}
		const rawMessages = interaction.messages || []
		let transcriptItems = []
		let lastMsgTime = null
		let currentToolCluster = null
		function flushToolCluster () {
			if (!currentToolCluster || currentToolCluster.length === 0) return
			const clustersByOffset = new Map()
			for (const tool of currentToolCluster) {
				const offset = tool.time_offset_seconds != null ? tool.time_offset_seconds : 'default'
				if (!clustersByOffset.has(offset)) clustersByOffset.set(offset, [])
				clustersByOffset.get(offset).push(tool)
			}
			for (const [offset, tools] of clustersByOffset.entries()) {
				const isParallel = tools.length > 1
				for (const t of tools) {
					t.isParallel = isParallel
					t.batchLabel = isParallel ? '||' : ''
				}
			}
			transcriptItems.push({
				id: `cluster-${currentToolCluster[0].id}`,
				type: 'tool_cluster',
				tools: currentToolCluster
			})
			currentToolCluster = null
		}
		for (const m of rawMessages) {
			const parsedTime = parseDate(m.created_at)
			const msgTime = parsedTime && !isNaN(parsedTime.getTime()) ? parsedTime.getTime() : null
			if (msgTime) {
				if (!lastMsgTime || (msgTime - lastMsgTime >= 60 * 1000)) {
					flushToolCluster()
					transcriptItems.push({
						id: `time-${m.id}`,
						type: 'timestamp',
						text: fmtTime(m.created_at)
					})
				}
				lastMsgTime = msgTime
			}
			if (m.type === 'tool_call' || m.channel === 'tool') {
				const preview = m.tool_name || m.name || 'Tool'
				const detailParts = []
				const args = formatPayload(m.tool_args || m.args)
				if (args) detailParts.push(`Arguments:\n${args}`)
				const result = formatPayload(m.tool_result !== undefined ? m.tool_result : m.result)
				if (result) detailParts.push(`Result:\n${result}`)
				const toolItem = {
					id: m.id,
					type: 'tool_call',
					role: m.role || 'agent',
					channel: m.channel,
					preview,
					tool_details: detailParts.join('\n\n'),
					time_offset_seconds: m.time_offset_seconds
				}
				if (!currentToolCluster) currentToolCluster = []
				currentToolCluster.push(toolItem)
			} else {
				flushToolCluster()
				const isVoiceCallSms = (interaction.channel || 'voice') !== 'sms' && (m.channel || '').toLowerCase() === 'sms'
				const rawText = m.content || m.text || '…'
				transcriptItems.push({
					id: m.id,
					type: m.type || 'text',
					role: m.role || 'agent',
					channel: (m.channel || 'voice').toLowerCase(),
					isVoiceCallSms,
					text: rawText,
					media_url: m.media_url || null,
					media_type: m.media_type || null
				})
			}
		}
		flushToolCluster()
		const dynamicFields = Object.entries(schema)
			.filter(([key, schemaVal]) => schemaVal.detail_layout)
			.map(([key, schemaVal]) => {
				let value = extractedData[key]
				let displayValue = value
				if (schemaVal.source === 'termination_reason') {
					displayValue = fmtTermination(value)
				}
				if (displayValue === null || displayValue === undefined || displayValue === '') {
					displayValue = resolveFieldFallback(schemaVal, interaction, key)
				}
				if (displayValue === null || displayValue === undefined || displayValue === '') displayValue = '—'
				if (Array.isArray(displayValue)) displayValue = displayValue.join(', ') || '—'
				if (typeof displayValue === 'boolean') displayValue = displayValue ? 'Yes' : 'No'
				if (key.includes('dob') || key.includes('date')) displayValue = fmtDob(displayValue) || displayValue
				return {
					key,
					label: key.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()),
					value: displayValue,
					rawValue: value,
					layout: schemaVal.detail_layout,
					schema: schemaVal,
					editable: !schemaVal.source
				}
			})
		hb(this, {
			'#meta': { $prop: { interaction, members, schema, editable: true } },
			'#claim-select': {
				$list: {
					key: 'id',
					items: [{ id: '', display_name: 'Unclaimed' }, ...members],
					createElement: () => document.createElement('option'),
					each: (el, m) => {
						el.value = m.id
						el.textContent = m.display_name
					}
				},
				$prop: { value: interaction.claimed_by || '' }
			},
			'#resolve-toggle': {
				$text: interaction.resolved_at ? 'Unresolve' : 'Resolve',
				$class: {
					hidden: !interaction.claimed_by,
					negative: !!interaction.resolved_at
				}
			},
			'#nudge': {
				$class: {
					hidden: !(interaction.channel === 'sms' && interaction.is_latest)
				}
			},
			'#row-notes': {
				$class: { hidden: true }
			},
			'#internal-notes': {
				$prop: { value: interaction.internal_notes || '' }
			},
			'#dynamic-rows': {
				$class: { hidden: dynamicFields.length === 0 },
				$list: {
					key: 'key',
					items: dynamicFields,
					createElement: () => hb('<div class="detail-row"><label></label><div class="value"></div></div>'),
					each: (el, field) => {
						hb(el, {
							$class: { full: field.layout === 'full' },
							'label': field.label,
							'.value': {
								$text: field.value,
								$class: { editable: field.editable }
							}
						})
					}
				}
			},
			'#transcript': {
				$list: {
					key: 'id',
					items: transcriptItems,
					createElement: (item) => {
						if (item.type === 'timestamp') {
							return hb('<div class="timestamp small muted"></div>')
						}
						if (item.type === 'tool_cluster') {
							return hb('<div class="message tool-cluster row wrap tight"></div>')
						}
						return hb(`
							<div class=message>
								<div class=bubble>
									<span class="badge sms caps msg-sms-tag align-start hidden">SMS</span>
									<a class="media-link hidden" target="_blank" rel="noopener">
										<img class="media-img hidden" />
										<span class="media-file badge caps hidden"></span>
									</a>
									<span class=content></span>
								</div>
							</div>
						`)
					},
					each: (el, item) => {
						if (item.type === 'timestamp') {
							el.textContent = item.text
							return
						}
						if (item.type === 'tool_cluster') {
							hb(el, {
								$list: {
									key: 'id',
									items: item.tools,
									createElement: () => hb(`
										<div class="tool pill has-result">
											<div class="pill-header row centerY tight">
												<span class="tool-label">Tool</span>
												<span class=content></span>
												<span class="tool-batch-badge small muted hidden" title="Parallel"></span>
											</div>
											<pre class="tool-result hidden"></pre>
										</div>
									`),
									each: (pillEl, tool) => {
										hb(pillEl, {
											$class: {
												'has-result': !!tool.tool_details,
												'is-parallel': !!tool.isParallel
											},
											'.content': { $text: tool.preview },
											'.tool-batch-badge': {
												$class: { hidden: !tool.batchLabel },
												$text: tool.batchLabel || ''
											},
											'.tool-result': { $text: tool.tool_details || '' }
										})
									}
								}
							})
							return
						}
						const hasMedia = item.type === 'image' || !!item.media_url
						const isVisualImage = Boolean(item.media_url && (!item.media_type || item.media_type.startsWith('image/')))
						const isSms = item.channel === 'sms'
						const isUser = item.role === 'user'
						const fileTypeLabel = item.media_type ? item.media_type.split('/').pop().toUpperCase() : 'FILE'
						hb(el, {
							$class: {
								agent: !isUser,
								user: isUser,
								'is-sms': isSms,
								'has-media': hasMedia
							},
							'.msg-sms-tag': {
								$class: { hidden: !item.isVoiceCallSms }
							},
							'.media-link': {
								$class: { hidden: !item.media_url },
								$attr: { href: item.media_url || '#' }
							},
							'.media-img': {
								$class: { hidden: !isVisualImage },
								$attr: {
									src: isVisualImage ? (item.media_url || '') : '',
									alt: item.text || 'Attached image'
								}
							},
							'.media-file': {
								$class: { hidden: !item.media_url || isVisualImage },
								$text: `Open ${fileTypeLabel} ↗`
							},
							'.content': {
								$text: item.text || '…'
							}
						})
					}
				}
			}
		})
	}

	editField (key, schema, currentValue) {
		const editor = document.createElement('x-field-editor')
		editor.fieldKey = key
		editor.schema = schema
		editor.currentValue = currentValue
		editor.onSave = async (newValue) => {
			await this.patchInteraction({ extracted_data: { [key]: newValue } })
		}
		document.body.appendChild(editor)
	}
}

customElements.define('x-interaction-detail', InteractionDetail)
export default InteractionDetail

function formatPayload (val) {
	if (val == null || val === '' || val === '{}') return ''
	try {
		const parsed = typeof val === 'string' ? JSON.parse(val) : val
		if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
			return JSON.stringify(parsed, null, 2)
		}
		if (typeof parsed === 'string') return parsed
	} catch (e) {}
	return String(val)
}
