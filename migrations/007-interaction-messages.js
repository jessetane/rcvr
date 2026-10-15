export async function up (db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS interaction_messages (
			id                    TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
			interaction_id        TEXT NOT NULL REFERENCES interactions(id) ON DELETE CASCADE,
			channel               TEXT NOT NULL DEFAULT 'voice',
			role                  TEXT NOT NULL,
			type                  TEXT NOT NULL DEFAULT 'text',
			content               TEXT,
			tool_name             TEXT,
			tool_args             TEXT,
			tool_result           TEXT,
			time_offset_seconds   REAL DEFAULT 0,
			created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		);
		CREATE INDEX IF NOT EXISTS idx_interaction_messages_order 
			ON interaction_messages (interaction_id, time_offset_seconds ASC, created_at ASC);
	`)
	const cols = db.prepare(`PRAGMA table_info(interactions)`).all().map(c => c.name)
	const rows = cols.includes('transcript')
		? db.prepare(`SELECT id, channel, transcript, created_at FROM interactions WHERE transcript IS NOT NULL AND transcript != ''`).all()
		: []
	const insertStmt = db.prepare(`
		INSERT INTO interaction_messages (interaction_id, channel, role, type, content, time_offset_seconds, created_at)
		VALUES (?, ?, ?, 'text', ?, ?, ?)
	`)
	for (const row of rows) {
		const lines = (row.transcript || '').split('\n').map(l => l.trim()).filter(Boolean)
		let offset = 0
		let currentSpeaker = 'agent'
		for (const line of lines) {
			let role = currentSpeaker
			let channel = row.channel || 'voice'
			let text = line
			const match = line.match(/^([a-zA-Z0-9_-]+)(?:\s*\[([a-zA-Z0-9_-]+)\])?:\s*(.*)$/)
			if (match) {
				const rawRole = match[1].toLowerCase()
				role = (rawRole === 'caller' || rawRole === 'patient' || rawRole === 'user') ? 'user' : 'agent'
				if (match[2]) {
					channel = match[2].toLowerCase()
				}
				text = match[3] || ''
				currentSpeaker = role
			}
			insertStmt.run(row.id, channel, role, text, offset, row.created_at || new Date().toISOString())
			offset += 5
		}
	}
	db.exec(`
		UPDATE interaction_messages SET role = 'user' WHERE role IN ('caller', 'patient');
		UPDATE interaction_messages SET role = 'agent' WHERE role IN ('assistant', 'model', 'bot');
	`)
}
