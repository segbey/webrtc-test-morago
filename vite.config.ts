import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  define: {
    global: 'window'
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/auth': { target: 'https://morago-production.up.railway.app', changeOrigin: true },
      '/call': { target: 'https://morago-production.up.railway.app', changeOrigin: true },
      '/ws-native': { target: 'https://morago-production.up.railway.app', ws: true, changeOrigin: true },
      '/ws':        { target: 'https://morago-production.up.railway.app', ws: true, changeOrigin: true }, // SockJS (optional)
    },
  },
})




// import { defineConfig } from 'vite'
// import react from '@vitejs/plugin-react'

// export default defineConfig({
//   plugins: [react()],
//   define: {
//     global: 'window'
//   },
//   server: {
//     port: 5173,
//     strictPort: true,
//     proxy: {
//       '/auth': { target: 'http://localhost:80980', changeOrigin: true },
//       '/call': { target: 'http://localhost:8080', changeOrigin: true },
//       '/ws-native': { target: 'ws://localhost:8080', ws: true, changeOrigin: true },
//       '/ws':        { target: 'http://localhost:8080', ws: true, changeOrigin: true }, // SockJS (optional)
//     },
//   },
// })



