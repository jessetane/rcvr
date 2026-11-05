import hb from 'hyperbind'
import state from '../state.js'
import { request, fmtPhone } from '../util.js'
import '../agent-activation/index.js'

const ALLOWED_TYPES = new Set([
	'image/jpeg',
	'image/jpg',
	'image/png',
	'image/gif',
	'image/webp',
	'image/heic',
	'application/pdf',
	'text/plain',
	'text/csv'
])

const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_CALL_SECONDS = 180

function computeTestCallerPhone (userId, agentId, offset = 0) {
	const base = userId ? `${userId}:${agentId}` : String(agentId || 'test')
	const seed = offset === 0 ? base : `${base}:${offset}`
	let hash = 0
	for (let i = 0; i < seed.length; i++) {
		hash = ((hash << 5) - hash) + seed.charCodeAt(i)
		hash |= 0
	}
	const suffix = 1000000 + (Math.abs(hash) % 9000000)
	return `+1555${suffix}`
}

function readFileAsBase64 (file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader()
		reader.onload = () => {
			const res = String(reader.result || '')
			const b64 = res.replace(/^data:[^;]+;base64,/, '')
			resolve(b64)
		}
		reader.onerror = () => reject(new Error('Failed to read file'))
		reader.readAsDataURL(file)
	})
}

class AgentTest extends HTMLElement {
	agentId = null
	callerSeedOffset = 0
	testCallerPhone = null
	voiceInteractionId = null
	isCalling = false
	isMuted = false
	callStartTime = null
	pendingFile = null
	audioContext = null
	analyser = null
	mediaStream = null
	scriptProcessor = null
	animFrameId = null
	webSocket = null
	retellClient = null
	nextPlayTime = 0
	timerInterval = null

	constructor () {
		super()
		this.render = this.render.bind(this)
		this.updateAnalyserMeter = this.updateAnalyserMeter.bind(this)
	}

	connectedCallback () {
		this.innerHTML = `
			<div class="column">
				<div class="row spread centerY wrap tight">
					<h2 id="tray-title">Phone & Test</h2>
					<a id="live-phone-link" class="small bold mono hidden"></a>
				</div>
				<div class="caller-cycler-bar row spread centerY wrap tight">
					<span class="small muted caps">Caller</span>
					<div class="caller-cycler row centerY">
						<button id="caller-prev-btn" class="cycler-btn short small" type="button" title="Previous simulated caller">‹</button>
						<span id="caller-display" class="bold mono"></span>
						<span id="caller-seed-badge" class="badge caps mono">0</span>
						<button id="caller-next-btn" class="cycler-btn short small" type="button" title="Next simulated caller">›</button>
					</div>
				</div>
				<div id="activation-banner" class="test-banner column tight hidden">
					<div class="row spread centerY wrap tight">
						<div class="row centerY tight">
							<span class="badge caps">Sandbox Mode</span>
							<span class="bold small mono">(555) 000-0000</span>
						</div>
						<button id="activate-btn" type="button" class="positive short small">Activate Live Number</button>
					</div>
					<div class="small muted">Ready to receive live customer calls? Choose a local phone number and plan.</div>
				</div>
				<div id="voice-panel" class="test-card column tight">
					<div class="row spread centerY wrap tight">
						<div class="row centerY tight">
							<span class="bold">Voice</span>
							<span id="call-timer" class="small muted mono">00:00</span>
						</div>
						<div class="row centerY tight">
							<button id="mute-btn" class="short small" type="button" disabled>Mute</button>
							<button id="call-btn" class="positive short small" type="button">Call</button>
						</div>
					</div>
					<div class="meter-track" title="Microphone / audio level">
						<div id="level-meter-fill" class="meter-fill"></div>
					</div>
					<div id="call-error" class="small bold hidden"></div>
				</div>
				<div id="chat-panel" class="test-card column tight">
					<div class="row spread centerY tight">
						<span class="bold">Message</span>
						<span id="chat-status" class="small muted">SMS &amp; file attachments</span>
					</div>
					<form id="chat-form" class="column tight">
						<div class="row tight">
							<input id="chat-input" type="text" placeholder="Send a text message..." autocomplete="off">
							<input id="chat-file-input" type="file" class="hidden" accept="image/jpeg,image/png,image/webp,image/gif,image/heic,application/pdf,text/plain,text/csv">
							<button id="attach-file-btn" class="short" type="button" title="Attach image, PDF, TXT, or CSV">Attach</button>
							<button id="send-chat-btn" class="positive short" type="submit">Send</button>
						</div>
						<div id="attachment-chip" class="attachment-chip row spread centerY tight hidden">
							<span id="attachment-name" class="small mono"></span>
							<button id="remove-attachment-btn" class="short small" type="button">Remove</button>
						</div>
					</form>
				</div>
			</div>
		`
		this.initListeners()
		state.addEventListener('change', this.render)
		this.render()
	}

