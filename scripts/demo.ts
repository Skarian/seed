// Starts Seed on a fresh profile with fake GPUs, providers and Civitai, for clicking
// through the app by hand. Chat is scripted unless OPENROUTER_API_KEY is set, in
// which case it is live and only openrouter.ai is reachable. Run `npm run build` first.
import { registerHooks } from 'node:module';

// Server sources import each other as .js; Node runs the .ts files directly.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith('.') || !specifier.endsWith('.js')) throw error;
      return next(specifier.replace(/\.js$/, '.ts'), context);
    }
  },
});
const { launch } = await import('../tests/e2e/support/backend.js');
const liveChat = process.env.OPENROUTER_API_KEY?.trim();
const port = Number(process.env.SEED_DEMO_PORT ?? 4312);
const seed = await launch({ port, ...(liveChat ? { liveChat } : {}) });
console.log(`Seed demo: ${seed.url}  (chat: ${liveChat ? 'live OpenRouter' : 'scripted'})`);
console.log(`Profile: ${seed.root}. Press Ctrl+C to stop and delete it.`);
process.once('SIGINT', () => void seed.close().then(() => process.exit(0)));
