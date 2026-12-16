import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 开发模式下，前端跑在 5173，通过代理把 /api 和 /events 转发到后端。
// 后端请用 `npm run dev:server` 启动（固定 4319 端口）。
const backend = `http://127.0.0.1:${process.env.AGENT_PORT ?? '4319'}`

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: backend, changeOrigin: false },
      // SSE 需要关闭代理缓冲，否则事件会被攒着不发
      '/events': { target: backend, changeOrigin: false },
    },
  },
})
