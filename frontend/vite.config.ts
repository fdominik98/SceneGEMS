import { lezer } from '@lezer/generator/rollup'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'
import lazyDocusaurus from './scripts/vite-plugin-lazy-docusaurus.mjs'
import { operatorProxy } from './src/devServer/operatorProxy.ts'

// https://vite.dev/config/
export default defineConfig({
  plugins: [lezer(), react(), lazyDocusaurus()],
  server: {
    host: true,
    // The console on the tailnet: `tailscale serve --bg 5173` answers as <this PC>.<tailnet>.ts.net.
    allowedHosts: ['.ts.net'],
    proxy: operatorProxy(),
  },
  test: {
    // Two projects: the pure tests keep the node environment, only `*.dom.test.tsx` files get a DOM.
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: ['src/**/*.dom.test.tsx'],
        },
      },
      {
        extends: true,
        test: {
          name: 'dom',
          environment: 'jsdom',
          include: ['src/**/*.dom.test.tsx'],
          setupFiles: ['src/test/domSetup.ts'],
        },
      },
    ],
  },
})
