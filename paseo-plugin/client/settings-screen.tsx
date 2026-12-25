import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { usePaseo, useSettings } from "@getpaseo/plugin/client";
import { setLanguageOverride, translateForLabel, useTranslation } from "./i18n";
import { FailedRow, guardAsync, withPluginBoundary } from "./guard";
import { SlidersIcon } from "./icons";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, Text, View } from "react-native";
import { TextInput } from "@getpaseo/plugin/client/react-native";
import {
  LANGUAGE_DEFAULTS,
  TIMELINE_STYLE_DEFAULTS,
  TIMELINE_STYLE_KEYS,
  languageSettings,
  timelineStyleSettings,
  type LanguageChoice,
  type TimelineProviderMode,
  type TimelineStyleNumericKey,
  type TimelineStyleValues,
} from "../shared/settings";
import { applyTimelineStyle } from "./timeline-style";
import { persistentLabel } from "./labels";

/** Fallback entry so this plugin's own provider is always selectable even before snapshot resolves. */
const SELF_PROVIDER_ID = "deepseek-harness-native";

interface ProviderOption {
  id: string;
  label: string;
  enabled: boolean;
}

/** Editor rows: the key order is shared, the wording comes from the catalogs. */
const FIELDS = TIMELINE_STYLE_KEYS.map((key) => ({
  key,
  label: `settings.field.${key}.label` as const,
  hint: `settings.field.${key}.hint` as const,
}));

/** The three language choices; the catalogs own the wording. */
const LANGUAGE_OPTIONS = [
  { value: "auto", label: "settings.language.auto" },
  { value: "en", label: "settings.language.en" },
  { value: "zh-CN", label: "settings.language.zhCN" },
] as const satisfies readonly { value: LanguageChoice; label: string }[];

const ENABLED_OPTIONS = [
  { value: true, label: "settings.enabled.on" },
  { value: false, label: "settings.enabled.off" },
] as const satisfies readonly { value: boolean; label: string }[];

const SUBAGENT_CARDS_OPTIONS = [
  { value: true, label: "settings.subagentCards.on" },
  { value: false, label: "settings.subagentCards.off" },
] as const satisfies readonly { value: boolean; label: string }[];

const CHAT_BUBBLES_OPTIONS = [
  { value: true, label: "settings.chatBubbles.on" },
  { value: false, label: "settings.chatBubbles.off" },
] as const satisfies readonly { value: boolean; label: string }[];

const SCOPE_OPTIONS = [
  { value: "all", label: "settings.scope.all" },
  { value: "selected", label: "settings.scope.selected" },
] as const satisfies readonly { value: TimelineProviderMode; label: string }[];

/** Keep provider options sorted, de-duplicated, and including any already-saved ids. */
function mergeProviderOptions(
  fromHost: readonly ProviderOption[],
  selectedIds: readonly string[],
): ProviderOption[] {
  const byId = new Map<string, ProviderOption>();
  for (const entry of fromHost) {
    if (entry.id === "") continue;
    byId.set(entry.id, entry);
  }
  if (!byId.has(SELF_PROVIDER_ID)) {
    byId.set(SELF_PROVIDER_ID, {
      id: SELF_PROVIDER_ID,
      label: "DeepSeek Harness",
      enabled: true,
    });
  }
  for (const id of selectedIds) {
    if (!byId.has(id)) {
      byId.set(id, { id, label: id, enabled: false });
    }
  }
  return [...byId.values()].sort((left, right) => {
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1;
    return left.label.localeCompare(right.label);
  });
}