	disconnectedCallback () {
		state.removeEventListener('change', this.render)
		state.data.unwatch(this)
		this.stopVoiceCall()
	}

	initListeners () {
		this.querySelector('#call-btn').onclick = () => this.toggleCall()
		this.querySelector('#mute-btn').onclick = () => this.toggleMute()
		this.querySelector('#caller-prev-btn').onclick = () => this.stepCallerSeed(-1)
		this.querySelector('#caller-next-btn').onclick = () => this.stepCallerSeed(1)
		this.querySelector('#chat-form').onsubmit = (e) => this.handleChatSubmit(e)
		this.querySelector('#activate-btn').onclick = () => this.openActivationModal()
		const fileInput = this.querySelector('#chat-file-input')
		this.querySelector('#attach-file-btn').onclick = () => fileInput.click()
		fileInput.onchange = (e) => this.handleFileSelect(e)
		this.querySelector('#remove-attachment-btn').onclick = () => this.clearAttachment()
	}

	get currentAgentId () {
		return this.agentId || state.params.agentId
	}

	openActivationModal () {
		const agentId = this.currentAgentId
		if (!agentId) return
		const modal = document.createElement('x-activation-modal')
		modal.agentId = agentId
		document.body.appendChild(modal)
	}

	stepCallerSeed (delta) {
		this.callerSeedOffset += delta
		this.testCallerPhone = null
		this.render()
	}

