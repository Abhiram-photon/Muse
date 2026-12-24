/// <reference types="vitest" />
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const proxy = {
  '/gateway': {
    target: 'http://127.0.0.1:4021',
    changeOrigin: true,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/gateway/, '') || '/',
  },
  '/graph-engine': {
    target: 'http://127.0.0.1:8000',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/graph-engine/, '') || '/',
  },
};

export default defineConfig({
  plugins: [react()],
  // Arena previews are reached through a generated host. The browser uses
  // relative API URLs; these proxies are server-side only.
  server: { port: 5173, host: '0.0.0.0', allowedHosts: true, proxy },
  preview: { port: 5173, host: '0.0.0.0', allowedHosts: true, proxy },
  worker: { format: 'es' },
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
  },
});
