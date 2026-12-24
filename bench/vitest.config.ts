import { defineConfig } from 'vitest/config';
export default defineConfig({ envDir: false, test: { include: ['bench/flow.ts'] } });
