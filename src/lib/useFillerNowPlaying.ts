import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { FillerNowPlaying } from "../types";
import { visibleInterval } from "./visibleInterval";

const POLL_INTERVAL_MS = 3000;

// What the server says is playing while the request queue is empty (its
// admin playlist, or a Top 100 fallback track — see backend
// internal/filler), so every player shows the same track at the same
// position. Only polls while enabled (i.e. while no request is playing);
// null while disabled, before the first answer, or when the server has
// nothing yet. `failed` is set while the last poll errored (e.g. an older
// backend without /api/filler), so a caller can fall back to picking its
// own track.
export function useFillerNowPlaying(enabled: boolean) {
  const [filler, setFiller] = useState<FillerNowPlaying | null>(null);
  const [failed, setFailed] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const { nowPlaying } = await api.getFiller();
      setFiller((prev) =>
        // Keep the same object while it's the same play, so consumers
        // keyed on it don't re-run every poll.
        prev && nowPlaying && prev.seq === nowPlaying.seq && prev.durationSeconds === nowPlaying.durationSeconds
          ? prev
          : nowPlaying,
      );
      setFailed(false);
    } catch {
      // Keep the last known state; the next poll retries.
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const stop = visibleInterval(() => void refresh(), POLL_INTERVAL_MS);
    return () => {
      stop();
      // A play from before a request interrupted it is stale by the time
      // the queue empties again — don't briefly reload it then.
      setFiller(null);
      setFailed(false);
    };
  }, [enabled, refresh]);

  // The server only reports a track's end (ReportEnded) when it's still the
  // current play and has run long enough to be plausible; either way, fetch
  // what's playing now straight away rather than waiting for the next poll.
  const reportEnded = useCallback(
    (seq: number, failed = false) => {
      api
        .reportFillerEnded(seq, failed)
        .catch(() => {})
        .finally(() => void refresh());
    },
    [refresh],
  );

  return { filler: enabled ? filler : null, failed: enabled && failed, reportEnded };
}
