import { Fragment, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { channelTranslator } from "@/channel-plugins/i18n";
import { ChannelInstancesPanelView, type ChannelInstancesPanelViewProps } from "@/components/settings/channels/ChannelInstancesPanelView";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import type { NanobotChannelInstanceInfo, NanobotFeatureInfo } from "@/lib/types";

export type FeishuConnectOptions = {
  instanceId?: string;
  domain?: string;
  mode: "replace" | "create";
  idleLabel: string;
  scanAgainLabel?: string;
  connectRequestId?: number;
  renderActions?: (connectButton: ReactNode) => ReactNode;
};

export type FeishuAssistantsPanelViewProps = Omit<ChannelInstancesPanelViewProps, "customization"> & {
  connectRequestId?: number;
  onRemoveInstance?: (instance: NanobotChannelInstanceInfo) => void | Promise<void>;
  renderConnectFlow: (options: FeishuConnectOptions) => ReactNode;
};

export function FeishuAssistantsPanelView({
  feature,
  showBrandLogos,
  instances: providedInstances,
  connectRequestId = 0,
  onToggleInstance,
  onSaveInstance,
  onBeforeCloseChange,
  onRemoveInstance,
  renderConnectFlow,
}: FeishuAssistantsPanelViewProps) {
  const { t } = useTranslation();
  const tx = channelTranslator(t, "feishu");
  const instances = providedInstances ?? (feature.instances?.length
    ? feature.instances
    : [defaultFeishuInstance(feature)]);
  const [removeTarget, setRemoveTarget] = useState<NanobotChannelInstanceInfo | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const firstUnconfiguredId = instances.find((instance) => !instance.configured)?.id;
  const defaultDomain = resolveDomain(
    feature.config_values?.["channels.feishu.domain"]
    ?? instances[0]?.config_values?.["channels.feishu.domain"],
    feature.name,
  );

  const confirmRemove = async () => {
    if (!removeTarget || !onRemoveInstance || removing) return;
    setRemoving(true);
    setRemoveError(null);
    try {
      await onRemoveInstance(removeTarget);
      setRemoveTarget(null);
    } catch (err) {
      setRemoveError((err as Error).message);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <>
      <ChannelInstancesPanelView
        feature={feature}
        showBrandLogos={showBrandLogos}
        instances={instances}
        onToggleInstance={onToggleInstance}
        onSaveInstance={onSaveInstance}
        onBeforeCloseChange={onBeforeCloseChange}
        customization={{
          toggleAriaLabel: (instance) => tx("custom.toggleAssistant", "{{name}} assistant", {
            name: instanceDisplayName(instance),
          }),
          configuredLabel: tx("custom.configured", "Connected"),
          needsSetupLabel: tx("custom.needsSetup", "Needs authorization"),
          renderInstanceSummary: () => null,
          renderInstanceAction: (instance) => {
            const domain = resolveDomain(
              instance.config_values?.["channels.feishu.domain"]
              ?? feature.config_values?.["channels.feishu.domain"],
              feature.name,
            );
            const canRemove = Boolean(onRemoveInstance && (instance.configured || instances.length > 1));
            const removeButton = canRemove ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={removing}
                aria-label={tx("custom.removeAssistantLabel", "Remove {{name}}", {
                  name: instanceDisplayName(instance),
                })}
                className="text-muted-foreground hover:text-destructive"
                onClick={() => {
                  setRemoveError(null);
                  setRemoveTarget(instance);
                }}
              >
                {tx("custom.removeAssistant", "Remove")}
              </Button>
            ) : null;
            return (
              <Fragment key={instance.id}>
                {renderConnectFlow({
                  instanceId: instance.id,
                  domain,
                  mode: "replace",
                  idleLabel: instance.configured
                    ? tx("custom.reauthorize", "Reauthorize")
                    : t("settings.channels.connect", { defaultValue: "Connect" }),
                  connectRequestId: !instance.configured && instance.id === firstUnconfiguredId
                    ? connectRequestId
                    : 0,
                  renderActions: removeButton
                    ? (connectButton) => (
                        <div className="flex flex-wrap items-center justify-end gap-2">
                          {removeButton}
                          {connectButton}
                        </div>
                      )
                    : undefined,
                })}
              </Fragment>
            );
          },
          footer: instances.some((instance) => instance.configured) ? (
            <Fragment key="feishu-add-assistant">{renderConnectFlow({
              mode: "create",
              domain: defaultDomain,
              idleLabel: tx("custom.addAssistant", "Add another assistant"),
              scanAgainLabel: tx("custom.addAssistant", "Add another assistant"),
            })}</Fragment>
          ) : null,
        }}
      />
      <AlertDialog
        open={Boolean(removeTarget)}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setRemoveTarget(null);
            setRemoveError(null);
          }
        }}
      >
        <AlertDialogContent onEscapeKeyDown={(event) => { if (removing) event.preventDefault(); }}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tx("custom.removeAssistantTitle", "Remove {{name}}?", {
                name: removeTarget ? instanceDisplayName(removeTarget) : "",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {instances.length === 1
                ? tx(
                    "custom.removeLastAssistantDescription",
                    "This will stop the assistant and clear its Feishu credentials and paired users. You can authorize again later.",
                  )
                : tx(
                    "custom.removeAssistantDescription",
                    "This will stop and remove this assistant along with its paired users. Other Feishu assistants will not be affected.",
                  )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removeError ? (
            <p role="alert" className="text-[12px] leading-5 text-destructive">{removeError}</p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>
              {t("settings.actions.cancel", { defaultValue: "Cancel" })}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={removing || !removeTarget}
              onClick={() => void confirmRemove()}
            >
              {removing ? <LoadingRing className="mr-2 h-4 w-4" /> : null}
              {tx("custom.removeAssistantConfirm", "Remove assistant")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function resolveDomain(raw: string | undefined, featureName: string): "feishu" | "lark" {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "lark") return "lark";
  if (normalized === "feishu") return "feishu";
  return featureName === "lark" ? "lark" : "feishu";
}

function defaultFeishuInstance(feature: NanobotFeatureInfo): NanobotChannelInstanceInfo {
  return {
    id: "default",
    name: "nanobot",
    enabled: feature.enabled,
    configured: Boolean(feature.configured),
    running: feature.running,
    runtime_status: feature.runtime_status,
    runtime_error: feature.runtime_error,
    config_values: feature.config_values ?? {},
    configured_fields: feature.configured_fields ?? [],
  };
}

function instanceDisplayName(instance: NanobotChannelInstanceInfo): string {
  return instance.display_name?.trim() || instance.name.trim() || instance.id;
}
