import { useSettings } from "@getpaseo/plugin/client";
import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { timelineStyleSettings, type TimelineStyleValues } from "../shared/settings";
import { FailedRow, guard, guardAsync, withPluginBoundary } from "./guard";
import { translateForLabel, useTranslation } from "./i18n";
import {
  applyTimelineStyle,
  getTimelineStyle,
  sameTimelineStyle,
  subscribeTimelineStyle,
} from "./timeline-style";

type ChatUiToggleKey = "enabled" | "chatBubbles" | "subagentCards";

const TOGGLE_ROWS: readonly {
  key: ChatUiToggleKey;
  labelKey: string;
  hintKey: string;
}[] = [
  {
    key: "enabled",
    labelKey: "composer.chatUi.timelineLabel",
    hintKey: "composer.chatUi.timelineHint",
  },
  {
    key: "chatBubbles",
    labelKey: "composer.chatUi.bubblesLabel",
    hintKey: "composer.chatUi.bubblesHint",
  },
  {
    key: "subagentCards",
    labelKey: "composer.chatUi.subagentCardsLabel",
    hintKey: "composer.chatUi.subagentCardsHint",
  },
];

interface ChatUiComposerPillContentProps extends PluginComposerPillItemProps {
  popoverComponent?: ComponentType<PluginComposerPillPopoverProps>;
}

export interface ChatUiQuickPopoverContentProps extends PluginComposerPillPopoverProps {
  openDisplaySettings: () => void;
}

export function ChatUiComposerPillContent({
  openPopover,
  popoverComponent,
}: ChatUiComposerPillContentProps) {
  const { t } = useTranslation();
  const style = useSyncExternalStore(
    subscribeTimelineStyle,
    getTimelineStyle,
    getTimelineStyle,
  );
  const anyEnabled = style.enabled || style.chatBubbles || style.subagentCards;
  const label = anyEnabled
    ? t("composer.chatUi.pillLabel")
    : t("composer.chatUi.pillLabelOff");
  const title = t("composer.chatUi.title");

  return (
    <ComposerPill
      icon="SlidersHorizontal"
      label={label}
      title={title}
      onPress={() => {
        if (popoverComponent) openPopover(popoverComponent);
      }}
    />
  );
}

