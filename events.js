import { EventEmitter } from 'events'

const bus = new EventEmitter()
const pendingPayloads = new Map()
let flushTimer = null

export function notifyChange (payload = null) {
	const data = typeof payload === 'object' && payload !== null ? payload : (payload ? { agentId: payload } : {})
	const key = data.agentId || '__global__'
	const existing = pendingPayloads.get(key) || {}
	pendingPayloads.set(key, { ...existing, ...data })
	if (!flushTimer) {
		flushTimer = setTimeout(() => {
			flushTimer = null
			const batch = Array.from(pendingPayloads.values())
			pendingPayloads.clear()
			for (const item of batch) {
				bus.emit('change', item)
			}
		}, 50)
		if (flushTimer.unref) flushTimer.unref()
	}
}

export function onChange (fn) {
	bus.on('change', fn)
}

export default bus
