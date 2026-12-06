import type { Anomaly } from "@/types/anomaly";

const STORAGE_PREFIX = "anomaly:";

const memoryStore = new Map<string, Anomaly>();
const listeners = new Set<() => void>();

function storageKey(id: string): string {
  return `${STORAGE_PREFIX}${id}`;
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

function hydrateFromStorage(id: string): Anomaly | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  const raw = sessionStorage.getItem(storageKey(id));
  if (!raw) {
    return undefined;
  }

  try {
    return JSON.parse(raw) as Anomaly;
  } catch {
    return undefined;
  }
}

function hydrateAllFromStorage(): void {
  if (typeof window === "undefined") {
    return;
  }

  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (!key?.startsWith(STORAGE_PREFIX)) {
      continue;
    }

    const id = key.slice(STORAGE_PREFIX.length);
    if (memoryStore.has(id)) {
      continue;
    }

    const anomaly = hydrateFromStorage(id);
    if (anomaly) {
      memoryStore.set(id, anomaly);
    }
  }
}

export function upsertLiveAnomaly(anomaly: Anomaly): void {
  memoryStore.set(anomaly.id, anomaly);

  if (typeof window !== "undefined") {
    sessionStorage.setItem(storageKey(anomaly.id), JSON.stringify(anomaly));
  }

  notify();
}

export function getLiveAnomalyById(id: string): Anomaly | undefined {
  return memoryStore.get(id) ?? hydrateFromStorage(id);
}

/** All client-persisted anomalies (live detections + local verdict updates). */
export function listStoredAnomalies(): Anomaly[] {
  hydrateAllFromStorage();
  return Array.from(memoryStore.values());
}

/**
 * Persist a submitted Accept/Reject so list + solution stay consistent
 * without waiting for a fresh anomaly_hist response.
 */
export function markAnomalyReviewed(
  anomalyId: string,
  verdict: "accepted" | "rejected",
  sessionId?: string,
): Anomaly | undefined {
  const current = getLiveAnomalyById(anomalyId);
  if (!current) {
    return undefined;
  }

  const updated: Anomaly = {
    ...current,
    verdict,
    sessionId: sessionId?.trim() || current.sessionId,
    source: "history",
  };

  upsertLiveAnomaly(updated);
  return updated;
}

/**
 * Merge anomaly_hist rows with client store.
 * Store wins on id match when it carries a local verdict or live row.
 * Live-only rows not yet in hist are prepended.
 */
export function mergeHistoryWithStore(history: Anomaly[]): Anomaly[] {
  hydrateAllFromStorage();

  const historyIds = new Set(history.map((item) => item.id));
  const merged = history.map((item) => {
    const stored = memoryStore.get(item.id);
    if (!stored) {
      return item;
    }

    if (stored.verdict?.trim()) {
      return {
        ...item,
        ...stored,
        source: "history" as const,
        verdict: stored.verdict,
      };
    }

    return {
      ...item,
      reasoningEvent: stored.reasoningEvent ?? item.reasoningEvent,
      sessionId: stored.sessionId || item.sessionId,
    };
  });

  const liveOnly = Array.from(memoryStore.values()).filter(
    (item) => !historyIds.has(item.id),
  );

  return [...liveOnly, ...merged];
}

export function subscribeToAnomalies(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
