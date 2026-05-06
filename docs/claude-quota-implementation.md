# Claude Quota — Implementation Plan

## File layout

```
claude-quota/
  metadata.json
  extension.js
  prefs.js
  stylesheet.css
  icons/
    claude-symbolic.svg      (bundled Claude logo, monochrome symbolic)
  schemas/
    org.gnome.shell.extensions.claude-quota.gschema.xml
    gschemas.compiled        (built)
  README.md
```

UUID: `claude-quota@trin`
Settings schema id: `org.gnome.shell.extensions.claude-quota`
Shell-version: `["46", "49"]` (match `github-pr`).

## GSettings schema

| Key                | Type | Default | Range/Notes                              |
|--------------------|------|---------|------------------------------------------|
| `refresh-interval` | i    | 300     | 60–3600 seconds                          |
| `credentials-path` | s    | `~/.claude/.credentials.json` (expanded) | override for non-default install path |

No token key — credentials always come from disk.

## Constants

```
USAGE_URL    = "https://api.anthropic.com/api/oauth/usage"
TOKEN_URL    = "https://console.anthropic.com/v1/oauth/token"
CLIENT_ID    = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
BETA_HEADER  = "oauth-2025-04-20"
EXPIRY_SKEW_MS = 60_000          // refresh if expiresAt within 60s
```

Icon: a single bundled Claude glyph (`icons/claude-symbolic.svg`) loaded as a `Gio.FileIcon` from the extension dir; the same icon is used in every state. State is conveyed by CSS class on the icon (color tint) and label content.

State → CSS class:
```
neutral / unknown    : .claude-quota-neutral   (label "--")
ok      (<50%)       : .claude-quota-ok
warn    (50–80%)     : .claude-quota-warn
high    (80–95%)     : .claude-quota-high
crit    (>=95%)      : .claude-quota-crit
error   (net / auth) : .claude-quota-error     (label "!" if no _lastUsage)
```

Panel widget content: `St.BoxLayout` containing one `St.Icon` (Claude logo, `icon_size=16`, `gicon = Gio.FileIcon.new(GLib.File.new_for_path(extDir + "/icons/claude-symbolic.svg"))`) and one `St.Label`. The icon's `style_class` toggles between the state classes above; the label shows `"42%"`, `"--"` while loading, or `"!"` on error without prior data.

## Module: `Credentials` (in-file helper, not a separate file)

Type:
```
type Credentials = {
  accessToken: string,
  refreshToken: string,
  expiresAt: number,        // ms epoch
  raw: object               // full parsed JSON, preserved for round-trip
}
```

Functions:
- `load(path) -> Credentials | null`
  - Reads file via `GLib.file_get_contents`. Parses `claudeAiOauth`. Returns null if missing or malformed.
- `save(path, creds)`
  - Re-serialize `creds.raw` (with updated `claudeAiOauth.{accessToken,refreshToken,expiresAt}`).
  - Write to `<path>.tmp`, set mode `0600`, then `Gio.File.move(REPLACE)` over original.
- `isExpired(creds, skewMs) -> bool`
  - `Date.now() + skewMs >= creds.expiresAt`

## Module: `Api` (helpers on the extension class)

```
async _refreshToken(creds) -> Credentials
  POST TOKEN_URL
    headers: Content-Type: application/json
    body:    { grant_type:"refresh_token", refresh_token:creds.refreshToken, client_id:CLIENT_ID }
  on 200:
    new = { accessToken:resp.access_token,
            refreshToken: resp.refresh_token ?? creds.refreshToken,
            expiresAt: Date.now() + resp.expires_in*1000,
            raw: { ...creds.raw, claudeAiOauth: { ...creds.raw.claudeAiOauth, ...new } } }
    Credentials.save(path, new)
    return new
  on non-200: throw RefreshError(status, body)

async _fetchUsage(accessToken) -> UsageData
  GET USAGE_URL
    headers: Authorization: Bearer <token>
             anthropic-beta: <BETA_HEADER>
             User-Agent: gnome-claude-quota
  on 200: parse body, return as UsageData
  on 401: throw UnauthorizedError
  on other: throw HttpError(status)

type UsageData = {
  fiveHour:        { utilization:number, resetsAt:Date },
  sevenDay:        { utilization:number, resetsAt:Date },
  sevenDaySonnet:  { utilization:number, resetsAt:Date }
}
```

## Class: `ClaudeQuotaExtension extends Extension`

State fields (all nulled in `disable()`):
```
_settings, _session, _indicator, _icon, _label
_timerId, _settingsHandlers
_lastUsage           // UsageData | null  (kept across polls so transient errors don't blank UI)
_lastError           // string | null
```

### `enable()`
1. `_settings = this.getSettings()`
2. `_session = new Soup.Session()` and `Gio._promisify(Soup.Session.prototype, "send_and_read_async", "send_and_read_finish")` (once-guarded).
3. Build panel: `BoxLayout { Icon, Label }`, wrap in `PanelMenu.Button`, `Main.panel.addToStatusArea(uuid, indicator)`.
4. Connect `changed::refresh-interval` and `changed::credentials-path` → `_startPolling`.
5. `_startPolling()`.

