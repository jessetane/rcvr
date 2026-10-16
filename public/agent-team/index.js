import hb from 'hyperbind'
import state from '../state.js'
import Modal from '../modal/index.js'
import { request } from '../util.js'

class AgentTeam extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div class="column narrow top">
				<a id=agent-link class="align-start"><h3 id=agent-name></h3></a>
				<x-agent-nav></x-agent-nav>
				<div class="row spread centerY">
					<h1 id=title>Team</h1>
					<button id="add-member" class="positive short">Add Member</button>
				</div>
				<div id="members-list" class="column tight">
					<div id="index" class="column tight"></div>
				</div>
			</div>
		`
		this.querySelector('#add-member').addEventListener('click', this.showModal)
		this.addEventListener('click', this.handleClick)
		state.addEventListener('change', this.render)
	}

	disconnectedCallback () {
		this.removeEventListener('click', this.handleClick)
		state.removeEventListener('change', this.render)
	}

	handleClick = evt => {
		const target = evt.target
		const item = target.closest('.index-row')?.item
		if (!item) return
		if (target.id === 'edit') this.showModal(item)
		if (target.id === 'remove') this.handleRemove(item)
		if (target.id === 'on-call-toggle') this.oncallToggle(item)
	}

	get currentAgentId () {
		return this.agentId || state.url.routeParams?.agentId || state.url.pathname.split('/')[2]
	}

	render = () => {
		const agentId = this.currentAgentId
		const agentKey = `agent/${agentId}`
		const membersKey = `members/${agentId}`
		const data = state.data.load([agentKey, membersKey, 'account'], this)
		const { account } = data
		if (!account?.loading && !account?.error && !account?.value) {
			state.url.push('/', true)
			return
		}
		const user = account?.value?.user
		const agent = data[agentKey]?.value
		const members = data[membersKey]?.value || []
		const myMembership = members.find(m => m.id === user?.id)
		const isTeam = myMembership?.role === 'admin' || myMembership?.role === 'staff'
		if (!account?.loading && !data[membersKey]?.loading && !isTeam) {
			state.url.push(myMembership ? `/agents/${agentId}` : '/agents', true)
			return
		}
		const isAdmin = myMembership?.role === 'admin'
		const myUserId = user?.id
		hb(this, {
			'#agent-name': agent?.name,
			'#agent-link': { $attr: { href: `/agents/${agentId}` } },
			'#add-member': { $class: { hidden: !isAdmin } },
			'#index': {
				$list: {
					key: 'id',
					items: members,
					createElement: () => hb(`
						<div class="row centerY index-row wrap">
							<div id=meta class="column tight">
								<div id=header class="row tight centerY">
									<div id="name" class="bold"></div>
									<div id="on-call-badge" class="badge on-call caps hidden">On Call</div>
									<div id="role-badge" class="badge caps"></div>
								</div>
								<div class="row tight centerY wrap small">
									<a id="phone"></a>
									<a id="email" class="muted hidden"></a>
								</div>
								<div id="description" class="small muted hidden"></div>
							</div>
							<div id=actions class="row tight centerY">
								<button id="edit" class="small">Edit</button>
								<button id="on-call-toggle" class=small></button>
								<button id="remove" class="negative small">Remove</button>
							</div>
						</div>
					`),
					each: (el, item) => {
						const isSelf = item.id === myUserId
						let displayName = item.display_name || 'Unnamed Member'
						if (isSelf) displayName += ' (Self)'
						hb(el, {
							'#name': displayName,
							'#phone': {
								$text: item.phone,
								$attr: { href: `tel:${item.phone}` },
								$class: { hidden: !item.phone }
							},
							'#email': {
								$text: item.email,
								$attr: { href: `mailto:${item.email}` },
								$class: { hidden: !item.email }
							},
							'#description': {
								$text: item.description,
								$class: { hidden: !item.description }
							},
							'#on-call-toggle': { $class: { negative: item.on_call }, $text: item.on_call ? 'Go off duty' : 'Go on call' },
							'#on-call-badge': { $class: { hidden: !item.on_call } },
							'#role-badge': {
								$text: item.role.charAt(0).toUpperCase() + item.role.slice(1),
								$class: { admin: item.role === 'admin' }
							},
							'#meta': { $class: { 'is-leftmost': !isAdmin && !isSelf }},
							'#actions': { $class: { hidden: !isAdmin && !isSelf }},
						})
					}
				}
			}
		})
	}

	oncallToggle = async (member) => {
		const agentId = this.currentAgentId
		const label = member.on_call ? 'Going off duty' : 'Going on call'
		const ok = await state.task(label, async () => {
			await request(`/api/agents/${agentId}/members/${member.id}`, {
				method: 'PUT',
				body: JSON.stringify({ on_call: !member.on_call })
			})
			return true
		})
		if (ok) {
			state.data.invalidate(`members/${agentId}`)
			state.change()
		}
	}

	handleRemove = async (member) => {
		const agentId = this.currentAgentId
		const session = state.data.load('account', this).account?.value
		const isSelf = session?.user?.id === member.id
		if (isSelf) {
			if (!confirm('Are you sure you want to remove YOURSELF from this agent? You will lose access immediately.')) return
		} else {
			if (!confirm(`Are you sure you want to remove ${member.display_name || member.phone} from the team?`)) return
		}
		const ok = await state.task('Removing member', async () => {
			await request(`/api/agents/${agentId}/members/${member.id}`, { method: 'DELETE' })
			return true
		})
		if (ok) {
			state.data.invalidate(`members/${agentId}`)
			if (isSelf) {
				state.data.invalidate('agents')
				state.url.push('/agents')
			} else {
				state.change()
			}
		}
	}

	showModal = (member) => {
		const isEdit = member instanceof Event === false
		const agentId = this.currentAgentId
		const data = state.data.load(['account', `members/${agentId}`], this)
		const account = data.account?.value
		const members = data[`members/${agentId}`]?.value || []
		const myMembership = members.find(m => m.id === account?.user?.id)
		const isAdmin = myMembership?.role === 'admin'
		const isSelf = member?.id === account?.user?.id
		const modal = new Modal()
		modal.content = hb(`
			<div class="column">
				<h2>${isEdit ? isSelf ? 'Edit Member (Self)' : 'Edit Member' : 'Add Member'}</h2>
				<form id="member-form">
					${isEdit ? `
					<div class="field">
						<label for="display_name">Display Name</label>
						<input type="text" id="display_name" name="display_name" placeholder="e.g. Dr. Jenkins" required>
					</div>
					<div class="field">
						<label for="phone">Call Transfer Phone Number</label>
						<select id="phone" name="phone">
							<option value="">None (no call transfer)</option>
							${(member.verified_phones || []).map(p => `<option value="${p}">${p}</option>`).join('')}
						</select>
						${(member.verified_phones || []).length === 0 ? '<p class="small muted" style="margin-top:0.25rem;">No verified phone numbers linked to this account.</p>' : ''}
					</div>
					<div class="field">
						<label for="email">Alert / Notification Email</label>
						<input type="email" id="email" name="email" placeholder="e.g. name@example.com">
					</div>
					` : `
					<div class="field">
						<label for="identifier">Phone or Email Address</label>
						<input type="text" id="identifier" name="identifier" placeholder="e.g. +1 (555) 000-0000 or name@example.com" required autofocus>
					</div>
					<div class="field">
						<label for="display_name">Display Name</label>
						<input type="text" id="display_name" name="display_name" placeholder="e.g. Dr. Jenkins">
					</div>
					`}
					<div class="field">
						<label for="description">Job Functions</label>
						<input type="text" id="description" name="description" placeholder="e.g. gastroenterology, bookings, engineering">
					</div>
					<div class="field">
						<label for="role">Role</label>
						<select id="role" name="role" ${(!isAdmin && isEdit) ? 'disabled' : ''}>
							<option value="staff">Staff</option>
							<option value="admin">Admin</option>
						</select>
					</div>
					<div class="actions row" style="justify-content:center;margin-top:1rem;">
						<button type="submit" class="positive">${isEdit ? 'Save Changes' : 'Invite Member'}</button>
					</div>
				</form>
			</div>
		`)
		if (isEdit) {
			hb(modal.content, {
				'#display_name': { $attr: { value: member.display_name }},
				'#phone option': { $attr: { selected: null }},
				[`#phone option[value="${member.phone || ''}"]`]: { $attr: { selected: '' }},
				'#email': { $attr: { value: member.email || '' }},
				'#description': { $attr: { value: member.description || '' }},
				'#role option': { $attr: { selected: null }},
				[`#role option[value="${member.role}"]`]: { $attr: { selected: '' }},
				'#on_call': { $attr: { checked: member.on_call ? '' : null } }
			})
		}
		modal.content.querySelector('form').onsubmit = async (evt) => {
			evt.preventDefault()
			const formData = new FormData(evt.target)
			const data = Object.fromEntries(formData.entries())
			data.on_call = !!formData.get('on_call')
			const label = isEdit ? 'Updating member' : 'Inviting member'
			const submitBtn = evt.target.querySelector('button[type="submit"]')
			submitBtn.disabled = true
			const ok = await state.task(label, async () => {
				const url = isEdit ? `/api/agents/${agentId}/members/${member.id}` : `/api/agents/${agentId}/members`
				const method = isEdit ? 'PUT' : 'POST'
				await request(url, {
					method,
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(data)
				})
				return true
			})
			if (ok) {
				state.data.invalidate(`members/${agentId}`)
				state.change()
				modal.close()
			} else {
				submitBtn.disabled = false
			}
		}
		document.body.appendChild(modal)
	}
}

customElements.define('x-agent-team', AgentTeam)
