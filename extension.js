import GLib from "gi://GLib";
import Gio from "gi://Gio";
import St from "gi://St";
import Soup from "gi://Soup";
import Clutter from "gi://Clutter";

import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PanelMenu from "resource:///org/gnome/shell/ui/panelMenu.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const TOKEN_URL = "https://console.anthropic.com/v1/oauth/token";
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const BETA_HEADER = "oauth-2025-04-20";
const EXPIRY_SKEW_MS = 60_000;

let _promisified = false;

function defaultCredentialsPath() {
  return GLib.build_filenamev([GLib.get_home_dir(), ".claude", ".credentials.json"]);
}

function loadCredentials(path) {
  try {
    const [ok, data] = GLib.file_get_contents(path);
    if (!ok) return null;
    const raw = JSON.parse(new TextDecoder().decode(data));
    const o = raw?.claudeAiOauth;
    if (!o?.accessToken || !o?.refreshToken || typeof o?.expiresAt !== "number") {
      return null;
    }
    return {
      accessToken: o.accessToken,
      refreshToken: o.refreshToken,
      expiresAt: o.expiresAt,
      raw,
    };
  } catch (_) {
    return null;
  }
}

function saveCredentials(path, creds) {
  const updated = {
    ...creds.raw,
    claudeAiOauth: {
      ...creds.raw.claudeAiOauth,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
    },
  };
  const tmp = path + ".tmp";
  const bytes = new TextEncoder().encode(JSON.stringify(updated, null, 2));
  GLib.file_set_contents(tmp, bytes);
  GLib.chmod(tmp, 0o600);
  const src = Gio.File.new_for_path(tmp);
  const dst = Gio.File.new_for_path(path);
  src.move(dst, Gio.FileCopyFlags.OVERWRITE, null, null);
}

function isExpired(creds, skewMs) {
  return Date.now() + skewMs >= creds.expiresAt;
}

function stateForPercent(pct) {
  if (pct >= 95) return "crit";
  if (pct >= 80) return "high";
  if (pct >= 50) return "warn";
  return "ok";
}

function formatLocalTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleString();
  } catch (_) {
    return iso;
  }
}

export default class ClaudeQuotaExtension extends Extension {
  enable() {
    this._settings = this.getSettings();
    this._session = new Soup.Session();

    if (!_promisified) {
      Gio._promisify(
        Soup.Session.prototype,
        "send_and_read_async",
        "send_and_read_finish",
      );
      _promisified = true;
    }

    const iconFile = Gio.File.new_for_path(
      GLib.build_filenamev([this.path, "icons", "claude-symbolic.svg"]),
    );
    this._icon = new St.Icon({
      gicon: Gio.FileIcon.new(iconFile),
      style_class: "system-status-icon claude-quota-icon claude-quota-neutral",
    });
    this._label = new St.Label({
      text: "--",
      y_align: Clutter.ActorAlign.CENTER,
      style_class: "claude-quota-label",
    });

    const box = new St.BoxLayout({ style_class: "claude-quota-box" });
    box.add_child(this._icon);
    box.add_child(this._label);

    this._indicator = new PanelMenu.Button(0.0, this.metadata.name, false);
    this._indicator.add_child(box);
    Main.panel.addToStatusArea(this.uuid, this._indicator);

    this._lastUsage = null;
    this._lastError = null;

    this._settingsHandlers = [
      this._settings.connect("changed::refresh-interval", () =>
        this._startPolling(),
      ),
      this._settings.connect("changed::credentials-path", () =>
        this._startPolling(),
      ),
    ];

    this._startPolling();
  }

  disable() {
    this._stopPolling();

    if (this._settingsHandlers) {
      for (const id of this._settingsHandlers) this._settings.disconnect(id);
      this._settingsHandlers = null;
    }

    this._session?.abort();
    this._session = null;
    this._settings = null;
    this._lastUsage = null;
    this._lastError = null;

    this._indicator?.destroy();
    this._indicator = null;
    this._icon = null;
    this._label = null;
  }

  _startPolling() {
    this._stopPolling();
    this._refresh();

    const interval = this._settings.get_int("refresh-interval");
    this._timerId = GLib.timeout_add_seconds(
      GLib.PRIORITY_DEFAULT,
      interval,
      () => {
        this._refresh();
        return GLib.SOURCE_CONTINUE;
      },
    );
  }

  _stopPolling() {
    if (this._timerId) {
      GLib.source_remove(this._timerId);
      this._timerId = null;
    }
  }

  _credentialsPath() {
    const configured = this._settings?.get_string("credentials-path") ?? "";
    return configured.length > 0 ? configured : defaultCredentialsPath();
  }

