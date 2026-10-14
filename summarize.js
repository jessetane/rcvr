import { GoogleGenerativeAI } from '@google/generative-ai'

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)

const SYSTEM_PROMPT = `You are an interaction documentation assistant. Extract information exactly according to the provided schema descriptions. Omit fields if the value is unknown. Return only valid JSON. No explanation, no commentary.`

function translateSchema(schema) {
	const properties = {}
	for (const [key, value] of Object.entries(schema)) {
		if (value.source) continue;
		properties[key] = {
			type: value.type,
			description: value.description
		}
		if (value.type === 'array') {
			properties[key].items = { type: 'string' }
		}
		if (value.options && Array.isArray(value.options)) {
			properties[key].enum = value.options.map(opt => opt.value)
		}
	}
	return {
		type: 'object',
		properties
	}
}

async function summarize(transcript, schema = {}, retries = 3, delay = 2000) {
	const responseSchema = translateSchema(schema)
	if (Object.keys(responseSchema.properties).length === 0) {
		return {}
	}
	const model = genAI.getGenerativeModel({
		model: process.env.GEMINI_MODEL_SUMMARIZER || 'gemini-3.5-flash-lite',
		systemInstruction: SYSTEM_PROMPT,
		generationConfig: {
			responseMimeType: 'application/json',
			responseSchema
		}
	})

	const prompt = `Here is the interaction transcript:

<transcript>
${transcript}
</transcript>

Extract information according to the schema.`

	try {
		const result = await model.generateContent(prompt)
		const text = result.response.text().trim()
		return JSON.parse(text)
	} catch (err) {
		if (err.status === 429 && retries > 0) {
			console.warn(`Gemini rate limit exceeded. Retrying in ${delay}ms... (${retries} retries left)`)
			await new Promise(resolve => setTimeout(resolve, delay))
			return summarize(transcript, schema, retries - 1, delay * 2)
		}
		throw err
	}
}

export default summarize
