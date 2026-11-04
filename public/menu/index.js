import hb from 'hyperbind'
import state from '../state.js'

const theme = localStorage.getItem('theme')
if (theme) {
	document.documentElement.dataset.theme = theme
}

class Menu extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<a href=/ class=button>Home</a>
<a href=/agents class=button>Agents</a>
<a href=/account class=button>Account</a>
<!--
<a href=/about class=button>About</a>
<a href=/faq class=button>FAQ</a>
-->
<a href=/terms class=button>Terms</a>
<a href=/privacy class=button>Privacy</a>
<a href=/login class=button>Log in</a>
<div id=version></div>
<div id=theme class="row tight spread fill">
	<button id=auto class=short>Auto</button>
	<button id=light class=short>Light</button>
	<button id=dark class=short>Dark</button>
</div>`
		this.querySelector('#theme').addEventListener('click', evt => {
			const theme = evt.target.id
			switch (theme) {
				case 'light':
				case 'dark':
					localStorage.setItem('theme', theme)
					document.documentElement.dataset.theme = theme
					break
				case 'auto':
					localStorage.removeItem('theme')
					delete document.documentElement.dataset.theme
					break
			}
			this.render()
		})
		document.addEventListener('click', evt => {
			const target = evt.target
			if ((this.contains(target) && target !== this && !target.closest('#theme') && !target.closest('#version')) || target.nodeName === 'A') {
				state.menu.classList.remove('show')
			}
		})
		state.url.addEventListener('change', () => {
			this.classList.remove('show')
		})
		state.addEventListener('change', this.render)
	}

	render = () => {
		const data = state.data.load(['account', 'version'], this)
		const account = data.account.value
		const version = data.version?.value
		const user = account?.user
		const isLoggedIn = !!user
		const theme = localStorage.getItem('theme') || 'auto'
		hb(this, {
			'[href="/agents"],[href="/account"]': {
				$class: {
					hidden: !isLoggedIn
				}
			},
			'[href="/login"]': {
				$class: {
					hidden: isLoggedIn
				}
			},
			'#version': {
				$class: { hidden: !version },
				$text: version ? `v${version}` : ''
			},
			'#light,#dark,#auto': { $class: { hover: false }},
			[`#${theme}`]: { $class: { hover: true }},
		})
	}
}

customElements.define('x-menu', Menu)
