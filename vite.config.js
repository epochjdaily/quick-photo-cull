import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const developmentPolicy = {
  name: 'loopback-development-policy',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace("script-src 'self';", "script-src 'self' 'unsafe-inline';")
      .replace("connect-src 'self' photo-preview:;", "connect-src 'self' photo-preview: ws://127.0.0.1:5173;");
  },
};

export default defineConfig({
  base: './',
  plugins: [developmentPolicy, react()],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    watch: { ignored: /(?:^|[\\/])(?:\.desktop-test-[^\\/]+|release)(?:[\\/]|$)/ },
  },
  build: { outDir: 'dist/renderer' },
});
