export interface BootstrapResponse {
  terminal?: {
    gatewayId?: string;
    webui?: { capabilities?: string[] };
  };
  token?: string;
  api_token?: string;
  ws_path: string;
  ws_url?: string | null;
  expires_in?: number;
  limits?: WebUIIngressLimits;
  model_name?: string | null;
  runtime_surface?: RuntimeSurface;
  runtime_capabilities?: RuntimeCapabilities;
}

interface WebUITransportLimits {
  max_frame_bytes: number;
  envelope_reserve_bytes: number;
}

interface WebUIMessageLimits {
  max_text_bytes: number;
}

interface WebUIAttachmentLimits {
  max_count: number;
  max_file_bytes: number;
  max_total_bytes: number;
}

export interface WebUIIngressLimits {
  transport: WebUITransportLimits;
  message: WebUIMessageLimits;
  attachments: WebUIAttachmentLimits;
}

export type RuntimeSurface = "browser" | "native";

export interface RuntimeCapabilities {
  can_restart_engine: boolean;
  can_open_logs: boolean;
  can_export_diagnostics: boolean;
}
