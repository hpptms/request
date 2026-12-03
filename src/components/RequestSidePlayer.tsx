import { useEffect, useRef, useState } from "react";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import ThumbDownAltIcon from "@mui/icons-material/ThumbDownAlt";
import ThumbUpAltIcon from "@mui/icons-material/ThumbUpAlt";
import VolumeUpIcon from "@mui/icons-material/VolumeUp";
import { PlayerOverlays } from "./PlayerOverlays";
import { hasVoteStatusIncrease, increasedVoteStatus, voteStatusOf, type VoteStatus } from "../lib/voteStatus";
import { hasVoted, markVoted } from "../lib/cancelVoteStorage";
import { formatDuration } from "../lib/formatDuration";
import { loadYouTubeIframeApi } from "../lib/loadYouTubeIframeApi";
import { hasLiked, hasSuperLiked, markLiked, markSuperLiked } from "../lib/likeStorage";
import { hasSuberu, markSuberu } from "../lib/suberuStorage";
import { useUnlimitedLikes, FREE_PLAN_UNAVAILABLE, useCanSuperLike, useFreePlanRestricted } from "../lib/voteQuota";
import {
  DURATION_BADGE_DELAY_MS,
  DURATION_BADGE_VISIBLE_MS,
  NEW_REQUEST_NOTICE_MS,
  NOW_PLAYING_INTRO_MS,
  PERIODIC_STATUS_INTERVAL_MS,
  PERIODIC_STATUS_UPCOMING_COUNT,
  PERIODIC_STATUS_UPCOMING_EVERY,
  PERIODIC_STATUS_VISIBLE_MS,
  VOTE_STATUS_VISIBLE_MS,
} from "../lib/playerOverlayTiming";
import { useBroadcastOverlay } from "../lib/useBroadcastOverlay";
import { useFillerNowPlaying } from "../lib/useFillerNowPlaying";
import { useTodayTheme } from "../lib/useTodayTheme";
import { useFastForwardPacingPopups } from "../lib/useFastForwardPacingPopups";
import type { CancelVoteTier, VideoRequest } from "../types";
import { LANDSCAPE_PHONE } from "../lib/layout";
import { VoteQuotaLabel } from "./VoteQuotaChip";

interface Props {
  requests: VideoRequest[];
  likePriorityThreshold: number;
  // Ordered by ascending votes — see NowPlaying's identical use.
  cancelVoteTiers: CancelVoteTier[];
  // Used instead of cancelVoteTiers while fastForwardActive is true — see
  // NowPlaying's identical use.
  fastForwardActive: boolean;
  fastForwardCancelVoteTiers: CancelVoteTier[];
  // Current per-video pacing target while fastForwardActive — see
  // useFastForwardPacingPopups.
  fastForwardCapSeconds: number;
  onLike: (id: string, isSuper?: boolean) => Promise<boolean>;
  onVoteCancel: (id: string) => Promise<boolean>;
  onSuberu: (id: string) => Promise<boolean>;
}

// How long after the YouTube player reports ready to check whether the
// sound-on autoplay actually started. Browsers (Safari always, Chrome
// until the visitor has interacted with the site) block autoplay with
// sound, which just leaves the player sitting unstarted — at that point
// it's retried muted (always allowed) and an unmute button is shown.
const AUTOPLAY_CHECK_DELAY_MS = 2000;
// niconico's embed ignores a plain autoplay URL flag and only starts via
// its postMessage API — see ViewerPage's NICONICO_ORIGIN comment. The
// player id must match backend/internal/niconico.PlayerID, which the
// request's embedUrl already carries.
const NICONICO_ORIGIN = "https://embed.nicovideo.jp";
const NICONICO_PLAYER_ID = "recest-viewer";
const NICONICO_COMMAND_RETRY_DELAYS_MS = [300, 1000, 2000];
// A request that's already been playing (on the server's clock) longer
// than this when it loads here — e.g. the visitor just opened the page — is
// started at that same point instead of from the beginning, so everyone
// watches in sync. Below it, the gap is just poll/load latency on a video
// that only just started, and starting from the top is better.
const JOIN_IN_PROGRESS_MIN_SECONDS = 5;

