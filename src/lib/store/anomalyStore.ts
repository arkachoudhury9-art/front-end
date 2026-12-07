import type { Anomaly } from "@/types/anomaly";

const STORAGE_PREFIX = "anomaly:";
const ALIAS_PREFIX = "anomaly-alias:";
/** Authoritative review record. Survives hist refetch and live-id replacement. */
const VERDICT_PREFIX = "verdict:";

type PersistedVerdict = {
  anomalyId: string;
  assetId: string;
  sessionId: string;
  verdict: "accepted" | "rejected";
};

const memoryStore = new Map<string, Anomaly>();
/** Maps superseded live ids → canonical hist / stable ids. */
const idAliases = new Map<string, string>();
const verdictLedger = new Map<string, PersistedVerdict>();
const listeners = new Set<() => void>();

function storageKey(id: string): string {
  return `${STORAGE_PREFIX}${id}`;
}

function aliasStorageKey(id: string): string {
  return `${ALIAS_PREFIX}${id}`;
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

function hydrateAliasFromStorage(id: string): string | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  return sessionStorage.getItem(aliasStorageKey(id)) ?? undefined;
}

function verdictStorageKey(id: string): string {
  return `${VERDICT_PREFIX}${id}`;
}

function hydrateVerdictLedger(): void {
  if (typeof window === "undefined") {
    return;
  }

  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (!key?.startsWith(VERDICT_PREFIX)) {
      continue;
    }

    const raw = sessionStorage.getItem(key);
    if (!raw) continue;

    try {
      const record = JSON.parse(raw) as PersistedVerdict;
      if (record?.anomalyId && record.verdict) {
        verdictLedger.set(record.anomalyId, record);
      }
    } catch {
      // Ignore corrupt ledger rows; they must not wipe anomaly blobs.
    }
  }
}

function writeVerdictRecord(record: PersistedVerdict): void {
  verdictLedger.set(record.anomalyId, record);

  if (typeof window !== "undefined") {
    sessionStorage.setItem(
      verdictStorageKey(record.anomalyId),
      JSON.stringify(record),
    );
  }
}

function rekeyVerdict(fromId: string, toId: string): void {
  hydrateVerdictLedger();
  const record = verdictLedger.get(fromId);
  if (!record || fromId === toId) {
    return;
  }

  writeVerdictRecord({ ...record, anomalyId: toId });
  verdictLedger.delete(fromId);

  if (typeof window !== "undefined") {
    sessionStorage.removeItem(verdictStorageKey(fromId));
  }
}

function findPersistedVerdict(anomaly: Anomaly): PersistedVerdict | undefined {
  hydrateVerdictLedger();

  const resolvedId = resolveAnomalyId(anomaly.id);
  const byId =
    verdictLedger.get(resolvedId) ?? verdictLedger.get(anomaly.id);
  if (byId) {
    return byId;
  }

  const sessionId = anomaly.sessionId?.trim();
  if (!sessionId) {
    return undefined;
  }

  return Array.from(verdictLedger.values()).find(
    (record) => record.sessionId === sessionId,
  );
}

/** Ledger wins over anomaly blobs and anomaly_hist. Reviewed rows stay read-only. */
function applyVerdictLedger(anomaly: Anomaly): Anomaly {
  const record = findPersistedVerdict(anomaly);
  if (!record) {
    return anomaly;
  }

  return {
    ...anomaly,
    verdict: record.verdict,
    sessionId: record.sessionId || anomaly.sessionId,
    source: "history",
  };
}

