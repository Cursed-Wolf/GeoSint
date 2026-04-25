import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api/flights': {
        target: 'https://api.adsb.lol/v2/lat/0/lon/0/dist/40000',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/flights/, ''),
      },
    },
  },
})
