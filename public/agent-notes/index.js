import hb from 'hyperbind'
import state from '../state.js'
import Modal from '../modal/index.js'
import { request, parseDate, fmtPhone } from '../util.js'

function formatRemainingTime (ts, maxAgeSeconds) {
	const date = parseDate(ts)
	if (!date || isNaN(date.getTime())) return ''
	const expiresAt = date.getTime() + (maxAgeSeconds * 1000)
	const remainingMs = expiresAt - Date.now()
	if (remainingMs <= 0) return 'expired'
	const remainingSec = Math.floor(remainingMs / 1000)
	if (remainingSec >= 86400) {
		const days = Math.ceil(remainingSec / 86400)
		return `expires in ${days} day${days > 1 ? 's' : ''}`
	}
	if (remainingSec >= 3600) {
		const hours = Math.ceil(remainingSec / 3600)
		return `expires in ${hours} hour${hours > 1 ? 's' : ''}`
	}
	if (remainingSec >= 60) {
		const minutes = Math.ceil(remainingSec / 60)
		return `expires in ${minutes} minute${minutes > 1 ? 's' : ''}`
	}
	return 'expires in <1 minute'
}

class AgentNotes extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column narrow top">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<h1 id=title>Notes</h1>
				<form id="creation-card" class="column">
					<textarea id="note-content" placeholder="Add a note or pre-approval for callers..." rows="2" maxlength="365"></textarea>
					<div class="row spread centerY wrap tight">
						<div class="row centerY tight">
							<label for="note-ttl" class="small muted">TTL:</label>
							<select id="note-ttl" class="small">
								<option value="86400">1 day</option>
								<option value="259200">3 days</option>
								<option value="604800" selected>7 days</option>
								<option value="1209600">14 days</option>
								<option value="2592000">30 days</option>
							</select>
						</div>
						<button id="add-note" type="submit" class="positive short">Add Note</button>
					</div>
				</form>
				<div id="notes-container" class="column tight">
					<div id="empty-notes" class="small muted">No active notes.</div>
					<div id="index" class="column tight"></div>
				</div>
			</div>
		`
		this.textarea = this.querySelector('#note-content')
		this.textarea?.addEventListener('keydown', this.handleKeydown)
		this.querySelector('#creation-card').addEventListener('submit', this.handleSubmit)
		this.addEventListener('click', this.handleClick)
		state.addEventListener('change', this.render)
	}

	disconnectedCallback () {
		this.textarea?.removeEventListener('keydown', this.handleKeydown)
		this.removeEventListener('click', this.handleClick)
		state.removeEventListener('change', this.render)
	}

	handleKeydown = (evt) => {
		if (evt.key === 'Enter' && !evt.shiftKey) {
			evt.preventDefault()
			this.querySelector('#creation-card').requestSubmit()
		}
	}

	get currentAgentId () {
		return this.agentId || state.url.routeParams?.agentId || state.url.pathname.split('/')[2]
	}

	handleSubmit = async (evt) => {
		evt.preventDefault()
		if (this.busy) return
		const agentId = this.currentAgentId
		const textarea = this.querySelector('#note-content')
		const select = this.querySelector('#note-ttl')
		const content = textarea?.value?.trim()
		if (!content) return
		const max_age_seconds = Number(select?.value) || 604800
		this.busy = true
		this.render()
		try {
			const ok = await state.task('Adding note', async () => {
				await request(`/api/agents/${agentId}/notes`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ content, max_age_seconds })
				})
				return true
			})
			if (ok) {
				if (textarea) textarea.value = ''
				state.data.invalidate(`notes/${agentId}`)
				state.change()
			}
		} finally {
			this.busy = false
			this.render()
		}
	}

	handleClick = async (evt) => {
		const target = evt.target
		if (target.id === 'edit') {
			const row = target.closest('.index-row')
			const note = row?.item
			if (note) this.showEditModal(note)
			return
		}
		if (target.id !== 'delete') return
		if (this.busy) return
		const row = target.closest('.index-row')
		const note = row?.item
		if (!note) return
		const agentId = this.currentAgentId
		if (!confirm('Are you sure you want to delete this note?')) return
		this.busy = true
		this.render()
		try {
			const ok = await state.task('Deleting note', async () => {
				await request(`/api/agents/${agentId}/notes/${note.id}`, { method: 'DELETE' })
				return true
			})
			if (ok) {
				state.data.invalidate(`notes/${agentId}`)
				state.change()
			}
		} finally {
			this.busy = false
			this.render()
		}
	}

	showEditModal = (note) => {
		const agentId = this.currentAgentId
		const modal = new Modal()
		modal.content = hb(`
			<div class="column narrow">
				<h2>Edit Note</h2>
				<form id="edit-note-form" class="column">
					<textarea id="edit-content" rows="3" maxlength="365" required></textarea>
					<div class="row spread centerY wrap tight">
						<div class="row centerY tight">
							<label for="edit-ttl" class="small muted">TTL:</label>
							<select id="edit-ttl" class="small">
								<option value="86400">1 day</option>
								<option value="259200">3 days</option>
								<option value="604800">7 days</option>
								<option value="1209600">14 days</option>
								<option value="2592000">30 days</option>
							</select>
						</div>
						<button type="submit" class="positive short">Save Changes</button>
					</div>
				</form>
			</div>
		`)
		const textarea = modal.content.querySelector('#edit-content')
		const select = modal.content.querySelector('#edit-ttl')
		const form = modal.content.querySelector('#edit-note-form')
		const submitBtn = form.querySelector('button[type="submit"]')
		textarea.value = note.content || ''
		if (note.max_age_seconds) {
			select.value = String(note.max_age_seconds)
			if (!select.value) {
				const opt = document.createElement('option')
				opt.value = String(note.max_age_seconds)
				opt.textContent = `${Math.round(note.max_age_seconds / 86400)} days`
				opt.selected = true
				select.appendChild(opt)
			}
		}
		textarea.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && !e.shiftKey) {
				e.preventDefault()
				form.requestSubmit()
			}
		})
		form.onsubmit = async (e) => {
			e.preventDefault()
			const content = textarea.value.trim()
			if (!content) return
			const max_age_seconds = Number(select.value) || note.max_age_seconds || 604800
			submitBtn.disabled = true
			const ok = await state.task('Updating note', async () => {
				await request(`/api/agents/${agentId}/notes/${note.id}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ content, max_age_seconds })
				})
				return true
			})
			if (ok) {
				state.data.invalidate(`notes/${agentId}`)
				state.change()
				modal.close()
			} else {
				submitBtn.disabled = false
			}
		}
		document.body.appendChild(modal)
		setTimeout(() => textarea.focus(), 100)
	}

	render = () => {
		const agentId = this.currentAgentId
		const agentKey = `agent/${agentId}`
		const notesKey = `notes/${agentId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, notesKey, membersKey, 'account'], this)
		const { account } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const user = account?.value?.user
		const members = data[membersKey]?.value || []
		const myMembership = members.find(m => m.id === user?.id)
		const isTeam = myMembership?.role === 'admin' || myMembership?.role === 'staff'
		if (!account?.loading && !data[membersKey]?.loading && !isTeam) {
			state.url.push(myMembership ? `/agents/${agentId}` : '/agents', true)
			return
		}
		const agent = data[agentKey]?.value
		const notes = data[notesKey]?.value || []
		hb(this, {
			'#agent-name': agent?.name,
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#add-note': { $attr: { disabled: this.busy || null } },
			'#empty-notes': { $class: { hidden: notes.length > 0 || data[notesKey]?.loading } },
			'#index': {
				$list: {
					key: 'id',
					items: notes,
					createElement: () => hb(`
						<div class="row centerY index-row wrap">
							<div id="meta" class="column tight">
								<div id="content" style="word-break: break-word;"></div>
								<div class="row tight centerY wrap small muted">
									<span id="author"></span>
									<span id="expiry"></span>
								</div>
							</div>
							<div id="actions" class="row tight centerY">
								<button id="edit" class="short">Edit</button>
								<button id="delete" class="negative short">Delete</button>
							</div>
						</div>
					`),
					each: (el, note) => {
						el.item = note
						const authorName = note.created_by_name || (note.created_by_phone ? fmtPhone(note.created_by_phone) : '')
						const authorText = authorName ? `by ${authorName} • ` : ''
						const activeTs = note.updated_at || note.created_at
						const remaining = formatRemainingTime(activeTs, note.max_age_seconds)
						hb(el, {
							'#content': note.content,
							'#author': authorText,
							'#expiry': remaining,
							'#edit': { $attr: { disabled: this.busy || null } },
							'#delete': { $attr: { disabled: this.busy || null } }
						})
					}
				}
			}
		})
	}
}

customElements.define('x-agent-notes', AgentNotes)
