import type { Plugin } from 'vite';
import { defineConfig } from 'vite';
import electron from 'vite-plugin-electron';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const configDir = path.dirname(fileURLToPath(import.meta.url));

/** Dev server port — must match connect-src / ws: in dev CSP below. */
const DEV_SERVER_PORT = 5173;
const packageJson = JSON.parse(
  fs.readFileSync(path.resolve(configDir, 'package.json'), 'utf8'),
) as { version: string };

/**
 * Injects <meta http-equiv="Content-Security-Policy"> per Electron security tutorial.
 * @see https://www.electronjs.org/docs/latest/tutorial/security
 */
function electronCspMetaPlugin(): Plugin {
  const devCsp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' http://127.0.0.1:${DEV_SERVER_PORT} http://localhost:${DEV_SERVER_PORT} ws://127.0.0.1:${DEV_SERVER_PORT} ws://localhost:${DEV_SERVER_PORT}`,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "worker-src 'none'",
  ].join('; ');

  const prodCsp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "worker-src 'none'",
  ].join('; ');

  return {
    name: 'electron-csp-meta',
    transformIndexHtml(html, ctx) {
      const csp = ctx.server ? devCsp : prodCsp;
      const tag = `    <meta http-equiv="Content-Security-Policy" content="${csp}" />\n`;
      return html.replace('<head>', `<head>\n${tag}`);
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  base: './',
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(
      process.env.VITE_APP_VERSION || packageJson.version,
    ),
  },
  server: {
    port: DEV_SERVER_PORT,
    strictPort: true,
  },
  plugins: [
    electronCspMetaPlugin(),
    tailwindcss(),
    react(),
    electron([
      {
        entry: 'src/main/main.ts',
        vite: {
          // Sub-builds for main/preload are isolated from the root config,
          // so tsconfig path resolution must be enabled here too.
          resolve: { tsconfigPaths: true },
          build: {
            rolldownOptions: {
              output: {
                // Bundle the main process into a single file so dist-electron
                // never depends on chunk files (avoids stale-chunk mismatches).
                // NB: must live inside `output` — a top-level build.codeSplitting
                // is silently ignored.
                codeSplitting: false,
                entryFileNames: 'main.js',
              },
            },
          },
        },
      },
      {
        entry: 'src/main/preload.ts',
        onstart(args) {
          args.reload();
        },
        vite: {
          resolve: { tsconfigPaths: true },
          build: {
            rolldownOptions: {
              output: {
                format: 'cjs',
                codeSplitting: false,
                entryFileNames: '[name].js',
                assetFileNames: '[name].[ext]',
              },
            },
          },
        },
      },
    ]),
  ],
  // Resolves `@/*` (and any other `paths` entries in tsconfig.json) natively
  // in Vite >= 7.1. No external plugin needed.
  resolve: {
    tsconfigPaths: true,
  },
});