	handleFileSelect (e) {
		const file = e.target.files?.[0]
		if (!file) return
		const mime = (file.type || '').toLowerCase()
		if (!ALLOWED_TYPES.has(mime)) {
			state.log.error('Unsupported file type. Allowed: JPG, PNG, WEBP, GIF, HEIC, PDF, TXT, CSV.')
			e.target.value = ''
			return
		}
		if (file.size > MAX_FILE_BYTES) {
			state.log.error('File exceeds 5 MB limit.')
			e.target.value = ''
			return
		}
		this.pendingFile = file
		const chip = this.querySelector('#attachment-chip')
		const nameEl = this.querySelector('#attachment-name')
		if (nameEl) nameEl.textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`
		if (chip) chip.classList.remove('hidden')
	}

	clearAttachment () {
		this.pendingFile = null
		const fileInput = this.querySelector('#chat-file-input')
		if (fileInput) fileInput.value = ''
		const chip = this.querySelector('#attachment-chip')
		if (chip) chip.classList.add('hidden')
	}

	async toggleCall () {
		if (this.isCalling) {
			this.stopVoiceCall()
		} else {
			await this.startVoiceCall()
		}
	}

	async startVoiceCall () {
		const agentId = this.currentAgentId
		if (!agentId) return
		const callBtn = this.querySelector('#call-btn')
		const muteBtn = this.querySelector('#mute-btn')
		const errorEl = this.querySelector('#call-error')
		if (errorEl) {
			errorEl.textContent = ''
			errorEl.classList.add('hidden')
		}
		callBtn.disabled = true
		callBtn.textContent = 'Connecting...'
		try {
			const res = await request(`/api/agents/${agentId}/interactions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					channel: 'voice',
					caller_phone: this.testCallerPhone
				})
			})
			const data = await res.json()
			if (data.interaction_id) {
				this.voiceInteractionId = data.interaction_id
			}
			if (data.caller_phone) {
				this.testCallerPhone = data.caller_phone
				this.render()
			}
			this.isCalling = true
			this.callStartTime = Date.now()
			if (data.provider === 'retell' && data.access_token && !data.mock) {
				await this.connectRetellWebCall(data)
			} else if (data.provider === 'elevenlabs' && data.signed_url && !data.mock) {
				await this.connectElevenLabsWs(data.signed_url, data.dynamic_variables)
			}
			state.data.invalidate([`interactions/${agentId}`, `usage/${agentId}`])
			callBtn.disabled = false
			callBtn.textContent = 'End'
			callBtn.classList.remove('positive')
			callBtn.classList.add('negative')
			muteBtn.disabled = false
			this.startTimer()
		} catch (err) {
			console.error('Failed to start voice call:', err)
			state.log.error(`Call error: ${err.message}`)
			this.stopVoiceCall({ error: err })
		}
	}

	async connectRetellWebCall (data) {
		const [retellMod, livekitMod] = await Promise.all([
			import('https://esm.sh/retell-client-js-sdk@3.0.3'),
			import('https://esm.sh/livekit-client@2.5.1')
		])
		if (livekitMod.setLogLevel) livekitMod.setLogLevel('warn')
		const RetellWebClient = retellMod.RetellWebClient || retellMod.default?.RetellWebClient || retellMod.default
		this.retellClient = new RetellWebClient({
			defaultTransport: data.transport || 'gateway'
		})
		this.retellClient.on('call_ended', () => {
			if (this.isCalling) this.stopVoiceCall()
		})
		this.retellClient.on('error', (err) => {
			console.error('[VoiceTest:Retell] Error:', err)
			const msg = err?.message || String(err)
			state.log.error(`Retell call error: ${msg}`)
			if (this.isCalling) this.stopVoiceCall({ error: err instanceof Error ? err : new Error(msg) })
		})
		this.retellClient.on('audio', (audioData) => {
			this.updateSampleMeter(audioData)
		})
		await this.retellClient.startCall({
			accessToken: data.access_token,
			callId: data.call_id,
			transport: data.transport || 'gateway',
			iceServers: data.ice_servers,
			url: data.url,
			sampleRate: 24000,
			emitRawAudioSamples: true
		})
		try {
			await this.retellClient.startAudioPlayback()
		} catch (e) {}
	}

	async connectElevenLabsWs (url, dynamicVariables) {
		this.nextPlayTime = 0
		this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true })
		this.audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 })
		const mediaSource = this.audioContext.createMediaStreamSource(this.mediaStream)
		this.analyser = this.audioContext.createAnalyser()
		this.analyser.fftSize = 256
		mediaSource.connect(this.analyser)
		this.updateAnalyserMeter()
		this.webSocket = new WebSocket(url)
		this.webSocket.onerror = (err) => {
			console.error('[VoiceTest] WebSocket error:', err)
			state.log.error('ElevenLabs WebSocket connection failed')
			if (this.isCalling) this.stopVoiceCall({ error: new Error('WebSocket connection failed') })
		}
		this.webSocket.onopen = () => {
			if (dynamicVariables) {
				const clientVars = Object.fromEntries(
					Object.entries(dynamicVariables).filter(([k]) => !k.startsWith('system__'))
				)
				this.webSocket.send(JSON.stringify({
					type: 'conversation_initiation_client_data',
					dynamic_variables: clientVars
				}))
			}
			if (this.audioContext && mediaSource) {
				this.scriptProcessor = this.audioContext.createScriptProcessor(4096, 1, 1)
				mediaSource.connect(this.scriptProcessor)
				this.scriptProcessor.connect(this.audioContext.destination)
				this.scriptProcessor.onaudioprocess = (e) => {
					if (!this.isCalling || this.isMuted || this.webSocket?.readyState !== WebSocket.OPEN) return
					const input = e.inputBuffer.getChannelData(0)
					const pcm16 = new Int16Array(input.length)
					for (let i = 0; i < input.length; i++) {
						const s = Math.max(-1, Math.min(1, input[i]))
						pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF
					}
					const bytes = new Uint8Array(pcm16.buffer)
					let binary = ''
					for (let i = 0; i < bytes.byteLength; i++) {
						binary += String.fromCharCode(bytes[i])
					}
					this.webSocket.send(JSON.stringify({
						user_audio_chunk: btoa(binary)
					}))
				}
			}
		}
		this.webSocket.onmessage = (event) => {
			try {
				const msg = JSON.parse(event.data)
				if (msg.type === 'ping' && msg.ping_event?.event_id) {
					this.webSocket.send(JSON.stringify({
						type: 'pong',
						event_id: msg.ping_event.event_id
					}))
				} else if (msg.type === 'conversation_initiation_metadata' && msg.conversation_initiation_metadata_event?.conversation_id) {
					const convId = msg.conversation_initiation_metadata_event.conversation_id
					if (this.voiceInteractionId && this.currentAgentId) {
						request(`/api/agents/${this.currentAgentId}/interactions/${this.voiceInteractionId}`, {
							method: 'PATCH',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify({ conversation_id: convId })
						}).catch(() => {})
					}
				} else if (msg.type === 'audio' && msg.audio_event?.audio_base_64) {
					this.playPcmChunk(msg.audio_event.audio_base_64)
				} else if (msg.type === 'interruption') {
					this.nextPlayTime = this.audioContext ? this.audioContext.currentTime : 0
				}
			} catch (e) {}
		}
		this.webSocket.onclose = () => {
			if (this.isCalling) this.stopVoiceCall()
		}
	}

	playPcmChunk (base64Audio) {
		if (!this.audioContext) return
		const binary = atob(base64Audio)
		const bytes = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i)
		}
		const pcm16 = new Int16Array(bytes.buffer)
		const float32 = new Float32Array(pcm16.length)
		for (let i = 0; i < pcm16.length; i++) {
			float32[i] = pcm16[i] / 32768.0
		}
		const audioBuffer = this.audioContext.createBuffer(1, float32.length, 16000)
		audioBuffer.getChannelData(0).set(float32)
		const source = this.audioContext.createBufferSource()
		source.buffer = audioBuffer
		source.connect(this.audioContext.destination)
		const now = this.audioContext.currentTime
		if (this.nextPlayTime < now) this.nextPlayTime = now
		source.start(this.nextPlayTime)
		this.nextPlayTime += audioBuffer.duration
	}

	stopVoiceCall (opts = {}) {
		const activeVoiceId = this.voiceInteractionId
		const activeAgentId = this.currentAgentId
		const durationSeconds = this.callStartTime ? Math.max(1, Math.round((Date.now() - this.callStartTime) / 1000)) : 0
		this.voiceInteractionId = null
		this.callStartTime = null
		this.isCalling = false
		this.isMuted = false
		if (activeVoiceId && activeAgentId) {
			request(`/api/agents/${activeAgentId}/interactions/${activeVoiceId}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ duration_seconds: durationSeconds })
			}).then(() => {
				state.data.invalidate([`interactions/${activeAgentId}`, `interaction/${activeAgentId}/${activeVoiceId}`, `usage/${activeAgentId}`])
			}).catch(() => {})
		}
		if (this.timerInterval) {
			clearInterval(this.timerInterval)
			this.timerInterval = null
		}
		if (this.animFrameId) {
			cancelAnimationFrame(this.animFrameId)
			this.animFrameId = null
		}
		if (this.retellClient) {
			try { this.retellClient.stopCall() } catch (e) {}
			this.retellClient = null
		}
		if (this.scriptProcessor) {
			try { this.scriptProcessor.disconnect() } catch (e) {}
			this.scriptProcessor = null
		}
		if (this.mediaStream) {
			this.mediaStream.getTracks().forEach(track => track.stop())
			this.mediaStream = null
		}
		if (this.audioContext) {
			this.audioContext.close().catch(() => {})
			this.audioContext = null
		}
		if (this.webSocket) {
			try { this.webSocket.close() } catch (e) {}
			this.webSocket = null
		}
		const callBtn = this.querySelector('#call-btn')
		const muteBtn = this.querySelector('#mute-btn')
		const timer = this.querySelector('#call-timer')
		const errorEl = this.querySelector('#call-error')
		if (errorEl) {
			if (opts?.error) {
				const msg = opts.error.message || String(opts.error)
				errorEl.textContent = `Call error: ${msg}`
				errorEl.classList.remove('hidden')
			} else {
				errorEl.textContent = ''
				errorEl.classList.add('hidden')
			}
		}
		if (callBtn) {
			callBtn.disabled = false
			callBtn.textContent = 'Call'
			callBtn.classList.remove('negative')
			callBtn.classList.add('positive')
		}
		if (muteBtn) {
			muteBtn.disabled = true
			muteBtn.textContent = 'Mute'
		}
		if (timer) timer.textContent = '00:00'
		this.setMeterLevel(0)
	}

	toggleMute () {
		if (!this.mediaStream && !this.retellClient) return
		this.isMuted = !this.isMuted
		if (this.mediaStream) {
			this.mediaStream.getAudioTracks().forEach(t => { t.enabled = !this.isMuted })
		}
		if (this.retellClient) {
			try {
				if (this.isMuted) this.retellClient.mute()
				else this.retellClient.unmute()
			} catch (e) {}
		}
		const muteBtn = this.querySelector('#mute-btn')
		muteBtn.textContent = this.isMuted ? 'Unmute' : 'Mute'
		if (this.isMuted) this.setMeterLevel(0)
	}

	startTimer () {
		const timerEl = this.querySelector('#call-timer')
		let seconds = 0
		if (this.timerInterval) clearInterval(this.timerInterval)
		this.timerInterval = setInterval(() => {
			seconds++
			const mins = String(Math.floor(seconds / 60)).padStart(2, '0')
			const secs = String(seconds % 60).padStart(2, '0')
			if (timerEl) timerEl.textContent = `${mins}:${secs}`
			if (seconds >= MAX_CALL_SECONDS) {
				this.stopVoiceCall()
			}
		}, 1000)
	}

	setMeterLevel (ratio) {
		const fill = this.querySelector('#level-meter-fill')
		if (!fill) return
		const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)))
		fill.style.width = `${pct}%`
	}

	updateSampleMeter (float32Array) {
		if (!float32Array || !float32Array.length || this.isMuted) {
			this.setMeterLevel(0)
			return
		}
		let sumSq = 0
		for (let i = 0; i < float32Array.length; i++) {
			sumSq += float32Array[i] * float32Array[i]
		}
		const rms = Math.sqrt(sumSq / float32Array.length)
		const level = Math.min(1, rms * 4.5)
		this.setMeterLevel(level)
	}

	updateAnalyserMeter () {
		if (!this.analyser) return
		const bufferLength = this.analyser.frequencyBinCount
		const dataArray = new Uint8Array(bufferLength)
		const tick = () => {
			this.animFrameId = requestAnimationFrame(tick)
			if (this.isMuted) {
				this.setMeterLevel(0)
				return
			}
			this.analyser.getByteTimeDomainData(dataArray)
			let sumSq = 0
			for (let i = 0; i < bufferLength; i++) {
				const norm = (dataArray[i] - 128) / 128
				sumSq += norm * norm
			}
			const rms = Math.sqrt(sumSq / bufferLength)
			this.setMeterLevel(Math.min(1, rms * 4.5))
		}
		tick()
	}

	async handleChatSubmit (e) {
		e.preventDefault()
		const input = this.querySelector('#chat-input')
		const text = input.value.trim()
		const file = this.pendingFile
		if (!text && !file) return
		const agentId = this.currentAgentId
		if (!agentId) return
		const sendBtn = this.querySelector('#send-chat-btn')
		const statusEl = this.querySelector('#chat-status')
		sendBtn.disabled = true
		if (statusEl) statusEl.textContent = 'Sending...'
		try {
			let media = undefined
			if (file) {
				const b64 = await readFileAsBase64(file)
				media = [{
					filename: file.name,
					content_type: file.type,
					data: b64
				}]
			}
			input.value = ''
			this.clearAttachment()
			const res = await request(`/api/agents/${agentId}/interactions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					channel: 'sms',
					message: text,
					media,
					caller_phone: this.testCallerPhone
				})
			})
			const data = await res.json()
			if (data.caller_phone) this.testCallerPhone = data.caller_phone
			const keysToInvalidate = [`interactions/${agentId}`, `usage/${agentId}`]
			if (data.interaction_id) keysToInvalidate.push(`interaction/${agentId}/${data.interaction_id}`)
			state.data.invalidate(keysToInvalidate)
			if (statusEl) statusEl.textContent = data.in_call ? 'Delivered to active call' : 'Sent'
			this.render()
		} catch (err) {
			console.error('Chat error:', err)
			state.log.error(`Message error: ${err.message}`)
			if (statusEl) statusEl.textContent = 'Failed to send'
		} finally {
			sendBtn.disabled = false
		}
	}

	render () {
		const agentId = this.currentAgentId
		if (!agentId) return
		if (this.agentId !== agentId) {
			if (this.isCalling) this.stopVoiceCall()
			this.agentId = agentId
			this.callerSeedOffset = 0
			this.testCallerPhone = null
			this.clearAttachment()
		}
		const agentKey = `agent/${agentId}`
		const accountKey = 'account'
		const data = state.data.load([agentKey, accountKey], this)
		const agent = data[agentKey]?.value
		const account = data[accountKey]?.value
		const userId = account?.user?.id
		if (!this.testCallerPhone && agentId && userId) {
			this.testCallerPhone = computeTestCallerPhone(userId, agentId, this.callerSeedOffset)
		}
		const isSandbox = !agent?.phone || agent?.status === 'sandbox'
		const canActivate = isSandbox || agent?.status === 'canceled'
		const formattedAgentPhone = agent?.phone ? fmtPhone(agent.phone) : ''
		const seedLabel = this.callerSeedOffset > 0 ? `+${this.callerSeedOffset}` : String(this.callerSeedOffset)
		hb(this, {
			'#live-phone-link': {
				$class: { hidden: !formattedAgentPhone },
				$attr: { href: `tel:${agent?.phone || ''}` },
				$text: formattedAgentPhone
			},
			'#caller-display': this.testCallerPhone ? fmtPhone(this.testCallerPhone) : 'Default',
			'#caller-seed-badge': seedLabel,
			'#activation-banner': {
				$class: { hidden: !canActivate }
			}
		})
	}
}

customElements.define('x-agent-test', AgentTest)
