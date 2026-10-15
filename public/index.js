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
import './agents-index/index.js'
import './agent-new/index.js'
import './interaction-meta/index.js'
import './interactions-index/index.js'
import './interaction-single/index.js'
import './agent-nav/index.js'
import './agent-settings/index.js'
import './agent-team/index.js'
import './agent-notes/index.js'
import './agent-test/index.js'
import './not-found/index.js'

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
		let view = null
		if (pathname === '/') {
			view = 'x-home'
		} else if (pathname === '/terms') {
			view = 'x-terms'
		} else if (pathname === '/privacy') {
			view = 'x-privacy'
		} else if (pathname === '/login') {
			view = 'x-login'
		} else if (pathname === '/login/verify') {
			view = 'x-login-verify'
		} else if (pathname === '/account') {
			view = 'x-account'
		} else if (pathname === '/agents') {
			view = 'x-agents-index'
		} else if (pathname === '/agents/new') {
			view = 'x-agent-new'
		} else if (pathname.match(/^\/agents\/[^\/]+\/settings$/)) {
			view = 'x-agent-settings'
		} else if (pathname.match(/^\/agents\/[^\/]+\/team$/)) {
			view = 'x-agent-team'
		} else if (pathname.match(/^\/agents\/[^\/]+\/notes$/)) {
			view = 'x-agent-notes'
		} else if (pathname.match(/^\/agents\/[^\/]+\/test$/)) {
			view = 'x-agent-test'
		} else if (pathname.match(/^\/agents\/[^\/]+$/)) {
			view = 'x-interactions-index'
		} else if (pathname.match(/^\/agents\/[^\/]+\/interactions\/[^\/]+$/)) {
			view = 'x-interaction-single'
		} else {
			view = 'x-not-found'
		}
		view = view.toUpperCase()
		if (!this.view || this.view.nodeName !== view || (this.view.requiresPathnameMatch && this.view.requiresPathnameMatch !== pathname)) {
			if (this.view) {
				this.view.remove()
			}
			this.view = document.createElement(view)
			this.appendChild(this.view)
			if (!state.url.hash) {
				window.scrollTo(0, 0)
			}
			state.themeColor = this.view.themeColor
			state.change()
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
