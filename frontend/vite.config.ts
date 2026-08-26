import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const BACKEND = process.env.VITE_BACKEND_ORIGIN ?? 'http://localhost:4100'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // This app is meant to be run on a home server and reached from another
    // machine's browser, so bind every interface — Vite's default of 127.0.0.1
    // makes the GUI unreachable over the LAN even though the API (which binds
    // 0.0.0.0) is fine.
    host: true,
    // Proxy the API through the dev server so the browser only ever talks to
    // one origin. Without this the frontend has to hardcode the backend's
    // address, which is wrong the moment the page is opened from anywhere but
    // the server itself: `localhost:4100` would mean the *viewer's* machine.
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/health': { target: BACKEND, changeOrigin: true },
    },
  },
})
