import hb from 'hyperbind'
import state from '../state.js'
import { request, fmtPhone, escapeHtml } from '../util.js'
import '../agent-activation/index.js'

class AgentTest extends HTMLElement {
	agentId = null
	isCalling = false
	isMuted = false
	testCallerPhone = null
	testInteractionId = null
	voiceInteractionId = null
	callStartTime = null
	chatMessages = []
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
		this.drawWaveform = this.drawWaveform.bind(this)
	}

	connectedCallback () {
		this.innerHTML = `
			<div class="column">
				<div class="column tight">
					<div class="row spread centerY wrap tight">
						<h2 id="tray-title">Phone & Test</h2>
						<a id="live-phone-link" class="small bold mono hidden"></a>
					</div>
					<div class="small muted row centerY tight wrap">
						<span>Simulated Caller:</span>
						<span id="caller-display" class="bold mono pre"></span>
						<button id="reset-caller-btn" class="short small" type="button" title="Generate a fresh test caller number">New Caller</button>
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
				<div id="voice-panel" class="test-card column">
					<div class="row spread centerY wrap tight">
						<div class="row centerY tight">
							<span class="bold">Voice (Mic)</span>
							<span id="call-status-badge" class="badge caps">Ready</span>
							<span id="call-timer" class="small muted mono">00:00</span>
						</div>
						<div class="row centerY tight">
							<button id="mute-btn" class="short small" type="button" disabled>Mute</button>
							<button id="call-btn" class="positive short small" type="button">Start Voice Test</button>
						</div>
					</div>
					<canvas id="waveform" class="waveform-canvas" width="600" height="80"></canvas>
					<div id="call-error" class="small bold hidden"></div>
					<div id="call-info" class="small muted">Connect your microphone to the live voice agent without telephony carrier charges.</div>
				</div>
				<div id="chat-panel" class="test-card column">
					<div class="row spread centerY tight">
						<div class="column tight">
							<span class="bold">SMS (Chat)</span>
							<div class="small muted">Test SMS conversational reasoning, live tool calls, and in-call text messages.</div>
						</div>
						<button id="clear-chat-btn" class="short small" type="button">Clear</button>
					</div>
					<div id="chat-history" class="test-chat-history column"></div>
					<form id="chat-form" class="row tight">
						<input id="chat-input" type="text" placeholder="Type a message to the agent..." autocomplete="off">
						<button id="send-chat-btn" class="positive short" type="submit">Send</button>
					</form>
				</div>
				<div id="extracted-panel" class="test-card column">
					<div class="row spread centerY wrap tight">
						<div class="bold">Extracted Data & Summary</div>
						<div id="summary-status" class="small muted">Waiting for interaction...</div>
					</div>
					<div id="extracted-fields" class="column tight">
						<div class="small muted">No structured data extracted yet.</div>
					</div>
				</div>
			</div>
		`
		this.initListeners()
		this.renderChatMessages()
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
		this.querySelector('#reset-caller-btn').onclick = () => this.resetCaller()
		this.querySelector('#clear-chat-btn').onclick = () => this.clearChat()
		this.querySelector('#chat-form').onsubmit = (e) => this.handleChatSubmit(e)
		this.querySelector('#activate-btn').onclick = () => this.openActivationModal()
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

	resetCaller () {
		const randomSuffix = Math.floor(1000000 + Math.random() * 9000000)
		this.testCallerPhone = `+1555${randomSuffix}`
		this.testInteractionId = null
		this.chatMessages = []
		this.renderChatMessages()
		this.render()
	}

	clearChat () {
		this.testInteractionId = null
		this.chatMessages = []
		this.renderChatMessages()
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
		const statusBadge = this.querySelector('#call-status-badge')
		const callBtn = this.querySelector('#call-btn')
		const muteBtn = this.querySelector('#mute-btn')
		const errorEl = this.querySelector('#call-error')
		if (errorEl) {
			errorEl.textContent = ''
			errorEl.classList.add('hidden')
		}
		statusBadge.textContent = 'Connecting...'
		statusBadge.classList.remove('active', 'danger')
		statusBadge.classList.add('warning')
		callBtn.disabled = true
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
				this.testInteractionId = data.interaction_id
				this.voiceInteractionId = data.interaction_id
			}
			if (data.caller_phone) {
				this.testCallerPhone = data.caller_phone
				this.render()
			}
			this.isCalling = true
			this.callStartTime = Date.now()
			if (data.provider === 'retell' && data.access_token && !data.mock) {
				await this.connectRetellWebCall(data.access_token)
			} else if (data.provider === 'elevenlabs' && data.signed_url && !data.mock) {
				await this.connectElevenLabsWs(data.signed_url, data.dynamic_variables)
			}
			callBtn.disabled = false
			callBtn.textContent = 'End Call'
			callBtn.classList.remove('positive')
			callBtn.classList.add('negative')
			muteBtn.disabled = false
			statusBadge.textContent = data.mock ? 'Active (Mock)' : 'Active (Live)'
			statusBadge.classList.remove('warning', 'danger')
			statusBadge.classList.add('active')
			this.startTimer()
		} catch (err) {
			console.error('Failed to start voice call:', err)
			state.log.error(`Call error: ${err.message}`)
			this.stopVoiceCall({ error: err })
		}
	}

	async connectRetellWebCall (accessToken) {
		const [retellMod, livekitMod] = await Promise.all([
			import('https://esm.sh/retell-client-js-sdk@3.0.2'),
			import('https://esm.sh/livekit-client@2.5.1')
		])
		if (livekitMod.setLogLevel) livekitMod.setLogLevel('warn')
		const RetellWebClient = retellMod.RetellWebClient || retellMod.default?.RetellWebClient || retellMod.default
		this.retellClient = new RetellWebClient()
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
			this.drawSamples(audioData)
		})
		await this.retellClient.startCall({
			accessToken,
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
		this.drawWaveform()
		this.webSocket = new WebSocket(url)
		this.webSocket.onerror = (err) => {
			console.error('[VoiceTest] WebSocket error:', err)
			state.log.error('ElevenLabs WebSocket connection failed')
			if (this.isCalling) this.stopVoiceCall({ error: new Error('WebSocket connection failed') })
		}
		this.webSocket.onopen = () => {
			console.log('[VoiceTest] Connected to ElevenLabs WebSocket')
			if (dynamicVariables) {
				this.webSocket.send(JSON.stringify({
					type: 'conversation_initiation_client_data',
					dynamic_variables: dynamicVariables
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
		const statusBadge = this.querySelector('#call-status-badge')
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
		if (statusBadge) {
			statusBadge.classList.remove('active', 'warning', 'danger')
			if (opts?.error) {
				statusBadge.textContent = 'Failed'
				statusBadge.classList.add('danger')
			} else {
				statusBadge.textContent = 'Ended'
			}
		}
		if (callBtn) {
			callBtn.disabled = false
			callBtn.textContent = 'Start Voice Test'
			callBtn.classList.remove('negative')
			callBtn.classList.add('positive')
		}
		if (muteBtn) {
			muteBtn.disabled = true
			muteBtn.textContent = 'Mute'
		}
		if (timer) timer.textContent = '00:00'
		this.clearWaveform()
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
		}, 1000)
	}

	getWaveformColors () {
		const cs = getComputedStyle(document.documentElement)
		const stroke = cs.getPropertyValue('--signal-active').trim() || '#27ae60'
		const isDark = document.documentElement.dataset.theme === 'dark' || (!document.documentElement.dataset.theme && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
		const bg = isDark ? 'rgba(20, 21, 24, 0.25)' : 'rgba(251, 250, 248, 0.25)'
		return { stroke, bg }
	}

	drawSamples (float32Array) {
		const canvas = this.querySelector('#waveform')
		if (!canvas || !float32Array || !float32Array.length) return
		const ctx = canvas.getContext('2d')
		const { stroke, bg } = this.getWaveformColors()
		ctx.fillStyle = bg
		ctx.fillRect(0, 0, canvas.width, canvas.height)
		ctx.lineWidth = 2
		ctx.strokeStyle = stroke
		ctx.beginPath()
		const sliceWidth = canvas.width * 1.0 / float32Array.length
		let x = 0
		for (let i = 0; i < float32Array.length; i++) {
			const v = float32Array[i] + 1.0
			const y = v * canvas.height / 2
			if (i === 0) ctx.moveTo(x, y)
			else ctx.lineTo(x, y)
			x += sliceWidth
		}
		ctx.lineTo(canvas.width, canvas.height / 2)
		ctx.stroke()
	}

	drawWaveform () {
		const canvas = this.querySelector('#waveform')
		if (!canvas || !this.analyser) return
		const ctx = canvas.getContext('2d')
		const bufferLength = this.analyser.frequencyBinCount
		const dataArray = new Uint8Array(bufferLength)
		const draw = () => {
			this.animFrameId = requestAnimationFrame(draw)
			this.analyser.getByteTimeDomainData(dataArray)
			const { stroke, bg } = this.getWaveformColors()
			ctx.fillStyle = bg
			ctx.fillRect(0, 0, canvas.width, canvas.height)
			ctx.lineWidth = 2
			ctx.strokeStyle = stroke
			ctx.beginPath()
			const sliceWidth = canvas.width * 1.0 / bufferLength
			let x = 0
			for (let i = 0; i < bufferLength; i++) {
				const v = dataArray[i] / 128.0
				const y = v * canvas.height / 2
				if (i === 0) ctx.moveTo(x, y)
				else ctx.lineTo(x, y)
				x += sliceWidth
			}
			ctx.lineTo(canvas.width, canvas.height / 2)
			ctx.stroke()
		}
		draw()
	}

	clearWaveform () {
		const canvas = this.querySelector('#waveform')
		if (!canvas) return
		const ctx = canvas.getContext('2d')
		ctx.clearRect(0, 0, canvas.width, canvas.height)
	}

	async handleChatSubmit (e) {
		e.preventDefault()
		const input = this.querySelector('#chat-input')
		const text = input.value.trim()
		if (!text) return
		input.value = ''
		const agentId = this.currentAgentId
		if (!agentId) return
		this.chatMessages.push({ role: 'user', content: text })
		this.renderChatMessages()
		const sendBtn = this.querySelector('#send-chat-btn')
		sendBtn.disabled = true
		try {
			const res = await request(`/api/agents/${agentId}/interactions`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					channel: 'sms',
					message: text,
					caller_phone: this.testCallerPhone
				})
			})
			const data = await res.json()
			if (data.interaction_id) this.testInteractionId = data.interaction_id
			if (data.caller_phone) this.testCallerPhone = data.caller_phone
			if (data.in_call) {
				this.chatMessages.push({ role: 'system', content: 'Message delivered to active voice call.' })
			} else if (data.reply) {
				this.chatMessages.push({ role: 'agent', content: data.reply })
			}
			this.renderChatMessages()
			this.render()
		} catch (err) {
			console.error('Chat error:', err)
			state.log.error(`Chat error: ${err.message}`)
			this.chatMessages.push({ role: 'system', content: `Error: ${err.message}` })
			this.renderChatMessages()
		} finally {
			sendBtn.disabled = false
		}
	}

	renderChatMessages () {
		const container = this.querySelector('#chat-history')
		if (!container) return
		container.innerHTML = ''
		if (this.chatMessages.length === 0) {
			const placeholder = document.createElement('div')
			placeholder.className = 'small muted test-chat-empty'
			placeholder.textContent = 'No messages yet. Say hello to start the test.'
			container.appendChild(placeholder)
			return
		}
		for (const msg of this.chatMessages) {
			const el = document.createElement('div')
			el.className = `test-chat-msg ${msg.role}`
			el.textContent = msg.content
			container.appendChild(el)
		}
		container.scrollTop = container.scrollHeight
	}

	render () {
		const agentId = this.currentAgentId
		if (!agentId) return
		if (this.agentId !== agentId) {
			if (this.isCalling) this.stopVoiceCall()
			this.agentId = agentId
			this.testCallerPhone = null
			this.testInteractionId = null
			this.chatMessages = []
			this.renderChatMessages()
		}
		const agentKey = `agent/${agentId}`
		const accountKey = 'account'
		const keys = [agentKey, accountKey]
		if (this.testInteractionId) {
			keys.push(`interaction/${agentId}/${this.testInteractionId}`)
		}
		const data = state.data.load(keys, this)
		const agent = data[agentKey]?.value
		const account = data[accountKey]?.value
		const userId = account?.user?.id
		if (!this.testCallerPhone && agentId && userId) {
			let hash = 0
			const seed = `${userId}:${agentId}`
			for (let i = 0; i < seed.length; i++) {
				hash = ((hash << 5) - hash) + seed.charCodeAt(i)
				hash |= 0
			}
			const suffix = 1000000 + (Math.abs(hash) % 9000000)
			this.testCallerPhone = `+1555${suffix}`
		}
		let extractedHtml = '<div class="small muted">No structured data extracted yet.</div>'
		let summaryText = 'Waiting for call/chat interaction...'
		if (this.testInteractionId) {
			const interaction = data[`interaction/${agentId}/${this.testInteractionId}`]?.value
			if (interaction && Array.isArray(interaction.messages)) {
				const smsMessages = interaction.messages.filter(m => m.channel === 'sms' && m.type === 'text' && m.content)
				if (smsMessages.length > 0 && smsMessages.length >= this.chatMessages.filter(m => m.role !== 'system').length) {
					this.chatMessages = smsMessages.map(m => ({
						role: m.role === 'user' ? 'user' : 'agent',
						content: m.content
					}))
					this.renderChatMessages()
				}
			}
			if (interaction?.extracted_data && Object.keys(interaction.extracted_data).length > 0) {
				const entries = Object.entries(interaction.extracted_data)
				extractedHtml = entries.map(([k, v]) => {
					const label = escapeHtml(k.replace(/_/g, ' '))
					const valStr = escapeHtml(typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? '—'))
					return `<div class="extracted-row row centerY spread tight"><span class="bold small caps">${label}:</span> <span class="small">${valStr}</span></div>`
				}).join('')
				summaryText = interaction.summarized_at ? `Summarized at ${new Date(interaction.summarized_at).toLocaleTimeString()}` : 'Extraction in progress...'
			}
		}
		const extractedContainer = this.querySelector('#extracted-fields')
		if (extractedContainer) extractedContainer.innerHTML = extractedHtml
		const isSandbox = !agent?.phone || agent?.status === 'sandbox'
		const canActivate = isSandbox || agent?.status === 'canceled'
		const formattedAgentPhone = agent?.phone ? fmtPhone(agent.phone) : ''
		hb(this, {
			'#live-phone-link': {
				$class: { hidden: !formattedAgentPhone },
				$attr: { href: `tel:${agent?.phone || ''}` },
				$text: formattedAgentPhone
			},
			'#caller-display': this.testCallerPhone ? fmtPhone(this.testCallerPhone) : 'Default',
			'#summary-status': summaryText,
			'#activation-banner': {
				$class: { hidden: !canActivate }
			}
		})
	}
}

customElements.define('x-agent-test', AgentTest)
