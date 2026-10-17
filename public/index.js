import state from './state.js'
import './nav/index.js'
import './footer/index.js'
import './tray/index.js'
import './menu/index.js'
import './log/index.js'
import './home/index.js'
import './terms/index.js'
import './privacy/index.js'
import './login/index.js'
import './login-verify/index.js'
import './account/index.js'
import './auth/index.js'
import './oauth-authorize/index.js'
import './agents-index/index.js'
import './agent-new/index.js'
import './interaction-meta/index.js'
import './interactions-index/index.js'
import './interaction-single/index.js'
import './agent-nav/index.js'
import './agent-settings/index.js'
import './agent-plan/index.js'
import './agent-team/index.js'
import './agent-notes/index.js'
import './agent-test/index.js'
import './not-found/index.js'

const routes = [
	[/^\/$/, 'x-home'],
	[/^\/terms$/, 'x-terms'],
	[/^\/privacy$/, 'x-privacy'],
	[/^\/login$/, 'x-login'],
	[/^\/login\/verify$/, 'x-login-verify'],
	[/^\/auth$/, 'x-auth'],
	[/^\/oauth\/authorize$/, 'x-oauth-authorize'],
	[/^\/account$/, 'x-account'],
	[/^\/agents$/, 'x-agents-index'],
	[/^\/agents\/new$/, 'x-agent-new'],
	[/^\/agents\/(?<agentId>[^\/]+)\/settings$/, 'x-agent-settings'],
	[/^\/agents\/(?<agentId>[^\/]+)\/plan$/, 'x-agent-plan'],
	[/^\/agents\/(?<agentId>[^\/]+)\/team$/, 'x-agent-team'],
	[/^\/agents\/(?<agentId>[^\/]+)\/notes$/, 'x-agent-notes'],
	[/^\/agents\/(?<agentId>[^\/]+)\/interactions\/(?<interactionId>[^\/]+)$/, 'x-interaction-single'],
	[/^\/agents\/(?<agentId>[^\/]+)$/, 'x-interactions-index']
]

function matchRoute (pathname) {
	for (const [pattern, tag] of routes) {
		const match = pathname.match(pattern)
		if (match) {
			return { tag, params: match.groups || {} }
		}
	}
	return { tag: 'x-not-found', params: {} }
}

class App extends HTMLElement {
	connectedCallback () {
		setTimeout(() => {
			state.app.classList.add('animate')
			state.menu.classList.add('animate')
			state.tray.classList.add('animate')
		})
		state.addEventListener('change', this.render)
		this.render()
	}

	render = () => {
		const pathname = state.url.pathname
		const { tag, params } = matchRoute(pathname)
		state.params = params
		const viewTag = tag.toUpperCase()
		const sameTag = this.view && this.view.nodeName === viewTag
		const paramsChanged = !sameTag || Object.keys(params).some(k => this.view[k] !== params[k])

		if (!sameTag || paramsChanged) {
			if (this.view) {
				this.view.remove()
			}
			this.view = document.createElement(tag)
			Object.assign(this.view, params)
			this.appendChild(this.view)
			if (!state.url.hash) {
				window.scrollTo(0, 0)
			}
			if (this.view.themeColor) {
				state.themeColor = this.view.themeColor
			}
		}

		const hash = state.url.hash
		if (hash && !this.isAnchored) {
			this.isAnchored = true
			const images = Array.from(this.view.querySelectorAll('img'))
			if (images.length) {
				let toLoad = images.length
				images.forEach(img => {
					img.addEventListener('load', () => {
						if (--toLoad === 0) this.anchor(hash)
					}, { once: true })
				})
			} else {
				setTimeout(() => {
					this.anchor(hash)
				}, 250)
			}
		}
	}

	anchor (hash) {
		const el = this.view.querySelector(hash)
		el?.scrollIntoView({ block: 'start' })
	}
}

customElements.define('x-app', App)
