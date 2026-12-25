import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useCallback, type ReactNode } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
} from "react-native";
import type { SubagentInfo } from "../shared/subagents-api";
import { withPluginBoundary } from "./guard";
import {
  openNativeSubagentPanel,
  openPanelWithFallback,
  type SubagentTheme,
} from "./subagent-presentation";

export type SubagentActionButtonVariant = "link" | "primary" | "action";

interface SubagentActionButtonProps {
  label: string;
  theme: SubagentTheme;
  variant: SubagentActionButtonVariant;
  onPress: (event?: { stopPropagation?: () => void }) => void;
  stopPropagation?: boolean;
}

export function SubagentActionButton({
  label,
  theme,
  variant,
  onPress,
  stopPropagation,
}: SubagentActionButtonProps) {
  const handlePress = useCallback((event?: { stopPropagation?: () => void }) => {
    if (stopPropagation) event?.stopPropagation?.();
    onPress(event);
  }, [onPress, stopPropagation]);

  if (variant === "primary") {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={handlePress}
        style={({ pressed }: { pressed: boolean }) => [
          buttonStyles.primaryButton,
          { backgroundColor: theme.colors.accent, opacity: pressed ? 0.85 : 1 },
        ]}
      >
        <Text style={[buttonStyles.primaryButtonText, { color: theme.colors.accentForeground }]}>
          {label}
        </Text>
      </Pressable>
    );
  }

  if (variant === "action") {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={handlePress}
        style={({ pressed }: { pressed: boolean }) => [
          buttonStyles.actionButton,
          {
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            opacity: pressed ? 0.75 : 1,
          },
        ]}
      >
        <Text style={[buttonStyles.actionButtonText, { color: theme.colors.accent }]}>
          {label}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        buttonStyles.linkButton,
        pressed ? { opacity: 0.7 } : null,
      ]}
    >
      <Text style={[buttonStyles.openLinkText, { color: theme.colors.accent }]}>
        {label}
      </Text>
    </Pressable>
  );
}

interface OpenNativeButtonProps {
  workspaceId: string;
  info: SubagentInfo;
  label: string;
  theme: SubagentTheme;
  variant: "link" | "primary";
}

function OpenNativeButtonInner({ workspaceId, info, label, theme, variant }: OpenNativeButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const handlePress = useCallback(() => {
    openNativeSubagentPanel(layout, info);
  }, [info, layout]);

  return (
    <SubagentActionButton
      label={label}
      theme={theme}
      variant={variant}
      onPress={handlePress}
      stopPropagation
    />
  );
}

export const OpenNativeButton = withPluginBoundary<OpenNativeButtonProps>(
  "subagent-open-native",
  OpenNativeButtonInner,
  () => null,
);

interface OpenPanelButtonProps {
  workspaceId: string;
  parentAgentId: string;
  subagentId?: string;
  callId: string;
  label: string;
  theme: SubagentTheme;
  onFallback: () => void;
}

function OpenPanelButtonInner({
  workspaceId,
  parentAgentId,
  subagentId,
  callId,
  label,
  theme,
  onFallback,
}: OpenPanelButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const handlePress = useCallback(() => {
    const opened = openPanelWithFallback(layout, parentAgentId, { subagentId, callId });
    if (!opened) onFallback();
  }, [callId, layout, onFallback, parentAgentId, subagentId]);

  return (
    <SubagentActionButton
      label={label}
      theme={theme}
      variant="link"
      onPress={handlePress}
      stopPropagation
    />
  );
}

export const OpenPanelButton = withPluginBoundary<OpenPanelButtonProps>(
  "subagent-open-panel",
  OpenPanelButtonInner,
  (props) => (
    <SubagentActionButton
      label={props.label}
      theme={props.theme}
      variant="link"
      onPress={props.onFallback}
    />
  ),
);

interface NativeSessionButtonProps {
  workspaceId: string;
  info: SubagentInfo;
  label: string;
  theme: SubagentTheme;
}

function NativeSessionButtonInner({ workspaceId, info, label, theme }: NativeSessionButtonProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const handlePress = useCallback(() => {
    openNativeSubagentPanel(layout, info);
  }, [layout, info]);

  return (
    <SubagentActionButton
      label={label}
      theme={theme}
      variant="action"
      onPress={handlePress}
    />
  );
}

export const NativeSessionButton = withPluginBoundary<NativeSessionButtonProps>(
  "subagent-panel-open-native",
  NativeSessionButtonInner,
  () => null,
);

interface CardHeaderPressableProps {
  workspaceId: string;
  parentAgentId: string;
  subagentId?: string;
  callId: string;
  accessibilityLabel: string;
  onFallback: () => void;
  children: ReactNode;
}

function CardHeaderPressableInner({
  workspaceId,
  parentAgentId,
  subagentId,
  callId,
  accessibilityLabel,
  onFallback,
  children,
}: CardHeaderPressableProps) {
  const layout = useWorkspaceLayout(workspaceId);
  const handlePress = useCallback(() => {
    const opened = openPanelWithFallback(layout, parentAgentId, { subagentId, callId });
    if (!opened) onFallback();
  }, [callId, layout, onFallback, parentAgentId, subagentId]);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      onPress={handlePress}
      style={({ pressed }: { pressed: boolean }) => [
        buttonStyles.mainPressable,
        pressed ? { opacity: 0.85 } : null,
      ]}
    >
      {children}
    </Pressable>
  );
}

export const CardHeaderPressable = withPluginBoundary<CardHeaderPressableProps>(
  "subagent-card-header-pressable",
  CardHeaderPressableInner,
  (props) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      onPress={props.onFallback}
      style={({ pressed }: { pressed: boolean }) => [
        buttonStyles.mainPressable,
        pressed ? { opacity: 0.85 } : null,
      ]}
    >
      {props.children}
    </Pressable>
  ),
);

const buttonStyles = StyleSheet.create({
  mainPressable: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  linkButton: {
    paddingVertical: 2,
  },
  openLinkText: {
    fontSize: 12,
    fontWeight: "600",
  },
  primaryButton: {
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: Platform.OS === "web" ? 6 : 8,
  },
  primaryButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  actionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  actionButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
