import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

// Nothing is saved between runs, so each run starts from empty objects.
export default defineConfig({ plugins: [cloudflare({ persistState: false })] });
