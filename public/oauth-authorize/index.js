import hb from 'hyperbind'
import state from '../state.js'
import { escapeHtml } from '../util.js'

class OAuthAuthorize extends HTMLElement {
	connectedCallback () {
		this.query = Object.fromEntries(new URLSearchParams(window.location.search).entries())
		this.prep = null
		this.error = null
		this.busy = false

		this.innerHTML = `
			<div class="view column" style="max-width:440px;margin:50px auto;padding:24px;border:1px solid var(--border);border-radius:8px;background:var(--bg-2);width:100%;">
				<div id="oauth-loading" class="column centerY" style="padding: 1.5rem 0; text-align: center;">
					<p class="text muted">Preparing authorization...</p>
				</div>
				<div id="oauth-prompt" style="display: none;">
					<h1 style="text-align: center;">Authorize Access</h1>
					<p class="text" id="client-prompt-text" style="color:var(--text-2);text-align:center;margin-bottom:1.5rem;"></p>
					<form id="consent-form">
						<input type="hidden" name="consent_token" id="consent-token-input">
						<div class="field" style="margin-bottom:1.25rem;">
							<label style="font-size:0.85rem;color:var(--text-muted);">Signed in as</label>
							<div id="signed-in-user" style="font-weight:600;padding:8px 0;"></div>
						</div>
						<button class="positive" type="submit" id="auth-submit-btn" style="width:100%;margin-bottom:0.75rem;">Authorize & Connect</button>
						<a href="/" style="display:block;text-align:center;color:var(--link-color);font-size:0.9rem;">Cancel</a>
					</form>
				</div>
				<div id="oauth-token-display" style="display: none;">
					<h1 style="text-align: center;">Access Token Ready</h1>
					<p class="text" style="color:var(--text-2);margin-bottom:1.25rem;text-align:center;">
						Copy this token and provide it to your AI assistant:
					</p>
					<pre id="token-code" style="background:var(--bg-1);padding:14px;border:1px solid var(--border);border-radius:6px;font-family:monospace;font-size:1.05rem;user-select:all;word-break:break-all;white-space:pre-wrap;margin-bottom:1.5rem;"></pre>
					<a href="/" style="display:block;text-align:center;color:var(--link-color);font-size:0.9rem;">Return to Dashboard</a>
				</div>
				<div id="oauth-error" style="display: none; text-align: center;">
					<h1>Authorization Error</h1>
					<p class="text muted" id="oauth-error-text" style="margin-top: 0.5rem;"></p>
					<a href="/" style="display:block;margin-top:1rem;font-size:0.9rem;">Back to Home</a>
				</div>
			</div>
		`

		this.querySelector('#consent-form').addEventListener('submit', this.handleConsentSubmit)
		this.prepare()
	}

	prepare = async () => {
		try {
			const search = window.location.search || ''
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
		this.querySelector('#oauth-loading').style.display = 'none'
		this.querySelector('#oauth-prompt').style.display = 'none'
		this.querySelector('#oauth-token-display').style.display = 'none'
		const errEl = this.querySelector('#oauth-error')
		errEl.style.display = 'block'
		this.querySelector('#oauth-error-text').textContent = msg
	}

	renderPrompt = () => {
		const { consentToken, clientName, signedInUser } = this.prep
		this.querySelector('#oauth-loading').style.display = 'none'
		this.querySelector('#oauth-prompt').style.display = 'block'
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
				this.querySelector('#oauth-prompt').style.display = 'none'
				const tokenView = this.querySelector('#oauth-token-display')
				tokenView.style.display = 'block'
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
