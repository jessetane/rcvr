import hb from 'hyperbind'
import state from '../state.js'

class Home extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div class="column centerX centerY">
	<h1>${state.appName}</h1>
	<a id=login class="button positive" href=/login>Log in</a>
</div>`
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
	}

	render = () => {
		const data = state.data.load('account', this)
		const { account } = data
		const signedIn = !account.loading && !account.error && !!account.value
		hb(this, {
			'#login': {
				$text: signedIn ? 'Go to app' : 'Log in',
				$attr: { href: signedIn ? '/agents' : '/login' }
			}
		})
	}
}

customElements.define('x-home', Home)
