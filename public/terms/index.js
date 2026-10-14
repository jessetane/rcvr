import state from '../state.js'

class Terms extends HTMLElement {
	connectedCallback () {
		this.innerHTML = `<div class="column top narrow">
	<h1>Terms of Service</h1>
	<p><strong>Effective Date:</strong> May 9, 2026</p>
	<p>Welcome to <strong>${state.appName}</strong>, a service provided by <strong>${state.companyName}</strong> ("${state.companyShortName}"). By accessing or using our application, you agree to be bound by these Terms of Service. If you do not agree, please do not use the service.</p>
	<h2>1. Pilot Program Status</h2>
	<p>You acknowledge that ${state.appName} is currently in a Pilot development phase. The service is provided strictly <strong>"AS-IS"</strong> and <strong>"AS-AVAILABLE"</strong> without warranties of any kind. We are currently testing our AI-driven triage and documentation pipelines. Features may change, break, or be removed at any time without notice.</p>
	<h2>2. Informational Use Only</h2>
	<p><strong>${state.appName} is a documentation and triage support tool. It is not a healthcare provider or a substitute for professional medical advice, diagnosis, or treatment.</strong> The information provided by our application—including transcripts, AI-generated summaries, and triage classifications—is for informational purposes to assist licensed professionals.</p>
	<h2>3. Client Responsibility</h2>
	<p>Our clients and their licensed professionals retain sole and final responsibility for all operational decisions, medical decisions, patient care, and triage outcomes. The System is designed to support, not replace, human professional judgment.</p>
	<h2>4. Emergency Handling</h2>
	<p>Where configured, the System may advise users to call 911 or go to the nearest emergency room for life-threatening situations. It is not an emergency response service. Clients are responsible for reviewing and approving the System’s emergency escalation protocols prior to use.</p>
	<h2>5. Data Privacy and HIPAA</h2>
	<p>Your use of the service is governed by our Privacy Policy and, where applicable, a Business Associate Agreement (BAA). We handle all sensitive data, including Protected Health Information (PHI), in accordance with HIPAA requirements and our contractual obligations.</p>
	<h2>6. Limitation of Liability</h2>
	<p>To the maximum extent permitted by law, ${state.companyName} and its developers shall not be liable for any direct, indirect, incidental, or consequential damages resulting from your use of, or inability to use, the application, or for the accuracy of the AI-generated summaries or triage classifications.</p>
	<h2>7. Contact</h2>
	<p>If you have any questions regarding these Terms, please contact us at: <strong><a href="mailto:${state.companyEmail}">${state.companyEmail}</a></strong></p>
</div>`
	}
}

customElements.define('x-terms', Terms)