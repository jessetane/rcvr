class DataLoader extends EventTarget {
	sources = {}
	cacheSource = new Map()
	cacheUser = new WeakMap()

	constructor (opts = {}) {
		super()
		Object.assign(this.sources, opts.sources || {})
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
				if (cacheKey.requestUpdate) {
					cacheKey.requestUpdate()
				} else if (cacheKey.change) {
					cacheKey.change()
				} else if (cacheKey.render) {
					cacheKey.render()
				}
				this.dispatchEvent(new Event('change'))
			})
		}
		return cacheUser
	}

	unwatch (sourceNames, cacheKey) {
		if (!Array.isArray(sourceNames)) {
			sourceNames = [sourceNames]
		}
		if (!cacheKey || (typeof cacheKey !== 'object' && typeof cacheKey !== 'function')) {
			return
		}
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
}

export { DataLoader }
export default DataLoader
