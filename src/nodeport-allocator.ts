import { config } from './config.js';
import { db } from './db.js';

export function usedNodePorts(): Set<number> {
  const rows = db
    .prepare('SELECT node_port FROM apps WHERE node_port IS NOT NULL')
    .all() as Array<{ node_port: number }>;
  return new Set(rows.map(row => row.node_port));
}

export function isNodePortFree(port: number, exclude: Iterable<number> = []): boolean {
  const { min, max } = config.backend.nodePort;
  if (!Number.isInteger(port) || port < min || port > max) return false;
  const excluded = new Set(exclude);
  if (excluded.has(port)) return false;
  return !usedNodePorts().has(port);
}

export function allocateNodePort(exclude: Iterable<number> = []): number | null {
  const { min, max } = config.backend.nodePort;
  if (min > max) return null;
  const used = usedNodePorts();
  for (const port of exclude) used.add(port);
  for (let port = min; port <= max; port++) {
    if (!used.has(port)) return port;
  }
  return null;
}

export function releaseNodePort(appId: number): void {
  db.prepare('UPDATE apps SET node_port = NULL WHERE id = ?').run(appId);
}
