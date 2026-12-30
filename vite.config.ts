import react from '@vitejs/plugin-react'
import { configDefaults, defineConfig } from 'vitest/config'
import { SHOP_NAME } from './src/brand.ts'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    // <title>%SHOP_NAME%</title>: the name is written in src/brand.ts only.
    {
      name: 'shop-name',
      transformIndexHtml: { order: 'pre', handler: (html) => html.replace('%SHOP_NAME%', SHOP_NAME) },
    },
  ],
  // T5.2: /t/{token} carries a table's secret token; send no Referer.
  // index.html has <meta name="referrer" content="no-referrer">, but the dev
  // server injects its own scripts above it, so those would still go out
  // with the full URL. The header applies from the first byte. (The real
  // host must send the same header; see docs/design/customer-ui.md.)
  server: { headers: { 'Referrer-Policy': 'no-referrer' } },
  preview: { headers: { 'Referrer-Policy': 'no-referrer' } },
  test: {
    // *.int.test.ts need the local Supabase stack: they run only with
    // npm run test:integration (vitest.integration.config.ts), never in
    // npm test, so the CI "check" job does not need Supabase.
    exclude: [...configDefaults.exclude, '**/*.int.test.ts'],
  },
})
