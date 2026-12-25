import { Icon } from "@getpaseo/plugin/client/ui";
import { memo } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { SubagentInfo } from "../shared/subagents-api";
import { formatSubagentDuration } from "./subagent-card-store";
import { useTranslation } from "./i18n";
import {
  formatEffortLabel,
  formatModelLabel,
  statusColor,
  statusLabelKey,
  type SubagentPanelFilter,
  type SubagentTheme,
} from "./subagent-presentation";

export function FilterChip({
  theme,
  label,
  active,
  onPress,
}: {
  theme: SubagentTheme;
  label: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }: { pressed: boolean }) => [
        listStyles.chip,
        {
          borderColor: active ? theme.colors.accent : theme.colors.border,
          backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
          opacity: pressed ? 0.8 : 1,
        },
      ]}
    >
      <Text
        style={[
          listStyles.chipText,
          { color: active ? theme.colors.accentForeground : theme.colors.foreground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export const SubagentListRow = memo(function SubagentListRow({
  info,
  active,
  theme,
  onSelect,
}: {
  info: SubagentInfo;
  active: boolean;
  theme: SubagentTheme;
  onSelect: (subagentId: string) => void;
}) {
  const { t } = useTranslation();
  const tint = statusColor(info.status, theme);
  const title = info.title !== "" ? info.title : info.subagentId;
  const duration = formatSubagentDuration(info.createdAt, info.updatedAt, info.status);
  const modelLabel = formatModelLabel(info.model, t);
  const effortLabel = formatEffortLabel(info.reasoningEffort, t);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${title} · ${t(statusLabelKey(info.status))}`}
      onPress={() => onSelect(info.subagentId)}
      style={({ pressed }: { pressed: boolean }) => [
        listStyles.listRow,
        {
          backgroundColor: active
            ? theme.colors.surface2
            : pressed
              ? theme.colors.surface1
              : "transparent",
          borderColor: active ? theme.colors.border : "transparent",
        },
      ]}
    >
      <View style={[listStyles.statusDot, { backgroundColor: tint }]} />
      <View style={listStyles.listRowBody}>
        <View style={listStyles.listRowHeader}>
          <Text
            numberOfLines={1}
            style={[listStyles.listRowTitle, { color: theme.colors.foreground }]}
          >
            {title}
          </Text>
          <Text style={[listStyles.listRowStatus, { color: tint }]}>
            {t(statusLabelKey(info.status))}
          </Text>
        </View>
        <View style={listStyles.modelMetaRow}>
          <Icon name="Cpu" size={12} color={theme.colors.foregroundMuted} />
          <Text
            numberOfLines={2}
            style={[listStyles.modelMetaText, { color: theme.colors.foregroundMuted }]}
          >
            {`${modelLabel} · ${effortLabel}`}
          </Text>
        </View>
        {duration !== null ? (
          <Text
            numberOfLines={1}
            style={[listStyles.listRowMeta, { color: theme.colors.foregroundMuted }]}
          >
            {duration}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

export function SubagentListHeader({
  theme,
  total,
  runningCount,
  failedCount,
  filter,
  onFilterChange,
  search,
  onSearchChange,
}: {
  theme: SubagentTheme;
  total: number;
  runningCount: number;
  failedCount: number;
  filter: SubagentPanelFilter;
  onFilterChange: (filter: SubagentPanelFilter) => void;
  search: string;
  onSearchChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const summaryText = runningCount > 0
    ? t("timeline.subagentPanel.summary", { total, running: runningCount })
    : t("timeline.subagentPanel.summaryIdle", { total });

  return (
    <View style={[listStyles.listHeader, { borderBottomColor: theme.colors.border }]}>
      <View style={listStyles.listHeaderTitleRow}>
        <Icon name="Bot" size={16} color={runningCount > 0 ? theme.colors.accent : theme.colors.foregroundMuted} />
        <Text style={[listStyles.listHeaderTitle, { color: theme.colors.foreground }]}>
          {t("timeline.subagentPanel.title")}
        </Text>
      </View>
      <Text style={[listStyles.listSummary, { color: theme.colors.foregroundMuted }]}>
        {summaryText}
      </Text>
      {total > 1 ? (
        <>
          <View style={listStyles.chipRow}>
            <FilterChip
              theme={theme}
              label={t("timeline.subagentPanel.filterAll")}
              active={filter === "all"}
              onPress={() => onFilterChange("all")}
            />
            {runningCount > 0 || filter === "running" ? (
              <FilterChip
                theme={theme}
                label={t("timeline.subagentPanel.filterRunning", { count: runningCount })}
                active={filter === "running"}
                onPress={() => onFilterChange("running")}
              />
            ) : null}
            {failedCount > 0 || filter === "failed" ? (
              <FilterChip
                theme={theme}
                label={t("timeline.subagentPanel.filterFailed", { count: failedCount })}
                active={filter === "failed"}
                onPress={() => onFilterChange("failed")}
              />
            ) : null}
          </View>
          <TextInput
            accessibilityLabel={t("timeline.subagentPanel.searchPlaceholder")}
            value={search}
            onChangeText={onSearchChange}
            placeholder={t("timeline.subagentPanel.searchPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              listStyles.searchInput,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </>
      ) : null}
    </View>
  );
}

export function SubagentListBody({
  theme,
  items,
  selectedId,
  onSelect,
}: {
  theme: SubagentTheme;
  items: readonly SubagentInfo[];
  selectedId: string | null;
  onSelect: (subagentId: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <ScrollView style={listStyles.flex1} contentContainerStyle={listStyles.listScrollContent}>
      {items.length === 0 ? (
        <View style={listStyles.noMatches}>
          <Text style={[listStyles.emptyText, { color: theme.colors.foregroundMuted }]}>
            {t("timeline.subagentPanel.noMatches")}
          </Text>
        </View>
      ) : (
        items.map((info) => (
          <SubagentListRow
            key={info.subagentId}
            info={info}
            active={selectedId !== null && selectedId === info.subagentId}
            theme={theme}
            onSelect={onSelect}
          />
        ))
      )}
    </ScrollView>
  );
}

const listStyles = StyleSheet.create({
  flex1: {
    flex: 1,
    minHeight: 0,
  },
  listHeader: {
    padding: 12,
    gap: 8,
    borderBottomWidth: 1,
  },
  listHeaderTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  listHeaderTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  listSummary: {
    fontSize: 12,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  chipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
  },
  listScrollContent: {
    padding: 8,
    gap: 4,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 5,
  },
  listRowBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  listRowHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  listRowTitle: {
    fontSize: 13,
    fontWeight: "600",
    flexShrink: 1,
    minWidth: 0,
  },
  listRowStatus: {
    fontSize: 11,
    fontWeight: "600",
  },
  modelMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minWidth: 0,
  },
  modelMetaText: {
    fontSize: 12,
    flexShrink: 1,
    minWidth: 0,
  },
  listRowMeta: {
    fontSize: 11,
  },
  noMatches: {
    padding: 16,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 13,
    textAlign: "center",
  },
});
