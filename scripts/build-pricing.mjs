// Builds the embedded pricing snapshot (src-tauri/resources/pricing.json).
//
// Sources: LiteLLM model_prices_and_context_window.json (primary) and models.dev
// (fallback, also supplies long-context tier thresholds). Output rates are USD per
// million tokens: [input, output, cacheWrite, cacheRead, inputAbove, outputAbove,
// cacheWriteAbove, cacheReadAbove, threshold]. Missing values are null.
//
// Runs before every release build (tauri beforeBuildCommand), so each build embeds current
// prices. Offline, the committed snapshot is kept.
//
// Usage: node scripts/build-pricing.mjs [litellm.json] [modelsdev.json]
import fs from 'node:fs';
import path from 'node:path';
import { SNAPSHOT_VERSION, compactLiteLLM, compactModelsDev } from '../src/pricing-compact.js';

const LITELLM_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MODELSDEV_URL = 'https://models.dev/api.json';

async function load(fileArg, url) {
  if (fileArg) return JSON.parse(fs.readFileSync(fileArg, 'utf8'));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const [litellmArg, modelsDevArg] = process.argv.slice(2);
  const dest = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src-tauri', 'resources', 'pricing.json');
  let litellm, modelsdev;
  try {
    litellm = compactLiteLLM(await load(litellmArg, LITELLM_URL));
    modelsdev = compactModelsDev(await load(modelsDevArg, MODELSDEV_URL));
  } catch (e) {
    // Offline builds keep the committed snapshot; the app refreshes prices at runtime.
    if (fs.existsSync(dest)) {
      console.warn(`pricing snapshot not refreshed (${e.message}); keeping ${dest}`);
      process.exit(0);
    }
    throw e;
  }
  const snapshot = { v: SNAPSHOT_VERSION, updated: new Date().toISOString().slice(0, 10), litellm, modelsdev };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(snapshot));
  console.log(`pricing snapshot: ${Object.keys(litellm).length} LiteLLM + ${Object.keys(modelsdev).length} models.dev entries -> ${dest} (${fs.statSync(dest).size} bytes)`);
}
