import * as interactionsDomain from '../interactions.js'

export {
	list,
	search,
	get,
	update,
	remove,
	listRecent,
	listActiveSms,
	searchInteractions,
	getInteractionForCaller,
	getFormattedRecentHistory,
	formatHistoryText,
	handlePostInteraction,
	summarizeInteraction,
	getMessages,
	insertMessage,
	compileTranscript,
	getActiveVoiceInteraction,
	reconcilePendingSummaries,
	isLatest
}

const {
	list,
	search,
	get,
	update,
	remove,
	listRecent,
	listActiveSms,
	searchInteractions,
	getInteractionForCaller,
	getFormattedRecentHistory,
	formatHistoryText,
	handlePostInteraction,
	summarizeInteraction,
	getMessages,
	insertMessage,
	compileTranscript,
	getActiveVoiceInteraction,
	reconcilePendingSummaries,
	isLatest
} = interactionsDomain
