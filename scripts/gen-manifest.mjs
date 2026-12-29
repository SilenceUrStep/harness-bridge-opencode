#!/usr/bin/env node
/**
 * gen-manifest — regenerate openclaw.plugin.json.configSchema from src/config/schema.ts.
 * Single source of truth: the typebox schema in src/config/schema.ts.
 * Usage: npm run build && node scripts/gen-manifest.mjs
 */
import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { pluginConfigSchema } from "../dist/config/schema.js";
import { readFileSync, writeFileSync } from "node:fs";

const jsonSchema = buildJsonPluginConfigSchema(pluginConfigSchema);
const manifestPath = new URL("../openclaw.plugin.json", import.meta.url);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
manifest.configSchema = jsonSchema;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
console.log("configSchema regenerated into openclaw.plugin.json");
