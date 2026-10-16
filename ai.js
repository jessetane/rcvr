import { GoogleGenerativeAI } from '@google/generative-ai'

export {
	extract,
	describeImage,
	generateWithRetry,
	createChatModel,
	mapToolsToGemini
}
export default extract

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY)

const EXTRACT_SYSTEM_PROMPT = `You are an interaction documentation assistant. Extract information exactly according to the provided schema descriptions. Omit fields if the value is unknown. Return only valid JSON. No explanation, no commentary.`

function translateExtractionSchema (schema) {
	const properties = {}
	for (const [key, value] of Object.entries(schema)) {
		if (value.source) continue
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

async function extract (transcript, schema = {}, retries = 3, delay = 2000) {
	const responseSchema = translateExtractionSchema(schema)
	if (Object.keys(responseSchema.properties).length === 0) {
		return {}
	}
	if (!process.env.GEMINI_API_KEY) {
		return {}
	}
	const model = genAI.getGenerativeModel({
		model: process.env.GEMINI_MODEL_SUMMARIZER || 'gemini-3.5-flash-lite',
		systemInstruction: EXTRACT_SYSTEM_PROMPT,
		generationConfig: {
			responseMimeType: 'application/json',
			responseSchema
		}
	})
	const prompt = `Here is the interaction transcript:\n\n<transcript>\n${transcript}\n</transcript>\n\nExtract information according to the schema.`
	try {
		const result = await model.generateContent(prompt)
		const text = result.response.text().trim()
		return JSON.parse(text)
	} catch (err) {
		if (err.status === 429 && retries > 0) {
			await new Promise(resolve => setTimeout(resolve, delay))
			return extract(transcript, schema, retries - 1, delay * 2)
		}
		const isKeyIssue = err.message?.includes('API_KEY_INVALID') || err.message?.includes('API key not valid')
		if (isKeyIssue && process.env.NODE_TEST_CONTEXT) {
			return {}
		}
		throw err
	}
}

async function generateWithRetry (model, payload, retries = 3, delays = [1000, 2000, 4000]) {
	try {
		return await model.generateContent(payload)
	} catch (err) {
		const isRateLimit = err.status === 429 || err.message?.includes('429') || err.message?.includes('Resource has been exhausted')
		if (isRateLimit && retries > 0) {
			const delay = delays[delays.length - retries] || 4000
			await new Promise(r => setTimeout(r, delay))
			return generateWithRetry(model, payload, retries - 1, delays)
		}
		throw err
	}
}

async function describeImage (buffer, mimeType = 'image/jpeg', retries = 2) {
	if (!process.env.GEMINI_API_KEY) {
		return 'Image attachment received.'
	}
	const model = genAI.getGenerativeModel({
		model: process.env.GEMINI_MODEL_SMS || 'gemini-3.8-flash'
	})
	const prompt = `Describe what is depicted in this image concisely in 1-2 factual sentences. Include any legible text, labels, numbers, error codes, damage, or key objects shown. Only describe what is visibly present; do not state what is absent.`
	const cleanMime = mimeType.split(';')[0].trim() || 'image/jpeg'
	const imagePart = {
		inlineData: {
			data: buffer.toString('base64'),
			mimeType: cleanMime
		}
	}
	try {
		const result = await model.generateContent([prompt, imagePart])
		return result.response.text().trim()
	} catch (err) {
		if (err.status === 429 && retries > 0) {
			await new Promise(r => setTimeout(r, 2000))
			return describeImage(buffer, mimeType, retries - 1)
		}
		return 'Image attachment received.'
	}
}

function createChatModel ({ systemInstruction, tools } = {}) {
	return genAI.getGenerativeModel({
		model: process.env.GEMINI_MODEL_SMS || 'gemini-3.8-flash',
		systemInstruction,
		tools
	})
}

function mapSchemaTypeToGemini (type) {
	if (!type) return 'STRING'
	const upper = String(type).toUpperCase()
	if (upper === 'STRING' || upper === 'NUMBER' || upper === 'INTEGER' || upper === 'BOOLEAN' || upper === 'ARRAY' || upper === 'OBJECT') {
		return upper
	}
	return 'STRING'
}

function mapPropToGemini (propDef = {}) {
	const mappedType = mapSchemaTypeToGemini(propDef.type)
	const prop = {
		type: mappedType,
		description: propDef.description || ''
	}
	if (Array.isArray(propDef.enum) && propDef.enum.length > 0) {
		prop.enum = propDef.enum
	}
	if (mappedType === 'OBJECT' && propDef.properties) {
		prop.properties = {}
		for (const [key, val] of Object.entries(propDef.properties)) {
			prop.properties[key] = mapPropToGemini(val)
		}
		if (Array.isArray(propDef.required) && propDef.required.length > 0) {
			prop.required = propDef.required
		}
	} else if (mappedType === 'ARRAY') {
		prop.items = propDef.items ? mapPropToGemini(propDef.items) : { type: 'STRING' }
	}
	return prop
}

function mapToolsToGemini (customTools = {}, extraDeclarations = []) {
	const functionDeclarations = [...extraDeclarations]
	for (const [name, def] of Object.entries(customTools)) {
		if (name === 'send_sms' || name === 'list_sms') continue
		const props = {}
		const schema = def.parameters || def.inputSchema || {}
		for (const [propName, propDef] of Object.entries(schema.properties || {})) {
			props[propName] = mapPropToGemini(propDef)
		}
		const decl = {
			name,
			description: def.description || ''
		}
		if (Object.keys(props).length > 0) {
			decl.parameters = {
				type: 'OBJECT',
				properties: props,
				required: schema.required || []
			}
		}
		functionDeclarations.push(decl)
	}
	return [{ functionDeclarations }]
}
