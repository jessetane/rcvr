import { registerAuthRoutes } from './auth.js'
import { registerAgentRoutes } from './agents.js'
import { registerInteractionRoutes } from './interactions.js'
import { registerWebhookRoutes } from './webhooks.js'

export function registerRoutes () {
	registerAuthRoutes()
	registerAgentRoutes()
	registerInteractionRoutes()
	registerWebhookRoutes()
}
