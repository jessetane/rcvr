export async function up(db) {
	console.log('Starting nomenclature facelift migration...')

	// Helper to check if a table exists
	const tableExists = (name) => {
		return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)
	}

	// Helper to check if a column exists in a table
	const columnExists = (table, column) => {
		const info = db.prepare(`PRAGMA table_info(${table})`).all()
		return info.some(c => c.name === column)
	}

	// Clean up empty tables that db.js might have created before this migration runs
	if (tableExists('interactions') && tableExists('calls')) {
		const count = db.prepare("SELECT COUNT(*) as c FROM interactions").get().c;
		if (count === 0) db.exec("DROP TABLE interactions");
	}
	if (tableExists('agent_team') && tableExists('clinic_users')) {
		const count = db.prepare("SELECT COUNT(*) as c FROM agent_team").get().c;
		if (count === 0) db.exec("DROP TABLE agent_team");
	}
	if (tableExists('agents') && tableExists('clinics')) {
		const count = db.prepare("SELECT COUNT(*) as c FROM agents").get().c;
		if (count === 0) db.exec("DROP TABLE agents");
	}

	// 1. Rename Clinics -> Agents
	if (tableExists('clinics') && !tableExists('agents')) {
		db.exec(`ALTER TABLE clinics RENAME TO agents`)
		console.log('Renamed table: clinics -> agents')
	}

	if (tableExists('agents') && columnExists('agents', 'specialty')) {
		db.exec(`ALTER TABLE agents RENAME COLUMN specialty TO description`)
		console.log('Renamed column: agents.specialty -> description')
	}

	// 2. Rename Clinic Users -> Agent Team
	if (tableExists('clinic_users') && !tableExists('agent_team')) {
		db.exec(`ALTER TABLE clinic_users RENAME TO agent_team`)
		console.log('Renamed table: clinic_users -> agent_team')
	}

	if (tableExists('agent_team')) {
		if (columnExists('agent_team', 'clinic_id')) {
			db.exec(`ALTER TABLE agent_team RENAME COLUMN clinic_id TO agent_id`)
			console.log('Renamed column: agent_team.clinic_id -> agent_id')
		}
		if (columnExists('agent_team', 'specialties')) {
			db.exec(`ALTER TABLE agent_team RENAME COLUMN specialties TO description`)
			console.log('Renamed column: agent_team.specialties -> description')
		}
	}

	// 3. Rename Calls -> Interactions
	if (tableExists('calls') && !tableExists('interactions')) {
		db.exec(`ALTER TABLE calls RENAME TO interactions`)
		console.log('Renamed table: calls -> interactions')
	}

	if (tableExists('interactions') && columnExists('interactions', 'clinic_id')) {
		db.exec(`ALTER TABLE interactions RENAME COLUMN clinic_id TO agent_id`)
		console.log('Renamed column: interactions.clinic_id -> agent_id')
	}

	// 4. Drop old indexes
	try { db.exec(`DROP INDEX IF EXISTS idx_calls_created_at`) } catch (err) {}
	try { db.exec(`DROP INDEX IF EXISTS idx_calls_triage_tier`) } catch (err) {}

	console.log('Nomenclature facelift migration complete.')
}
