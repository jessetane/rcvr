import hb from 'hyperbind'
import state from '../state.js'
import Modal from '../modal/index.js'
import { request, fmtRelativeTime, fmtPhone } from '../util.js'

class Account extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div class="column top">
	<h1>My account</h1>
	<div id="merge-banner" class="warning-box row centerY spread hidden" style="margin-bottom: 1rem; width: 100%;"></div>
	<form id="account-form">
		<div id="identities-section" class="column tight">
			<div class="row spread centerY">
				<label>Identities</label>
				<button type="button" id="add-identity" class="positive small">Add Identity</button>
			</div>
			<div id="identities-list" class="column tight"></div>
		</div>
		<div id="mfa-section" class="column tight">
			<label>Security</label>
			<div class="card column tight">
				<div class="field">
					<label for="required-factors">Required Factors for Sign-in</label>
					<select id="required-factors" name="required_factors"></select>
				</div>
				<div id="mfa-hint" class="small muted"></div>
			</div>
		</div>
		<div id="sessions" class="column tight">
			<label>Sessions</label>
			<div id="index" class="column tight" style="font-size: 0.9rem"></div>
		</div>
	</form>
</div>`
		this.querySelector('#add-identity').addEventListener('click', this.showAddIdentityModal)
		this.querySelector('#required-factors').addEventListener('change', this.handleMfaChange)
		this.addEventListener('click', this.handleClick)
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		this.removeEventListener('click', this.handleClick)
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	handleMfaChange = async (evt) => {
		const select = evt.target
		const factors = parseInt(select.value, 10)
		if (isNaN(factors) || factors < 1) return
		select.disabled = true
		const ok = await state.task('Updating security settings', async () => {
			await request('/api/account/security', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ required_factors: factors })
			})
			return true
		})
		select.disabled = false
		if (ok) {
			state.data.invalidate('account')
			state.change()
		} else {
			this.render()
		}
	}

	handleClick = async (evt) => {
		const target = evt.target
		if (target.id === 'cancel-merge') {
			const ok = await state.task('Cancelling merge', async () => {
				await request('/api/auth', { method: 'DELETE' })
				return true
			})
			if (ok) {
				state.data.invalidate(['session', 'account'])
				state.change()
			}
			return
		}
		if (target.id === 'delete') {
			const item = target.parentElement.item
			const id = item.id
			const question = item.is_current
				? 'Are you sure? This will sign you out.'
				: 'Are you sure? This will sign any active users out.'
			if (!confirm(question)) return
			const ok = await state.task('Deleting session', async () => {
				const url = item.is_current ? '/api/sessions/current' : `/api/sessions/${id}`
				await request(url, { method: 'DELETE' })
				return true
			})
			if (ok) {
				if (item.is_current) {
					state.rpc.disconnect()
					state.data.invalidate()
					state.url.push('/')
				} else {
					state.data.invalidate('account')
					state.change()
				}
			}
			return
		}
		if (target.id === 'unlink-identity') {
			const identity = target.closest('.identity-row')?.item
			if (!identity) return
			const formatted = identity.provider === 'phone' ? fmtPhone(identity.identifier) : identity.identifier
			if (!confirm(`Are you sure you want to remove ${formatted} from your account?`)) return
			const ok = await state.task('Removing identity', async () => {
				await request(`/api/account/identities/${identity.id}`, { method: 'DELETE' })
				return true
			})
			if (ok) {
				state.data.invalidate('account')
				state.change()
			}
			return
		}
		if (target.id === 'make-profile') {
			const identity = target.closest('.identity-row')?.item
			if (!identity || identity.is_profile) return
			const ok = await state.task('Updating profile identity', async () => {
				await request(`/api/account/identities/${identity.id}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ is_profile: true })
				})
				return true
			})
			if (ok) {
				state.data.invalidate('account')
				state.change()
			}
			return
		}
		if (target.id === 'make-contact') {
			const identity = target.closest('.identity-row')?.item
			if (!identity || identity.is_contact) return
			const ok = await state.task('Updating contact identity', async () => {
				await request(`/api/account/identities/${identity.id}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ is_contact: true })
				})
				return true
			})
			if (ok) {
				state.data.invalidate('account')
				state.change()
			}
			return
		}
	}

	showAddIdentityModal = () => {
		const modal = new Modal()
		let step = 'request'
		let currentProvider = 'email'
		let currentIdentifier = ''
		let currentSessionId = null
		modal.content = hb(`<div class="column">
	<h2 id="modal-title">Add Identity</h2>
	<form id="add-identity-form">
		<div id="request-fields" class="column tight">
			<div class="field">
				<label for="id-provider">Identity Type</label>
				<select id="id-provider" name="provider">
					<option value="email">Email Address</option>
					<option value="phone">Phone Number</option>
				</select>
			</div>
			<div class="field">
				<label id="identifier-label" for="id-identifier">Email Address</label>
				<input type="text" id="id-identifier" name="identifier" placeholder="name@example.com" required autofocus>
			</div>
			<div id="phone-channel-field" class="field hidden">
				<label for="id-channel">Verification Channel</label>
				<select id="id-channel" name="channel">
					<option value="sms">SMS Text Message</option>
					<option value="call">Phone Call</option>
				</select>
			</div>
			<button type="submit" class="positive" style="margin-top:0.5rem;">Send Verification Code</button>
		</div>
		<div id="verify-fields" class="column tight hidden">
			<p class="small muted" id="verify-desc"></p>
			<div class="field">
				<label for="id-code">6-Digit Verification Code</label>
				<input type="text" id="id-code" name="code" pattern="[0-9]{6}" inputmode="numeric" placeholder="123456">
			</div>
			<button type="submit" class="positive" style="margin-top:0.5rem;">Verify & Link</button>
			<button type="button" id="back-to-request" class="link small" style="align-self:center;margin-top:0.5rem;">Change identifier</button>
		</div>
	</form>
</div>`)
		const providerSelect = modal.content.querySelector('#id-provider')
		const identifierLabel = modal.content.querySelector('#identifier-label')
		const identifierInput = modal.content.querySelector('#id-identifier')
		const phoneChannelField = modal.content.querySelector('#phone-channel-field')
		const requestFields = modal.content.querySelector('#request-fields')
		const verifyFields = modal.content.querySelector('#verify-fields')
		const verifyDesc = modal.content.querySelector('#verify-desc')
		const codeInput = modal.content.querySelector('#id-code')
		const backBtn = modal.content.querySelector('#back-to-request')
		providerSelect.addEventListener('change', () => {
			const isPhone = providerSelect.value === 'phone'
			if (isPhone) {
				identifierLabel.textContent = 'Phone Number'
				identifierInput.placeholder = '+1 (555) 000-0000'
				phoneChannelField.classList.remove('hidden')
			} else {
				identifierLabel.textContent = 'Email Address'
				identifierInput.placeholder = 'name@example.com'
				phoneChannelField.classList.add('hidden')
			}
		})
		backBtn.addEventListener('click', () => {
			step = 'request'
			requestFields.classList.remove('hidden')
			verifyFields.classList.add('hidden')
			codeInput.removeAttribute('required')
			identifierInput.setAttribute('required', '')
			modal.content.querySelector('#modal-title').textContent = 'Add Identity'
		})
		modal.content.querySelector('form').onsubmit = async (evt) => {
			evt.preventDefault()
			const submitBtn = evt.target.querySelector('button[type="submit"]:not(.hidden)')
			if (submitBtn) submitBtn.disabled = true
			if (step === 'request') {
				currentProvider = providerSelect.value
				currentIdentifier = identifierInput.value.trim()
				const channel = modal.content.querySelector('#id-channel').value
				const ok = await state.task('Sending verification code', async () => {
					const res = await request('/api/account/identities/request', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							provider: currentProvider,
							identifier: currentIdentifier,
							channel: currentProvider === 'phone' ? channel : undefined,
							return_to: '/account'
						})
					})
					return res.json()
				})
				if (submitBtn) submitBtn.disabled = false
				if (ok) {
					currentSessionId = ok.session_id || null
					step = 'verify'
					requestFields.classList.add('hidden')
					verifyFields.classList.remove('hidden')
					identifierInput.removeAttribute('required')
					codeInput.setAttribute('required', '')
					const displayIdentifier = currentProvider === 'phone' ? fmtPhone(currentIdentifier) : currentIdentifier
					verifyDesc.textContent = `A 6-digit verification code was sent to ${displayIdentifier}. Enter it below to link this identity.`
					modal.content.querySelector('#modal-title').textContent = 'Verify Identity'
					setTimeout(() => codeInput.focus(), 50)
				}
			} else {
				const code = codeInput.value.trim()
				const ok = await state.task('Verifying identity', async () => {
					const res = await request('/api/account/identities/verify', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							provider: currentProvider,
							identifier: currentIdentifier,
							code,
							session_id: currentSessionId || undefined
						})
					})
					return res.json()
				})
				if (submitBtn) submitBtn.disabled = false
				if (ok) {
					if (ok.requiresMfa) {
						state.data.invalidate(['session', 'account'])
						const sid = ok.session_id
						state.url.push(`/login/verify${sid ? `?session_id=${encodeURIComponent(sid)}` : ''}`)
					} else {
						state.data.invalidate('account')
						state.change()
					}
					modal.close()
				}
			}
		}
		document.body.appendChild(modal)
	}

	render = () => {
		const data = state.data.load(['account', 'session'], this)
		const { account, session } = data
		if (!account.loading && !account.error && !account.value) {
			state.url.push('/', true)
			return
		}
		const isLoading = account?.loading
		if (!isLoading && this.wasLoading) {
			delete this.wasLoading
		} else if (isLoading) {
			this.wasLoading = true
		}
		const bannerEl = this.querySelector('#merge-banner')
		if (bannerEl) {
			if (session?.value?.merging && !session?.value?.complete) {
				bannerEl.classList.remove('hidden')
				bannerEl.innerHTML = `
					<div class="row centerY tight" style="flex: 1;">
						<span>⚠️</span>
						<div><strong>Account merge in progress:</strong> Additional verification is required to complete linking this account (Factor ${(session.value.verifiedCount || 0) + 1} of ${session.value.requiredFactors}).</div>
					</div>
					<div class="row tight centerY" style="margin-left: 1rem;">
						<a href="/login/verify${session.value.session_id ? `?session_id=${encodeURIComponent(session.value.session_id)}` : ''}" class="button small">Resume</a>
						<button type="button" id="cancel-merge" class="negative small">Cancel</button>
					</div>
				`
			} else {
				bannerEl.classList.add('hidden')
				bannerEl.innerHTML = ''
			}
		}
		const user = account.value?.user
		const identities = account.value?.identities || []
		const sessions = (account.value?.sessions || []).sort((a, b) => {
			if (a.is_current) return -1
			return 0
		})
		const requiredFactors = user?.required_factors || 1
		const totalIdentities = identities.length
		const factorsSelect = this.querySelector('#required-factors')
		if (factorsSelect) {
			factorsSelect.innerHTML = ''
			const maxFactors = Math.max(1, totalIdentities)
			for (let i = 1; i <= maxFactors; i++) {
				const opt = document.createElement('option')
				opt.value = i
				opt.textContent = i === 1 ? '1 factor (Standard sign-in)' : `${i} factors (Multi-factor sign-in)`
				if (i === requiredFactors) opt.selected = true
				factorsSelect.appendChild(opt)
			}
		}
		const mfaHint = this.querySelector('#mfa-hint')
		if (mfaHint) {
			if (totalIdentities < 2) {
				mfaHint.textContent = 'Add at least 2 identities to require multi-factor authentication on sign-in.'
			} else if (requiredFactors > 1) {
				mfaHint.textContent = `Sign-in currently requires ${requiredFactors} distinct factors. You have ${totalIdentities} verified identities.`
			} else {
				mfaHint.textContent = `You have ${totalIdentities} verified identities. You can increase required factors to enforce multi-factor sign-in.`
			}
		}
		hb(this, {
			'#identities-list': {
				$list: {
					key: 'id',
					items: identities,
					createElement: () => hb(`<div class="row centerY identity-row wrap">
	<div class="column tight" style="margin-right:auto;">
		<div class="row tight centerY">
			<div id="ident-name" class="bold"></div>
			<div id="badge-profile" class="badge profile caps">Profile</div>
			<div id="badge-contact" class="badge caps">Contact</div>
		</div>
		<div id="ident-meta" class="small muted"></div>
	</div>
	<div id="ident-actions" class="row tight centerY">
		<button type="button" id="make-profile" class="small">Make Profile</button>
		<button type="button" id="make-contact" class="small">Make Contact</button>
		<button type="button" id="unlink-identity" class="negative small">Remove</button>
	</div>
</div>`),
					each: (el, item) => {
						el.item = item
						const formatted = item.provider === 'phone' ? fmtPhone(item.identifier) : item.identifier
						const canUnlink = totalIdentities > 1 && (totalIdentities - 1 >= requiredFactors)
						const createdPart = item.created_at ? `Linked ${fmtRelativeTime(item.created_at)}` : ''
						hb(el, {
							'#ident-name': formatted,
							'#badge-profile': { $class: { hidden: !item.is_profile } },
							'#badge-contact': { $class: { hidden: !item.is_contact } },
							'#ident-meta': createdPart,
							'#make-profile': { $class: { hidden: item.is_profile } },
							'#make-contact': { $class: { hidden: item.is_contact } },
							'#unlink-identity': {
								$class: { hidden: !canUnlink },
								$attr: { title: canUnlink ? 'Remove this identity' : 'Cannot remove identity required by MFA' }
							}
						})
					}
				}
			},
			'#sessions #index': {
				$list: {
					key: 'id',
					items: sessions,
					createElement: () => hb(`<div class="row centerY wrap">
	<div class="column tight" style="margin-right:auto;">
		<div class="row tight centerY">
			<div id="device" class="bold"></div>
			<div id="badge-current" class="badge profile caps">This session</div>
		</div>
		<div id="meta" class="small muted"></div>
		<div id="identities" class="small muted"></div>
	</div>
	<button id="delete" class="small pre">Delete</button>
</div>`),
					each: (el, data) => {
						el.item = data
						const ipPart = data.ip ? `${data.ip} • ` : ''
						const activePart = data.last_active_at ? `Active ${fmtRelativeTime(data.last_active_at)} • ` : ''
						const mintedList = (data.verified_identities || []).map(v => {
							return v.provider === 'phone' ? fmtPhone(v.identifier) : v.identifier
						})
						const mintedText = mintedList.length ? `Verified via ${mintedList.join(', ')}` : ''
						hb(el, {
							'#device': data.device_info,
							'#badge-current': { $class: { hidden: !data.is_current } },
							'#meta': `${ipPart}${activePart}Expires ${new Date(data.expires_at).toLocaleDateString()}`,
							'#identities': {
								$text: mintedText,
								$class: { hidden: !mintedText }
							},
							'#delete': {
								$text: data.is_current ? 'Sign out' : 'Delete',
								$class: { negative: data.is_current }
							}
						})
					}
				}
			}
		})
	}
}

customElements.define('x-account', Account)
export default Account
