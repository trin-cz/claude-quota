# Claude Quota — Research

## Goal of research
Identify how to read the same usage numbers shown at `https://claude.ai/settings/usage` from outside the browser, and how to package that as a GNOME Shell extension.

## Two viable data paths

### Path A — OAuth `oauth/usage` endpoint (selected)

- **Endpoint:** `GET https://api.anthropic.com/api/oauth/usage`
- **Auth:** `Authorization: Bearer <accessToken>`
- **Required header:** `anthropic-beta: oauth-2025-04-20` (without it: 401)
- **Source of token:** `~/.claude/.credentials.json`, written by Claude Code after `claude` login. Shape:
  ```json
  {
    "claudeAiOauth": {
      "accessToken": "...",
      "refreshToken": "...",
      "expiresAt": 1735689600000,
      "scopes": [...],
      "subscriptionType": "max" | "pro" | ...
    }
  }
  ```
- **Response shape (observed):**
  ```json
  {
    "five_hour":         { "utilization": 0.42, "resets_at": "2026-05-06T17:00:00Z" },
    "seven_day":         { "utilization": 0.61, "resets_at": "2026-05-13T08:00:00Z" },
    "seven_day_sonnet":  { "utilization": 0.35, "resets_at": "2026-05-13T08:00:00Z" }
  }
  ```
- **Stability:** Undocumented internal endpoint. Beta header version may bump. Acceptable risk given it powers existing third-party tools (Ian Paterson's quota script, `claude-meter`, `claudemeter` VS Code ext).

### Path B — `claude.ai/api/organizations/{org}/usage` with sessionKey cookie (rejected)
- Uses browser session cookie `sk-ant-sid01-...` from logged-in claude.ai tab.
- Requires user to copy cookie out of devtools manually; expires; rotates.
- Used by `jonis100/claude-quota-tracker` and ClaudeMeter's browser-extension companion.
- Rejected: worse UX, no refresh path. Path A wins because credentials already exist on disk for any Claude Code user.

### Path C — `anthropic-ratelimit-unified-*` headers (informational only)
- Headers attached to every API response to Claude Code (`5h`, `7d`, `7d_sonnet`).
- Captured by proxies (e.g. `claude-monitor`).
- Not usable here: requires intercepting Claude Code's traffic, which a passive panel extension cannot do.

## OAuth refresh

- **Endpoint:** `POST https://console.anthropic.com/v1/oauth/token`
- **Headers:** `Content-Type: application/json`
- **Body:**
  ```json
  {
    "grant_type": "refresh_token",
    "refresh_token": "<current refresh_token>",
    "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
  }
  ```
- **Response:** `{ access_token, refresh_token?, expires_in }` — `expires_in` in seconds, fallback ~3600.
- **Note:** Some reports mention `platform.claude.com/v1/oauth/token` being more reliable; `console.anthropic.com` is what Claude Code itself uses today. Implementation should treat 5xx as transient and retry on next poll.

## Prior art / reference implementations

- **Ian Paterson — multi-quota script** (`ianlpaterson.com`): minimal bash, shows the exact `oauth/usage` curl with the beta header. Closest match to our auth path.
- **claude-meter.com** (Mac menu bar): session-cookie approach via browser extension bridge. Architecture confirms feasibility of a passive panel widget.
- **jonis100/claude-quota-tracker** (VS Code): session-cookie + organization-id path; proves response shape on Path B.
- **phuryn/claude-usage** (local dashboard): parses local JSONL transcripts, no remote calls. Different problem (cost estimation, not quota).
- **andreicek/github-pr** (`~/programming/github-pr`): the structural template for this extension. Same shape — `Soup`-based polling, GSettings, panel icon, dropdown menu, prefs window. Clone its scaffold.

## GNOME Shell extension scaffold (from `github-pr`)

- **Layout:**
  - `metadata.json` — uuid, name, shell-version, settings-schema
  - `extension.js` — single class extending `Extension`, `enable()`/`disable()` lifecycle
  - `prefs.js` — `ExtensionPreferences` subclass, Adw widgets bound to GSettings
  - `schemas/<id>.gschema.xml` — settings keys; must be compiled to `gschemas.compiled`
  - `stylesheet.css` — color/CSS classes for icon states
- **Imports:** `gi://GLib`, `gi://Gio`, `gi://St`, `gi://Soup`, plus `resource:///org/gnome/shell/...` for `Extension`, `Main`, `PanelMenu`, `PopupMenu`.
- **Polling pattern:** `GLib.timeout_add_seconds(PRIORITY_DEFAULT, interval, () => { refresh(); return SOURCE_CONTINUE })`.
- **Async HTTP:** `Gio._promisify(Soup.Session.prototype, "send_and_read_async", "send_and_read_finish")` then `await session.send_and_read_async(message, ...)`.
- **Settings binding:** `settings.connect("changed::<key>", ...)` triggers `_startPolling()` to apply changes.
- **Disable safety:** every `await` followed by `if (!this._indicator) return` to avoid use-after-disable.

## Caveats / risks

- `oauth/usage` and the beta header are undocumented and may change without notice. Extension must fail gracefully and surface the error in-panel rather than crash GNOME Shell.
- `~/.claude/.credentials.json` is `0600`. Write must preserve mode and be atomic (write tmp, rename) to avoid leaving partial credentials.
- Refresh-token grant may invalidate the old refresh token; always read-modify-write the credentials file rather than caching tokens in memory across the lifetime of the extension.
- Anthropic's "Authentication and credential use" policy has been cited in disputes around third-party OAuth reuse; this extension reads credentials from the user's own machine on the user's behalf, but worth being aware of.
- Network egress from gnome-shell process must remain low-volume; 5-min default polling keeps load negligible.

## Open questions (resolved)

- ~~OAuth vs session cookie?~~ → OAuth (Path A).
- ~~How to refresh?~~ → Silent refresh-token POST against `console.anthropic.com/v1/oauth/token`.
- ~~Panel format?~~ → Single percentage of the 5-hour window.
- ~~Notifications?~~ → None.
- ~~Poll interval?~~ → 300s default.
