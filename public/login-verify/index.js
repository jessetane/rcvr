import hb from 'hyperbind'
import state from '../state.js'

class LoginVerify extends HTMLElement {
	connectedCallback () {
		this.choosingFactor = false
		this.busy = false
		this.innerHTML = `
			<div class="column hidden">
				<h1 id="title">Verify</h1>
				<p id="byline" class="text"></p>
				<div id="factor-options" class="column tight" style="display: none; width: 100%; margin-top: 1rem; gap: 0.5rem;"></div>
				<form id="code-form">
					<div class="field">
						<label for="code">Security Code</label>
						<input id="code" name="code" type="text" pattern="[0-9]{6}" placeholder="123456" required autofocus inputmode="numeric">
					</div>
					<button class="positive" type="submit">Verify</button>
					<a href="#" id="switch-factor" style="align-self: center; margin-top: 0.5rem; display: none;">Choose a different verification method</a>
					<a href="/login" id="back-to-login" style="align-self: center; margin-top: 0.5rem;">Back to sign in</a>
				</form>
			</div>
		`
		this.querySelector('#code-form').addEventListener('submit', this.handleSubmit)
		this.querySelector('#switch-factor').addEventListener('click', this.handleSwitchFactor)
		this.querySelector('#back-to-login').addEventListener('click', async () => {
			try {
				const sid = state.url.params.session_id
				await fetch(`/api/auth${sid ? `?session_id=${encodeURIComponent(sid)}` : ''}`, { method: 'DELETE' })
			} catch (e) {}
		})
		this.addEventListener('click', this.handleFactorClick)
		state.addEventListener('change', this.render)
		this.render()
		this.pollInterval = setInterval(() => {
			if (document.visibilityState === 'hidden') return
			state.data.invalidate('session')
			state.change()
		}, 2000)
	}

	disconnectedCallback () {
		if (this.pollInterval) clearInterval(this.pollInterval)
		this.removeEventListener('click', this.handleFactorClick)
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	handleFactorClick = async evt => {
		const btn = evt.target.closest('.factor-btn')
		if (!btn || this.busy) return
		const identityId = btn.dataset.id
		if (!identityId) return
		this.busy = true
		this.render()
		try {
			const remember = state.url.params.remember !== 'false'
			const sessionId = state.url.params.session_id || null
			const res = await fetch('/api/auth', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ identity_id: identityId, session_id: sessionId, return_to: state.url.params.return_to || null, remember })
			})
			const data = await res.json()
			if (res.ok) {
				this.choosingFactor = false
				state.data.invalidate('session')
				state.change()
			} else {
				state.log.error(data.error || 'Failed to request verification code')
			}
		} catch (err) {
			state.log.error('Failed to connect to server')
		}
		this.busy = false
		this.render()
	}

	handleSwitchFactor = evt => {
		evt.preventDefault()
		this.choosingFactor = true
		this.render()
	}

	handleSubmit = async evt => {
		evt?.preventDefault?.()
		if (this.busy) return
		const codeInput = this.querySelector('input[name=code]')
		const code = codeInput?.value
		if (!code) return
		this.busy = true
		this.render()
		try {
			const remember = state.url.params.remember !== 'false'
			const sessionId = state.url.params.session_id || null
			const res = await fetch('/api/auth', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ code, session_id: sessionId, return_to: state.url.params.return_to || null, remember })
			})
			const data = await res.json()
			if (res.ok) {
				if (data.complete) {
					this.redirectSuccess(data)
					return
				}
				if (codeInput) codeInput.value = ''
				this.choosingFactor = true
				state.log.alert('Factor verified. Please complete your next verification method.')
				state.data.invalidate('session')
				state.change()
			} else {
				state.log.error(data.error || 'Invalid code')
			}
		} catch (err) {
			state.log.error('Failed to connect to server')
		}
		this.busy = false
		this.render()
	}

	redirectSuccess = data => {
		state.data.invalidate()
		let returnTo = state.url.params.return_to
		if (data?.consent_token && returnTo) {
			const separator = returnTo.includes('?') ? '&' : '?'
			returnTo = `${returnTo}${separator}consent_token=${encodeURIComponent(data.consent_token)}`
		}
		if (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.startsWith('/\\')) {
			window.location.href = returnTo
		} else {
			state.url.push('/agents')
		}
	}

	render = () => {
		const data = state.data.load(['session', 'account'], this)
		if (data?.session?.loading) return
		const session = data?.session?.value
		const account = data?.account?.value
		if (session?.complete || (account && !session?.merging)) {
			this.redirectSuccess(session)
			return
		}
		const titleEl = this.querySelector('#title')
		const bylineEl = this.querySelector('#byline')
		const optionsEl = this.querySelector('#factor-options')
		const formEl = this.querySelector('#code-form')
		const switchLink = this.querySelector('#switch-factor')
		const submitBtn = this.querySelector('button[type=submit]')
		const container = this.querySelector('.column')
		if (container) container.classList.remove('hidden')
		const isPendingMfa = session?.pending === true && !session?.complete
		const isMerge = session?.merging === true
		const pendingIdentities = session?.pendingIdentities || []
		const showOptions = isPendingMfa && (this.choosingFactor || !session?.provider)
		if (showOptions) {
			titleEl.textContent = isMerge ? 'Merge Account: Two-Factor Verification' : 'Two-Factor Verification'
			bylineEl.textContent = `Select an identity to verify factor ${(session.verifiedCount || 0) + 1} of ${session.requiredFactors}:`
			optionsEl.style.display = 'flex'
			formEl.style.display = 'none'
			optionsEl.innerHTML = pendingIdentities.map(ident => `
				<button type="button" class="secondary factor-btn" data-id="${ident.id}" style="justify-content: flex-start; text-align: left;" ${this.busy ? 'disabled' : ''}>
					${ident.provider === 'phone' ? '📱 SMS to ' : '✉️ Email to '}<strong>${ident.masked}</strong>
				</button>
			`).join('')
			return
		}
		optionsEl.style.display = 'none'
		formEl.style.display = 'flex'
		if (submitBtn) submitBtn.disabled = this.busy
		if (isPendingMfa) {
			titleEl.textContent = isMerge
				? `Merge Account: Verify Factor ${(session.verifiedCount || 0) + 1} of ${session.requiredFactors}`
				: `Verify Factor ${(session.verifiedCount || 0) + 1} of ${session.requiredFactors}`
			const target = session?.identifier || 'your device'
			const isEmail = session?.provider === 'email'
			bylineEl.innerHTML = isEmail
				? `We've sent a sign-in link and 6-digit code to <strong>${target}</strong>. Click the link in your email to approve, or enter the code below.`
				: `We've sent a 6-digit code to <strong>${target}</strong>. It expires in 10 minutes.`
			if (switchLink) {
				switchLink.style.display = pendingIdentities.length > 1 ? 'block' : 'none'
			}
		} else {
			titleEl.textContent = 'Verify'
			const identifier = session?.identifier || state.url.params.identifier || state.url.params.phone || 'your phone number / email'
			const isEmail = identifier.includes('@') || session?.provider === 'email'
			bylineEl.innerHTML = isEmail
				? `We've sent a sign-in link and 6-digit code to <strong>${identifier}</strong>. Click the link in your email to approve, or enter the code below.`
				: `We've sent a 6-digit code to <strong>${identifier}</strong>. It expires in 10 minutes.`
			if (switchLink) switchLink.style.display = 'none'
		}
	}
}

customElements.define('x-login-verify', LoginVerify)
