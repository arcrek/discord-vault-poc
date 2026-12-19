import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()],
  root: resolve(__dirname, "src/client"),
  build: {
    outDir: resolve(__dirname, "dist/public"),
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom"],
          mui: ["@mui/material", "@mui/icons-material", "@emotion/react", "@emotion/styled"],
          "mui-x-grid": ["@mui/x-data-grid"],
          "mui-x-tree": ["@mui/x-tree-view"],
          "mui-x-charts": ["@mui/x-charts"],
          "mui-x-pickers": ["@mui/x-date-pickers", "dayjs"],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3000",
      "/dav": "http://127.0.0.1:3000",
      "/s": "http://127.0.0.1:3000",
    },
  },
});
