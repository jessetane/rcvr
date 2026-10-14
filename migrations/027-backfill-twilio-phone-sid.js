import { getPhoneNumberDetails } from '../phone.js'

export async function up (db) {
	const agents = db.prepare(`
		SELECT id, phone, twilio_phone_sid
		FROM agents
		WHERE phone IS NOT NULL AND trim(phone) != '' AND (twilio_phone_sid IS NULL OR trim(twilio_phone_sid) = '')
	`).all()
	for (const agent of agents) {
		try {
			const details = await getPhoneNumberDetails(agent.phone)
			if (details?.sid) {
				db.prepare(`
					UPDATE agents
					SET twilio_phone_sid = ?
					WHERE id = ?
				`).run(details.sid, agent.id)
			}
		} catch (err) {
			// If offline, dummy credentials, or phone not found in account during test/migration, continue gracefully
		}
	}
}
