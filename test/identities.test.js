import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'crypto'
import * as auth from '../api/auth.js'
import * as agents from '../agents.js'
import * as notes from '../api/notes.js'
import * as rest from '../router.js'
import * as sessions from '../api/sessions.js'
import db, { runMigrations } from '../db.js'

function uid () {
	return crypto.randomBytes(4).toString('hex')
}

function getEmailChallengeOtp (email) {
	const row = db.prepare(`
		SELECT id, json_extract(meta, '$.code') as code, json_extract(meta, '$.token') as token, json_extract(meta, '$.attempts') as attempts
		FROM sessions
		WHERE type = 'challenge' AND json_extract(meta, '$.identifier') = ?
		ORDER BY created_at DESC
		LIMIT 1
	`).get(email)
	return row || null
}

test('Identities data model & MFA test suite', async (t) => {
	await runMigrations()

	await t.test('create user and link multiple phones and emails', async () => {
		const u = uid()
		const phone1 = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const phone2 = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const email1 = `test1_${u}@example.com`
		const email2 = `test2_${u}@example.com`
		// 1. First OTP with phone1 provisions user
		const req1 = await auth.createChallenge(phone1, 'Mozilla/5.0', '127.0.0.1')
		assert.ok(req1.session_id)
		const v1 = await auth.answerChallenge(req1.session_id, { code: '000000' })
		assert.ok(v1.ok)
		assert.ok(v1.complete)
		const user = v1.user
		assert.ok(user.id)
		// Check initial identity
		let identities = auth.listIdentities(user.id)
		assert.equal(identities.length, 1)
		assert.equal(identities[0].identifier, phone1)
		assert.equal(identities[0].provider, 'phone')
		assert.equal(identities[0].is_contact, 1)
		assert.equal(identities[0].is_profile, 1)
		// 2. Link second phone
		await auth.requestIdentityLink(user.id, { provider: 'phone', identifier: phone2 })
		await auth.verifyIdentityLink(user.id, { provider: 'phone', identifier: phone2, code: '000000' })
		identities = auth.listIdentities(user.id)
		assert.equal(identities.length, 2)
		// 3. Link first email
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email1 })
		const emailOtp1 = getEmailChallengeOtp(email1)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email1, code: emailOtp1.code })
		// 4. Link second email
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email2 })
		const emailOtp2 = getEmailChallengeOtp(email2)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email2, code: emailOtp2.code })
		identities = auth.listIdentities(user.id)
		assert.equal(identities.length, 4)
		// Verify contacts: exactly 1 phone contact, 1 email contact
		const phoneContacts = identities.filter(i => i.provider === 'phone' && i.is_contact === 1)
		const emailContacts = identities.filter(i => i.provider === 'email' && i.is_contact === 1)
		assert.equal(phoneContacts.length, 1)
		assert.equal(phoneContacts[0].identifier, phone1)
		assert.equal(emailContacts.length, 1)
		assert.equal(emailContacts[0].identifier, email1)
		// 5. Update contact flag to second email
		const secondEmailIdent = identities.find(i => i.identifier === email2)
		auth.updateIdentity(user.id, secondEmailIdent.id, { is_contact: true })
		identities = auth.listIdentities(user.id)
		const updatedEmailContacts = identities.filter(i => i.provider === 'email' && i.is_contact === 1)
		assert.equal(updatedEmailContacts.length, 1)
		assert.equal(updatedEmailContacts[0].identifier, email2)
	})

	await t.test('MFA with 2 phone numbers', async () => {
		const phoneA = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const phoneB = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		// Create user with phoneA
		const rA = await auth.createChallenge(phoneA)
		const vA = await auth.answerChallenge(rA.session_id, { code: '000000' })
		const user = vA.user
		// Link phoneB
		await auth.requestIdentityLink(user.id, { provider: 'phone', identifier: phoneB })
		await auth.verifyIdentityLink(user.id, { provider: 'phone', identifier: phoneB, code: '000000' })
		// Enable MFA (required_factors = 2)
		auth.updateSecuritySettings(user.id, { required_factors: 2 })
		// Initiate login with phoneA
		const loginReq1 = await auth.createChallenge(phoneA)
		const loginRes1 = await auth.answerChallenge(loginReq1.session_id, { code: '000000' })
		assert.equal(loginRes1.complete, false)
		assert.equal(loginRes1.user, null)
		assert.equal(loginRes1.session_id, loginReq1.session_id)
		// Attempting factor 2 with phoneA again must fail
		await assert.rejects(
			async () => auth.answerChallenge(loginRes1.session_id, { identity: phoneA }),
			/already been verified/
		)
		// Complete factor 2 with phoneB
		const factor2Selected = await auth.answerChallenge(loginRes1.session_id, { identity: phoneB })
		const loginRes2 = await auth.answerChallenge(factor2Selected.session_id, { code: '000000' })
		assert.equal(loginRes2.complete, true)
		assert.ok(loginRes2.user)
		assert.equal(loginRes2.user.id, user.id)
		const sessionActive = auth.getSession(loginRes2.session_id)
		assert.ok(sessionActive)
		assert.equal(sessionActive.user_id, user.id)
	})

	await t.test('MFA with 2 email addresses', async () => {
		const u = uid()
		const emailA = `mfa_a_${u}@example.com`
		const emailB = `mfa_b_${u}@example.com`
		// Create user with emailA
		const rA = await auth.createChallenge(emailA)
		const otpA = getEmailChallengeOtp(emailA)
		const vA = await auth.answerChallenge(rA.session_id, { code: otpA.code })
		const user = vA.user
		// Link emailB
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: emailB })
		const otpB = getEmailChallengeOtp(emailB)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: emailB, code: otpB.code })
		// Enable MFA
		auth.updateSecuritySettings(user.id, { required_factors: 2 })
		// Login Step 1: emailA
		const loginReq = await auth.createChallenge(emailA)
		const otpLogin1 = getEmailChallengeOtp(emailA)
		const step1 = await auth.answerChallenge(loginReq.session_id, { code: otpLogin1.code })
		assert.equal(step1.complete, false)
		assert.equal(step1.session_id, loginReq.session_id)
		// Login Step 2: emailB
		const step2Factor = await auth.answerChallenge(step1.session_id, { identity: emailB })
		const otpLogin2 = getEmailChallengeOtp(emailB)
		const step2 = await auth.answerChallenge(step2Factor.session_id, { code: otpLogin2.code })
		assert.equal(step2.complete, true)
		assert.equal(step2.user.id, user.id)
		// Login via Magic OTP Link with MFA: factor 1 via magic link updates challenge session and laptop poll sees remainingFactors: 1
		const magicReq = await auth.createChallenge(emailA)
		const magicOtp = getEmailChallengeOtp(emailA)
		assert.notEqual(magicOtp.token, magicReq.session_id)
		const magicApproval = await auth.approveMagicOtp(magicOtp.token, 'Browser/1.0', '127.0.0.1')
		assert.equal(magicApproval.complete, false)
		assert.equal(magicApproval.requiresMfa, true)
		assert.equal(magicApproval.remainingFactors, 1)
		assert.equal(magicApproval.session_id, magicReq.session_id)
		const pollStatus = auth.getAuthStatus(magicReq.session_id)
		assert.equal(pollStatus.pending, true)
		assert.equal(pollStatus.verifiedCount, 1)
		assert.equal(pollStatus.remainingFactors, 1)
	})

	await t.test('unlink guards and required_factors protection', async () => {
		const u = uid()
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const email = `guard_${u}@example.com`
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const user = v.user
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email })
		const otp = getEmailChallengeOtp(email)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email, code: otp.code })
		auth.updateSecuritySettings(user.id, { required_factors: 2 })
		const identities = auth.listIdentities(user.id)
		assert.equal(identities.length, 2)
		// Cannot unlink when remaining would be less than required_factors (2)
		assert.throws(
			() => auth.unlinkIdentity(user.id, identities[0].id),
			/cannot remove identity: multi-factor authentication requires/
		)
		// Lower required_factors to 1
		auth.updateSecuritySettings(user.id, { required_factors: 1 })
		// Now unlinking succeeds
		auth.unlinkIdentity(user.id, identities[0].id)
		const remaining = auth.listIdentities(user.id)
		assert.equal(remaining.length, 1)
		// Cannot unlink only remaining identity
		assert.throws(
			() => auth.unlinkIdentity(user.id, remaining[0].id),
			/cannot remove your only authentication identity/
		)
	})

	await t.test('enforce verification code on email link', async () => {
		const u = uid()
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const user = v.user
		await assert.rejects(
			async () => auth.verifyIdentityLink(user.id, { provider: 'email', identifier: `hack_${u}@example.com` }),
			/verification code required/
		)
	})

	await t.test('notes deduplication with multiple identities', async () => {
		const u = uid()
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const email = `notes_${u}@example.com`
		const agentId = `agent_${u}`
		db.prepare(`INSERT INTO agents (id, name) VALUES (?, 'Notes Agent')`).run(agentId)
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const user = v.user
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email })
		const otp = getEmailChallengeOtp(email)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email, code: otp.code })
		await notes.create(agentId, { content: 'test unique note' }, user.id)
		const list = notes.list(agentId)
		assert.equal(list.length, 1)
		assert.equal(list[0].content, 'test unique note')
	})

	await t.test('bearer tokens can manage account and security management', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const user = v.user
		const token = sessions.createToken({ userId: user.id, name: 'AI Client' })
		const bearerSession = auth.getSession(token.token)
		bearerSession.is_mcp = true
		const res = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/account/security',
			body: { display_name: 'Updated via Bearer' },
			session: bearerSession,
			userId: user.id
		})
		assert.equal(res.user.display_name, 'Updated via Bearer')
	})

	await t.test('permanent bearer tokens authenticate successfully', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const user = v.user
		const token = sessions.createToken({ userId: user.id, name: 'Permanent Token', expiresInDays: null })
		const session = auth.getSession(token.token)
		assert.ok(session)
		assert.equal(session.user_id, user.id)
		assert.equal(session.expires_at, null)
	})

	await t.test('MFA session status polling and factor selection by identity_id', async () => {
		const u = uid()
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const email = `mfaflow_${u}@example.com`
		const r1 = await auth.createChallenge(phone)
		const v1 = await auth.answerChallenge(r1.session_id, { code: '000000' })
		const user = v1.user
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email })
		const linkOtp = getEmailChallengeOtp(email)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email, code: linkOtp.code })
		await auth.updateSecuritySettings(user.id, { required_factors: 2 })
		// Step 1: Request factor 1 via phone
		const loginReq = await auth.createChallenge(phone)
		const sessionId = loginReq.session_id
		const step1Res = await auth.answerChallenge(sessionId, { code: '000000' })
		assert.equal(step1Res.complete, false)
		assert.equal(step1Res.remainingFactors, 1)
		assert.equal(step1Res.pendingIdentities.length, 1)
		assert.equal(step1Res.pendingIdentities[0].provider, 'email')
		// Step 2: Poll GET /api/auth
		const statusRes = await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?session_id=${step1Res.session_id}`
		})
		assert.equal(statusRes.complete, false)
		assert.equal(statusRes.pending, true)
		assert.equal(statusRes.remainingFactors, 1)
		assert.equal(statusRes.pendingIdentities.length, 1)
		const emailIdentId = statusRes.pendingIdentities[0].id
		// Step 3: Request factor 2 code using identity_id
		const factor2Req = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { identity_id: emailIdentId, session_id: step1Res.session_id }
		})
		assert.equal(factor2Req.ok, true)
		assert.equal(factor2Req.isEmail, true)
		// Step 4: Verify factor 2 code
		const factor2Otp = getEmailChallengeOtp(email)
		const factor2Res = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { session_id: factor2Req.session_id, code: factor2Otp.code }
		})
		assert.equal(factor2Res.complete, true)
		// Step 5: Poll session again -> should now be authenticated
		const finalStatus = await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?session_id=${factor2Res.session.id}`
		})
		assert.equal(finalStatus.authenticated, true)
		assert.equal(finalStatus.complete, true)
		assert.equal(finalStatus.userId, user.id)
	})

	await t.test('email OTP brute-force protection burns code after 5 failed attempts', async () => {
		const u = uid()
		const email = `ratelimit_${u}@example.com`
		const r = await auth.createChallenge(email)
		const sessionId = r.session_id
		const otpBefore = getEmailChallengeOtp(email)
		assert.ok(otpBefore)
		assert.equal(otpBefore.attempts, 0)
		// 4 failed attempts
		for (let i = 1; i <= 4; i++) {
			await assert.rejects(
				async () => auth.answerChallenge(sessionId, { code: '000000' }),
				/invalid or expired code/
			)
			const currentOtp = getEmailChallengeOtp(email)
			assert.equal(currentOtp.attempts, i)
		}
		// 5th failed attempt burns the OTP
		await assert.rejects(
			async () => auth.answerChallenge(sessionId, { code: '000000' }),
			/too many failed attempts/
		)
		// Code is now burned
		const otpAfter = getEmailChallengeOtp(email)
		assert.equal(otpAfter.code, null)
		// Even submitting the original correct code now fails
		await assert.rejects(
			async () => auth.answerChallenge(sessionId, { code: otpBefore.code }),
			/invalid or expired code/
		)
	})

	await t.test('addMember strictly validates identifier (email or phone) and rejects invalid formats', async () => {
		const u = uid()
		const agentId = `agent_team_${u}`
		db.prepare(`INSERT INTO agents (id, name) VALUES (?, 'Team Test Agent')`).run(agentId)
		// 1. Rejects missing or non-string identifier
		assert.throws(
			() => agents.addMember(agentId, { display_name: 'Nobody' }),
			/identifier required/
		)
		// 2. Rejects invalid email
		assert.throws(
			() => agents.addMember(agentId, { identifier: 'bad-email@domain' }),
			/invalid email address/
		)
		// 3. Rejects invalid phone number (less than 10 digits or garbage)
		assert.throws(
			() => agents.addMember(agentId, { identifier: '123' }),
			/invalid identifier: must be a valid email or phone number/
		)
		// 4. Successfully invites via email
		const validEmail = `invited_${u}@example.com`
		agents.addMember(agentId, { identifier: validEmail, display_name: 'Dr. Email', role: 'developer' })
		let members = agents.listMembers(agentId)
		assert.equal(members.length, 1)
		assert.equal(members[0].email, validEmail)
		assert.equal(members[0].role, 'developer')
		assert.equal(members[0].display_name, 'Dr. Email')
		// 5. Successfully invites via phone
		const validPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		agents.addMember(agentId, { identifier: validPhone, display_name: 'Dr. Phone', role: 'admin' })
		members = agents.listMembers(agentId)
		assert.equal(members.length, 2)
		const phoneMember = members.find(m => m.phone === validPhone)
		assert.ok(phoneMember)
		assert.equal(phoneMember.role, 'admin')
	})

	await t.test('merging an account with MFA requires verifying all remaining factors', async () => {
		const u = uid()
		const phoneA = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const phoneB1 = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const emailB2 = `victim_${u}@example.com`
		const agentId = `agent_merge_${u}`
		db.prepare(`INSERT INTO agents (id, name) VALUES (?, 'Merge Agent')`).run(agentId)
		// 1. Create target User B with phoneB1 and emailB2, and enable MFA (required_factors = 2)
		const rB = await auth.createChallenge(phoneB1)
		const vB = await auth.answerChallenge(rB.session_id, { code: '000000' })
		const userB = vB.user
		await auth.requestIdentityLink(userB.id, { provider: 'email', identifier: emailB2 })
		const otpB2 = getEmailChallengeOtp(emailB2)
		await auth.verifyIdentityLink(userB.id, { provider: 'email', identifier: emailB2, code: otpB2.code })
		await auth.updateSecuritySettings(userB.id, { required_factors: 2 })
		agents.addMember(agentId, { identifier: phoneB1, role: 'admin', display_name: 'Dr. Target' })
		// 2. Create User A (single factor phoneA)
		const rA = await auth.createChallenge(phoneA)
		const vA = await auth.answerChallenge(rA.session_id, { code: '000000' })
		const userA = vA.user
		// 3. User A attempts to link phoneB1
		await auth.requestIdentityLink(userA.id, { provider: 'phone', identifier: phoneB1 })
		const linkRes = await auth.verifyIdentityLink(userA.id, { provider: 'phone', identifier: phoneB1, code: '000000' })
		// Must NOT merge yet; indicates MFA required
		assert.equal(linkRes.complete, false)
		assert.equal(linkRes.merging, true)
		assert.equal(linkRes.requiresMfa, true)
		assert.equal(linkRes.remainingFactors, 1)
		assert.ok(linkRes.session_id)
		// User B must still exist in DB
		const checkUserB = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userB.id)
		assert.ok(checkUserB)
		// 4. Session status reflects pending merge with remaining factor (emailB2)
		const statusRes = await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?session_id=${linkRes.session_id}`
		})
		assert.equal(statusRes.merging, true)
		assert.equal(statusRes.complete, false)
		assert.equal(statusRes.remainingFactors, 1)
		assert.equal(statusRes.pendingIdentities.length, 1)
		const emailIdentId = statusRes.pendingIdentities[0].id
		// 5. User A requests factor 2 via identity_id
		const factor2Req = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { identity_id: emailIdentId, session_id: linkRes.session_id }
		})
		assert.equal(factor2Req.ok, true)
		assert.equal(factor2Req.isEmail, true)
		// 6. User A verifies factor 2
		const otpFactor2 = getEmailChallengeOtp(emailB2)
		const factor2Res = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { session_id: factor2Req.session_id, code: otpFactor2.code }
		})
		assert.equal(factor2Res.complete, true)
		assert.equal(factor2Res.merging, true)
		assert.equal(factor2Res.merged, true)
		// User B is now merged into User A
		const deletedUserB = db.prepare(`SELECT * FROM users WHERE id = ?`).get(userB.id)
		assert.equal(deletedUserB, undefined)
		// User A is now admin on Merge Agent
		const team = agents.listMembers(agentId)
		const memberA = team.find(m => m.id === userA.id)
		assert.ok(memberA)
		assert.equal(memberA.role, 'admin')
	})

	await t.test('agent team members can only configure verified phone numbers for voice call transfers', async () => {
		const u = uid()
		const email = `doctor_${u}@example.com`
		const verifiedPhone1 = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const verifiedPhone2 = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const unverifiedPhone = `+15559876543`
		const agentId = `agent_voice_${u}`
		db.prepare(`INSERT INTO agents (id, name) VALUES (?, 'Clinic Agent')`).run(agentId)
		// 1. Create user via OTP request/verify with voice call channel
		const r = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/api/auth',
			body: { identifier: verifiedPhone1, channel: 'call' }
		})
		const v = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { session_id: r.session_id, code: '000000' }
		})
		const user = v.user
		// Link email to user
		await auth.requestIdentityLink(user.id, { provider: 'email', identifier: email })
		const otp = getEmailChallengeOtp(email)
		await auth.verifyIdentityLink(user.id, { provider: 'email', identifier: email, code: otp.code })
		// Link verifiedPhone2 using channel 'call' via router
		const linkReq = await rest.dispatchApiRequest({
			method: 'POST',
			url: '/api/account/identities/request',
			body: { provider: 'phone', identifier: verifiedPhone2, channel: 'call' },
			userId: user.id
		})
		assert.equal(linkReq.ok, true)
		await rest.dispatchApiRequest({
			method: 'POST',
			url: '/api/account/identities/verify',
			body: { provider: 'phone', identifier: verifiedPhone2, code: '000000' },
			userId: user.id
		})
		// 2. Reject unverified phone on addMember
		await assert.rejects(
			async () => agents.addMember(agentId, {
				identifier: email,
				display_name: 'Dr. Clinic',
				phone: unverifiedPhone,
				role: 'staff',
				on_call: true
			}),
			/phone number must be a verified identity for this user/
		)
		// 3. Add member with verifiedPhone1 succeeds
		agents.addMember(agentId, {
			identifier: email,
			display_name: 'Dr. Clinic',
			phone: verifiedPhone1,
			role: 'staff',
			on_call: true
		})
		const members = agents.listMembers(agentId)
		assert.equal(members.length, 1)
		assert.equal(members[0].phone, verifiedPhone1)
		assert.equal(members[0].on_call, true)
		assert.deepEqual(members[0].verified_phones.sort(), [verifiedPhone1, verifiedPhone2].sort())
		// 4. Reject unverified phone on updateMember
		await assert.rejects(
			async () => agents.updateMember(agentId, user.id, { phone: unverifiedPhone }, user.id),
			/phone number must be a verified identity for this user/
		)
		// 5. Update to verifiedPhone2 succeeds
		await agents.updateMember(agentId, user.id, { phone: verifiedPhone2 }, user.id)
		const updatedMembers = agents.listMembers(agentId)
		assert.equal(updatedMembers[0].phone, verifiedPhone2)
		// 6. Clearing phone to empty string or null succeeds
		await agents.updateMember(agentId, user.id, { phone: '' }, user.id)
		const clearedMembers = agents.listMembers(agentId)
		assert.equal(clearedMembers[0].phone, '')
	})

	await t.test('DELETE /api/auth cancels merge challenge without destroying authenticated session', async () => {
		const u = uid()
		const phoneA = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const phoneB = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const emailB = `cancel_${u}@example.com`
		// Create user B with MFA
		const rB = await auth.createChallenge(phoneB)
		await auth.answerChallenge(rB.session_id, { code: '000000' })
		const userB = auth.getUserByIdentifier(phoneB)
		await auth.requestIdentityLink(userB.id, { provider: 'email', identifier: emailB })
		const otpB = getEmailChallengeOtp(emailB)
		await auth.verifyIdentityLink(userB.id, { provider: 'email', identifier: emailB, code: otpB.code })
		await auth.updateSecuritySettings(userB.id, { required_factors: 2 })
		// Create user A
		const rA = await auth.createChallenge(phoneA)
		const vA = await auth.answerChallenge(rA.session_id, { code: '000000' })
		const userA = vA.user
		const sessionAId = vA.session_id
		// User A initiates link of phoneB -> triggers merge challenge
		await auth.requestIdentityLink(userA.id, { provider: 'phone', identifier: phoneB })
		const linkRes = await auth.verifyIdentityLink(userA.id, { provider: 'phone', identifier: phoneB, code: '000000' })
		assert.ok(linkRes.session_id)
		const challengeBefore = db.prepare(`SELECT * FROM sessions WHERE id = ? AND type = 'challenge'`).get(linkRes.session_id)
		assert.ok(challengeBefore)
		// Cancel challenge via DELETE /api/auth
		const cancelRes = await rest.dispatchApiRequest({
			method: 'DELETE',
			url: `/api/auth?session_id=${linkRes.session_id}`,
			session: { id: sessionAId, user_id: userA.id }
		})
		assert.equal(cancelRes.ok, true)
		// Challenge session should be gone
		const challengeAfter = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(linkRes.session_id)
		assert.equal(challengeAfter, undefined)
		// Session A should STILL exist because userA is authenticated!
		const sessionA = auth.getSession(sessionAId)
		assert.ok(sessionA)
		assert.equal(sessionA.user_id, userA.id)
	})

	await t.test('DELETE /api/auth cancels pre-auth challenge and cleans up challenge session', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const sessionId = r.session_id
		const challengeBefore = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId)
		assert.ok(challengeBefore)
		assert.equal(challengeBefore.type, 'challenge')
		assert.equal(auth.getSession(sessionId), null)
		// Cancel challenge via DELETE /api/auth
		const cancelRes = await rest.dispatchApiRequest({
			method: 'DELETE',
			url: `/api/auth?session_id=${sessionId}`
		})
		assert.equal(cancelRes.ok, true)
		const challengeAfter = db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(sessionId)
		assert.equal(challengeAfter, undefined)
	})

	await t.test('DELETE /api/sessions/current revokes active session', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const v = await auth.answerChallenge(r.session_id, { code: '000000' })
		const sessionId = v.session_id
		const user = v.user
		const activeSessionBefore = auth.getSession(sessionId)
		assert.ok(activeSessionBefore)
		const logoutRes = await rest.dispatchApiRequest({
			method: 'DELETE',
			url: '/api/sessions/current',
			session: activeSessionBefore,
			userId: user.id
		})
		assert.equal(logoutRes.ok, true)
		const activeSessionAfter = auth.getSession(sessionId)
		assert.equal(activeSessionAfter, null)
	})

	await t.test('PATCH /api/auth approves magic OTP link without cookie and GET /api/auth upgrades session cookie once', async () => {
		const u = uid()
		const email = `magicpatch_${u}@example.com`
		const r = await auth.createChallenge(email)
		const sessionId = r.session_id
		// Passing session_id as magic link token must fail
		assert.equal(auth.getMagicOtp(sessionId), null)
		await assert.rejects(
			async () => rest.dispatchApiRequest({
				method: 'PATCH',
				url: '/api/auth',
				body: { token: sessionId }
			}),
			/invalid or expired sign-in link/
		)
		const challengeOtp = getEmailChallengeOtp(email)
		assert.ok(challengeOtp?.token)
		const otp = auth.getMagicOtp(challengeOtp.token)
		assert.ok(otp)
		assert.equal(otp.session_id, sessionId)
		const patchHeaders = {}
		const mockPatchRes = {
			setHeader (name, val) { patchHeaders[name] = val }
		}
		const patchRes = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			body: { token: otp.token },
			res: mockPatchRes
		})
		assert.equal(patchRes.ok, true)
		assert.equal(patchRes.complete, true)
		assert.ok(patchRes.user)
		assert.equal(patchHeaders['Set-Cookie'], undefined)
		const getHeaders = {}
		const mockGetRes = {
			setHeader (name, val) { getHeaders[name] = val }
		}
		const getRes = await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?session_id=${sessionId}`,
			res: mockGetRes
		})
		assert.equal(getRes.authenticated, true)
		assert.equal(getRes.complete, true)
		assert.ok(getHeaders['Set-Cookie'])
		assert.match(getHeaders['Set-Cookie'], new RegExp(`session_id=${sessionId}`))
		assert.match(getHeaders['Set-Cookie'], /Max-Age=2592000/)
		const secondGetHeaders = {}
		const mockSecondGetRes = {
			setHeader (name, val) { secondGetHeaders[name] = val }
		}
		await rest.dispatchApiRequest({
			method: 'GET',
			url: `/api/auth?session_id=${sessionId}`,
			res: mockSecondGetRes
		})
		assert.equal(secondGetHeaders['Set-Cookie'], undefined)
	})

	await t.test('security: prevent ATO via createChallenge session_id reuse across users or unlinked identities', async () => {
		const u = uid()
		const victimPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const attackerEmail = `attacker_fresh_${u}@example.com`
		const otherUserEmail = `other_user_${u}@example.com`
		// Create victim user
		const rV = await auth.createChallenge(victimPhone)
		const vV = await auth.answerChallenge(rV.session_id, { code: '000000' })
		const victim = vV.user
		// Create another user
		const rO = await auth.createChallenge(otherUserEmail)
		const otpO = getEmailChallengeOtp(otherUserEmail)
		const vO = await auth.answerChallenge(rO.session_id, { code: otpO.code })
		const otherUser = vO.user
		const otherIdent = auth.listIdentities(otherUser.id)[0]
		// 1. Start a login challenge for victim
		const victimChall = await auth.createChallenge(victimPhone)
		// 2. Attacker tries to pass victimChall.session_id while selecting otherUser's identity_id -> must fail
		await assert.rejects(
			async () => auth.createChallenge({ session_id: victimChall.session_id, identity_id: otherIdent.id }),
			(err) => err.status === 400 && /identity not found/i.test(err.message)
		)
		// 3. Attacker reuses victimChall.session_id with a brand-new unlinked email -> must NOT bind to victim.id!
		const switchedChall = await auth.createChallenge({ session_id: victimChall.session_id, identifier: attackerEmail })
		assert.notEqual(switchedChall.session_id, victimChall.session_id)
		const attackerOtp = getEmailChallengeOtp(attackerEmail)
		const approved = await auth.approveMagicOtp(attackerOtp.token)
		assert.notEqual(approved.user.id, victim.id)
		const victimIdents = auth.listIdentities(victim.id)
		assert.equal(victimIdents.some(i => i.identifier === attackerEmail), false)
		// 4. Direct ensureUserAndIdentity without allowAttach rejects attaching unlinked identity to existing userId
		const { ensureUserAndIdentity } = await import('../api/account.js')
		assert.throws(
			() => ensureUserAndIdentity({ userId: victim.id, provider: 'email', identifier: `unlinked_${u}@example.com` }),
			(err) => err.status === 400 && /invalid or expired challenge/i.test(err.message)
		)
	})

	await t.test('security: prevent 1-click reverse account merge via magic link when caller is not signed in as requesting user', async () => {
		const u = uid()
		const attackerPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const victimEmail = `victim_merge_${u}@example.com`
		// Create victim account with victimEmail
		const rV = await auth.createChallenge(victimEmail)
		const otpV = getEmailChallengeOtp(victimEmail)
		const vV = await auth.answerChallenge(rV.session_id, { code: otpV.code })
		const victim = vV.user
		// Create attacker account with attackerPhone
		const rA = await auth.createChallenge(attackerPhone)
		const vA = await auth.answerChallenge(rA.session_id, { code: '000000' })
		const attacker = vA.user
		// Attacker requests linking victimEmail to attacker's account
		const linkReq = await auth.requestIdentityLink(attacker.id, { provider: 'email', identifier: victimEmail })
		assert.equal(linkReq.willMerge, true)
		const linkOtp = getEmailChallengeOtp(victimEmail)
		// 1. Victim clicks magic link in their own browser (unauthenticated or authenticated as victim, NOT attacker) -> 403
		await assert.rejects(
			async () => rest.dispatchApiRequest({
				method: 'PATCH',
				url: '/api/auth',
				body: { token: linkOtp.token }
			}),
			(err) => err.status === 403 && /Must be signed in to the requesting account to merge accounts/i.test(err.message)
		)
		await assert.rejects(
			async () => rest.dispatchApiRequest({
				method: 'PATCH',
				url: '/api/auth',
				session: { user_id: victim.id },
				body: { token: linkOtp.token }
			}),
			(err) => err.status === 403
		)
		// Victim still exists!
		assert.ok(db.prepare('SELECT id FROM users WHERE id = ?').get(victim.id))
		// 2. When authenticated as attacker (who owns both accounts and is signed in to attacker), approval succeeds
		const mergeRes = await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			session: { user_id: attacker.id },
			body: { token: linkOtp.token }
		})
		assert.equal(mergeRes.ok, true)
		assert.equal(mergeRes.merged, true)
	})

	await t.test('security: verifyIdentityLink requires an active link challenge owned by caller for both phone and email', async () => {
		const u = uid()
		const userAPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const userBPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const unrequestedPhone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const targetEmail = `target_link_${u}@example.com`
		const rA = await auth.createChallenge(userAPhone)
		const userA = (await auth.answerChallenge(rA.session_id, { code: '000000' })).user
		const rB = await auth.createChallenge(userBPhone)
		const userB = (await auth.answerChallenge(rB.session_id, { code: '000000' })).user
		// 1. Calling verifyIdentityLink for phone without calling requestIdentityLink first -> 400
		await assert.rejects(
			async () => auth.verifyIdentityLink(userA.id, { provider: 'phone', identifier: unrequestedPhone, code: '000000' }),
			(err) => err.status === 400 && /invalid or expired verification challenge/i.test(err.message)
		)
		// 2. User B requests linking targetEmail; User A tries to verify it against User A's account -> 400
		await auth.requestIdentityLink(userB.id, { provider: 'email', identifier: targetEmail })
		const otp = getEmailChallengeOtp(targetEmail)
		await assert.rejects(
			async () => auth.verifyIdentityLink(userA.id, { provider: 'email', identifier: targetEmail, code: otp.code }),
			(err) => err.status === 400 && /invalid or expired verification challenge/i.test(err.message)
		)
	})

	await t.test('security: Set-Cookie includes Secure flag when request is over HTTPS', async () => {
		const phone = `+1555${Math.floor(1000000 + Math.random() * 9000000)}`
		const r = await auth.createChallenge(phone)
		const patchHeaders = {}
		const mockRes = { setHeader (k, v) { patchHeaders[k] = v } }
		await rest.dispatchApiRequest({
			method: 'PATCH',
			url: '/api/auth',
			req: { headers: { host: 'app.example.com', 'x-forwarded-proto': 'https' } },
			res: mockRes,
			body: { session_id: r.session_id, code: '000000' }
		})
		assert.ok(patchHeaders['Set-Cookie'])
		assert.match(patchHeaders['Set-Cookie'], /;\s*Secure/)
	})
})
