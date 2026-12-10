/// <reference types="node" />
// WinSW runs this entry point under NT SERVICE\Seed; installed services name this path.
// `run` serves the built app in the foreground. `stop` asks it to shut down through
// Seed's authenticated stop API, never process.kill(). See `seed service` in server/cli.ts.
process.argv.splice(2, 0, 'service');
await import('../dist/server/cli.js');
