// Source: cyljacky02/aigile-oss v1.3.0-rc.4 (MIT).
// 從 DNS SRV 紀錄排出要試的 DC：先照優先順序，同一級照權重隨機（RFC 2782）
import type { SrvRecord } from "node:dns";
import { normalizeHostname } from "./directory-env.ts";

export interface Controller {
  host: string;
  port: number;
}
interface SrvOptions {
  port: number;
  random?: () => number;
  maxCandidates?: number;
}
type Weighted = Pick<SrvRecord, "priority" | "weight"> & { host: string };

/** DNS 回來的內容不可信，每一筆都檢查，不對的略過 */
export function selectSrvCandidateSet(
  records: readonly Partial<SrvRecord>[] | null | undefined,
  { port, random = Math.random, maxCandidates = 64 }: SrvOptions,
) {
  const given: readonly Partial<SrvRecord>[] = Array.isArray(records)
    ? records
    : [];
  const valid: Weighted[] = [];
  for (const record of given) {
    if (!record || typeof record.name !== "string") continue;
    const trimmed = record.name.trim();
    if (!trimmed || trimmed === ".") continue;
    let host;
    try {
      host = normalizeHostname(trimmed, "SRV target", { allowIp: false });
    } catch {
      continue;
    }
    const priority = Number(record.priority);
    const weight = Number(record.weight);
    if (
      !Number.isInteger(priority) ||
      priority < 0 ||
      !Number.isInteger(weight) ||
      weight < 0
    )
      continue;
    valid.push({ host, priority, weight });
  }
  if (!valid.length) {
    return { candidates: [], totalUnique: 0, truncated: false };
  }

  const totalUnique = new Set(valid.map((item) => item.host)).size;
  const groups = new Map<number, Weighted[]>();
  for (const item of valid) {
    let bucket = groups.get(item.priority);
    if (!bucket) {
      bucket = [];
      groups.set(item.priority, bucket);
    }
    bucket.push(item);
  }

  const ordered: Controller[] = [];
  const seen = new Set<string>();
  const priorities = Array.from(groups).sort(([a], [b]) => a - b);

  for (const [, group] of priorities) {
    const remaining = group.slice();
    while (remaining.length > 0 && ordered.length < maxCandidates) {
      // RFC 2782: weight 0 排在前面，依累計權重挑選
      remaining.sort(
        (a, b) => (a.weight === 0 ? 0 : 1) - (b.weight === 0 ? 0 : 1),
      );
      const totalWeight = remaining.reduce((sum, item) => sum + item.weight, 0);
      const drawn = Number(random());
      const position = Number.isFinite(drawn)
        ? Math.min(Math.max(drawn, 0), 1 - Number.EPSILON)
        : 0;

      let chosenIndex = 0;
      if (totalWeight === 0) {
        chosenIndex = Math.floor(position * remaining.length);
      } else {
        const hasZero = remaining[0].weight === 0;
        const target = hasZero
          ? Math.floor(position * (totalWeight + 1))
          : 1 + Math.floor(position * totalWeight);
        let running = 0;
        for (let i = 0; i < remaining.length; i++) {
          running += remaining[i].weight;
          if (running >= target) {
            chosenIndex = i;
            break;
          }
        }
      }
      const [chosen] = remaining.splice(chosenIndex, 1);
      if (!seen.has(chosen.host)) {
        seen.add(chosen.host);
        ordered.push({ host: chosen.host, port });
      }
    }
  }
  return {
    candidates: ordered,
    totalUnique,
    truncated: totalUnique > ordered.length,
  };
}

export function selectSrvCandidates(
  ...given: Parameters<typeof selectSrvCandidateSet>
) {
  return selectSrvCandidateSet(...given).candidates;
}
