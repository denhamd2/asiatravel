import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // The OCR worker requests this model by its original filename.
        assetFileNames: ({ name }) => name === "eng.traineddata.gz"
          ? "assets/ocr/[name][extname]"
          : "assets/[name]-[hash][extname]",
      },
    },
  },
  server: { proxy: { "/api": "http://localhost:3000" } },
});
