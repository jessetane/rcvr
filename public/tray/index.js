import hb from 'hyperbind'
import state from '../state.js'

class Tray extends HTMLElement {
	connectedCallback () {
		state.tray = this
		this.classList.add('tray')
		this.innerHTML = `
			<div id="close" class="pointer">✕</div>
			<div id=outer>
				<div id="inner"></div>
			</div>
		`
		this.outer = this.querySelector('#outer')
		this.inner = this.querySelector('#inner')
		this.closeBtn = this.querySelector('#close')
		this.closeBtn.addEventListener('click', this.close)
		this.addEventListener('transitionend', evt => {
			if (evt.target === this && !this.classList.contains('show')) {
				this.inner.innerHTML = ''
			}
		})
		state.addEventListener('change', this.render)
		this.render()
	}

	set content (el) {
		this.inner.innerHTML = ''
		if (typeof el === 'string') {
			this.inner.innerHTML = el
		} else if (el) {
			this.inner.appendChild(el)
		}
		this.classList.add('show')
		this.render()
	}

	close = () => {
		this.classList.remove('show')
		if (!this.classList.contains('animate')) {
			this.inner.innerHTML = ''
		}
		this.render()
		this.dispatchEvent(new Event('close'))
	}

	render = async () => {
		const footer = document.querySelector('x-footer')
		const innerWidth = window.innerWidth
		if (innerWidth >= 768 && this.classList.contains('show')) {
			const width = this.offsetWidth + 'px'
			state.app.style.paddingRight = width
			if (footer) footer.style.paddingRight = width
		} else {
			state.app.style.paddingRight = null
			if (footer) footer.style.paddingRight = null
		}
	}
}

customElements.define('x-tray', Tray)
