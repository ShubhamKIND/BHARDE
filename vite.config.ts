import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv, type Plugin } from 'vite'

function capacitorSupabaseEnvGuard(mode: string): Plugin {
  return {
    name: 'bharde-capacitor-supabase-env-guard',
    apply: 'build',
    buildStart() {
      if (process.env.CAPACITOR_BUILD !== 'true') {
        return
      }
      const env = loadEnv(mode, process.cwd(), 'VITE_')
      const url = (env.VITE_SUPABASE_URL ?? process.env.VITE_SUPABASE_URL ?? '').trim()
      const anonKey = (
        env.VITE_SUPABASE_ANON_KEY ??
        process.env.VITE_SUPABASE_ANON_KEY ??
        ''
      ).trim()

      if (!url || !anonKey) {
        this.error(
          'Capacitor Android build blocked: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set. Native builds never fall back to mock Supabase.',
        )
      }

      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        this.error(
          'Capacitor Android build blocked: VITE_SUPABASE_URL is not a valid HTTP or HTTPS URL.',
        )
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        this.error(
          'Capacitor Android build blocked: VITE_SUPABASE_URL must use http:// or https://.',
        )
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), capacitorSupabaseEnvGuard(mode)],
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
  },
}))
