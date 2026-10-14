export async function up(db) {
	console.log('Migrating hardcoded columns to JSON schema...')

	// Construct the schema for the GI clinic
	const defaultSchema = {
		tier: {
			type: "string",
			role: "category",
			description: "Classify the call's urgency.\n\nEMERGENCY: Immediate threat to life or safety requiring urgent intervention.\nREVIEW: Non-emergency concerns requiring timely follow-up to prevent escalation or address significant distress.\nROUTINE: Standard, non-urgent matters that can wait for normal business hours.\n\nDefault to REVIEW if the urgency is unclear or the call ended prematurely.",
			options: [
				{ value: "emergency", label: "Emergency", color: "light-dark(#e53935, #ff5252)" },
				{ value: "review", label: "Review", color: "light-dark(#e8940a, #ffb74d)" },
				{ value: "routine", label: "Routine", color: "light-dark(#2da44e, #81c784)" }
			]
		},
		patient_name: {
			type: "string",
			description: "The patient's full name exactly as they stated it.",
			detail_layout: true
		},
		patient_dob: {
			type: "string",
			description: "The patient's date of birth. ALWAYS format as an ISO 8601 string (e.g., '1980-01-05T00:00:00.000Z'). If the patient only provided a partial date or year, use that.",
			detail_layout: true
		},
		physician_name: {
			type: "string",
			description: "The name of the doctor the patient says they see.",
			detail_layout: true
		},
		summary: {
			type: "string",
			description: "A 2-3 sentence plain-language summary of why the patient called and what was discussed. Written as a clinical note a physician would read.",
			detail_layout: "full",
			index_position: 2
		},
		termination: {
			type: "string",
			description: "How the call ended (e.g. user hang up, agent ran end_call, transfer, etc).",
			detail_layout: true,
			source: "termination_reason"
		}
	}

	const schemaStr = JSON.stringify(defaultSchema)

	// Update all clinics with the default schema if the table exists
	try {
		db.prepare("UPDATE clinics SET schema = ? WHERE schema IS NULL OR schema = '{}'").run(schemaStr)
	} catch (err) {
		// Ignore if table doesn't exist (e.g. fresh DB starting with agents table)
	}

	// Fetch calls to migrate
	// We check for columns existing because they might not exist if sqlite was just created fresh
	const tableInfo = db.prepare("PRAGMA table_info(calls)").all()
	const columns = tableInfo.map(c => c.name)

	const fieldsToMigrate = [
		'triage_tier', 'summary', 'patient_name', 'patient_dob', 'physician_name',
		'patient_first_name', 'patient_last_name', 'triage_reason', 'transferred',
		'symptoms', 'medications_mentioned', 'symptom_duration', 'relevant_history',
		'patient_concern_verbatim', 'escalating_during_call'
	]

	const existingColumns = fieldsToMigrate.filter(f => columns.includes(f))

	if (existingColumns.length > 0) {
		const calls = db.prepare('SELECT * FROM calls').all()

		for (const call of calls) {
			const extractedData = call.extracted_data ? JSON.parse(call.extracted_data) : {}
			let updated = false

			for (const field of existingColumns) {
				if (call[field] !== null && call[field] !== undefined) {
					let targetField = field
					if (field === 'triage_tier') targetField = 'tier'

					// Handle special cases for naming
					if (field === 'patient_first_name' || field === 'patient_last_name') {
						if (!extractedData.patient_name && defaultSchema.patient_name) {
							const first = call.patient_first_name || ''
							const last = call.patient_last_name || ''
							extractedData.patient_name = `${first} ${last}`.trim()
							updated = true
						}
					} else if (defaultSchema[targetField]) {
						extractedData[targetField] = call[field]
						updated = true
					}
				}
			}

			// Map native fields configured in the schema
			for (const [key, schemaVal] of Object.entries(defaultSchema)) {
				if (schemaVal.source && call[schemaVal.source] !== undefined) {
					extractedData[key] = call[schemaVal.source]
					updated = true
				}
			}

			if (updated) {
				db.prepare('UPDATE calls SET extracted_data = ? WHERE id = ?').run(JSON.stringify(extractedData), call.id)
			}
		}

		// Drop the old columns
		for (const field of existingColumns) {
			try {
				db.exec(`ALTER TABLE calls DROP COLUMN ${field}`)
			} catch (err) {
				console.warn(`Failed to drop column ${field}:`, err.message)
			}
		}
	}
}
