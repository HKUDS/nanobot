import type {
  ChannelConfigurePayload, ChannelConnectPayload, ChannelValidationPayload,
  NanobotFeaturesPayload, PairingPayload,
} from "../types";
import { readEndpoint, type WebUIMutationTransport, mutation, mutationEndpoint, PACKAGE_MUTATION_TIMEOUT_MS } from "./transport";

type Instance = { instanceId?: string };
type ChannelValues = Record<string, string | null>;

function instance({ instanceId }: Instance = {}) {
  return instanceId ? { instance_id: instanceId } : {};
}

export const fetchNanobotFeatures = /*#__PURE__*/ readEndpoint<NanobotFeaturesPayload>("/api/settings/nanobot-features");

export const enableNanobotFeature = /*#__PURE__*/ mutationEndpoint<NanobotFeaturesPayload, [
  name: string, options?: Instance & { installOnly?: boolean },
]>(
  "settings.feature.enable",
  (name, options) => ({ name, ...instance(options), ...(options?.installOnly ? { install_only: true } : {}) }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);

export const disableNanobotFeature = /*#__PURE__*/ mutationEndpoint<NanobotFeaturesPayload, [name: string, options?: Instance]>(
  "settings.feature.disable", (name, options) => ({ name, ...instance(options) }),
);

export const fetchPairingRequests = /*#__PURE__*/ readEndpoint<PairingPayload>("/api/settings/pairing");

export async function runPairingAction(
  transport: WebUIMutationTransport,
  action: "approve" | "deny",
  code: string,
): Promise<PairingPayload> {
  return mutation(transport, `settings.pairing.${action}`, { code });
}

export async function startChannelConnect<T = ChannelConnectPayload>(
  transport: WebUIMutationTransport,
  channel: string,
  params: Readonly<Record<string, string | boolean>> = {},
): Promise<T> {
  return mutation(transport, "settings.channel.connect.start", { ...params, channel }, PACKAGE_MUTATION_TIMEOUT_MS);
}

export const pollChannelConnect = /*#__PURE__*/ mutationEndpoint<ChannelConnectPayload, [
  channel: string, sessionId: string, params?: Readonly<Record<string, string>>,
]>(
  "settings.channel.connect.poll",
  (channel, sessionId, params = {}) => {
    const values = { ...params };
    delete values.session_id;
    return { channel, session_id: sessionId, ...values };
  },
  PACKAGE_MUTATION_TIMEOUT_MS,
);

export const cancelChannelConnect = /*#__PURE__*/ mutationEndpoint<ChannelConnectPayload, [channel: string, sessionId: string]>(
  "settings.channel.connect.cancel", (channel, sessionId) => ({ channel, session_id: sessionId }),
);

export const configureChannel = /*#__PURE__*/ mutationEndpoint<ChannelConfigurePayload, [
  name: string, values: ChannelValues, options?: Instance & { enable?: boolean },
]>(
  "settings.channel.configure",
  (name, values, options = {}) => ({
    name,
    values,
    ...(options.enable !== undefined ? { enable: options.enable } : {}),
    ...instance(options),
  }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);

export const validateChannel = /*#__PURE__*/ mutationEndpoint<ChannelValidationPayload, [
  name: string, values?: ChannelValues, options?: Instance,
]>("settings.channel.validate", (name, values = {}, options) => ({ name, values, ...instance(options) }));
