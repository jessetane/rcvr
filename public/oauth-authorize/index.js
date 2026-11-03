import { escapeHtml } from '../util.js'

class OAuthAuthorize extends HTMLElement {
	connectedCallback () {
		this.rawSearch = window.location.search || ''
		this.query = Object.fromEntries(new URLSearchParams(this.rawSearch).entries())
		if (this.query.consent_token) {
			const cleanParams = new URLSearchParams(this.rawSearch)
			cleanParams.delete('consent_token')
			const cleanSearch = cleanParams.toString()
			const cleanUrl = window.location.pathname + (cleanSearch ? `?${cleanSearch}` : '') + window.location.hash
			window.history.replaceState(null, '', cleanUrl)
		}
		this.prep = null
		this.error = null
		this.busy = false
		this.innerHTML = `
			<div class="auth-card">
				<div id="oauth-loading" class="column centerY centerX">
					<p class="text muted">Preparing authorization...</p>
				</div>
				<div id="oauth-prompt" class="column hidden">
					<h1>Authorize Access</h1>
					<p class="text muted" id="client-prompt-text"></p>
					<form id="consent-form">
						<input type="hidden" name="consent_token" id="consent-token-input">
						<div class="details-box">
							<label>Signed in as</label>
							<div id="signed-in-user" class="bold mono"></div>
						</div>
						<button class="positive" type="submit" id="auth-submit-btn">Authorize & Connect</button>
						<a href="/" class="align-center small">Cancel</a>
					</form>
				</div>
				<div id="oauth-token-display" class="column hidden">
					<h1>Access Token Ready</h1>
					<p class="text muted">
						Copy this token and provide it to your AI assistant:
					</p>
					<pre id="token-code" class="details-box mono"></pre>
					<a href="/" class="align-center small">Return to Dashboard</a>
				</div>
				<div id="oauth-error" class="column centerX hidden">
					<h1>Authorization Error</h1>
					<p class="text muted" id="oauth-error-text"></p>
					<a href="/" class="small">Back to Home</a>
				</div>
			</div>
		`
		this.querySelector('#consent-form').addEventListener('submit', this.handleConsentSubmit)
		this.prepare()
	}

	prepare = async () => {
		try {
			const search = this.rawSearch || window.location.search || ''
			const res = await fetch(`/oauth/authorize${search}`, {
				headers: { Accept: 'application/json' }
			})
			const data = await res.json()
			if (!res.ok) {
				this.showError(data.error_description || data.error || 'Failed to prepare authorization')
				return
			}
			if (data.redirect) {
				window.location.href = data.redirect
				return
			}
			this.prep = data
			this.renderPrompt()
		} catch (err) {
			this.showError('Failed to connect to server')
		}
	}

	showError = (msg) => {
		this.querySelector('#oauth-loading').classList.add('hidden')
		this.querySelector('#oauth-prompt').classList.add('hidden')
		this.querySelector('#oauth-token-display').classList.add('hidden')
		const errEl = this.querySelector('#oauth-error')
		errEl.classList.remove('hidden')
		this.querySelector('#oauth-error-text').textContent = msg
	}

	renderPrompt = () => {
		const { consentToken, clientName, signedInUser } = this.prep
		this.querySelector('#oauth-loading').classList.add('hidden')
		this.querySelector('#oauth-prompt').classList.remove('hidden')
		this.querySelector('#consent-token-input').value = consentToken
		this.querySelector('#client-prompt-text').innerHTML = `<strong>${escapeHtml(clientName)}</strong> is requesting access to configure your agents, notes, team members, and interactions.`
		this.querySelector('#signed-in-user').textContent = signedInUser
	}

	handleConsentSubmit = async (evt) => {
		evt.preventDefault()
		if (this.busy) return
		const btn = this.querySelector('#auth-submit-btn')
		btn.disabled = true
		btn.textContent = 'Connecting...'
		this.busy = true
		try {
			const consentToken = this.querySelector('#consent-token-input').value
			const res = await fetch('/oauth/authorize/consent', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ consent_token: consentToken })
			})
			const data = await res.json()
			if (!res.ok) {
				throw new Error(data.error_description || data.error || 'Authorization failed')
			}
			if (data.redirectUrl) {
				window.location.href = data.redirectUrl
				return
			}
			if (data.token) {
				this.querySelector('#oauth-prompt').classList.add('hidden')
				const tokenView = this.querySelector('#oauth-token-display')
				tokenView.classList.remove('hidden')
				this.querySelector('#token-code').textContent = data.token
				return
			}
			window.location.href = '/'
		} catch (err) {
			btn.disabled = false
			btn.textContent = 'Authorize & Connect'
			alert(err.message || 'Error processing authorization')
		} finally {
			this.busy = false
		}
	}
}

customElements.define('x-oauth-authorize', OAuthAuthorize)
