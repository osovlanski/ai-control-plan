# Provider Lab status v1

`GET /api/provider-lab/status` returns a read-only projection of the most recent scheduled Provider Lab summary. It requires the `models.read` capability and never starts a provider run or applies a recommendation.

The source is the bounded `autopilot.json` file in the Provider Lab state directory (`~/.local/state/aos/provider-lab` by default; `AOS_PROVIDER_LAB_STATE_DIR` may override it). A missing file is returned as `state: "not-configured"`; malformed or unreadable state fails closed with HTTP 500. The response omits report paths and raw evidence identifiers. Recommendations are represented only as `operator_approval_required`.

The projection currently covers the scheduled Gemini study. Manual Gemini and Ollama runs remain available through the CLI and are not included. The normative response shape is [`provider-lab-status.schema.json`](../../contracts/provider-lab-status/v1/provider-lab-status.schema.json).
