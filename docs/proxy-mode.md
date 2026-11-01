# Proxy Mode (Advanced / Experimental)

Context Guardian proxy mode is intentionally marked advanced/experimental.

## What it does

- Intercepts large/mixed prompts headed to OpenAI- or Anthropic-compatible chat APIs
- Rewrites context into tool-driven retrieval instructions
- Runs a bounded tool-call loop
- Returns final JSON or synthesized SSE streams for streaming callers

## Why experimental

- Higher complexity than MCP mode (provider adapters, tool loops, stream synthesis)
- Larger operational surface area (API key forwarding, policy controls)
- More moving parts for latency/cost behavior

## Recommended usage

- Prefer MCP mode for most users and OSS onboarding
- Use proxy mode when you explicitly want transparent API interception workflows
- Keep proxy binding local unless you add explicit network/auth controls

## Operational checks

- `context-guardian check` to validate local backend mode
- `context-guardian start` to run proxy mode
- `context-guardian sessions` and `context-guardian compact` for session maintenance

## Security and policy notes

- Execution tools are gated by `tool_policy.allow_execution` and `tool_policy.allowed_execute_tools`
- `repo_import` remains opt-in for proxy mode via config policy
- Sensitive tokens are redacted before persistence in session storage
