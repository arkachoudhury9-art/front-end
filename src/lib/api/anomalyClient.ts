"use client";

import { logClient } from "@/lib/client/log";
import {
  ANOMALY_EVENT_UPDATE_ENDPOINT,
  ANOMALY_HIST_ENDPOINT,
  USE_MOCK_API,
} from "@/lib/api/config";
import { formatFetchError } from "@/lib/api/errors";
import { mapApiAnomaliesToUi } from "@/lib/mappers/anomalyMapper";
import { mockAnomalyHistResponse } from "@/lib/mock/anomalyHistResponse";
import {
  getLiveAnomalyById,
  markAnomalyReviewed,
  mergeHistoryWithStore,
  upsertLiveAnomaly,
} from "@/lib/store/anomalyStore";
import type { AnomalyHistResponse } from "@/types/api";
import {
  assertCanSubmitReview,
  type AnomaliesResult,
  type Anomaly,
} from "@/types/anomaly";

async function fetchAnomalyHistFromApi(): Promise<AnomalyHistResponse> {
  logClient("anomaly_hist", "request", {
    method: "GET",
    url: ANOMALY_HIST_ENDPOINT,
  });

  const response = await fetch(ANOMALY_HIST_ENDPOINT, {
    method: "GET",
    headers: { Accept: "application/json" },
    cache: "no-store",
  });

  logClient("anomaly_hist", "response status", {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
  });

  if (!response.ok) {
    throw new Error(
      `Failed to fetch anomaly history (${response.status} ${response.statusText})`,
    );
  }

  const data = (await response.json()) as AnomalyHistResponse;

  if (!data) {
    throw new Error(
      "Invalid anomaly history response: expected { anomalies: [] }",
    );
  }

  logClient("anomaly_hist", "response body", data);
  return {
    anomalies: Array.isArray(data.anomalies) ? data.anomalies : [],
  };
}

/** Client-only: initial page load from anomaly_hist, merged with local store. */
export async function fetchAnomaliesClient(): Promise<AnomaliesResult> {
  try {
    if (USE_MOCK_API) {
      logClient("anomaly_hist", "using mock response", mockAnomalyHistResponse);
    }

    const response = USE_MOCK_API
      ? mockAnomalyHistResponse
      : await fetchAnomalyHistFromApi();

    const history = mapApiAnomaliesToUi(response?.anomalies);
    const anomalies = mergeHistoryWithStore(history);

    // Seed store with history rows so Accept/Reject can always upsert by id.
    history.forEach((anomaly) => {
      const existing = getLiveAnomalyById(anomaly.id);
      if (!existing) {
        upsertLiveAnomaly(anomaly);
      } else if (existing.verdict?.trim()) {
        // Keep reviewed local state over raw hist until backend catches up.
        upsertLiveAnomaly({
          ...anomaly,
          ...existing,
          source: "history",
          verdict: existing.verdict,
        });
      }
    });

    const result: AnomaliesResult = {
      anomalies,
      error: null,
      source: USE_MOCK_API ? "mock" : "api",
    };

    logClient("anomaly_hist", "mapped result", result);
    return result;
  } catch (error) {
    logClient("anomaly_hist", "fetch failed", error);
    console.error("[client][anomaly_hist] fetch failed:", error);

    return {
      anomalies: mergeHistoryWithStore([]),
      error: formatFetchError(error),
      source: USE_MOCK_API ? "mock" : "api",
    };
  }
}

export async function fetchAnomalyByIdClient(id: string): Promise<{
  anomaly?: Anomaly;
  error: string | null;
}> {
  const storedAnomaly = getLiveAnomalyById(id);
  if (storedAnomaly) {
    logClient("anomaly_lookup", `store anomaly id=${id}`, {
      requestedId: id,
      canonicalId: storedAnomaly.id,
      anomaly: storedAnomaly,
    });
    return { anomaly: storedAnomaly, error: null };
  }

  // Hist fetch reconciles live→hist identities; re-resolve afterward.
  const result = await fetchAnomaliesClient();
  const anomaly =
    getLiveAnomalyById(id) ??
    result.anomalies.find((item) => item.id === id);

  logClient("anomaly_lookup", `history anomaly id=${id}`, {
    requestedId: id,
    canonicalId: anomaly?.id,
    anomaly,
    error: result.error,
  });

  return {
    anomaly,
    error: result.error,
  };
}

export type AnomalyEventUpdatePayload = {
  anomalyId: string;
  sessionId: string;
  verdict: "accepted" | "rejected";
};

/**
 * Submit accept/reject, then persist verdict into the shared anomaly store
 * so list + solution pages agree immediately after navigation.
 */
export async function updateAnomalyEventClient(
  payload: AnomalyEventUpdatePayload,
): Promise<void> {
  const anomaly = getLiveAnomalyById(payload.anomalyId);
  const sessionId =
    payload.sessionId.trim() ||
    anomaly?.reasoningEvent?.session_id?.trim() ||
    anomaly?.sessionId?.trim() ||
    "";

  assertCanSubmitReview(anomaly, sessionId, payload.verdict);

  const body = {
    sessionId,
    verdict: payload.verdict,
  };

  logClient("anomaly/event/update", "request", {
    method: "POST",
    url: ANOMALY_EVENT_UPDATE_ENDPOINT,
    body,
  });

  if (!USE_MOCK_API) {
    const response = await fetch(ANOMALY_EVENT_UPDATE_ENDPOINT, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    logClient("anomaly/event/update", "response status", {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
    });

    if (!response.ok) {
      throw new Error(
        `Failed to update anomaly event (${response.status} ${response.statusText})`,
      );
    }
  } else {
    logClient("anomaly/event/update", "using mock success", payload);
  }

  const reviewed = markAnomalyReviewed(
    payload.anomalyId,
    payload.verdict,
    sessionId,
  );

  logClient("anomaly/event/update", "persisted local verdict", reviewed);
}
