import { readFile, rename, writeFile } from "node:fs/promises";
import { SNAPSHOT_VERSION, type EngineSnapshot } from "./types";
import { exportUsers, importUsers } from "../state/users";
import { exportPositions, importPositions } from "../state/positions";
import { exportOrderbook, importOrderbook } from "../state/orderbook";

export function buildSnapshot(): EngineSnapshot {
  return {
    version: SNAPSHOT_VERSION,
    createdAt: new Date().toISOString(),
    users: exportUsers(),
    positions: exportPositions(),
    orderbook: exportOrderbook(),
  };
}

export function restoreSnapshot(snapshot: EngineSnapshot) {
  importUsers(snapshot.users);
  importPositions(snapshot.positions);
  importOrderbook(snapshot.orderbook);
}

const SNAPSHOT_PATH =
  process.env.SNAPSHOT_PATH ?? "./data/snapshots/latest.json";

async function saveSnapshot() {
  // write then rename, so a crash never leaves a half-written snapshot
  const tmp = `${SNAPSHOT_PATH}.tmp`;
  await writeFile(tmp, JSON.stringify(buildSnapshot()));
  await rename(tmp, SNAPSHOT_PATH);
  console.log("snapshot saved");
}

// Save on shutdown, so a restart or redeploy doesn't lose the last few minutes
export function saveSnapshotOnShutdown() {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, async () => {
      try {
        await saveSnapshot();
        process.exit(0);
      } catch (err) {
        console.error("snapshot failed", err);
        process.exit(1);
      }
    });
  }
}

export function startSnapshotScheduler(intervalMs = 10 * 60 * 1000) {
  setInterval(async () => {
    try {
      await saveSnapshot();
    } catch (err) {
      console.error("snapshot failed", err);
    }
  }, intervalMs);
}

export async function loadSnapshot(): Promise<EngineSnapshot | null> {
  try {
    return JSON.parse(await readFile(SNAPSHOT_PATH, "utf8")) as EngineSnapshot;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}
