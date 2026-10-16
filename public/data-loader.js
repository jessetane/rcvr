class DataLoader extends EventTarget {
	sources = {}
	cacheSource = new Map()
	cacheUser = new WeakMap()

	constructor (opts = {}) {
		super()
		Object.assign(this.sources, opts.sources || {})
		let scheduled = false
		const pendingUpdates = new Set()
		const flushUpdates = () => {
			scheduled = false
			const targets = Array.from(pendingUpdates)
			pendingUpdates.clear()
			for (const target of targets) {
				if (target.requestUpdate) {
					target.requestUpdate()
				} else if (target.change) {
					target.change()
				} else if (target.render) {
					target.render()
				}
			}
			this.dispatchEvent(new Event('change'))
		}

		this.scheduleUpdate = (target) => {
			if (target) pendingUpdates.add(target)
			if (!scheduled) {
				scheduled = true
				queueMicrotask(flushUpdates)
			}
		}

		this.cancelUpdate = (target) => {
			if (target) pendingUpdates.delete(target)
		}
	}

	get (name) {
		const cached = this.cacheSource.get(name)
		return cached?.value
	}

	load () {
		return this.watch(...arguments)
	}

	watch (sourceNames, cacheKey) {
		if (!Array.isArray(sourceNames)) {
			sourceNames = [sourceNames]
		}
		if (!cacheKey || (typeof cacheKey !== 'object' && typeof cacheKey !== 'function')) {
			return {}
		}
		let cacheUser = this.cacheUser.get(cacheKey)
		if (!cacheUser) {
			this.cacheUser.set(cacheKey, cacheUser = {})
		}
		for (let name of sourceNames) {
			let promise = this.cacheSource.get(name)
			if (!promise) {
				const parts = name.split('/')
				const sourceName = parts[0]
				const source = this.sources[sourceName]
				if (!source) throw new Error('unkown data source: ' + sourceName)
				promise = source(...parts.slice(1))
				promise.watchers = new Set()
				this.cacheSource.set(name, promise)
			}
			promise.watchers.add(cacheKey)
			let result = cacheUser[name]
			if (!promise && result) continue
			if (promise === result?.promise) continue
			result = cacheUser[name] = { promise, loading: true, value: result?.value }
			promise.then(value => {
				result.value = value
			}).catch(err => {
				delete result.value
				result.error = err
			}).finally(() => {
				result.loading = false
				this.scheduleUpdate(cacheKey)
			})
		}
		return cacheUser
	}

	unwatch (sourceNames, cacheKey) {
		if (arguments.length === 1 && typeof sourceNames === 'object' && sourceNames !== null) {
			cacheKey = sourceNames
			sourceNames = Object.keys(this.cacheUser.get(cacheKey) || {})
		}
		if (!Array.isArray(sourceNames)) {
			sourceNames = [sourceNames]
		}
		if (!cacheKey || (typeof cacheKey !== 'object' && typeof cacheKey !== 'function')) {
			return
		}
		this.cancelUpdate?.(cacheKey)
		const cacheUser = this.cacheUser.get(cacheKey)
		if (cacheUser) {
			for (let name of sourceNames) {
				delete cacheUser[name]
			}
			if (Object.keys(cacheUser).length === 0) {
				this.cacheUser.delete(cacheKey)
			}
		}
		for (let name of sourceNames) {
			let promise = this.cacheSource.get(name)
			if (promise) {
				promise.watchers.delete(cacheKey)
				if (promise.watchers.size === 0) {
					const parts = name.split('/')
					this.sources[parts[0]]?.unwatch?.(...parts.slice(1))
				}
			}
		}
	}

	unwatchSource (name) {
		const promise = this.cacheSource.get(name)
		if (promise?.watchers) {
			for (const watcher of Array.from(promise.watchers)) {
				this.unwatch(name, watcher)
			}
		}
		this.cacheSource.delete(name)
	}
	invalidate (sourceNames) {
		if (sourceNames) {
			if (!Array.isArray(sourceNames)) {
				sourceNames = [sourceNames]
			}
			for (let name of sourceNames) {
				this.cacheSource.delete(name)
			}
		} else {
			this.cacheSource = new Map()
		}
	}

	invalidatePrefix (prefix) {
		for (const key of this.cacheSource.keys()) {
			if (key === prefix || key.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) {
				this.cacheSource.delete(key)
			}
		}
	}
}

export { DataLoader }
export default DataLoader
