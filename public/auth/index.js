import hb from 'hyperbind'
import state from '../state.js'
import { escapeHtml } from '../util.js'

class AuthConfirm extends HTMLElement {
	connectedCallback () {
		this.token = state.url.params.token || state.url.params.id || null
		this.returnTo = state.url.params.return_to || null
		this.inspection = null
		this.error = null
		this.busy = false
		this.approved = false
		this.resultMsg = null
		this.resultTitle = null

		if (!this.token) {
			window.location.href = '/login'
			return
		}

		this.innerHTML = `
			<div class="auth-card" style="margin: 2rem auto; width: 100%; max-width: 440px;">
				<div id="auth-loading" class="column centerY" style="padding: 2rem 0;">
					<p class="text muted">Loading sign-in request...</p>
				</div>
				<div id="auth-content" class="column tight" style="display: none; gap: 1.25rem;">
					<div>
						<h1 id="auth-title"></h1>
						<p id="auth-byline" class="text muted" style="margin-top: 0.25rem;"></p>
					</div>
					<div class="details-box">
						<div><span class="muted" id="user-label-name">Requesting Device:</span> <strong class="bold" id="user-label-val"></strong></div>
						<div id="ip-box" style="display: none;"><span class="muted">IP Address:</span> <strong class="bold" id="ip-val"></strong></div>
					</div>
					<div class="warning-box">
						<span>⚠️</span>
						<div id="warning-text"></div>
					</div>
					<div id="auth-actions" class="column tight">
						<button type="button" id="approve-btn" class="positive" style="width: 100%; justify-content: center;">Approve</button>
						<a href="/" style="align-self: center; font-size: 0.85rem; margin-top: 0.25rem;">Cancel / Deny</a>
					</div>
					<div id="auth-result" style="display: none; text-align: center; margin-top: 1rem;"></div>
				</div>
				<div id="auth-error" class="column centerY" style="display: none; text-align: center;">
					<h1>Invalid Link</h1>
					<p id="error-message" class="text muted" style="margin-top: 0.5rem;">This sign-in link is invalid or has expired.</p>
					<a href="/login" style="margin-top: 1rem; font-size: 0.9rem;">Back to Sign In</a>
				</div>
			</div>
		`

		this.querySelector('#approve-btn').addEventListener('click', this.handleApprove)
		this.loadInspection()
	}

	loadInspection = async () => {
		try {
			const res = await fetch(`/api/auth?token=${encodeURIComponent(this.token)}`)
			const data = await res.json()
			if (!res.ok) {
				this.showError(data.error || 'This sign-in link is invalid or has expired.')
				return
			}
			this.inspection = data
			this.renderInspection()
		} catch (err) {
			this.showError('Failed to verify sign-in link')
		}
	}

	showError = (msg) => {
		this.querySelector('#auth-loading').style.display = 'none'
		this.querySelector('#auth-content').style.display = 'none'
		const errEl = this.querySelector('#auth-error')
		errEl.style.display = 'flex'
		this.querySelector('#error-message').textContent = msg
	}

	renderInspection = () => {
		const { email, device, ip, isLink, willMerge, targetUser } = this.inspection
		const title = isLink ? (willMerge ? 'Merge Account & Link Email' : 'Link Email to Account') : 'Approve Sign-in'
		const userLabel = isLink ? (targetUser?.display_name ? `${targetUser.display_name} (${targetUser.identifier || targetUser.id})` : (targetUser?.identifier || targetUser?.id || 'Your Account')) : (device || 'Unknown Device')
		const btnText = isLink ? (willMerge ? 'Approve & Merge Accounts' : 'Link Email') : 'Approve Sign-in'

		this.querySelector('#auth-loading').style.display = 'none'
		this.querySelector('#auth-content').style.display = 'flex'
		this.querySelector('#auth-title').textContent = title
		this.querySelector('#auth-byline').innerHTML = isLink ? `Link email <strong>${escapeHtml(email)}</strong> to your account` : `Sign-in requested for <strong>${escapeHtml(email)}</strong>`
		this.querySelector('#user-label-name').textContent = isLink ? 'Account:' : 'Requesting Device:'
		this.querySelector('#user-label-val').textContent = userLabel

		if (!isLink && ip) {
			this.querySelector('#ip-box').style.display = 'block'
			this.querySelector('#ip-val').textContent = ip
		} else {
			this.querySelector('#ip-box').style.display = 'none'
		}

		const warnText = willMerge
			? 'This email is associated with an existing account. Approving will merge all agents, settings, and sessions into your current account.'
			: `Only approve this request if you initiated it.${isLink ? ' This will add this email as a verified sign-in method.' : ' Approving will immediately sign in the requesting device.'}`
		this.querySelector('#warning-text').textContent = warnText

		const approveBtn = this.querySelector('#approve-btn')
		approveBtn.textContent = btnText
	}

	handleApprove = async () => {
		if (this.busy) return
		const btn = this.querySelector('#approve-btn')
		btn.disabled = true
		btn.textContent = 'Approving...'
		this.busy = true
		try {
			const res = await fetch('/api/auth', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ token: this.token })
			})
			const data = await res.json()
			if (!res.ok) throw new Error(data.error || 'Failed to approve request')

			const isLink = Boolean(this.inspection?.isLink)
			if (isLink && data.requiresMfa && data.session_id) {
				window.location.href = `/login/verify?session_id=${encodeURIComponent(data.session_id)}`
				return
			}
			if (isLink && this.returnTo && data.complete) {
				window.location.href = this.returnTo
				return
			}

			this.querySelector('#auth-actions').style.display = 'none'
			const resultEl = this.querySelector('#auth-result')
			resultEl.style.display = 'block'
			const successTitle = isLink ? 'Email Linked' : 'Sign-in Approved'
			let msg = isLink
				? 'Your email has been successfully linked to your account.'
				: 'Your requesting device is now signed in. You can close this window and return to your device.'
			if (data.requiresMfa) {
				msg = `This verification step is complete. Please return to your requesting device to complete remaining verification (${data.remainingFactors || 1} factor${data.remainingFactors === 1 ? '' : 's'} remaining).`
			}
			resultEl.innerHTML = `
				<div style="font-size: 2rem; margin-bottom: 0.5rem;">✅</div>
				<h3>${escapeHtml(successTitle)}</h3>
				<p class="text muted" style="margin-top: 0.25rem;">${escapeHtml(msg)}</p>
				${this.returnTo ? `<a href="${escapeHtml(this.returnTo)}" class="button positive" style="margin-top: 1rem; display: inline-flex;">Continue</a>` : ''}
			`
		} catch (err) {
			btn.disabled = false
			const isLink = Boolean(this.inspection?.isLink)
			const willMerge = Boolean(this.inspection?.willMerge)
			btn.textContent = isLink ? (willMerge ? 'Approve & Merge Accounts' : 'Link Email') : 'Approve Sign-in'
			alert(err.message || 'Error approving request')
		} finally {
			this.busy = false
		}
	}
}

customElements.define('x-auth', AuthConfirm)
