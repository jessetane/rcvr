import hb from 'hyperbind'
import state from '../state.js'
class Login extends HTMLElement {
	connectedCallback () {
		const isOauth = state.url.params.return_to?.startsWith('/oauth/authorize')
		this.innerHTML = `
			<div class=column>
				<h1>Sign in</h1>
				<p id=byline class="text">Enter your email or phone number to sign in.</p>
				<form>
					<div class="field">
						<label for="identifier">Email or Phone Number</label>
						<input id=identifier name="identifier" type="text" placeholder="name@example.com or +1 (555) 555-5555" required autofocus>
					</div>
					${isOauth ? `
					<div class="field" style="margin-top: -0.5rem; margin-bottom: 0.5rem;">
						<label style="display: flex; align-items: center; gap: 0.5rem; font-size: 0.9rem; cursor: pointer; text-transform: none; font-weight: normal;">
							<input type="checkbox" name="remember" value="true">
							Also keep me signed in on this device
						</label>
					</div>` : ''}
					<button class="positive" type="submit">Continue</button>
				</form>
			</div>
		`
		this.addEventListener('submit', this.handleSubmit)
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	handleSubmit = async () => {
		if (this.busy) return
		const identifier = this.querySelector('input[name=identifier]').value
		const rememberCheckbox = this.querySelector('input[name=remember]')
		const remember = rememberCheckbox ? rememberCheckbox.checked : true
		if (!identifier) {
			state.log.error('Missing email or phone number')
			this.render()
			return
		}
		this.busy = true
		this.render()
		try {
			const res = await fetch('/api/auth', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ identifier, return_to: state.url.params.return_to || null, remember })
			})
			const data = await res.json()
			if (res.ok) {
				const returnTo = state.url.params.return_to ? `&return_to=${encodeURIComponent(state.url.params.return_to)}` : ''
				const rememberParam = rememberCheckbox && !remember ? '&remember=false' : ''
				const sessionParam = data.session_id ? `&session_id=${encodeURIComponent(data.session_id)}` : ''
				state.url.push(`/login/verify?identifier=${encodeURIComponent(data.identifier || identifier)}${sessionParam}${returnTo}${rememberParam}`)
			} else {
				state.log.error(data.error || 'Something went wrong')
			}
		} catch (err) {
			state.log.error('Failed to connect to server')
		}
		this.busy = false
		this.render()
	}

	render = () => {
		const data = state.data.load('account', this)
		const { account } = data
		if (!account.loading && !account.error && account.value) {
			const returnTo = state.url.params.return_to
			if (returnTo && returnTo.startsWith('/') && !returnTo.startsWith('//') && !returnTo.startsWith('/\\')) {
				window.location.href = returnTo
			} else {
				state.url.push('/', true)
			}
			return
		}
		hb(this, {
			'.error': this.errorMessage,
			'button': { $attr: { disabled: this.busy || null }}
		})
	}
}

customElements.define('x-login', Login)
