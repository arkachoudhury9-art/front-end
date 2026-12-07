import {
  formatAnomalyType,
  mapSeverityToPriority,
} from "@/lib/mappers/anomalyMapper";
import { coalesceStatisticalAnalytics } from "@/lib/mappers/safeDefaults";
import {
  findStoredLiveByAssetId,
  pruneDuplicateLiveRowsForAsset,
  upsertLiveAnomaly,
} from "@/lib/store/anomalyStore";
import type { Anomaly, AnomalyPriority, SolutionAction } from "@/types/anomaly";
import type { AnomalyWebSocketMessage } from "@/types/websocket";

const SOLUTIONS_BY_PRIORITY: Record<AnomalyPriority, SolutionAction[]> = {
  critical: [
    { id: "deploy-field-agent", label: "Deploy Field Agent" },
    { id: "run-diagnostics", label: "Run Remote Diagnostics" },
  ],
  high: [
    { id: "deploy-field-agent", label: "Deploy Field Agent" },
    { id: "schedule-inspection", label: "Schedule Inspection" },
  ],
  medium: [
    { id: "schedule-inspection", label: "Schedule Inspection" },
    { id: "adjust-setpoint", label: "Adjust Setpoint" },
  ],
  low: [{ id: "monitor", label: "Continue Monitoring" }],
};

/** Stable client id for a live asset until hist assigns a real id. */
export function liveAnomalyIdForAsset(assetId: string): string {
  return `live-${assetId || "unknown"}`;
}

function defaultSeverityForMessage(message: AnomalyWebSocketMessage): string {
  const status = message.sensor_status ?? "";

  if (status.includes("CRITICAL")) {
    return "P1_CRITICAL";
  }
  if (status.includes("HIGH")) {
    return "P2_HIGH";
  }
  if (status.includes("MODERATE")) {
    return "P3_MEDIUM";
  }
  return "P2_HIGH";
}

export function createAnomalyFromWebSocket(
  message: AnomalyWebSocketMessage,
  existing?: Anomaly,
): Anomaly {
  const severity = defaultSeverityForMessage(message);
  const priority = mapSeverityToPriority(severity);
  const assetId = message.asset_id ?? "unknown";
  const id = existing?.id ?? liveAnomalyIdForAsset(assetId);

  return {
    id,
    assetId,
    priority,
    severity,
    sensorName: "LIVE_SENSOR",
    sensorStatus: message.sensor_status ?? undefined,
    reason: formatAnomalyType(message.anomaly_type),
    confidence: message.confidence ?? 0,
    sessionId: existing?.sessionId ?? "",
    statisticalAnalytics: coalesceStatisticalAnalytics(
      message.statistical_analytics,
      {
        status: message.sensor_status ?? "",
        rate_of_change_per_min: message.rate_of_change_per_min ?? 0,
        anomaly_type: message.anomaly_type ?? "",
        confidence_score: message.confidence ?? 0,
      },
    ),
    solutions: SOLUTIONS_BY_PRIORITY[priority],
    anomalyDetected: message.anomaly_detected ?? false,
    reasoningEvent: existing?.reasoningEvent,
    source: "live",
    verdict: existing?.verdict ?? null,
  };
}

/**
 * Anomaly WebSocket upserts by assetId (stable live id).
 * Re-detections for the same asset update the existing row instead of
 * creating timestamped duplicate ghosts.
 */
export function appendLiveAnomalyFromWebSocket(
  anomalies: Anomaly[],
  message: AnomalyWebSocketMessage,
): Anomaly[] {
  if (!message.anomaly_detected) {
    return anomalies;
  }

  const assetId = message.asset_id ?? "unknown";
  const existingInList = anomalies.find(
    (item) => item.source === "live" && item.assetId === assetId,
  );
  const existing = existingInList ?? findStoredLiveByAssetId(assetId);
  const next = createAnomalyFromWebSocket(message, existing ?? undefined);

  pruneDuplicateLiveRowsForAsset(assetId, next.id);
  upsertLiveAnomaly(next);

  const withoutAssetLive = anomalies.filter(
    (item) =>
      item.id !== next.id &&
      !(item.source === "live" && item.assetId === assetId),
  );

  return [next, ...withoutAssetLive];
}
