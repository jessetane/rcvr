# Agent Starter Templates

This directory contains pre-defined starter templates for agents. Each template is a self-contained folder that includes the system prompt, data extraction schema, and default configuration.

## Structure

Each template folder (e.g. `templates/receiver/`) contains:
- **`meta.json`**: Display name, description, category, default `first_message`, voice provider, and default voice settings.
- **`prompt.md`**: The full system prompt written out-of-the-box. Uses `{{agent.name}}` for clean runtime interpolation.
- **`schema.json`**: Dynamic JSON extraction schema for structured summaries, categorized badges, and index display.

## Available Templates

1. **`receiver` (Default):** General Personal / Business Receiver (smart voicemail, message taking, urgent call forwarding).
2. **`front-desk`:** SMB Front Desk & Lead Intake (customer service, appointment/booking intake, quote requests).
3. **`dispatch`:** Property & Service Dispatch (24/7 maintenance triage, emergency water/gas routing, work order logging).
4. **`clinical`:** Medical & Clinic Triage (after-hours symptom intake, patient identity verification, urgency classification).