/** Editor for the timeline optimization toggles, provider scope, spacing, and plugin language. */
export function TimelineSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation();
  const paseo = usePaseo();
  const settings = useSettings(timelineStyleSettings);
  const language = useSettings(languageSettings);
  const [draft, setDraft] = useState<Partial<Record<TimelineStyleNumericKey, string>>>({});
  const [pickedLanguage, setPickedLanguage] = useState<LanguageChoice | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [hostProviders, setHostProviders] = useState<ProviderOption[]>([]);
  const [providersState, setProvidersState] = useState<"loading" | "ready" | "error">("loading");
  const current: TimelineStyleValues = settings.status === "ready" ? settings.values : TIMELINE_STYLE_DEFAULTS;
  const currentLanguage: LanguageChoice = pickedLanguage
    ?? (language.status === "ready" ? language.values.language : LANGUAGE_DEFAULTS.language);
  const compact = layout.compact;

  useEffect(() => {
    let alive = true;
    const applySnapshot = (entries: readonly { provider: string; label?: string; enabled?: boolean }[]) => {
      if (!alive) return;
      setHostProviders(
        entries.map((entry) => ({
          id: entry.provider,
          label: typeof entry.label === "string" && entry.label !== "" ? entry.label : entry.provider,
          enabled: entry.enabled !== false,
        })),
      );
      setProvidersState("ready");
    };

    void Promise.resolve()
      .then(() => paseo.providers.snapshot())
      .then((snapshot) => {
        applySnapshot(snapshot.entries);
      })
      .catch(() => {
        if (alive) setProvidersState("error");
      });

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = paseo.providers.subscribe((update) => {
        if (Array.isArray(update.entries)) {
          applySnapshot(update.entries);
        }
      });
    } catch {
      // Hosts that do not push live provider updates still keep the snapshot read.
    }

    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [paseo]);

  const providerOptions = useMemo(
    () => mergeProviderOptions(hostProviders, current.enabledProviders),
    [hostProviders, current.enabledProviders],
  );

  const controlsDisabled = settings.status !== "ready" || settings.saving;

  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: compact ? 16 : 24, gap: compact ? 12 : 14 },
      title: { color: theme.colors.foreground, fontSize: compact ? 16 : 18, fontWeight: "600" as const },
      intro: { color: theme.colors.foregroundMuted, fontSize: compact ? 13 : 14, lineHeight: compact ? 19 : 21 },
      field: { gap: 5 },
      dimmed: { opacity: current.enabled ? 1 : 0.55 },
      label: { color: theme.colors.foreground, fontSize: compact ? 13 : 14, fontWeight: "600" as const },
      hint: { color: theme.colors.foregroundMuted, fontSize: compact ? 12 : 12.5, lineHeight: 17 },
      input: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: compact ? 9 : 10,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface1,
        fontSize: compact ? 13 : 14,
      },
      chipRow: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      chip: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 14,
        paddingVertical: compact ? 8 : 9,
        backgroundColor: theme.colors.surface1,
      },
      chipSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.accent,
      },
      chipLabel: { color: theme.colors.foreground, fontSize: compact ? 12.5 : 13, fontWeight: "600" as const },
      chipLabelSelected: { color: theme.colors.accentForeground },
      providerList: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, marginTop: 2 },
      providerChip: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: compact ? 7 : 8,
        backgroundColor: theme.colors.surface1,
      },
      providerChipSelected: {
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      },
      providerCheck: {
        color: theme.colors.accent,
        fontSize: compact ? 12 : 13,
        fontWeight: "700" as const,
      },
      providerId: {
        color: theme.colors.foregroundMuted,
        fontSize: compact ? 11 : 11.5,
      },
      actions: { flexDirection: "row" as const, gap: 10, marginTop: 4 },
      button: {
        paddingHorizontal: 16,
        paddingVertical: compact ? 9 : 10,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        opacity: controlsDisabled ? 0.6 : 1,
      },
      secondary: {
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      },
      buttonText: { color: theme.colors.accentForeground, fontWeight: "600" as const, fontSize: compact ? 13 : 14 },
      secondaryText: { color: theme.colors.foreground, fontWeight: "600" as const, fontSize: compact ? 13 : 14 },
      notice: { color: theme.colors.foregroundMuted, fontSize: compact ? 12 : 13 },
    }),
    [theme, compact, controlsDisabled, current.enabled],
  );

  const textOf = (key: TimelineStyleNumericKey): string => draft[key] ?? String(current[key]);
  const edit = (key: TimelineStyleNumericKey, value: string) => {
    setDraft((previous) => ({ ...previous, [key]: value }));
    setNotice(null);
  };

  const persistStyle = async (next: TimelineStyleValues, successKey?: string) => {
    if (settings.status !== "ready") return false;
    const saved = await settings.save(next, settings.revision);
    if (saved) {
      applyTimelineStyle(next);
      setNotice(successKey === undefined ? null : t(successKey));
    } else {
      setNotice(settings.saveError ?? t("settings.saveFailed"));
    }
    return saved;
  };

  const save = async () => {
    if (settings.status !== "ready") return;
    const next: TimelineStyleValues = { ...current };
    for (const field of FIELDS) {
      const value = Number.parseFloat(textOf(field.key));
      if (!Number.isFinite(value)) {
        setNotice(t("settings.invalidNumber", { label: t(field.label) }));
        return;
      }
      next[field.key] = value;
    }
    const saved = await persistStyle(next, "settings.saved");
    if (saved) setDraft({});
  };

  const reset = async () => {
    const saved = await settings.reset();
    if (saved) {
      applyTimelineStyle(TIMELINE_STYLE_DEFAULTS);
      setDraft({});
      setNotice(t("settings.resetDone"));
    } else {
      setNotice(settings.saveError ?? t("settings.resetFailed"));
    }
  };

  const setEnabled = async (enabled: boolean) => {
    if (controlsDisabled || enabled === current.enabled) return;
    await persistStyle({ ...current, enabled });
  };

  const setSubagentCards = async (subagentCards: boolean) => {
    if (controlsDisabled || subagentCards === current.subagentCards) return;
    await persistStyle({ ...current, subagentCards });
  };

  const setChatBubbles = async (chatBubbles: boolean) => {
    if (controlsDisabled || chatBubbles === current.chatBubbles) return;
    await persistStyle({ ...current, chatBubbles });
  };

  const setProviderMode = async (providerMode: TimelineProviderMode) => {
    if (controlsDisabled || providerMode === current.providerMode) return;
    await persistStyle({ ...current, providerMode });
  };

  const toggleProvider = async (providerId: string) => {
    if (controlsDisabled) return;
    const exists = current.enabledProviders.includes(providerId);
    const enabledProviders = exists
      ? current.enabledProviders.filter((id) => id !== providerId)
      : [...current.enabledProviders, providerId];
    await persistStyle({ ...current, enabledProviders });
  };

  const chooseLanguage = async (value: LanguageChoice) => {
    if (language.status !== "ready" || language.saving || value === currentLanguage) return;
    const saved = await language.save({ language: value }, language.revision);
    if (saved) {
      setPickedLanguage(value);
      setLanguageOverride(value);
      setNotice(null);
    } else {
      setNotice(language.saveError ?? t("settings.saveFailed"));
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>{t("settings.title")}</Text>
      <Text style={styles.intro}>{t("settings.intro")}</Text>
      <View style={styles.field}>
        <Text style={styles.label}>{t("settings.language.label")}</Text>
        <View style={styles.chipRow}>
          {LANGUAGE_OPTIONS.map((option) => {
            const selected = currentLanguage === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={t(option.label)}
                disabled={language.status !== "ready" || language.saving}
                onPress={() => guardAsync("language save", () => chooseLanguage(option.value))}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>
                  {t(option.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t("settings.language.hint")}</Text>
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>{t("settings.enabled.label")}</Text>
        <View style={styles.chipRow}>
          {ENABLED_OPTIONS.map((option) => {
            const selected = current.enabled === option.value;
            return (
              <Pressable
                key={String(option.value)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={t(option.label)}
                disabled={controlsDisabled}
                onPress={() => guardAsync("timeline enabled save", () => setEnabled(option.value))}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>
                  {t(option.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t("settings.enabled.hint")}</Text>
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>{t("settings.subagentCards.label")}</Text>
        <View style={styles.chipRow}>
          {SUBAGENT_CARDS_OPTIONS.map((option) => {
            const selected = current.subagentCards === option.value;
            return (
              <Pressable
                key={String(option.value)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={t(option.label)}
                disabled={controlsDisabled}
                onPress={() => guardAsync("subagent cards save", () => setSubagentCards(option.value))}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>
                  {t(option.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t("settings.subagentCards.hint")}</Text>
      </View>

      <View style={styles.field}>
        <Text style={styles.label}>{t("settings.chatBubbles.label")}</Text>
        <View style={styles.chipRow}>
          {CHAT_BUBBLES_OPTIONS.map((option) => {
            const selected = current.chatBubbles === option.value;
            return (
              <Pressable
                key={String(option.value)}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={t(option.label)}
                disabled={controlsDisabled}
                onPress={() => guardAsync("chat bubbles save", () => setChatBubbles(option.value))}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>
                  {t(option.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t("settings.chatBubbles.hint")}</Text>
      </View>

      <View style={[styles.field, styles.dimmed]}>
        <Text style={styles.label}>{t("settings.scope.label")}</Text>
        <View style={styles.chipRow}>
          {SCOPE_OPTIONS.map((option) => {
            const selected = current.providerMode === option.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={t(option.label)}
                disabled={controlsDisabled}
                onPress={() => guardAsync("timeline scope save", () => setProviderMode(option.value))}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={[styles.chipLabel, selected ? styles.chipLabelSelected : null]}>
                  {t(option.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t("settings.scope.hint")}</Text>
      </View>

      {current.providerMode === "selected" ? (
        <View style={[styles.field, styles.dimmed]}>
          <Text style={styles.label}>{t("settings.providers.label")}</Text>
          {providersState === "loading" && hostProviders.length === 0 ? (
            <Text style={styles.hint}>{t("settings.providers.loading")}</Text>
          ) : null}
          {providersState === "error" ? (
            <Text style={styles.hint}>{t("settings.providers.loadFailed")}</Text>
          ) : null}
          <View style={styles.providerList}>
            {providerOptions.map((option) => {
              const selected = current.enabledProviders.includes(option.id);
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={option.label}
                  disabled={controlsDisabled}
                  onPress={() => guardAsync("timeline provider toggle", () => toggleProvider(option.id))}
                  style={[styles.providerChip, selected ? styles.providerChipSelected : null]}
                >
                  {selected ? <Text style={styles.providerCheck}>✓</Text> : null}
                  <Text style={styles.chipLabel}>{option.label}</Text>
                  {option.label !== option.id ? (
                    <Text style={styles.providerId}>{option.id}</Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.hint}>
            {current.enabledProviders.length === 0
              ? t("settings.providers.noneSelected")
              : t("settings.providers.apiLimit")}
          </Text>
        </View>
      ) : null}

      {FIELDS.map((field) => (
        <View key={field.key} style={[styles.field, styles.dimmed]}>
          <Text style={styles.label}>{t(field.label)}</Text>
          <TextInput
            value={textOf(field.key)}
            onChangeText={(value: string) => edit(field.key, value)}
            keyboardType={field.key === "rowMarginY" ? (Platform.OS === "web" ? "default" : "numbers-and-punctuation") : "numeric"}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={t(field.label)}
            style={styles.input}
          />
          <Text style={styles.hint}>{t(field.hint)}</Text>
        </View>
      ))}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("settings.save")}
          disabled={controlsDisabled}
          onPress={() => guardAsync("settings save", save)}
          style={styles.button}
        >
          <Text style={styles.buttonText}>{settings.saving ? t("settings.saving") : t("settings.save")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("settings.reset")}
          disabled={controlsDisabled}
          onPress={() => guardAsync("settings reset", reset)}
          style={[styles.button, styles.secondary]}
        >
          <Text style={styles.secondaryText}>{t("settings.reset")}</Text>
        </Pressable>
      </View>
      {settings.status === "error" ? <Text style={styles.notice}>{settings.error}</Text> : null}
      {settings.status === "invalid" ? <Text style={styles.notice}>{settings.error}</Text> : null}
      {notice === null ? null : <Text style={styles.notice}>{notice}</Text>}
    </ScrollView>
  );
}

/** The display settings screen, for anything that links to it. */
export const DISPLAY_SETTINGS_ID = "timeline-style";

export function contributeTimelineSettings(client: PluginClientContext): () => void {
  return client.addSettingsScreen({
    id: DISPLAY_SETTINGS_ID,
    title: persistentLabel("settings.title"),
    icon: SlidersIcon,
    Component: withPluginBoundary<PluginSurfaceProps>(
      "timeline settings",
      TimelineSettingsScreen,
      (props) => <FailedRow theme={props.theme} message={translateForLabel("settings.renderFailed")} />,
    ),
  });
}

/**
 * Reach the display settings from the Command Center, without going through
 * Settings, Plugins and the plugin's settings page.
 */
export function contributeDisplaySettingsCommand(client: PluginClientContext): () => void {
  return client.addCommandCenterItem({
    id: "dsh-display-settings",
    title: persistentLabel("settings.command"),
    icon: SlidersIcon,
    keywords: ["DSH", "display", "timeline", "spacing", "language", "provider", "agent", "显示", "时间线", "行间距", "语言", "开关"],
    context: "global",
    onSelect: (command) => command.openSettings(DISPLAY_SETTINGS_ID),
  });
}
