class NotFound extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div class=column>
	<h1>Not found</h1>
</div>`
	}
}

customElements.define('x-not-found', NotFound)
