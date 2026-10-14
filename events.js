import { EventEmitter } from 'events'

const bus = new EventEmitter()

export function notifyChange (payload = null) {
	setTimeout(() => bus.emit('change', payload), 50)
}

export function onChange (fn) {
	bus.on('change', fn)
}

export default bus
