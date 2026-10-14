# Agent Templates

This directory contains pre-defined templates for different types of agents. Each template is a self-contained folder that includes the system prompt, data extraction schema, and default configuration.

## Structure

Each template folder (e.g., `templates/hospitality/`) must contain:

- **`prompt.md`**: The full system prompt for the agent. This defines the agent's identity, role, and logic.
- **`schema.json`**: A JSON object defining the fields to be extracted from the conversation. This follows the project's dynamic extraction format.
- **`meta.json`**: (Optional) Default configuration for the agent, such as `first_message`, `voice_provider`, and `voice_agent_id`.

## Available Templates

### `clinical`
Designed for healthcare settings, specifically after-hours triage.
- **Focus:** Urgency classification (Emergency, Review, Routine), patient identity collection, and medical safety.
- **Tone:** Calm, direct, and warm.

### `hospitality`
Designed for inns, hotels, and restaurants.
- **Focus:** Reservation inquiries (lodging and dining), staff transfers, and guest service.
- **Tone:** Warm, artistic, and welcoming. Unlike clinical templates, this has a high preference for transferring to human staff when requested.

## Usage

These templates serve as the "blueprints" for new agent instances. When creating an agent through the platform, selecting a template will automatically populate the agent's `system_prompt` and `schema` in the database.
