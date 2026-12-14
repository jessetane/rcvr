import 'dotenv/config'
import http from 'http'
import { WebSocketServer } from 'ws'
import RpcEngine from 'rpc-engine'
import db, { runMigrations } from './db.js'
import * as agents from './agents.js'
import * as interactions from './interactions.js'
import { cleanExpiredSessions } from './api/sessions.js'
import { handleHttpRequest, getSession } from './http.js'
import { onChange } from './events.js'

await runMigrations()
cleanExpiredSessions()
setInterval(cleanExpiredSessions, 10 * 60 * 1000).unref()
await interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Startup Error]', e))
setInterval(() => interactions.reconcilePendingSummaries().catch(e => console.error('[Reconcile Interval Error]', e)), 5 * 60 * 1000).unref()
await agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Startup Error]', e))
setInterval(() => agents.reconcileExpiredPhones().catch(e => console.error('[Expired Phones Interval Error]', e)), 60 * 60 * 1000).unref()

const HOST = process.env.HOST || '::'
const PORT = process.env.PORT || 8080
const server = http.createServer(handleHttpRequest)
server.listen(PORT, HOST, () => {
	console.log(`server listening on ${HOST}:${PORT}`)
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
	if (wsClients.length === 0) return
	const data = typeof payload === 'object' && payload !== null ? payload : (payload ? { agentId: payload } : {})
	const agentId = data.agentId
	let authorizedUsers = null
	if (agentId) {
		const rows = db.prepare('SELECT user_id FROM agent_team WHERE agent_id = ?').all(agentId)
		authorizedUsers = new Set(rows.map(r => r.user_id))
	}
	for (const client of wsClients) {
		if (authorizedUsers && !authorizedUsers.has(client.userId)) {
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
