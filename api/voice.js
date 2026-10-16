import * as voiceDomain from '../voice.js'

export {
	VoiceProvider,
	ElevenLabsProvider,
	RetellProvider,
	getProvider,
	getProviderMetadata,
	setupOrMigrateAgent,
	startWebCall,
	handleAgentInitiation,
	handleIncomingVoiceCall
}

const {
	VoiceProvider,
	ElevenLabsProvider,
	RetellProvider,
	getProvider,
	getProviderMetadata,
	setupOrMigrateAgent,
	startWebCall,
	handleAgentInitiation,
	handleIncomingVoiceCall
} = voiceDomain
