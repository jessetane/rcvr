import {
	ROLE_CAPABILITIES,
	userHasCapability,
	getAgentCapabilities,
	checkCapability,
	routes,
	matchRoute,
	dispatchApiRequest,
	getApiSpec,
	version
} from './router.js'
import { registerRoutes } from './routes/index.js'

registerRoutes(version, getApiSpec)

export {
	ROLE_CAPABILITIES,
	userHasCapability,
	getAgentCapabilities,
	checkCapability,
	routes,
	dispatchApiRequest,
	getApiSpec
}
