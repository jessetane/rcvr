import url from 'url-state'
import DataLoader from './data-loader.js'
import WebSocketRpc from './websocket-rpc.js'
import {
	request,
	getAppName,
	getAppDescription,
	getCompanyName,
	getCompanyShortName,
	getCompanyUrl,
	getCompanyEmail
} from './util.js'

// state object is just a plain EventTarget
const state = new EventTarget()
window.state = state
export default state

// emit change when url changes
state.url = url
url.addEventListener('change', () => state.change())

// els
state.app = document.querySelector('x-app')
state.nav = document.querySelector('x-nav')
state.tray = document.querySelector('x-tray')
state.menu = document.querySelector('x-menu')
state.log = document.querySelector('x-log')

// api methods
state.change = function (evt) {
	state.dispatchEvent(evt || new Event('change'))
}

state.task = async function (label, fn) {
	const a = state.log.alert(`${label}...`)
	try {
		const res = await fn()
		a.clear()
		state.log.alert(`${label} successful`)
		return res
	} catch (err) {
		a.clear()
		let msg = `${label} failed`
		if (err.message) msg += `: ${err.message}`
		state.log.error(msg)
	}
}

// data sources
state.data = new DataLoader({
	sources: {
		account: async function () {
			let res
			try {
				res = await request('/api/account')
			} catch (err) {
				state.rpc.disconnect()
				if (err.code !== 401) {
					throw err
				}
				return
			}
			state.rpc.connect()
			return res.json()
		},
		session: async function () {
			const sid = state.url.params.session_id
			const query = sid ? `?session_id=${encodeURIComponent(sid)}` : ''
			const res = await request(`/api/auth${query}`)
			return res.json()
		},
		agents: async function () {
			const res = await request('/api/agents')
			return res.json()
		},
		version: async function () {
			const res = await request('/api/version')
			return res.json()
		},
		agent: async function (id) {
			const res = await request(`/api/agents/${id}`)
			return res.json()
		},
		interactions: async function (agentId) {
			const res = await request(`/api/agents/${agentId}/interactions`)
			return res.json()
		},
		interaction: async function (agentId, interactionId) {
			const res = await request(`/api/agents/${agentId}/interactions/${interactionId}`)
			return res.json()
		},
		members: async function (agentId) {
			const res = await request(`/api/agents/${agentId}/members`)
			return res.json()
		},
		mcpServers: async function (agentId) {
			const res = await request(`/api/agents/${agentId}/mcp-servers`)
			return res.json()
		},
		voiceProvider: async function (provider) {
			const res = await request(`/api/voice/providers/${provider}`)
			return res.json()
		},
		notes: async function (agentId) {
			const res = await request(`/api/agents/${agentId}/notes`)
			return res.json()
		},
		templates: async function () {
			const res = await request('/api/templates')
			return res.json()
		},
		template: async function (id) {
			const res = await request(`/api/templates/${id}`)
			return res.json()
		},
		plans: async function () {
			const res = await request('/api/plans')
			return res.json()
		},
		usage: async function (agentId) {
			const res = await request(`/api/agents/${agentId}/usage`)
			return res.json()
		}
	}
})

// websocket
state.rpc = new WebSocketRpc({
	url: '/ws',
	serialize: JSON.stringify,
	deserialize: JSON.parse,
	methods: {
		change: (payload) => {
			const agentId = payload?.agentId
			const interactionId = payload?.interactionId
			if (payload?.notes && agentId) {
				state.data.invalidate([`notes/${agentId}`])
			} else if (agentId && interactionId) {
				state.data.invalidate([`interactions/${agentId}`, `interaction/${agentId}/${interactionId}`, `usage/${agentId}`])
			} else if (agentId) {
				state.data.invalidate(['agents', `agent/${agentId}`, `usage/${agentId}`, `notes/${agentId}`])
				for (const key of state.data.cacheSource.keys()) {
					if (key === `interactions/${agentId}` || key.startsWith(`interaction/${agentId}/`)) {
						state.data.cacheSource.delete(key)
					}
				}
			} else {
				state.data.invalidate('agents')
				for (const key of state.data.cacheSource.keys()) {
					if (key.startsWith('interaction') || key.startsWith('notes') || key.startsWith('agent/') || key.startsWith('usage/')) {
						state.data.cacheSource.delete(key)
					}
				}
			}
			state.change()
		}
	}
})

let resizeTimeout
window.addEventListener('resize', function () {
	clearTimeout(resizeTimeout)
	resizeTimeout = setTimeout(state.change, 100)
})

// main
state.appName = getAppName()
state.appDescription = getAppDescription()
state.companyName = getCompanyName()
state.companyShortName = getCompanyShortName()
state.companyUrl = getCompanyUrl()
state.companyEmail = getCompanyEmail()
state.change()
