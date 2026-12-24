/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_GATEWAY_URL?: string;
  readonly VITE_GRAPH_URL?: string;
  readonly VITE_TELEMETRY_TOKEN?: string;
  readonly VITE_ADMIN_TOKEN?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
