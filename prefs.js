import Gio from "gi://Gio";
import Adw from "gi://Adw";
import Gtk from "gi://Gtk";

import {
  ExtensionPreferences,
  gettext as _,
} from "resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js";

export default class ClaudeQuotaPreferences extends ExtensionPreferences {
  fillPreferencesWindow(window) {
    const settings = this.getSettings();

    const page = new Adw.PreferencesPage({
      title: _("Claude Quota"),
      icon_name: "applications-internet-symbolic",
    });
    window.add(page);

    const pollingGroup = new Adw.PreferencesGroup({
      title: _("Polling"),
    });
    page.add(pollingGroup);

    const intervalAdjustment = new Gtk.Adjustment({
      lower: 60,
      upper: 3600,
      step_increment: 30,
      page_increment: 60,
      value: settings.get_int("refresh-interval"),
    });
    const intervalRow = new Adw.SpinRow({
      title: _("Refresh Interval"),
      subtitle: _("Seconds between Anthropic usage polls"),
      adjustment: intervalAdjustment,
    });
    settings.bind(
      "refresh-interval",
      intervalAdjustment,
      "value",
      Gio.SettingsBindFlags.DEFAULT,
    );
    pollingGroup.add(intervalRow);

    const advancedGroup = new Adw.PreferencesGroup({
      title: _("Advanced"),
    });
    page.add(advancedGroup);

    const pathRow = new Adw.EntryRow({
      title: _("Credentials Path"),
      show_apply_button: true,
    });
    pathRow.set_tooltip_text(
      _("Override path to Claude Code credentials JSON. Leave empty for ~/.claude/.credentials.json."),
    );
    settings.bind(
      "credentials-path",
      pathRow,
      "text",
      Gio.SettingsBindFlags.DEFAULT,
    );
    advancedGroup.add(pathRow);

    window._settings = settings;
  }
}