// The public request board's own video screen: shows the same title/duration
// card, new-request toast and like/bad badges as the admin ViewerPage
// player, but is otherwise completely unrelated to the queue it's just
// reflecting — no seek-guard, no cancel-vote/duration-cap enforcement, no
// auto-advance on end, and no admin auth gate. It only ever watches
// `requests` and renders whatever's currently playing; it never calls any
// queue-control API itself. Each new video autoplays: with sound where the
// browser allows it, otherwise muted with an unmute button on top (see
// AUTOPLAY_CHECK_DELAY_MS).
export function RequestSidePlayer({
  requests,
  likePriorityThreshold,
  cancelVoteTiers,
  fastForwardActive,
  fastForwardCancelVoteTiers,
  fastForwardCapSeconds,
  onLike,
  onVoteCancel,
  onSuberu,
}: Props) {
  const [introVisible, setIntroVisible] = useState(false);
  const [introContent, setIntroContent] = useState<{ title: string; channelTitle: string; videoId: string; requesterName?: string } | null>(null);
  const [durationBadgeVisible, setDurationBadgeVisible] = useState(false);
  const [durationBadgeSeconds, setDurationBadgeSeconds] = useState<number | null>(null);
  // newRequestNotice only ever updates when showing a new one (same
  // pattern as introContent/introVisible above) — newRequestVisible alone
  // drives the Slide in/out, so the exit animation still shows the same
  // title/color it just displayed instead of flashing back to the default
  // color as content briefly went null mid-animation.
  const [newRequestVisible, setNewRequestVisible] = useState(false);
  const [newRequestNotice, setNewRequestNotice] = useState<{ id: string; title: string; videoId: string } | null>(null);
  const [voteStatusVisible, setVoteStatusVisible] = useState(false);
  const [voteStatusContent, setVoteStatusContent] = useState<VoteStatus | null>(null);
  // Same periodic status (remaining time + queue count + next few queued
  // videos) as ViewerPage — see the effects next to readPeriodicStatusRef.
  const [periodicStatusVisible, setPeriodicStatusVisible] = useState(false);
  const [periodicStatus, setPeriodicStatus] = useState<{
    remainingSeconds: number | null;
    queueCount: number;
    upcoming: { id: string; title: string; thumbnailUrl: string }[];
  } | null>(null);
  const broadcastState = useBroadcastOverlay();
  const todayThemes = useTodayTheme();

  // Which request's title/duration card has already been shown, so a poll
  // that just re-confirms the same one playing doesn't replay the intro.
  const loadedRequestIdRef = useRef<string | null>(null);
  const introHideTimerRef = useRef<number | null>(null);
  const durationBadgeShowTimerRef = useRef<number | null>(null);
  const durationBadgeHideTimerRef = useRef<number | null>(null);
  // Seeded on the first poll only, so the pre-existing backlog on page load
  // doesn't fire a notice per request — see ViewerPage's identical pattern.
  const knownRequestIdsRef = useRef<Set<string> | null>(null);
  const newRequestQueueRef = useRef<{ id: string; title: string; videoId: string }[]>([]);
  const newRequestTimerRef = useRef<number | null>(null);
  const lastShownVoteCountsRef = useRef<(VoteStatus & { id: string }) | null>(null);
  const voteStatusHideTimerRef = useRef<number | null>(null);
  const periodicStatusHideTimerRef = useRef<number | null>(null);

  const nowPlaying = requests.find((r) => r.status === "playing") ?? null;
  const nowPlayingId = nowPlaying?.id ?? null;
  const nowPlayingPlatform = nowPlaying?.platform ?? null;

  // With no request playing, the server's filler track (its admin playlist
  // or a Top 100 fallback — see useFillerNowPlaying) plays instead, at the
  // same point as on every other player.
  const { filler, reportEnded: reportFillerEnded } = useFillerNowPlaying(!nowPlaying);
  const fillerSeq = filler?.seq ?? null;
  const fillerVideoId = filler?.videoId ?? null;
  // Read (not depended on) by the load effect, same as nowPlayingElapsedRef.
  const fillerRef = useRef(filler);
  fillerRef.current = filler;
  // The player's event handlers are bound once, so they reach the current
  // filler play through this.
  const onFillerEndRef = useRef<(failed: boolean) => void>(() => {});
  onFillerEndRef.current = (failed) => {
    if (fillerSeq !== null) reportFillerEnded(fillerSeq, failed);
  };

  // niconico/vimeo only — YouTube plays in the persistent player below.
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // One YouTube player for the whole page, reused across requests via
  // loadVideoById rather than a fresh iframe per request: browsers judge
  // autoplay per media element, so a new iframe for every song meant the
  // visitor had to tap again each time, while the same player keeps
  // playing (with sound, once they've tapped once) from song to song.
  const ytHostRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YT.Player | null>(null);
  const [ytReady, setYtReady] = useState(false);
  // Set when the browser blocked sound-on autoplay for the current video:
  // "muted" = playing muted instead, "paused" = even muted play was blocked.
  const [autoplayBlocked, setAutoplayBlocked] = useState<"muted" | "paused" | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadYouTubeIframeApi().then((YTApi) => {
      const host = ytHostRef.current;
      if (cancelled || !host) return;
      // The API replaces this element with its iframe, so it's created
      // here rather than rendered by React.
      const target = document.createElement("div");
      host.appendChild(target);
      ytPlayerRef.current = new YTApi.Player(target, {
        width: "100%",
        height: "100%",
        playerVars: { autoplay: 1, controls: 0, rel: 0, playsinline: 1, modestbranding: 1, cc_load_policy: 0 },
        events: {
          onReady: () => {
            if (!cancelled) setYtReady(true);
          },
          onStateChange: (event) => {
            // Playing unmuted (e.g. the visitor pressed YouTube's own play
            // button or unmuted via its controls) clears the prompt.
            if (event.data === YTApi.PlayerState.PLAYING && !event.target.isMuted()) setAutoplayBlocked(null);
            if (event.data === YTApi.PlayerState.ENDED) onFillerEndRef.current(false);
          },
          onError: () => onFillerEndRef.current(true),
        },
      });
    });
    return () => {
      cancelled = true;
      ytPlayerRef.current?.destroy();
      ytPlayerRef.current = null;
      setYtReady(false);
    };
  }, []);

  const ytVideoId = nowPlaying
    ? nowPlayingPlatform === "youtube"
      ? nowPlaying.videoId
      : null
    : fillerVideoId;
  const ytStartSeconds = nowPlaying?.startSeconds;
  const ytEndSeconds = nowPlaying?.endSeconds;
  // Read (not depended on) by the load effect below, so each poll's fresh
  // elapsedSeconds doesn't reload the video.
  const nowPlayingElapsedRef = useRef<number | undefined>(undefined);
  nowPlayingElapsedRef.current = nowPlaying?.elapsedSeconds;

  // Loads each new YouTube request into the persistent player, then checks
  // AUTOPLAY_CHECK_DELAY_MS later whether it actually started — if not, the
  // browser blocked sound-on autoplay, so retry muted.
  useEffect(() => {
    const player = ytPlayerRef.current;
    if (!ytReady || !player) return;
    if (!ytVideoId) {
      player.stopVideo();
      setAutoplayBlocked(null);
      return;
    }
    if (nowPlayingId) {
      let startSeconds = ytStartSeconds;
      const elapsed = nowPlayingElapsedRef.current;
      if (elapsed !== undefined && elapsed >= JOIN_IN_PROGRESS_MIN_SECONDS) {
        const joinAt = (ytStartSeconds ?? 0) + elapsed;
        if (!ytEndSeconds || joinAt < ytEndSeconds) startSeconds = joinAt;
      }
      player.loadVideoById({ videoId: ytVideoId, startSeconds, endSeconds: ytEndSeconds });
    } else {
      // Filler: join at the server's position (a playlist track resumed
      // after a request interrupted it can start well past 0, too).
      const position = fillerRef.current?.positionSeconds ?? 0;
      player.loadVideoById({ videoId: ytVideoId, startSeconds: position >= JOIN_IN_PROGRESS_MIN_SECONDS ? position : 0 });
    }
    const isPlaying = () => {
      const state = player.getPlayerState();
      return state === YT.PlayerState.PLAYING || state === YT.PlayerState.BUFFERING;
    };
    let retryTimer: number | null = null;
    const checkTimer = window.setTimeout(() => {
      if (isPlaying()) {
        setAutoplayBlocked(player.isMuted() ? "muted" : null);
        return;
      }
      player.mute();
      player.playVideo();
      retryTimer = window.setTimeout(() => {
        setAutoplayBlocked(isPlaying() ? "muted" : "paused");
      }, AUTOPLAY_CHECK_DELAY_MS);
    }, AUTOPLAY_CHECK_DELAY_MS);
    return () => {
      window.clearTimeout(checkTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
    // nowPlayingId (not just ytVideoId) so re-requesting the same video
    // still restarts it.
  }, [ytReady, nowPlayingId, ytVideoId, ytStartSeconds, ytEndSeconds, fillerSeq]);

  const handleUnmuteClick = () => {
    const player = ytPlayerRef.current;
    if (!player) return;
    player.unMute();
    player.playVideo();
    setAutoplayBlocked(null);
  };

  const sendNiconicoPlayCommand = (requestId: string) => {
    for (const delay of NICONICO_COMMAND_RETRY_DELAYS_MS) {
      window.setTimeout(() => {
        const win = iframeRef.current?.contentWindow;
        if (!win || iframeRef.current?.dataset.requestId !== requestId) return;
        const post = (eventName: string, data?: unknown) =>
          win.postMessage({ sourceConnectorType: 1, playerId: NICONICO_PLAYER_ID, eventName, data }, NICONICO_ORIGIN);
        post("play");
        post("mute", { mute: false });
        post("volumeChange", { volume: 1 });
      }, delay);
    }
  };

  const { scheduledVisible, scheduledSeconds, oneMinuteLeftVisible } = useFastForwardPacingPopups(
    nowPlaying?.id ?? null,
    fastForwardActive,
    fastForwardCapSeconds,
  );

  // Like/bad buttons overlaid on the video itself — same storage-backed
  // "already voted" tracking as NowPlaying/QueueList's buttons.
  const [liking, setLiking] = useState(false);
  const [voting, setVoting] = useState(false);
  const unlimitedLikes = useUnlimitedLikes();
  const liked = !unlimitedLikes && nowPlaying !== null && hasLiked(nowPlaying.id);
  const superLiked = !unlimitedLikes && nowPlaying !== null && hasSuperLiked(nowPlaying.id);
  const freeRestricted = useFreePlanRestricted();
  const canSuperLike = useCanSuperLike();
  const voted = !unlimitedLikes && nowPlaying !== null && hasVoted(nowPlaying.id);
  const [suberuPressing, setSuberuPressing] = useState(false);
  const suberuPressed = nowPlaying !== null && hasSuberu(nowPlaying.id);
  const activeTiers = fastForwardActive ? fastForwardCancelVoteTiers : cancelVoteTiers;
  const nextTier = nowPlaying
    ? (activeTiers.find((tier) => nowPlaying.cancelVotes < tier.votes) ?? activeTiers[activeTiers.length - 1])
    : null;

  const handleLikeClick = async () => {
    if (!nowPlaying) return;
    setLiking(true);
    try {
      if (await onLike(nowPlaying.id)) markLiked(nowPlaying.id);
    } finally {
      setLiking(false);
    }
  };

  const handleSuperLikeClick = async () => {
    if (!nowPlaying) return;
    setLiking(true);
    try {
      if (await onLike(nowPlaying.id, true)) markSuperLiked(nowPlaying.id);
    } finally {
      setLiking(false);
    }
  };

  const handleVoteClick = async () => {
    if (!nowPlaying) return;
    setVoting(true);
    try {
      if (await onVoteCancel(nowPlaying.id)) markVoted(nowPlaying.id);
    } finally {
      setVoting(false);
    }
  };

  const handleSuberuClick = async () => {
    if (!nowPlaying) return;
    setSuberuPressing(true);
    try {
      if (await onSuberu(nowPlaying.id)) markSuberu(nowPlaying.id);
    } finally {
      setSuberuPressing(false);
    }
  };

  const showVoteStatus = (status: VoteStatus) => {
    if (voteStatusHideTimerRef.current !== null) window.clearTimeout(voteStatusHideTimerRef.current);
    setVoteStatusContent(status);
    setVoteStatusVisible(true);
    voteStatusHideTimerRef.current = window.setTimeout(() => {
      setVoteStatusVisible(false);
      voteStatusHideTimerRef.current = null;
    }, VOTE_STATUS_VISIBLE_MS);
  };

  const showNextNewRequestNotice = () => {
    if (newRequestTimerRef.current !== null) return;
    const next = newRequestQueueRef.current.shift();
    if (!next) return;
    setNewRequestNotice(next);
    setNewRequestVisible(true);
    newRequestTimerRef.current = window.setTimeout(() => {
      setNewRequestVisible(false);
      newRequestTimerRef.current = null;
      showNextNewRequestNotice();
    }, NEW_REQUEST_NOTICE_MS);
  };

  // New-request toast.
  useEffect(() => {
    const currentIds = new Set(requests.map((r) => r.id));
    if (knownRequestIdsRef.current === null) {
      knownRequestIdsRef.current = currentIds;
      return;
    }
    const known = knownRequestIdsRef.current;
    for (const r of requests) {
      if (!known.has(r.id)) {
        newRequestQueueRef.current.push({ id: r.id, title: r.title, videoId: r.videoId });
      }
    }
    knownRequestIdsRef.current = currentIds;
    showNextNewRequestNotice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requests]);

  // Title/duration intro card: fires whenever a different request starts
  // playing. Unlike ViewerPage, durationSeconds comes straight off the
  // request instead of a live player instance.
  useEffect(() => {
    if (!nowPlaying) {
      loadedRequestIdRef.current = null;
      return;
    }
    if (loadedRequestIdRef.current === nowPlaying.id) return;
    loadedRequestIdRef.current = nowPlaying.id;

    if (introHideTimerRef.current !== null) window.clearTimeout(introHideTimerRef.current);
    if (durationBadgeShowTimerRef.current !== null) window.clearTimeout(durationBadgeShowTimerRef.current);
    if (durationBadgeHideTimerRef.current !== null) window.clearTimeout(durationBadgeHideTimerRef.current);
    setDurationBadgeVisible(false);
    if (periodicStatusHideTimerRef.current !== null) {
      window.clearTimeout(periodicStatusHideTimerRef.current);
      periodicStatusHideTimerRef.current = null;
    }
    setPeriodicStatusVisible(false);

    setIntroContent({
      title: nowPlaying.title,
      channelTitle: nowPlaying.channelTitle,
      videoId: nowPlaying.videoId,
      requesterName: nowPlaying.requesterName,
    });
    setIntroVisible(true);
    introHideTimerRef.current = window.setTimeout(() => {
      setIntroVisible(false);
      introHideTimerRef.current = null;
    }, NOW_PLAYING_INTRO_MS);

    const duration = nowPlaying.durationSeconds;
    if (duration) {
      durationBadgeShowTimerRef.current = window.setTimeout(() => {
        durationBadgeShowTimerRef.current = null;
        setDurationBadgeSeconds(duration);
        setDurationBadgeVisible(true);
        durationBadgeHideTimerRef.current = window.setTimeout(() => {
          setDurationBadgeVisible(false);
          durationBadgeHideTimerRef.current = null;
        }, DURATION_BADGE_VISIBLE_MS);
      }, DURATION_BADGE_DELAY_MS);
    }
  }, [nowPlaying]);

  // Title card for each new filler track, like a request's (no requester).
  useEffect(() => {
    const current = fillerRef.current;
    if (fillerSeq === null || !current) return;
    if (introHideTimerRef.current !== null) window.clearTimeout(introHideTimerRef.current);
    setIntroContent({ title: current.title, channelTitle: current.channelTitle, videoId: current.videoId });
    setIntroVisible(true);
    introHideTimerRef.current = window.setTimeout(() => {
      setIntroVisible(false);
      introHideTimerRef.current = null;
    }, NOW_PLAYING_INTRO_MS);
  }, [fillerSeq]);

  // Vote-status badge: shown on start (if already non-zero) and again on
  // every increase while the same request keeps playing.
  useEffect(() => {
    if (!nowPlaying) return;
    const last = lastShownVoteCountsRef.current;
    const status = voteStatusOf(nowPlaying);
    if (!last || last.id !== nowPlaying.id) {
      lastShownVoteCountsRef.current = { id: nowPlaying.id, ...status };
      if (status.likes > 0 || status.suberu > 0) {
        showVoteStatus(status);
      }
      return;
    }
    if (hasVoteStatusIncrease(last, status)) {
      lastShownVoteCountsRef.current = { id: nowPlaying.id, ...status };
      showVoteStatus(increasedVoteStatus(last, status));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nowPlaying]);

  // Remaining time of whatever's playing. Only known for YouTube (read off
  // the player itself); niconico/vimeo are a plain <iframe> with no time
  // access, so the remaining-time chip is just left out for them.
  const computeRemainingSeconds = (): number | null => {
    if (!nowPlaying || nowPlaying.platform !== "youtube") return null;
    const player = ytPlayerRef.current;
    if (!player || !ytReady) return null;
    const now = player.getCurrentTime();
    const duration = player.getDuration();
    if (typeof now !== "number" || !Number.isFinite(now) || typeof duration !== "number" || !(duration > 0)) return null;
    const end = nowPlaying.endSeconds ? Math.min(nowPlaying.endSeconds, duration) : duration;
    return Math.max(0, end - now);
  };

  // Re-assigned every render so the interval effects below always read the
  // latest requests without re-arming themselves.
  const pendingList = requests.filter((r) => r.status === "pending");
  const readPeriodicStatusRef = useRef(() => ({
    remainingSeconds: null as number | null,
    queueCount: 0,
    upcoming: [] as { id: string; title: string; thumbnailUrl: string }[],
  }));
  // Which periodic status this is (0-based) — the upcoming list is only
  // included on every PERIODIC_STATUS_UPCOMING_EVERY-th one.
  const periodicStatusCountRef = useRef(0);
  const periodicStatusShowUpcomingRef = useRef(false);
  readPeriodicStatusRef.current = () => ({
    remainingSeconds: computeRemainingSeconds(),
    queueCount: pendingList.length,
    upcoming: periodicStatusShowUpcomingRef.current
      ? pendingList
          .slice(0, PERIODIC_STATUS_UPCOMING_COUNT)
          .map((r) => ({ id: r.id, title: r.title, thumbnailUrl: r.thumbnailUrl }))
      : [],
  });

  // Every PERIODIC_STATUS_INTERVAL_MS, show the periodic status for
  // PERIODIC_STATUS_VISIBLE_MS — skipped while the duration badge (same
  // spot) is up or about to be. Same as ViewerPage's.
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (durationBadgeShowTimerRef.current !== null || durationBadgeHideTimerRef.current !== null) return;
      if (periodicStatusHideTimerRef.current !== null) window.clearTimeout(periodicStatusHideTimerRef.current);
      periodicStatusShowUpcomingRef.current = periodicStatusCountRef.current % PERIODIC_STATUS_UPCOMING_EVERY === 0;
      periodicStatusCountRef.current += 1;
      setPeriodicStatus(readPeriodicStatusRef.current());
      setPeriodicStatusVisible(true);
      periodicStatusHideTimerRef.current = window.setTimeout(() => {
        setPeriodicStatusVisible(false);
        periodicStatusHideTimerRef.current = null;
      }, PERIODIC_STATUS_VISIBLE_MS);
    }, PERIODIC_STATUS_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, []);

  // Count the remaining time down live while the periodic status is shown.
  useEffect(() => {
    if (!periodicStatusVisible) return;
    const interval = window.setInterval(() => setPeriodicStatus(readPeriodicStatusRef.current()), 1000);
    return () => window.clearInterval(interval);
  }, [periodicStatusVisible]);

  useEffect(() => {
    return () => {
      if (introHideTimerRef.current !== null) window.clearTimeout(introHideTimerRef.current);
      if (durationBadgeShowTimerRef.current !== null) window.clearTimeout(durationBadgeShowTimerRef.current);
      if (durationBadgeHideTimerRef.current !== null) window.clearTimeout(durationBadgeHideTimerRef.current);
      if (newRequestTimerRef.current !== null) window.clearTimeout(newRequestTimerRef.current);
      if (voteStatusHideTimerRef.current !== null) window.clearTimeout(voteStatusHideTimerRef.current);
      if (periodicStatusHideTimerRef.current !== null) window.clearTimeout(periodicStatusHideTimerRef.current);
    };
  }, []);

  return (
    <Box
      sx={{
        position: "relative",
        width: "100%",
        // Fills whatever the parent layout gives it (PlayPage sizes this to
        // dominate the screen) instead of a fixed aspect ratio, matching how
        // ViewerPage's own OBS video box is sized.
        // Phones (portrait): a 16:9 box instead of a fixed share of the
        // screen — 56vh left big black bars above/below the video on a tall
        // phone — capped so the queue and request bar keep some room.
        height: { xs: "auto", md: "100%" },
        aspectRatio: { xs: "16 / 9", md: "auto" },
        maxHeight: { xs: "55dvh", md: "none" },
        // Sideways phone: fill the (short) side-by-side column instead.
        [LANDSCAPE_PHONE]: { height: "100%", aspectRatio: "auto", maxHeight: "none" },
        bgcolor: "black",
        overflow: "hidden",
      }}
    >
      <Box
        ref={ytHostRef}
        sx={{
          position: "absolute",
          inset: 0,
          display: ytVideoId ? "block" : "none",
          "& iframe": { width: "100%", height: "100%", border: 0 },
        }}
      />
      {nowPlaying && nowPlaying.platform !== "youtube" ? (
        <Box
          component="iframe"
          key={nowPlaying.id}
          ref={iframeRef}
          data-request-id={nowPlaying.id}
          src={nowPlaying.embedUrl}
          onLoad={nowPlaying.platform === "niconico" ? () => sendNiconicoPlayCommand(nowPlaying.id) : undefined}
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          allowFullScreen
          sx={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }}
        />
      ) : !nowPlaying && !fillerVideoId ? (
        <Box sx={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <Typography sx={{ color: "grey.500" }}>再生中の動画はありません</Typography>
        </Box>
      ) : null}

      <PlayerOverlays
        introVisible={introVisible}
        introContent={introContent}
        todayThemes={todayThemes}
        durationBadgeVisible={durationBadgeVisible}
        durationBadgeSeconds={durationBadgeSeconds}
        periodicStatusVisible={periodicStatusVisible}
        periodicStatus={periodicStatus}
        newRequestVisible={newRequestVisible}
        newRequestNotice={newRequestNotice}
        voteStatusVisible={voteStatusVisible}
        voteStatusContent={voteStatusContent}
        broadcastState={broadcastState}
        scheduledVisible={scheduledVisible}
        scheduledSeconds={scheduledSeconds}
        oneMinuteLeftVisible={oneMinuteLeftVisible}
      />

      {autoplayBlocked && ytVideoId && (
        <Box sx={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", pointerEvents: "none", zIndex: 2 }}>
          <Button
            variant="contained"
            startIcon={<VolumeUpIcon />}
            onClick={handleUnmuteClick}
            sx={{
              pointerEvents: "auto",
              minHeight: 44,
              bgcolor: "rgba(0,0,0,0.75)",
              color: "white",
              "&:hover": { bgcolor: "rgba(0,0,0,0.9)" },
            }}
          >
            {autoplayBlocked === "muted" ? "タップして音声をON" : "タップして再生"}
          </Button>
        </Box>
      )}

      {/* Vertically centered on the right edge (Shorts/Reels-style reaction
          rail) so these permanent controls never collide with the title
          card (bottom-center) or the toast/vote-status popups (top-center) —
          both of which can grow fairly wide/tall on top of a phone-sized
          video. */}
      {nowPlaying && (
        <Stack
          direction="column"
          spacing={{ xs: 1, sm: 1.5 }}
          sx={{ position: "absolute", right: { xs: 8, sm: 12 }, top: "50%", transform: "translateY(-50%)", zIndex: 1 }}
        >
          <Tooltip describeChild title={liked ? "いいね済み" : `いいね (${nowPlaying.likes}/${likePriorityThreshold}で優先再生)`}>
            <span>
              {/* minHeight/minWidth keep this at (or above) the ~44px touch
                  target Apple/Google guidelines recommend, even though the
                  visual size stays compact — MUI's own "small" padding
                  alone falls short of that on a phone. */}
              <Button
                variant="contained"
                size="small"
                startIcon={<ThumbUpAltIcon />}
                aria-label={`いいね ${nowPlaying.likes}`}
                onClick={handleLikeClick}
                disabled={liking || liked}
                sx={{
                  minWidth: 44,
                  minHeight: 44,
                  px: 1.5,
                  bgcolor: liked ? "primary.main" : "rgba(0,0,0,0.6)",
                  color: "white",
                  "&:hover": { bgcolor: liked ? "primary.main" : "rgba(0,0,0,0.75)" },
                  "&.Mui-disabled": { color: "white", opacity: liked ? 1 : 0.5 },
                }}
              >
                {nowPlaying.likes}
              </Button>
            </span>
          </Tooltip>
          <Tooltip describeChild title={superLiked ? "超いいね済み" : !canSuperLike ? FREE_PLAN_UNAVAILABLE : "超いいね"}>
            <span>
              <Button
                variant="contained"
                size="small"
                onClick={handleSuperLikeClick}
                disabled={liking || superLiked || !canSuperLike}
                sx={{
                  minWidth: 44,
                  minHeight: 44,
                  px: 1.5,
                  fontSize: "1.25rem",
                  bgcolor: superLiked ? "primary.main" : "rgba(0,0,0,0.6)",
                  color: "white",
                  "&:hover": { bgcolor: superLiked ? "primary.main" : "rgba(0,0,0,0.75)" },
                  "&.Mui-disabled": { color: "white", opacity: superLiked ? 1 : 0.5 },
                }}
              >
                😍
              </Button>
            </span>
          </Tooltip>
          <Tooltip
            describeChild
            title={
              voted
                ? "投票済み"
                : freeRestricted
                  ? FREE_PLAN_UNAVAILABLE
                  : `${nextTier ? formatDuration(nextTier.capSeconds) : ""}に短縮へ投票`
            }
          >
            <span>
              <Button
                variant="contained"
                size="small"
                color="error"
                onClick={handleVoteClick}
                disabled={voting || voted || freeRestricted}
                aria-label="短縮に投票"
                sx={{
                  minWidth: 44,
                  minHeight: 44,
                  px: 1.5,
                  bgcolor: voted ? "rgba(255,255,255,0.2)" : undefined,
                  color: "white",
                  "&.Mui-disabled": { color: "white", opacity: voted ? 1 : 0.5 },
                }}
              >
                <ThumbDownAltIcon />
              </Button>
            </span>
          </Tooltip>
          <Tooltip describeChild title={suberuPressed ? "スベってる済み" : freeRestricted ? FREE_PLAN_UNAVAILABLE : "スベってる"}>
            <span>
              <Button
                variant="contained"
                size="small"
                onClick={handleSuberuClick}
                disabled={suberuPressing || suberuPressed || freeRestricted}
                sx={{
                  minWidth: 44,
                  minHeight: 44,
                  px: 1.5,
                  fontSize: "1.25rem",
                  bgcolor: suberuPressed ? "rgba(255,255,255,0.2)" : "rgba(0,0,0,0.6)",
                  color: "white",
                  "&:hover": { bgcolor: "rgba(0,0,0,0.75)" },
                  "&.Mui-disabled": { color: "white", opacity: suberuPressed ? 1 : 0.5 },
                }}
              >
                😒
              </Button>
            </span>
          </Tooltip>
          <VoteQuotaLabel light compact />
        </Stack>
      )}
    </Box>
  );
}
