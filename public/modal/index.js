class Modal extends HTMLElement {
  constructor () {
    super()
		this.autoShow = true
		this.wantsIntentionalClose = false
  }

  connectedCallback () {
    this.classList.add('modal', 'hide')
    this.innerHTML = `<div id=scroller>
	<div id=outer>
		<div id=inner></div>
		<div id=close>✕</div>
	</div>
</div>`
    const inner = this.inner = this.querySelector('#inner')
    const outer = this.outer = this.querySelector('#outer')
    const scroller = this.scroller = this.querySelector('#scroller')
    if (this.embedUrl) {
      inner.innerHTML = `<iframe src=${this.embedUrl}></iframe>`
    } else if (typeof this.content === 'string') {
      inner.innerHTML = this.content
    } else if (this.content) {
      inner.appendChild(this.content)
    }
    this.closeBtn = this.querySelector('#close')
    this.addEventListener('click', evt => {
      var target = evt.target
      if ((target === this || target === scroller) && !this.wantsIntentionalClose || target === this.closeBtn) {
        this.close()
      }
    })
		if (this.autoShow) {
			setTimeout(() => this.classList.remove('hide'), 50)
		}
  }

  close = () => {
    this.dispatchEvent(new Event('close.before'))
    this.classList.add('hide')
    let removed = false
    const onEnd = () => {
      if (removed) return
      removed = true
      this.remove()
      this.dispatchEvent(new Event('close'))
    }
    this.addEventListener('transitionend', onEnd, { once: true })
    setTimeout(onEnd, 400)
  }
}

customElements.define('x-modal', Modal)

export default Modal
