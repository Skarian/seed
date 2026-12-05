import { it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { openDatabase } from "../server/db.js";
import { resolvePaths, prepareStorage } from "../server/storage.js";
import { fakePool } from "./fake-pool.js";
import { WorkerPool } from "../server/pool.js";
import { rentalCanMove, workerStateLabels, type WorkerState } from "../shared/pool.js";

async function fixture(run: (f: ReturnType<typeof fakePool> & { db: ReturnType<typeof openDatabase> }) => Promise<void>) {
  mkdirSync(".local/tests", { recursive: true });
  const root = mkdtempSync(path.resolve(".local/tests/rental-moves-")), paths = resolvePaths(root);
  prepareStorage(paths);
  const db = openDatabase(paths.data), fake = fakePool(db, paths);
  try { await run({ ...fake, db }); } finally { await fake.pool.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
}
const settle = async (pool: WorkerPool) => { for (let i = 0; i < 4; i++) { await pool.tick(); await new Promise((r) => setTimeout(r, 5)); } };
async function eventually(check: () => boolean) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 2)); }
  throw Error("Fixture operation did not settle.");
}
/** The pool's own write path, to stand in for a stale or late write. */
const update = (pool: WorkerPool) =>
  (pool as unknown as { update: (id: string, fn: (w: { state: WorkerState; current_job_id?: string }) => void) => void }).update.bind(pool);

it("allows exactly these rental moves between different states, and no others", () => {
  // Written out by hand, independently of the table in shared/pool.ts. Staying in a state is always allowed.
  const live = "starting preparing ready generating saving reconnecting needs_attention releasing released";
  const allowed: Record<WorkerState, string> = {
    starting: live, preparing: live, ready: live, generating: live, saving: live, reconnecting: live, needs_attention: live,
    releasing: "released",
    finishing: "",
    released: "",
  };
  const states = Object.keys(workerStateLabels) as WorkerState[];
  expect(Object.keys(allowed).sort()).toEqual([...states].sort());
  for (const from of states)
    for (const to of states)
      expect(rentalCanMove(from, to), from + " → " + to).toBe(from === to || allowed[from].split(" ").includes(to));
});

it("never writes a released rental back to a working state", async () => fixture(async (f) => {
  const [gpu] = await f.ready();
  await f.pool.action(gpu!.id, "quit");
  await settle(f.pool);
  expect(f.pool.get(gpu!.id)!.state).toBe("released");
  expect(() => update(f.pool)(gpu!.id, (w) => { w.state = "ready"; })).toThrow("This GPU has already moved on");
  expect(f.pool.get(gpu!.id)!.state).toBe("released");
}));

it("tries a release again instead of letting a releasing GPU take work back", async () => fixture(async (f) => {
  const [gpu] = await f.ready();
  let waiting = false;
  f.pool.bindJobs({ pending: () => waiting, cancel: () => {} });
  // The provider still lists the rental after the first termination request.
  f.providers.vast.destroy.mockImplementationOnce(async () => {});
  await f.pool.action(gpu!.id, "finish");
  await eventually(() => f.pool.get(gpu!.id)!.issue?.code === "termination_unconfirmed");
  expect(f.pool.get(gpu!.id)!.state).toBe("releasing");
  // A take that could wait for this GPU now arrives.
  waiting = true;
  await settle(f.pool);
  expect(f.pool.get(gpu!.id)!.state).toBe("released");
  expect(f.providers.vast.destroy).toHaveBeenCalledTimes(2);
}));

it("points a missing provider key to Settings", async () => fixture(async (f) => {
  f.providers.runpod.configured.mockReturnValue(false);
  const { issues } = await f.pool.offers("image");
  expect(issues).toEqual([expect.objectContaining({ code: "missing_credentials", message: "Add your RunPod key in Settings → API keys to see available GPUs." })]);
}));

it("keeps an issue the health check does not own, and clears the one that put the GPU in needs attention", async () => fixture(async (f) => {
  const [gpu] = await f.ready();
  update(f.pool)(gpu!.id, (w) => { w.state = "generating"; w.current_job_id = "synthetic-take"; });
  f.pool.unconfirmed("synthetic-take");
  await f.pool.tick();
  expect(f.pool.get(gpu!.id)).toMatchObject({ state: "ready", issue: { code: "take_unconfirmed" } });
  f.worker.prepare.mockRejectedValueOnce(Error("synthetic connection loss"));
  await f.pool.tick();
  expect(f.pool.get(gpu!.id)).toMatchObject({ state: "needs_attention", issue: { code: "connection_failed" } });
  await f.pool.tick();
  expect(f.pool.get(gpu!.id)!.state).toBe("ready");
  expect(f.pool.get(gpu!.id)!.issue).toBeUndefined();
}));