### `disable()`
- Stop timer, abort session, disconnect handlers, destroy indicator, null all state.

### `_startPolling()`
- Clear existing timer.
- Immediate `_refresh()`.
- `_timerId = GLib.timeout_add_seconds(PRIORITY_DEFAULT, settings.refresh-interval, () => { _refresh(); return SOURCE_CONTINUE })`.

### `_refresh()` (the core flow)

```
pseudocode:
  path = expand(settings.credentials-path)
  creds = Credentials.load(path)
  if !creds:
     _setError("Claude Code not authenticated. Run `claude` to sign in.")
     return

  if Credentials.isExpired(creds, EXPIRY_SKEW_MS):
     try: creds = await _refreshToken(creds)
     catch e: _setError("Token refresh failed: " + e.message); return
  if !this._indicator: return            // disabled mid-await

  try:
     usage = await _fetchUsage(creds.accessToken)
  catch UnauthorizedError:
     // server-side expiry; force-refresh once and retry
     try:
        creds = await _refreshToken(creds)
        usage = await _fetchUsage(creds.accessToken)
     catch e:
        _setError("Re-authenticate Claude Code: run `claude` in a terminal."); return
  catch HttpError(s):
     _setError(`API error ${s}`); return
  catch e:
     _setError(`Network error: ${e.message}`); return
  if !this._indicator: return

  this._lastUsage = usage
  this._lastError = null
  _render(usage)
```

### `_render(usage)`
- `pct = round(usage.fiveHour.utilization * 100)`
- `_label.text = pct + "%"`
- Pick icon-state from `pct`, set `_icon.icon_name` and `_icon.style_class`.
- Build dropdown (see below).

### `_setError(msg)`
- `_lastError = msg`
- If `_lastUsage` exists: keep label/icon as-is but mark icon style with `.error`, append error row to dropdown.
- Else: label `"!"`, icon error, dropdown shows only the error.

### `_buildMenu()` (rebuilt every refresh)
```
removeAll()
if _lastError and !_lastUsage:
   item(_lastError, reactive:false)
else:
   header("5-hour:        {pct}%   resets {localTime}")
   header("7-day:         {pct}%   resets {localTime}")
   header("7-day Sonnet:  {pct}%   resets {localTime}")
   if _lastError: item("Last error: " + _lastError, reactive:false)
separator
item("Refresh", activate: () => _refresh())
item("Settings", activate: () => openPreferences())
```

### Tooltip
- Set `_indicator.accessible_name` and use `_indicator.connect('notify::hover', ...)` with an `St.Tooltip`-equivalent — GNOME Shell 46 lacks a built-in tooltip; reuse the dropdown instead, or set the panel button's `tooltip_text`. **Decision:** rely on the dropdown for details; panel widget itself shows percent + icon, no separate tooltip. (Drop tooltip from spec — dropdown covers the same info on click.)

## `prefs.js` (Adw)

Single page, single group "Polling":
- `Adw.SpinRow` for `refresh-interval` (60–3600 step 30).
- `Adw.EntryRow` for `credentials-path` (advanced; pre-filled with default).

No token row, no notification row.

## stylesheet.css

```
.claude-quota-icon    { icon-size: 16px; }
.claude-quota-label   { padding-left: 4px; font-feature-settings: "tnum"; }
.claude-quota-neutral { color: #c0bfbc; }
.claude-quota-ok      { color: #8ff0a4; }
.claude-quota-warn    { color: #f9f06b; }
.claude-quota-high    { color: #ffa348; }
.claude-quota-crit,
.claude-quota-error   { color: #f66151; }
```

The Claude SVG must be a monochrome symbolic icon (single-color paths, no fill attribute, or `fill="currentColor"`) so the CSS `color` rules tint it. Source the glyph from Anthropic's public brand assets and commit it as `icons/claude-symbolic.svg`.

## Build & install

```
glib-compile-schemas schemas/
ln -s $PWD ~/.local/share/gnome-shell/extensions/claude-quota@trin
# log out / Alt+F2 'r' on X11 / restart shell on Wayland
gnome-extensions enable claude-quota@trin
```

## Verification checklist (success criteria)

1. Fresh enable with valid `~/.claude/.credentials.json` → panel shows `<n>%` within ~2s.
2. Click panel → dropdown lists three rows with percentages and reset times.
3. Settings change to interval → next poll honors new interval (verify with logs).
4. Manually backdate `expiresAt` in credentials → next poll triggers silent refresh; file is rewritten with new `expiresAt`; mode stays `0600`; usage still renders.
5. Move credentials file aside → panel shows "Claude Code not authenticated"; restoring it recovers on next poll.
6. Disable extension while a request is in flight → no errors in `journalctl -f -o cat /usr/bin/gnome-shell`.
7. `disable()` then `enable()` repeatedly → no leaked timers, no duplicate panel icons.

## Out-of-scope reminders (do not add)

- No notifications.
- No history/cache (last successful values held only in memory).
- No multi-account.
- No console/API-key usage tracking.
- No tooltip widget — dropdown is the detail surface.
