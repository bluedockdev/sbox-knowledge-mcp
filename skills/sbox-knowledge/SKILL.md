---
name: sbox-knowledge
description: Verify s&box API signatures, availability, source, and build differences when writing or diagnosing s&box code. Use for questions about installed engine APIs and version-specific behavior.
---

# Verify the installed s&box API

1. Call `sbox-knowledge` → `knowledge_status` before making API-dependent changes. Check the selected installation and whether its index is current.
2. Use `lookup_api` for exact installed signatures and overload IDs. Use `api_availability` for editor or gameplay context and inspect the evidence for sandbox access.
3. Use `get_managed_source` to check a pinned managed source revision. Keep unmatched documentation and source contextual. Use `diff_api` with two retained build IDs when investigating changes.
4. For a possible version-specific issue, run `smoke_api` across the configured release, staging, and source-built aliases. Keep missing installations and duplicate build identities separate from verified differences. Use `format: "markdown"` when sharing the result. When behavior requires an authorized live reproduction, use the same fixture and input on each available build. If the host can delegate, assign a separate task per build and collect the exact build digest, reproduction steps, and observed result.

Use the engine's `sbox-cli` skill for live editor work. If the knowledge MCP is unavailable, check the XML documentation shipped alongside the installed managed assemblies.
