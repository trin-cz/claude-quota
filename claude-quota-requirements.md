# Claude Quota — GNOME Shell Extension Requirements

## Goal

Show current Claude.ai/Claude Code usage quota in the GNOME top panel, sourced from the same data the `claude.ai/settings/usage` page surfaces.

## Functional Requirements

### Panel display
- Top-panel indicator showing a **Claude logo icon** followed by **current 5-hour session utilization as a percentage** (e.g. `[C] 42%`).
- Icon is bundled with the extension (Claude wordmark/glyph SVG), not a system icon.
- Icon tint reflects state (ok / warn / high / crit / error) via CSS class.
- Click opens a dropdown with details (see below).

### Dropdown details (on click)
- **5-hour window**: `<percentage>%` used, resets at `<local time>`.
- **7-day window**: `<percentage>%` used, resets at `<local date/time>`.
- **7-day Sonnet sub-window**: `<percentage>%` used, resets at `<local date/time>`.
- "Refresh" action — forces an immediate poll.
- "Settings" action — opens preferences.
- On error: human-readable error message replaces the rows.

### Hover tooltip
- Shows the same 5h / 7d / 7d-sonnet breakdown as the dropdown, in a compact form.

### Authentication
- Reads OAuth credentials from `~/.claude/.credentials.json` (the file Claude Code writes).
- Uses the `accessToken` field as a Bearer token.
- **No** session cookie / browser flow.
- **No** user-pasted token in prefs.

### Token refresh (silent)
- Before each poll, if `expiresAt` is past or within a small skew window, perform an OAuth refresh-token grant against `https://console.anthropic.com/v1/oauth/token` using the stored `refreshToken` and the well-known Claude Code client ID.
- On success, atomically rewrite `~/.claude/.credentials.json` with new `accessToken`, `refreshToken` (if rotated), and `expiresAt`.
- On 401 from the usage endpoint mid-poll, perform one refresh and retry once.
- On refresh failure (refresh token dead), surface a clear error in the dropdown ("Re-authenticate Claude Code: run `claude` in a terminal") and stop polling until the next interval.

### Polling
- Default interval: **300 seconds (5 min)**.
- Configurable in prefs (60–3600 s).
- Fires once immediately on enable and on settings change.

### Notifications
- **None.** Silent operation. No desktop notifications on threshold crossings or status changes.

### Error states
- Missing/empty credentials file: panel shows neutral "?" icon, dropdown says "Claude Code not authenticated".
- Network error: panel shows error icon, dropdown shows error message.
- 401 after refresh attempt: dropdown shows "Re-authenticate Claude Code".
- Stale data is preferable to no data: the last successful values are shown until the next successful poll overwrites them; only on persistent failure does the panel switch to an error indicator.

## Non-Functional Requirements

- GNOME Shell 46+ compatible (matches existing `github-pr` extension target).
- All network I/O via `Soup.Session` (async).
- All file I/O via `GLib` / `Gio`.
- No external runtime dependencies beyond what GNOME ships.
- Lifecycle-clean: `disable()` aborts in-flight requests and nulls all instance state.
- Credentials file must be written with `0600` mode preserved.

## Out of Scope

- Per-model breakdown beyond what `oauth/usage` returns.
- Historical charts / trends.
- API-key (console) usage tracking — only Pro/Max OAuth quota.
- Multi-account support.
