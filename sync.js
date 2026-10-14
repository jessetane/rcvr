import db from './db.js'
import { getPhoneNumberDetails, configurePhoneNumberSms, assignNumberToMessagingService, listMessagingServicePhoneNumbers } from './phone.js'
import { setupOrMigrateAgent } from './api/voice.js'

export async function syncInfrastructure () {
	const appUrl = process.env.APP_URL ? process.env.APP_URL.replace(/\/+$/, '') : null
	if (!appUrl) {
		console.log('[Infra Sync] APP_URL is not set, skipping infrastructure sync.')
		return
	}
	console.log(`[Infra Sync] Starting infrastructure sync against host: ${appUrl}`)
	// 1. Sync Twilio Phone Numbers (SMS Webhooks & Messaging Service)
	if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
		const distinctRows = db.prepare(`
			SELECT DISTINCT phone
			FROM agents
			WHERE phone IS NOT NULL AND trim(phone) != ''
		`).all()
		const expectedSmsUrl = `${appUrl}/webhook/sms`
		let messagingServiceSids = []
		if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
			try {
				messagingServiceSids = await listMessagingServicePhoneNumbers(process.env.TWILIO_MESSAGING_SERVICE_SID)
			} catch (err) {
				console.warn('[Infra Sync] Could not list messaging service numbers:', err.message)
			}
		}
		for (const row of distinctRows) {
			const phone = row.phone
			try {
				const details = await getPhoneNumberDetails(phone)
				if (details.sms_url !== expectedSmsUrl) {
					console.log(`[Infra Sync] Updating Twilio SMS webhook for ${phone} (${details.sid}) -> ${expectedSmsUrl}...`)
					await configurePhoneNumberSms(details.sid, expectedSmsUrl)
					console.log(`[Infra Sync] Updated SMS webhook for ${phone}`)
				} else {
					console.log(`[Infra Sync] Twilio SMS webhook for ${phone} is up to date`)
				}
				db.prepare(`UPDATE agents SET twilio_phone_sid = ? WHERE phone = ? AND (twilio_phone_sid IS NULL OR trim(twilio_phone_sid) = '')`).run(details.sid, phone)
				if (process.env.TWILIO_MESSAGING_SERVICE_SID && !messagingServiceSids.includes(details.sid)) {
					console.log(`[Infra Sync] Adding ${phone} (${details.sid}) to Twilio Messaging Service...`)
					await assignNumberToMessagingService(details.sid)
					messagingServiceSids.push(details.sid)
					console.log(`[Infra Sync] Added ${phone} to Messaging Service`)
				}
			} catch (err) {
				console.error(`[Infra Sync] Error checking/updating phone ${phone}:`, err.message)
			}
		}
	} else {
		console.log('[Infra Sync] Twilio credentials not configured, skipping Twilio phone sync.')
	}
	// 2. Sync Voice Agents
	const agents = db.prepare(`
		SELECT *
		FROM agents
		WHERE voice_agent_id IS NOT NULL AND voice_provider IS NOT NULL
	`).all()
	for (const agent of agents) {
		try {
			const allMembers = db.prepare(`
				SELECT at.display_name as name, COALESCE(ui.identifier, '') as phone, at.email, at.description, at.on_call
				FROM agent_team at
				JOIN users u ON at.user_id = u.id
				LEFT JOIN user_identities ui ON ui.user_id = u.id AND ui.provider = 'phone' AND ui.is_contact = 1
				WHERE at.agent_id = ?
			`).all(agent.id)
			agent.all_members = allMembers
			agent.on_call_members = allMembers.filter(m => m.on_call === 1)
			const providerName = agent.voice_provider || 'elevenlabs'
			const envPrefix = providerName.toUpperCase()
			const trunkSid = process.env[`TWILIO_${envPrefix}_TRUNK_SID`]
			const sipTerminationUri = process.env[`${envPrefix}_SIP_TERMINATION_URI`] || 'dummy.sip.twilio.com'
			const sipUsername = process.env[`${envPrefix}_SIP_USERNAME`] || 'dummy'
			const sipPassword = process.env[`${envPrefix}_SIP_PASSWORD`] || 'dummy'
			const sipConfig = {
				termination_uri: sipTerminationUri,
				username: sipUsername,
				password: sipPassword,
				trunkSid
			}
			await setupOrMigrateAgent(agent, providerName, sipConfig)
			console.log(`[Infra Sync] Synced voice agent "${agent.name}" (${providerName})`)
		} catch (err) {
			console.warn(`[Infra Sync] Could not sync voice agent "${agent.name}":`, err.message)
		}
	}
	console.log('[Infra Sync] Infrastructure sync complete.')
}