function hydrateAllFromStorage(): void {
  if (typeof window === "undefined") {
    return;
  }

  hydrateVerdictLedger();

  for (let i = 0; i < sessionStorage.length; i += 1) {
    const key = sessionStorage.key(i);
    if (!key) continue;

    if (key.startsWith(VERDICT_PREFIX)) {
      continue;
    }

    if (key.startsWith(ALIAS_PREFIX)) {
      const fromId = key.slice(ALIAS_PREFIX.length);
      const toId = sessionStorage.getItem(key);
      if (toId) {
        idAliases.set(fromId, toId);
      }
      continue;
    }

    if (!key.startsWith(STORAGE_PREFIX)) {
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

/** Follow alias chain to the canonical anomaly id. */
export function resolveAnomalyId(id: string): string {
  hydrateAllFromStorage();

  let current = id;
  const seen = new Set<string>();

  while (!seen.has(current)) {
    seen.add(current);
    const next =
      idAliases.get(current) ?? hydrateAliasFromStorage(current) ?? null;
    if (!next) {
      break;
    }
    idAliases.set(current, next);
    current = next;
  }

  return current;
}

export function setAnomalyIdAlias(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) {
    return;
  }

  idAliases.set(fromId, toId);
  rekeyVerdict(fromId, toId);

  if (typeof window !== "undefined") {
    sessionStorage.setItem(aliasStorageKey(fromId), toId);
  }

  notify();
}

export function removeStoredAnomaly(id: string): void {
  memoryStore.delete(id);

  if (typeof window !== "undefined") {
    sessionStorage.removeItem(storageKey(id));
  }

  notify();
}

export function upsertLiveAnomaly(anomaly: Anomaly): void {
  memoryStore.set(anomaly.id, anomaly);

  if (typeof window !== "undefined") {
    sessionStorage.setItem(storageKey(anomaly.id), JSON.stringify(anomaly));
  }

  notify();
}

export function getLiveAnomalyById(id: string): Anomaly | undefined {
  const resolved = resolveAnomalyId(id);
  const stored =
    memoryStore.get(resolved) ??
    hydrateFromStorage(resolved) ??
    memoryStore.get(id) ??
    hydrateFromStorage(id);

  return stored ? applyVerdictLedger(stored) : undefined;
}

export function findStoredLiveByAssetId(assetId: string): Anomaly | undefined {
  if (!assetId) {
    return undefined;
  }

  hydrateAllFromStorage();

  return Array.from(memoryStore.values()).find(
    (item) => item.source === "live" && item.assetId === assetId,
  );
}

/** Drop legacy timestamped live keys for an asset once a stable live id exists. */
export function pruneDuplicateLiveRowsForAsset(
  assetId: string,
  keepId: string,
): void {
  hydrateAllFromStorage();

  for (const item of Array.from(memoryStore.values())) {
    if (
      item.source === "live" &&
      item.assetId === assetId &&
      item.id !== keepId
    ) {
      setAnomalyIdAlias(item.id, keepId);
      removeStoredAnomaly(item.id);
    }
  }
}

/** All client-persisted anomalies (live detections + local verdict updates). */
export function listStoredAnomalies(): Anomaly[] {
  hydrateAllFromStorage();
  return Array.from(memoryStore.values()).map(applyVerdictLedger);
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
    id: current.id,
    verdict,
    sessionId: sessionId?.trim() || current.sessionId,
    source: "history",
  };

  writeVerdictRecord({
    anomalyId: updated.id,
    assetId: updated.assetId,
    sessionId: updated.sessionId,
    verdict,
  });
  upsertLiveAnomaly(updated);

  if (anomalyId !== current.id) {
    setAnomalyIdAlias(anomalyId, current.id);
  }

  return updated;
}

function findLiveMatchForHistory(
  hist: Anomaly,
  history: Anomaly[],
  absorbedLiveIds: Set<string>,
): Anomaly | undefined {
  const histSession = hist.sessionId?.trim();

  const bySession = Array.from(memoryStore.values()).find((stored) => {
    if (stored.id === hist.id || absorbedLiveIds.has(stored.id)) {
      return false;
    }
    const liveSession = stored.sessionId?.trim();
    return Boolean(liveSession && histSession && liveSession === histSession);
  });

  if (bySession) {
    return bySession;
  }

  // Asset-only match is safe only when hist has a single row for that asset.
  const histRowsForAsset = history.filter(
    (item) => item.assetId && item.assetId === hist.assetId,
  );
  if (histRowsForAsset.length !== 1 || !hist.assetId) {
    return undefined;
  }

  return Array.from(memoryStore.values()).find(
    (stored) =>
      stored.source === "live" &&
      stored.assetId === hist.assetId &&
      !absorbedLiveIds.has(stored.id) &&
      stored.id !== hist.id,
  );
}

/**
 * Merge anomaly_hist with client store.
 * Reconciles ephemeral/stable live ids onto hist rows by sessionId or assetId,
 * then removes superseded live keys so the list does not duplicate.
 */
export function mergeHistoryWithStore(history: Anomaly[]): Anomaly[] {
  hydrateAllFromStorage();

  const absorbedLiveIds = new Set<string>();

  const merged = history.map((histItem) => {
    const byId = memoryStore.get(histItem.id);
    const byIdentity = findLiveMatchForHistory(
      histItem,
      history,
      absorbedLiveIds,
    );

    const stored = byId ?? byIdentity;
    if (!stored) {
      return histItem;
    }

    if (stored.id !== histItem.id) {
      absorbedLiveIds.add(stored.id);
      setAnomalyIdAlias(stored.id, histItem.id);
    }

    const reconciled = applyVerdictLedger({
      ...histItem,
      reasoningEvent: stored.reasoningEvent ?? histItem.reasoningEvent,
      sessionId: stored.sessionId?.trim() || histItem.sessionId || "",
      verdict: stored.verdict?.trim() || histItem.verdict,
      source: "history",
    });

    upsertLiveAnomaly(reconciled);
    return reconciled;
  });

  for (const liveId of absorbedLiveIds) {
    removeStoredAnomaly(liveId);
  }

  const historyIds = new Set(merged.map((item) => item.id));
  const withLedger = merged.map((item) => {
    const overlaid = applyVerdictLedger(item);
    if (overlaid.verdict !== item.verdict) {
      upsertLiveAnomaly(overlaid);
    }
    return overlaid;
  });
  const liveOnly = Array.from(memoryStore.values())
    .filter((item) => item.source === "live" && !historyIds.has(item.id))
    .map(applyVerdictLedger);

  return [...liveOnly, ...withLedger];
}

export function subscribeToAnomalies(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
