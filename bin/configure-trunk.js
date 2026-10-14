#!/usr/bin/env node

import 'dotenv/config'
import crypto from 'crypto'
import { request } from '../util.js'
import { getProvider } from '../api/voice.js'

const {
	TWILIO_ACCOUNT_SID,
	TWILIO_AUTH_TOKEN
} = process.env

if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
	console.error('Error: TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN are required in .env')
	process.exit(1)
}

const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64')
const headers = {
	'Authorization': `Basic ${auth}`,
	'Content-Type': 'application/x-www-form-urlencoded'
}

const appName = process.argv[2]
const providerName = process.argv[3]
const provider = getProvider(providerName)
const originationUri = process.argv[4] || provider.sipUri

if (!appName || !providerName || !originationUri) {
	console.error('Usage: node bin/configure-trunk.js <application-name> <provider-name> [<origination-uri>]')
	console.error('Example: node bin/configure-trunk.js myapp-dev retell sip:sip.retellai.com')
	process.exit(1)
}

function generateStrongPassword() {
	const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
	const lower = 'abcdefghijklmnopqrstuvwxyz'
	const num = '0123456789'
	const randomHex = crypto.randomBytes(16).toString('hex') // 32 chars of random hex
	return upper[0] + lower[0] + num[0] + randomHex
}

const trunkName = `${appName}-${providerName}-trunk`
const credListName = `${appName}-${providerName}-credentials`
const username = 'admin'
const password = generateStrongPassword()
const domainName = `${appName.toLowerCase().replace(/[^a-z0-9-]/g, '')}-${providerName}.pstn.twilio.com`

console.log(`Configuring Twilio SIP Trunk for app: ${appName}, provider: ${providerName}\n`)

// 1. Setup SIP Trunk
const envVarName = `TWILIO_${providerName.toUpperCase()}_TRUNK_SID`
let trunkSid = process.env[envVarName]
if (!trunkSid) {
	console.log('Searching for existing trunk...')
	const res = await request(`https://trunking.twilio.com/v1/Trunks`, { headers })
	const data = await res.json()
	const existing = data.trunks?.find(t => t.friendly_name === trunkName)
	if (existing) {
		trunkSid = existing.sid
		console.log(`Found existing trunk: ${trunkSid}`)
	} else {
		console.log(`Creating new trunk: ${trunkName}...`)
		const createRes = await request(`https://trunking.twilio.com/v1/Trunks`, {
			method: 'POST',
			headers,
			body: new URLSearchParams({ FriendlyName: trunkName })
		})
		const createData = await createRes.json()
		trunkSid = createData.sid
		console.log(`Created new trunk: ${trunkSid}`)
	}
} else {
	console.log(`Using configured trunk: ${trunkSid}`)
}

// 2. Configure Trunk settings (DomainName and Transfer options)
console.log(`Updating trunk settings (DomainName: ${domainName})...`)
const updateRes = await request(`https://trunking.twilio.com/v1/Trunks/${trunkSid}`, {
	method: 'POST',
	headers,
	body: new URLSearchParams({
		DomainName: domainName,
		TransferCallerId: 'from-transferee',
		TransferMode: 'enable-all'
	})
})
if (!updateRes.ok) throw new Error(await updateRes.text())

// 2.5 Configure Origination URI
console.log(`Setting Origination URI to ${originationUri}...`)
const origRes = await request(`https://trunking.twilio.com/v1/Trunks/${trunkSid}/OriginationUrls`, { headers })
const origData = await origRes.json()
const existingOrig = origData.origination_urls?.find(u => u.sip_url === originationUri)

if (!existingOrig) {
	// First, if there are any existing origination URIs that are different, we might want to delete them or just add this one.
	// For simplicity, we just add the new one with a high priority.
	const addOrigRes = await request(`https://trunking.twilio.com/v1/Trunks/${trunkSid}/OriginationUrls`, {
		method: 'POST',
		headers,
		body: new URLSearchParams({
			SipUrl: originationUri,
			Weight: 1,
			Priority: 10,
			Enabled: true,
			FriendlyName: `${providerName}-origination`
		})
	})
	if (!addOrigRes.ok) throw new Error(await addOrigRes.text())
	console.log(`Added Origination URI: ${originationUri}`)
} else {
	console.log(`Origination URI ${originationUri} already exists.`)
}

// 3. Setup Credential List
console.log('Setting up Credential List...')
let credListSid
const credListsRes = await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/SIP/CredentialLists.json`, { headers })
const credListsData = await credListsRes.json()
const existingCredList = credListsData.credential_lists?.find(c => c.friendly_name === credListName)

if (existingCredList) {
	credListSid = existingCredList.sid
	console.log(`Found existing credential list: ${credListSid}`)
} else {
	const createCLRes = await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/SIP/CredentialLists.json`, {
		method: 'POST',
		headers,
		body: new URLSearchParams({ FriendlyName: credListName })
	})
	const createCLData = await createCLRes.json()
	credListSid = createCLData.sid
	console.log(`Created credential list: ${credListSid}`)
}

// 4. Setup Credential
console.log(`Configuring credential (Username: ${username})...`)
const credsRes = await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/SIP/CredentialLists/${credListSid}/Credentials.json`, { headers })
const credsData = await credsRes.json()
const existingCred = credsData.credentials?.find(c => c.username === username)

if (existingCred) {
	const updateCredRes = await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/SIP/CredentialLists/${credListSid}/Credentials/${existingCred.sid}.json`, {
		method: 'POST',
		headers,
		body: new URLSearchParams({ Password: password })
	})
	if (!updateCredRes.ok) throw new Error(await updateCredRes.text())
} else {
	const createCredRes = await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/SIP/CredentialLists/${credListSid}/Credentials.json`, {
		method: 'POST',
		headers,
		body: new URLSearchParams({ Username: username, Password: password })
	})
	if (!createCredRes.ok) throw new Error(await createCredRes.text())
}

// 5. Assign Credential List to Trunk Termination
console.log('Assigning credential list to trunk termination...')
const assignedRes = await request(`https://trunking.twilio.com/v1/Trunks/${trunkSid}/CredentialLists`, { headers })
const assignedData = await assignedRes.json()
if (!assignedData.credential_lists?.find(c => c.sid === credListSid)) {
	const assignRes = await request(`https://trunking.twilio.com/v1/Trunks/${trunkSid}/CredentialLists`, {
		method: 'POST',
		headers,
		body: new URLSearchParams({ CredentialListSid: credListSid })
	})
	if (!assignRes.ok) throw new Error(await assignRes.text())
}

console.log('\n✅ Trunk configuration successful!\n')
console.log('Add or update the following in your .env file:\n')
console.log(`TWILIO_${providerName.toUpperCase()}_TRUNK_SID=${trunkSid}`)
console.log(`${providerName.toUpperCase()}_SIP_TERMINATION_URI=${domainName}`)
console.log(`${providerName.toUpperCase()}_SIP_USERNAME=${username}`)
console.log(`${providerName.toUpperCase()}_SIP_PASSWORD=${password}\n`)