export function ChatUiQuickPopoverContent({
  theme,
  close,
  openDisplaySettings,
}: ChatUiQuickPopoverContentProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const settings = useSettings(timelineStyleSettings);
  const liveStyle = useSyncExternalStore(
    subscribeTimelineStyle,
    getTimelineStyle,
    getTimelineStyle,
  );
  const [optimistic, setOptimistic] = useState<TimelineStyleValues | null>(null);
  const [saving, setSaving] = useState(false);
  const busyRef = useRef(false);

  const current: TimelineStyleValues = optimistic
    ?? (settings.status === "ready" ? settings.values : liveStyle);
  const isBusy = saving || settings.saving;

  useEffect(() => {
    if (
      optimistic !== null
      && settings.status === "ready"
      && sameTimelineStyle(settings.values, optimistic)
    ) {
      setOptimistic(null);
    }
  }, [optimistic, settings]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          minWidth: 260,
          maxWidth: 320,
          padding: 12,
          gap: 10,
          backgroundColor: theme.colors.surface0,
        },
        header: { gap: 3 },
        title: {
          color: theme.colors.foreground,
          fontSize: 14,
          fontWeight: "600" as const,
        },
        subtitle: {
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 17,
        },
        list: { gap: 4 },
        row: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "space-between" as const,
          gap: 12,
          paddingVertical: 7,
          paddingHorizontal: 4,
          borderRadius: 8,
        },
        rowDisabled: { opacity: 0.55 },
        rowText: { flex: 1, gap: 2 },
        rowLabel: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500" as const,
        },
        rowHint: {
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
        },
        track: {
          width: 40,
          height: 24,
          borderRadius: 12,
          borderWidth: 1,
          justifyContent: "center" as const,
        },
        trackOn: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        trackOff: {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
        thumb: {
          width: 18,
          height: 18,
          borderRadius: 9,
        },
        thumbOn: {
          alignSelf: "flex-end" as const,
          marginRight: 2,
          backgroundColor: theme.colors.accentForeground,
        },
        thumbOff: {
          alignSelf: "flex-start" as const,
          marginLeft: 2,
          backgroundColor: theme.colors.foregroundMuted,
        },
        divider: {
          height: 1,
          backgroundColor: theme.colors.border,
        },
        moreRow: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 8,
          paddingVertical: 6,
          paddingHorizontal: 4,
        },
        moreLabel: {
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500" as const,
        },
      }),
    [theme],
  );

  const toggleKey = (key: ChatUiToggleKey) => {
    if (busyRef.current || settings.saving) return;
    busyRef.current = true;
    setSaving(true);
    const previous = current;
    const next: TimelineStyleValues = { ...previous, [key]: !previous[key] };
    setOptimistic(next);
    applyTimelineStyle(next);
    guardAsync("composer chat UI save", async () => {
      const rollback = () => {
        applyTimelineStyle(previous);
        setOptimistic(null);
        guard(
          "composer chat UI toast",
          () => toast.error(t("composer.chatUi.saveFailed")),
          undefined,
        );
      };
      try {
        const saved = await settings.save(
          next,
          settings.status === "ready" ? settings.revision : "",
        );
        if (saved === false) rollback();
      } catch {
        rollback();
      } finally {
        busyRef.current = false;
        setSaving(false);
      }
    });
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>{t("composer.chatUi.title")}</Text>
        <Text style={styles.subtitle}>{t("composer.chatUi.subtitle")}</Text>
      </View>

      <View style={styles.list}>
        {TOGGLE_ROWS.map((row) => {
          const checked = current[row.key];
          return (
            <Pressable
              key={row.key}
              testID={`dsh-chat-ui-switch-${row.key}`}
              accessibilityRole="switch"
              accessibilityLabel={t(row.labelKey)}
              accessibilityState={{ checked, disabled: isBusy }}
              disabled={isBusy}
              onPress={() => toggleKey(row.key)}
              style={[styles.row, isBusy ? styles.rowDisabled : null]}
            >
              <View style={styles.rowText}>
                <Text style={styles.rowLabel}>{t(row.labelKey)}</Text>
                <Text style={styles.rowHint}>{t(row.hintKey)}</Text>
              </View>
              <View style={[styles.track, checked ? styles.trackOn : styles.trackOff]}>
                <View style={[styles.thumb, checked ? styles.thumbOn : styles.thumbOff]} />
              </View>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.divider} />
      <Pressable
        testID="dsh-chat-ui-open-display-settings"
        accessibilityRole="button"
        onPress={() => {
          close();
          openDisplaySettings();
        }}
        style={styles.moreRow}
      >
        <Icon name="Settings" size={15} color={theme.colors.foregroundMuted} />
        <Text style={styles.moreLabel}>{t("composer.chatUi.openDisplaySettings")}</Text>
      </Pressable>
    </View>
  );
}

export function contributeComposerUiPill(
  client: PluginClientContext,
  openDisplaySettings: () => void,
): () => void {
  if (typeof client.addComposerPillItem !== "function") {
    return () => {};
  }

  const ChatUiQuickPopover = withPluginBoundary<PluginComposerPillPopoverProps>(
    "composer chat UI popover",
    (props) => (
      <ChatUiQuickPopoverContent {...props} openDisplaySettings={openDisplaySettings} />
    ),
    (props) => (
      <FailedRow
        theme={props.theme}
        message={translateForLabel("settings.renderFailed")}
      />
    ),
  );

  const ChatUiComposerPill = withPluginBoundary<PluginComposerPillItemProps>(
    "composer chat UI pill",
    (props) => (
      <ChatUiComposerPillContent {...props} popoverComponent={ChatUiQuickPopover} />
    ),
    () => null,
  );

  const cleanup = client.addComposerPillItem({
    id: "dsh-chat-ui",
    title: translateForLabel("composer.chatUi.title"),
    Component: ChatUiComposerPill,
  });
  return typeof cleanup === "function" ? cleanup : () => {};
}
