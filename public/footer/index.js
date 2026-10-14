import state from '../state.js'

class Footer extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `
			<div id=outer>
				<div id=inner class="row spread">
					<div id="left">
						<a href="${state.companyUrl}" target="_blank" rel="noopener">${state.companyShortName}</a>
					</div>
					<div id="center" class="row">
						<a href="/privacy">Privacy</a>
						<a href="/privacy#data">Data</a>
						<a href="/terms">Terms</a>
					</div>
					<div id="right" class="row tight">
						<span class="muted">&copy; ${new Date().getFullYear()}</span>
					</div>
				</div>
			</div>
		`
	}
}

customElements.define('x-footer', Footer)
