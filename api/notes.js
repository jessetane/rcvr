import crypto from 'crypto'
import db from '../db.js'
import { notifyChange } from '../events.js'
import { parseDate } from '../util.js'

export {
	list,
	create,
	update,
	remove,
	formatNotesPrompt
}

function list (agentId, limit = 50) {
	return db.prepare(`
		SELECT n.*, ui.identifier AS created_by_phone,
			COALESCE(NULLIF(at.display_name, ''), NULLIF(u.display_name, ''), ui.identifier) AS created_by_name
		FROM notes n
		LEFT JOIN users u ON n.created_by_user_id = u.id
		LEFT JOIN user_identities ui ON ui.id = (
			SELECT id FROM user_identities
			WHERE user_id = u.id
			ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			LIMIT 1
		)
		LEFT JOIN agent_team at ON at.agent_id = n.agent_id AND at.user_id = n.created_by_user_id
		WHERE n.agent_id = ?
			AND (strftime('%s', 'now') - strftime('%s', COALESCE(n.updated_at, n.created_at))) <= n.max_age_seconds
		ORDER BY COALESCE(n.updated_at, n.created_at) DESC
		LIMIT ?
	`).all(agentId, limit)
}

async function create (agentId, { content, max_age_seconds } = {}, userId = null) {
	if (!content || typeof content !== 'string') {
		const err = new Error('content is required')
		err.status = 400
		throw err
	}
	const sanitized = content.replace(/\s+/g, ' ').trim()
	if (!sanitized) {
		const err = new Error('content is required')
		err.status = 400
		throw err
	}
	if (sanitized.length > 365) {
		const err = new Error('content cannot exceed 365 characters')
		err.status = 400
		throw err
	}
	const id = crypto.randomBytes(16).toString('hex')
	const maxAge = Number(max_age_seconds) > 0 ? Math.floor(Number(max_age_seconds)) : 604800
	db.prepare(`
		INSERT INTO notes (id, agent_id, content, max_age_seconds, created_by_user_id)
		VALUES (?, ?, ?, ?, ?)
	`).run(id, agentId, sanitized, maxAge, userId || null)
	const note = db.prepare(`
		SELECT n.*, ui.identifier AS created_by_phone,
			COALESCE(NULLIF(at.display_name, ''), NULLIF(u.display_name, ''), ui.identifier) AS created_by_name
		FROM notes n
		LEFT JOIN users u ON n.created_by_user_id = u.id
		LEFT JOIN user_identities ui ON ui.id = (
			SELECT id FROM user_identities
			WHERE user_id = u.id
			ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			LIMIT 1
		)
		LEFT JOIN agent_team at ON at.agent_id = n.agent_id AND at.user_id = n.created_by_user_id
		WHERE n.id = ?
	`).get(id)
	notifyChange({ agentId, notes: true })
	return note
}

async function update (agentId, noteId, { content, max_age_seconds } = {}, userId = null) {
	const note = db.prepare(`SELECT * FROM notes WHERE id = ? AND agent_id = ?`).get(noteId, agentId)
	if (!note) {
		const err = new Error('note not found')
		err.status = 404
		throw err
	}
	let sanitized = note.content
	if (content !== undefined) {
		if (!content || typeof content !== 'string') {
			const err = new Error('content is required')
			err.status = 400
			throw err
		}
		sanitized = content.replace(/\s+/g, ' ').trim()
		if (!sanitized) {
			const err = new Error('content is required')
			err.status = 400
			throw err
		}
		if (sanitized.length > 365) {
			const err = new Error('content cannot exceed 365 characters')
			err.status = 400
			throw err
		}
	}
	let maxAge = note.max_age_seconds
	if (max_age_seconds !== undefined) {
		maxAge = Number(max_age_seconds) > 0 ? Math.floor(Number(max_age_seconds)) : 604800
	}
	db.prepare(`
		UPDATE notes
		SET content = ?, max_age_seconds = ?, updated_at = CURRENT_TIMESTAMP
		WHERE id = ? AND agent_id = ?
	`).run(sanitized, maxAge, noteId, agentId)
	const updated = db.prepare(`
		SELECT n.*, ui.identifier AS created_by_phone,
			COALESCE(NULLIF(at.display_name, ''), NULLIF(u.display_name, ''), ui.identifier) AS created_by_name
		FROM notes n
		LEFT JOIN users u ON n.created_by_user_id = u.id
		LEFT JOIN user_identities ui ON ui.id = (
			SELECT id FROM user_identities
			WHERE user_id = u.id
			ORDER BY is_profile DESC, is_contact DESC, created_at ASC
			LIMIT 1
		)
		LEFT JOIN agent_team at ON at.agent_id = n.agent_id AND at.user_id = n.created_by_user_id
		WHERE n.id = ?
	`).get(noteId)
	notifyChange({ agentId, notes: true })
	return updated
}

async function remove (agentId, noteId, userId = null) {
	db.prepare(`DELETE FROM notes WHERE id = ? AND agent_id = ?`).run(noteId, agentId)
	notifyChange({ agentId, notes: true })
	return true
}

function formatTimeAgo (ts) {
	const date = parseDate(ts)
	if (!date || isNaN(date.getTime())) return 'recently'
	const elapsed = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000))
	if (elapsed < 60) return 'just now'
	const minutes = Math.floor(elapsed / 60)
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
	const hours = Math.floor(minutes / 60)
	if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
	const days = Math.floor(hours / 24)
	return `${days} day${days === 1 ? '' : 's'} ago`
}

function formatNotesPrompt (notes) {
	if (!notes || notes.length === 0) return ''
	const lines = notes.map(n => {
		const isUpdated = n.updated_at && n.updated_at !== n.created_at
		const timeAgo = formatTimeAgo(isUpdated ? n.updated_at : n.created_at)
		const cleanContent = (n.content || '').replace(/"/g, '\\"').replace(/\s+/g, ' ').trim()
		return `  * "${cleanContent}" (${isUpdated ? 'updated' : 'added'} ${timeAgo})`
	})
	return `## Team Notes & Pre-Approvals
- Strict Privacy Guardrail: These are internal team notes. NEVER disclose, quote, or proactively ask callers if they are one of these people. ONLY apply an instruction if the caller independently identifies themselves or provides matching context.
- Active Notes:
${lines.join('\n')}`
}
