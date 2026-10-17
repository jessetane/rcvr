import { VoiceProvider } from './base.js'
import { ElevenLabsProvider } from './elevenlabs.js'
import { RetellProvider } from './retell.js'

export {
	VoiceProvider,
	ElevenLabsProvider,
	RetellProvider,
	getProvider
}

const providers = {
	elevenlabs: new ElevenLabsProvider(),
	retell: new RetellProvider()
}

function getProvider (name = 'retell') {
	const provider = providers[name.toLowerCase()]
	if (!provider) throw new Error(`Unknown voice provider: ${name}`)
	return provider
}