  async _refresh() {
    const path = this._credentialsPath();
    let creds = loadCredentials(path);
    if (!creds) {
      this._setError("Claude Code not authenticated. Run `claude` to sign in.");
      return;
    }

    if (isExpired(creds, EXPIRY_SKEW_MS)) {
      try {
        creds = await this._refreshToken(creds, path);
      } catch (e) {
        if (!this._indicator) return;
        this._setError(`Token refresh failed: ${e.message}`);
        return;
      }
      if (!this._indicator) return;
    }

    let usage;
    try {
      usage = await this._fetchUsage(creds.accessToken);
    } catch (e) {
      if (!this._indicator) return;
      if (e.code === 401) {
        try {
          creds = await this._refreshToken(creds, path);
          if (!this._indicator) return;
          usage = await this._fetchUsage(creds.accessToken);
        } catch (e2) {
          if (!this._indicator) return;
          this._setError(
            "Re-authenticate Claude Code: run `claude` in a terminal.",
          );
          return;
        }
      } else if (typeof e.code === "number") {
        this._setError(`API error ${e.code}`);
        return;
      } else {
        this._setError(`Network error: ${e.message}`);
        return;
      }
    }
    if (!this._indicator) return;

    this._lastUsage = usage;
    this._lastError = null;
    this._render();
  }

  async _refreshToken(creds, path) {
    const body = JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: creds.refreshToken,
      client_id: CLIENT_ID,
    });
    const message = Soup.Message.new("POST", TOKEN_URL);
    message.request_headers.append("User-Agent", "gnome-claude-quota");
    message.set_request_body_from_bytes(
      "application/json",
      new GLib.Bytes(new TextEncoder().encode(body)),
    );

    const responseBytes = await this._session.send_and_read_async(
      message,
      GLib.PRIORITY_DEFAULT,
      null,
    );

    const status = message.get_status();
    if (status !== Soup.Status.OK) {
      const err = new Error(`token endpoint returned ${status}`);
      err.code = status;
      throw err;
    }

    const resp = JSON.parse(new TextDecoder().decode(responseBytes.get_data()));
    if (!resp.access_token || typeof resp.expires_in !== "number") {
      throw new Error("malformed token response");
    }

    const next = {
      accessToken: resp.access_token,
      refreshToken: resp.refresh_token ?? creds.refreshToken,
      expiresAt: Date.now() + resp.expires_in * 1000,
      raw: creds.raw,
    };
    saveCredentials(path, next);
    return next;
  }

  async _fetchUsage(accessToken) {
    const message = Soup.Message.new("GET", USAGE_URL);
    message.request_headers.append("Authorization", `Bearer ${accessToken}`);
    message.request_headers.append("anthropic-beta", BETA_HEADER);
    message.request_headers.append("User-Agent", "gnome-claude-quota");

    const responseBytes = await this._session.send_and_read_async(
      message,
      GLib.PRIORITY_DEFAULT,
      null,
    );

    const status = message.get_status();
    if (status !== Soup.Status.OK) {
      const err = new Error(`usage endpoint returned ${status}`);
      err.code = status;
      throw err;
    }

    const data = JSON.parse(new TextDecoder().decode(responseBytes.get_data()));
    const slot = (s) => ({
      utilization: s?.utilization ?? 0,
      resetsAt: s?.resets_at ?? null,
    });
    return {
      fiveHour: slot(data.five_hour),
      sevenDay: slot(data.seven_day),
      sevenDaySonnet: slot(data.seven_day_sonnet),
    };
  }

  _setError(msg) {
    this._lastError = msg;
    if (!this._indicator) return;
    if (this._lastUsage) {
      this._applyIconState("error");
    } else {
      this._label.text = "!";
      this._applyIconState("error");
    }
    this._buildMenu();
  }

  _render() {
    if (!this._indicator || !this._lastUsage) return;
    const pct = Math.round(this._lastUsage.fiveHour.utilization);
    this._label.text = `${pct}%`;
    this._applyIconState(stateForPercent(pct));
    this._buildMenu();
  }

  _applyIconState(state) {
    if (!this._icon) return;
    this._icon.style_class = `system-status-icon claude-quota-icon claude-quota-${state}`;
  }

  _buildMenu() {
    const menu = this._indicator?.menu;
    if (!menu) return;

    menu.removeAll();

    if (this._lastError && !this._lastUsage) {
      menu.addMenuItem(
        new PopupMenu.PopupMenuItem(this._lastError, { reactive: false }),
      );
    } else if (this._lastUsage) {
      const u = this._lastUsage;
      const row = (label, slot) => {
        const pct = Math.round(slot.utilization);
        const reset = slot.resetsAt
          ? `resets ${formatLocalTime(slot.resetsAt)}`
          : "";
        return new PopupMenu.PopupMenuItem(
          `${label}  ${pct}%   ${reset}`,
          { reactive: false },
        );
      };
      menu.addMenuItem(row("5-hour:       ", u.fiveHour));
      menu.addMenuItem(row("7-day:        ", u.sevenDay));
      menu.addMenuItem(row("7-day Sonnet: ", u.sevenDaySonnet));
      if (this._lastError) {
        menu.addMenuItem(
          new PopupMenu.PopupMenuItem(`Last error: ${this._lastError}`, {
            reactive: false,
          }),
        );
      }
    } else {
      menu.addMenuItem(
        new PopupMenu.PopupMenuItem("Loading...", { reactive: false }),
      );
    }

    menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

    const refreshItem = new PopupMenu.PopupMenuItem("Refresh");
    refreshItem.connect("activate", () => this._refresh());
    menu.addMenuItem(refreshItem);

    const settingsItem = new PopupMenu.PopupMenuItem("Settings");
    settingsItem.connect("activate", () => this.openPreferences());
    menu.addMenuItem(settingsItem);
  }
}
