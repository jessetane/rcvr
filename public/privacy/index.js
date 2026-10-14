import state from '../state.js'

class Privacy extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div class="column top narrow">
	<h1>Privacy Policy</h1>
	<p><strong>Effective Date:</strong> May 9, 2026</p>
	<p>At <strong>${state.companyName}</strong> ("${state.companyShortName}"), we are committed to protecting the privacy and security of your information. This Privacy Policy outlines how we handle data within our <strong>${state.appName}</strong> system, in compliance with applicable regulations including the Health Insurance Portability and Accountability Act (HIPAA).</p>
	<h2>1. Information We Collect</h2>
	<p>We collect and process the following types of information to provide our services to our clients:</p>
	<ul>
		<li><strong>Interaction Transcripts:</strong> Audio recordings and text transcripts of calls handled by our AI agents.</li>
		<li><strong>Interaction Metadata:</strong> Information such as caller ID (phone number), interaction duration, and timestamps.</li>
		<li><strong>Extracted Summaries:</strong> AI-generated summaries of intents, symptoms, triage classifications, and other relevant data derived from the interaction.</li>
		<li><strong>Account Information:</strong> Basic details for client staff to access the dashboard.</li>
	</ul>
	<h2>2. How We Use Your Information</h2>
	<p>We use this information strictly to provide and improve the ${state.appName} service for our clients. Specifically, we use it to:</p>
	<ul>
		<li>Assist clients in interaction triage, routing, and documentation.</li>
		<li>Generate structured records for after-hours or overflow inquiries.</li>
		<li>Improve the accuracy and performance of our AI models (using de-identified data where permitted by contract and law).</li>
	</ul>
	<h2 id=data class=anchor>3. Data Sharing and Third Parties</h2>
	<p><strong>We do not sell personal or health data to third-party data brokers.</strong></p>
	<p>We only share data in the following strictly limited circumstances:</p>
	<ul>
		<li>With the <strong>Client Organization</strong> that is our primary customer and the provider of your service or care.</li>
		<li>With trusted infrastructure partners required to host and secure our application:
			<ul>
				<li><strong><a href="https://elevenlabs.io/privacy-policy" target="_blank">ElevenLabs</a>:</strong> Voice AI processing and inbound call handling.</li>
				<li><strong><a href="https://cloud.google.com/terms/cloud-privacy-notice" target="_blank">Google Cloud</a>:</strong> AI summarization and structured data extraction via Google Gemini.</li>
				<li><strong><a href="https://www.twilio.com/legal/privacy" target="_blank">Twilio</a>:</strong> Secure SMS-based identity verification and phone number routing.</li>
			</ul>
			These partners are bound by confidentiality terms, including Business Associate Agreements (BAAs) where they handle Protected Health Information.</li>
		<li>When required by law or lawful compliance requests.</li>
	</ul>
	<h2>4. Data Security</h2>
	<p>We implement robust, industry-standard security measures to protect sensitive data, including Protected Health Information (PHI):</p>
	<ul>
		<li><strong>In Transit:</strong> All data is encrypted using TLS during transmission.</li>
		<li><strong>At Rest:</strong> All stored data, including transcripts and summaries, is encrypted using industry-standard protocols.</li>
		<li><strong>Access Control:</strong> Dashboard access is restricted to authorized personnel.</li>
	</ul>
	<h2>5. HIPAA and Business Associate Agreement</h2>
	<p>For our clinical partners, ${state.companyShortName} operates as a "Business Associate" under HIPAA. Our handling of PHI is governed by a Business Associate Agreement (BAA) with each clinic, which establishes our responsibilities for safeguarding your data.</p>
	<h2>6. Data Retention and Deletion</h2>
	<p>We retain data in accordance with our contractual obligations and applicable record retention laws. Upon termination of a pilot or service agreement, sensitive data (including PHI) is returned or destroyed in accordance with those agreements.</p>
	<h2>7. Contact Us</h2>
	<p>If you have questions about this Privacy Policy or your data, please contact our privacy team at: <strong><a href="mailto:${state.companyEmail}">${state.companyEmail}</a></strong></p>
</div>`
	}
}

customElements.define('x-privacy', Privacy)