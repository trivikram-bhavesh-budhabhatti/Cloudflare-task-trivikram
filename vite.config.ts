import { cloudflare } from "@cloudflare/vite-plugin";
import agents from "agents/vite";
import { defineConfig } from "vite";

export default defineConfig({
  // agents(): TC39 decorator transform for @callable(); cloudflare(): runs the
  // Worker, Durable Object and Workflow inside workerd during dev and build.
  plugins: [agents(), cloudflare()]
});
