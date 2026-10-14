import Modal from '../modal/index.js'

class FieldEditor extends Modal {
	constructor () {
		super()
	}

	connectedCallback () {
		super.connectedCallback()
		const label = this.fieldKey.split('_').map(w => w.replace(/^./, c => c.toUpperCase())).join(' ')
		const content = document.createElement('div')
		content.className = 'column field-editor'
		content.innerHTML = `
			<h3>${label}</h3>
			<div id="editor-container" class="column tight"></div>
			<div class="row tight" style="justify-content:flex-end;">
				<button id="cancel" class="small secondary">Cancel</button>
				<button id="save" class="small">Save</button>
			</div>
		`
		const container = content.querySelector('#editor-container')
		let input;
		if (this.schema.options) {
			input = document.createElement('select')
			input.innerHTML = '<option value="">—</option>' + this.schema.options.map(o => `<option value="${o.value}">${o.label}</option>`).join('')
			input.value = this.currentValue || ''
		} else if (this.schema.type === 'boolean') {
			input = document.createElement('input')
			input.type = 'checkbox'
			input.checked = !!this.currentValue
			input.style.width = '1.5rem'
			input.style.height = '1.5rem'
		} else if (this.schema.type === 'number') {
			input = document.createElement('input')
			input.type = 'number'
			input.value = this.currentValue || ''
		} else if (this.fieldKey.includes('dob') || this.fieldKey.includes('date')) {
			input = document.createElement('input')
			input.type = 'date'
			if (this.currentValue) {
				const d = new Date(this.currentValue)
				if (!isNaN(d.getTime())) {
					input.value = d.toISOString().split('T')[0]
				}
			}
		} else if (this.schema.type === 'string' && (this.fieldKey === 'summary' || this.fieldKey.includes('notes') || (this.schema.description && this.schema.description.length > 100))) {
			input = document.createElement('textarea')
			input.rows = 5
			input.value = this.currentValue || ''
		} else {
			input = document.createElement('input')
			input.type = 'text'
			input.value = this.currentValue || ''
		}
		const save = async () => {
			let newValue = input.type === 'checkbox' ? input.checked : input.value
			if (input.type === 'number') newValue = parseFloat(newValue)
			if (input.type === 'date' && newValue) {
				newValue = new Date(newValue).toISOString()
			}
			if (newValue === '') newValue = null
			if (this.onSave) {
				await this.onSave(newValue)
			}
			this.close()
		}
		container.appendChild(input)
		content.querySelector('#cancel').onclick = () => this.close()
		content.querySelector('#save').onclick = save
		input.onkeydown = e => {
			if (e.key === 'Enter') {
				if (input.tagName === 'TEXTAREA' && !e.metaKey && !e.ctrlKey) return
				e.preventDefault()
				save()
			}
		}
		this.inner.innerHTML = ''
		this.inner.appendChild(content)
		setTimeout(() => input.focus(), 100)
	}
}

customElements.define('x-field-editor', FieldEditor)
export default FieldEditor
