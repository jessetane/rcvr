import hb from 'hyperbind'
import state from '../state.js'
import { fmtPhone } from '../util.js'

class Nav extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div id=left>
	<h2><a href=/>${state.appName}</a></h2>
</div>
<div id=right>
	<a href=/account id=account class=hidden></a>
	<button id=menu class=medium>Menu</button>
</div>`
		this.querySelector('#menu').addEventListener('click', () => {
			if (state.menu.classList.contains('show')) {
				state.menu.classList.remove('show')
			} else {
				state.menu.classList.add('show')
			}
		})
		state.addEventListener('change', this.render)
		this.render()
	}

	render = async () => {
		const data = state.data.load('account', this)
		const account = data.account.value
		const user = account?.user
		const identities = account?.identities || []
		const primary = identities.find(i => i.is_profile) || identities[0]
		const primaryText = user?.display_name || (primary ? (primary.provider === 'phone' ? fmtPhone(primary.identifier) : primary.identifier) : 'Account')
		hb(this, {
			'#account': {
				$text: primaryText,
				$class: { hidden: !user }
			}
		})
		if (this.classList.contains('full')) {
			state.app.style.paddingTop =
			state.menu.style.paddingTop =
			state.tray.outer.style.paddingTop =
			state.tray.closeBtn.style.marginTop = null
		} else {
			state.app.style.paddingTop =
			state.menu.style.paddingTop =
			state.tray.outer.style.paddingTop =
			state.tray.closeBtn.style.marginTop = this.offsetHeight + 'px'
		}
	}
}

customElements.define('x-nav', Nav)
