import 'dotenv/config'
import http from 'http'
import { WebSocketServer } from 'ws'
import RpcEngine from 'rpc-engine'
import db, { runMigrations } from './db.js'
import { getAgentCapabilities } from './router.js'
import * as agents from './agents.js'
import * as interactions from './interactions.js'
import { handleHttpRequest, getSession } from './http.js'
import { onChange } from './events.js'

await runMigrations()
await interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Startup Error]', e))
setInterval(() => interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Interval Error]', e)), 5 * 60 * 1000)
await agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Startup Error]', e))
setInterval(() => agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Interval Error]', e)), 60 * 60 * 1000)

const PORT = process.env.PORT || 8080
const server = http.createServer(handleHttpRequest)
server.listen(PORT, () => {
	console.log(`server listening on port ${PORT}`)
})

const wsServer = new WebSocketServer({ server })
let wsClients = []
wsServer.on('connection', async (socket, req) => {
	const session = await getSession(req)
	if (!session || !session.user_id) {
		socket.close(4401, 'Unauthorized')
		return
	}
	const client = new RpcEngine()
	client.userId = session.user_id
	wsClients.push(client)
	client.serialize = JSON.stringify
	client.deserialize = JSON.parse
	client.methods = {
		ping: async () => {}
	}
	client.send = socket.send.bind(socket)
	socket.on('message', client.receive)
	socket.on('close', () => {
		wsClients = wsClients.filter(c => c !== client)
	})
})

function notifyWsClients (payload) {
	const data = typeof payload === 'object' && payload !== null ? payload : (payload ? { agentId: payload } : {})
	const agentId = data.agentId
	for (const client of wsClients) {
		if (agentId && !getAgentCapabilities(client.userId, agentId).length) {
			continue
		}
		try {
			client.call('change', data)
		} catch (err) {
			console.error('failed to dispatch:', err)
		}
	}
}

onChange(notifyWsClients)

if (process.env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
	process.on('uncaughtException', err => {
		console.error('[uncaughtException]', err)
	})
	process.on('unhandledRejection', reason => {
		console.error('[unhandledRejection]', reason)
	})
	let shuttingDown = false
	function shutdown () {
		if (shuttingDown) return
		shuttingDown = true
		setTimeout(() => process.exit(0), 5000).unref()
		wsServer.close()
		server.closeIdleConnections?.()
		server.close(() => {
			try {
				db.close()
			} catch {}
			process.exit(0)
		})
	}
	process.on('SIGTERM', shutdown)
	process.on('SIGINT', shutdown)
}

export { server, wsServer }
