import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import Box from "@mui/material/Box";
import Button from "@mui/material/Button";
import Chip from "@mui/material/Chip";
import CircularProgress from "@mui/material/CircularProgress";
import Stack from "@mui/material/Stack";
import TextField from "@mui/material/TextField";
import Typography from "@mui/material/Typography";
import AddCircleIcon from "@mui/icons-material/AddCircle";
import { api } from "../api";
import { AdminLoginForm } from "../components/AdminLoginForm";
import { PlayerOverlays } from "../components/PlayerOverlays";
import { ViewerCommentOverlay } from "../components/PlayChat";
import { hasVoteStatusIncrease, increasedVoteStatus, voteStatusOf, type VoteStatus } from "../lib/voteStatus";
import { trackEvent } from "../lib/analytics";
import { FALLBACK_VIDEO_IDS, pickRandomFallbackVideoId } from "../lib/fallbackPlaylist";
import { loadYouTubeIframeApi } from "../lib/loadYouTubeIframeApi";
import { useBroadcastOverlay } from "../lib/useBroadcastOverlay";
import { useFillerNowPlaying } from "../lib/useFillerNowPlaying";
import { usePlayChat } from "../lib/usePlayChat";
import { useTodayTheme } from "../lib/useTodayTheme";
import { useFastForwardPacingPopups } from "../lib/useFastForwardPacingPopups";
import { getPlayableSeconds } from "../lib/playableSeconds";
import { useStableState } from "../lib/useStableState";
import { DEFAULT_LONG_VIDEO_FAST_FORWARD, longVideoFastForwardCap } from "../lib/longVideoMode";
import type { LongVideoFastForward } from "../lib/longVideoMode";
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
import type { CancelVoteTier, FallbackTrack, FillerNowPlaying, PlaylistTrack, VideoRequest } from "../types";

const POLL_INTERVAL_MS = 3000;
// How often this screen tells the server it's the one driving the queue —
// well inside the backend's viewerHeartbeatTimeout (20s), after which the
// server takes over advancing the queue itself.
const VIEWER_HEARTBEAT_INTERVAL_MS = 5000;
// How far the YouTube iframe overhangs its box top and bottom, so its
// title bar / bottom chrome are cropped off (see the player container).
const YT_CHROME_CROP_PX = 60;

type VideoToLoad = Parameters<YT.Player["loadVideoById"]>[0];
// How long each comment (from /play or the live streams' chats) stays in
// the bottom-left column, shown only while the admin 機能 tab's switch is on.
const VIEWER_COMMENT_MS = 15000;
// YT.PlayerState.PLAYING; the enum is only available once the IFrame API has loaded.
const PLAYER_STATE_PLAYING = 1;
// Mirrors the backend's default store.CancelVoteTiers (internal/store/store.go)
// until the real config loads.
const DEFAULT_CANCEL_VOTE_TIERS: CancelVoteTier[] = [
  { votes: 5, capSeconds: 120 },
  { votes: 10, capSeconds: 90 },
  { votes: 15, capSeconds: 60 },
  { votes: 20, capSeconds: 30 },
];
// Mirrors the backend's default store.FastForwardCancelVoteTiers
// (internal/store/store.go) until the real config loads.
const DEFAULT_FAST_FORWARD_CANCEL_VOTE_TIERS: CancelVoteTier[] = [
  { votes: 5, capSeconds: 60 },
  { votes: 10, capSeconds: 30 },
];
const SHORTENED_PLAYBACK_SECONDS = 60; // 1:00
// finishRequest's ErrTooSoon after a *natural* end is usually just a hair's
// breadth short of the floor — most visibly during backlog fast-forward,
// where store.playbackFloorLocked relaxes the floor down to the video's own
// DurationSeconds specifically so it's accepted on this first natural end;
// a few seconds of client/server clock or network skew can still land just
// under that exact line. Retrying quietly a few times first (player left
// alone, nothing visibly restarts) absorbs that without the viewer ever
// seeing a replay; only once these are exhausted does advanceQueue fall
// back to actually looping the video to fill a floor that's genuinely much
// longer than it (see advanceQueue's own comment).
const ENDED_RETRY_DELAY_MS = 400;
const ENDED_MAX_QUICK_RETRIES = 5;
// Non-YouTube platforms (niconico/vimeo) have no ended/error event this
// screen can listen for, so their queue advance is a plain timer instead:
// NON_YOUTUBE_DEFAULT_DURATION_SECONDS when the platform didn't report a
// duration, capped at NON_YOUTUBE_MAX_DURATION_SECONDS either way so one
// long video can't hog the queue. Never allowed below
// SHORTENED_PLAYBACK_SECONDS, which mirrors the backend's default
// MinPlaybackBeforeFinish floor — otherwise the timer could fire before
// the server will actually accept finishRequest.
const NON_YOUTUBE_DEFAULT_DURATION_SECONDS = 300; // 5 min
const NON_YOUTUBE_MAX_DURATION_SECONDS = 600; // 10 min

// niconico's embed doesn't honor a plain ?autoplay=1 query flag (confirmed
// by inspecting its server-rendered config — the flag is silently
// ignored); autoplay only works through its postMessage-based "external
// player API" (jsapi=1 in the embed URL — see the backend's niconico
// package), which requires explicitly posting a {eventName:"play"}
// command once the player has loaded. NICONICO_PLAYER_ID must match the
// playerId= the backend put in the embed URL, or the player's
// origin/playerId check silently rejects the command.
const NICONICO_ORIGIN = "https://embed.nicovideo.jp";
const NICONICO_PLAYER_ID = "recest-viewer";
// How many times (and how far apart) to (re-)send the play/unmute
// commands after the iframe's onLoad fires — the player's own JS bundle
// needs a moment to bootstrap and wire up its message listener after the
// surrounding HTML document finishes loading, so a single immediate
// attempt isn't reliable; sending "play" to an already-playing video is a
// harmless no-op.
const NICONICO_COMMAND_RETRY_DELAYS_MS = [300, 1000, 2000];

// Gatekeeper for /viewer: the actual YouTube playback only ever loads inside
// an authenticated admin session (see the OBS setup note in AuthenticatedViewerPage's
// comment below), so nobody who merely finds/guesses the URL can reach the
// live iframe and mess with playback (seeking, pausing, etc.) for everyone
// watching the stream. Requesting/liking/cancel-voting stays open to
// everyone via the public board page (/) — this gate is only about who can
// load the actual player.
function ViewerPage() {
  const [checkingSession, setCheckingSession] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);

  const checkSession = useCallback(async () => {
    try {
      const { authenticated } = await api.adminSession();
      setAuthenticated(authenticated);
    } catch {
      setAuthenticated(false);
    } finally {
      setCheckingSession(false);
    }
  }, []);

  useEffect(() => {
    checkSession();
  }, [checkSession]);

  if (checkingSession) {
    return (
      <Box sx={{ position: "fixed", inset: 0, bgcolor: "black", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <CircularProgress sx={{ color: "white" }} />
      </Box>
    );
  }

  return authenticated ? (
    <AuthenticatedViewerPage onSessionExpired={() => setAuthenticated(false)} />
  ) : (
    <AdminLoginForm onLoggedIn={() => setAuthenticated(true)} />
  );
}

// The OBS capture screen: video on the left (4), a live queue with cancel
// voting on the right (1), and a request bar along the bottom. It plays
// whatever the queue says is current, auto-advances when a video ends, and
// fills silence with the admin's playlist (or, failing that, a random
// fallback video) when nothing is queued.
//
// Only rendered once ViewerPage above has confirmed an admin session, so set
// OBS's Browser Source to this URL and use its "Interact" option to log in
// once — the session cookie then persists for that source.
function AuthenticatedViewerPage({ onSessionExpired }: { onSessionExpired: () => void }) {
  const [searchParams] = useSearchParams();
  // ?solo=1 : OBSキャプチャ用に入力欄も隠す(キューは常に非表示、動画は常に
  // フルサイズ — 下のvideo Boxのflexとキュー表示の削除を参照)。
  const solo = searchParams.get("solo") === "1";
  const [requests, setRequests] = useState<VideoRequest[]>([]);
  const [cancelVoteTiers, setCancelVoteTiers] = useState<CancelVoteTier[]>(DEFAULT_CANCEL_VOTE_TIERS);
  // Backlog fast-forward mode (see AppConfig.fastForwardActive): re-polled
  // periodically, not just fetched once, since it's expected to flip on/off
  // while this screen stays open for hours at a time.
  const [fastForwardActive, setFastForwardActive] = useState(false);
  const [fastForwardCapSeconds, setFastForwardCapSeconds] = useState(60);
  // Added to fastForwardCapSeconds per like on the playing request — see
  // AppConfig.fastForwardPerLikeSeconds.
  const [fastForwardPerLikeSeconds, setFastForwardPerLikeSeconds] = useState(0);
  // See AppConfig.fastForwardJoinSeconds.
  const [fastForwardJoinSeconds, setFastForwardJoinSeconds] = useState(120);
  // Used instead of cancelVoteTiers while fastForwardActive is true — see
  // AppConfig.fastForwardCancelVoteTiers.
  const [fastForwardCancelVoteTiers, setFastForwardCancelVoteTiers] = useState<CancelVoteTier[]>(
    DEFAULT_FAST_FORWARD_CANCEL_VOTE_TIERS,
  );
  // 長い動画の短縮(see AppConfig.durationLimitThresholdSeconds): 0はオフ。
  const [durationLimitThresholdSeconds, setDurationLimitThresholdSeconds] = useState(0);
  const [durationLimitCapSeconds, setDurationLimitCapSeconds] = useState(30);
  // 長い動画もOKモードの時短ルール (see AppConfig.longVideoModeActive).
  const [longVideoFastForward, setLongVideoFastForward] = useStableState<LongVideoFastForward>(
    DEFAULT_LONG_VIDEO_FAST_FORWARD,
  );
  // "2分でリクエスト" cap (see AppConfig.twoMinuteRequestCapSeconds).
  const [twoMinuteRequestCapSeconds, setTwoMinuteRequestCapSeconds] = useState(120);
  // Always true: this screen auto-starts as soon as it's opened, no click
  // needed (see the player-creation effect below for the autoplay-with-sound
  // caveat that implies). Kept as a named constant (rather than removing it
  // outright) since every effect below still gates on it.
  const started = true;
  const [playerReady, setPlayerReady] = useState(false);
  const [isFallbackPlaying, setIsFallbackPlaying] = useState(false);
  // Non-null while a non-YouTube request (niconico/vimeo) is the
  // current target: shown as a plain <iframe> layered over the YouTube
  // player element instead of driving it. Filler (playlist/fallback) is
  // always YouTube, so this is only ever set for a real request.
  const [nonYouTubeEmbedUrl, setNonYouTubeEmbedUrl] = useState<string | null>(null);
  // Music-program-style title card, shown for NOW_PLAYING_INTRO_MS whenever
  // a new video (request or filler) starts. introContent only ever updates
  // when showing a new one — introVisible drives the Zoom pop in/out so the
  // exit animation still has the right title to fade away with.
  const [introVisible, setIntroVisible] = useState(false);
  const [introContent, setIntroContent] = useState<{ title: string; channelTitle: string; videoId: string; requesterName?: string } | null>(null);
  // Duration badge, shown DURATION_BADGE_VISIBLE_MS starting
  // DURATION_BADGE_DELAY_MS after a video starts (same lagging-content
  // pattern as the intro card above).
  const [durationBadgeVisible, setDurationBadgeVisible] = useState(false);
  const [durationBadgeSeconds, setDurationBadgeSeconds] = useState<number | null>(null);
  // Every PERIODIC_STATUS_INTERVAL_MS, the playing video's remaining time and
  // the queued-request count show for PERIODIC_STATUS_VISIBLE_MS in the
  // duration badge's spot (skipped while that badge is up) — see the
  // effects next to readPeriodicStatusRef.
  const [periodicStatusVisible, setPeriodicStatusVisible] = useState(false);
  const [periodicStatus, setPeriodicStatus] = useState<{
    remainingSeconds: number | null;
    queueCount: number;
    upcoming: { id: string; title: string; thumbnailUrl: string }[];
  } | null>(null);
  // New-request toast (feature: notify every time someone adds a request).
  // One at a time, oldest first — see enqueueNewRequestNotice.
  // newRequestNotice only ever updates when showing a new one (same
  // pattern as introContent/introVisible above) — newRequestVisible alone
  // drives the Slide in/out, so the exit animation still shows the same
  // title/color it just displayed instead of flashing back to the default
  // color as content briefly went null mid-animation.
  const [newRequestVisible, setNewRequestVisible] = useState(false);
  const [newRequestNotice, setNewRequestNotice] = useState<{ id: string; title: string; videoId: string } | null>(null);
  // Vote-status badge (😊 likes / 😒 スベってる) for the currently
  // playing real request: shown as soon as it starts if it already has any
  // votes, and again every time either count goes up while it's still
  // playing — see the effect watching `requests` for lastShownVoteCountsRef.
  const [voteStatusVisible, setVoteStatusVisible] = useState(false);
  const [voteStatusContent, setVoteStatusContent] = useState<VoteStatus | null>(null);
  const broadcastState = useBroadcastOverlay();
  // The server's filler play (see useFillerNowPlaying) — the same track
  // every public player shows while nothing is requested. Assigned below,
  // once target is known; read by playFiller/advanceQueue.
  const serverFillerRef = useRef<FillerNowPlaying | null>(null);
  const reportFillerEndedRef = useRef<(seq: number, failed?: boolean) => void>(() => {});
  // seq of the server filler play currently loaded here, null while a
  // request (or this screen's own local filler) is loaded instead.
  const loadedFillerSeqRef = useRef<number | null>(null);
  const { lines: commentLines, viewerComments } = usePlayChat(VIEWER_COMMENT_MS);
  const todayThemes = useTodayTheme();
  const playingRequest = requests.find((r) => r.status === "playing") ?? null;
  const { scheduledVisible, scheduledSeconds, oneMinuteLeftVisible } = useFastForwardPacingPopups(
    playingRequest?.id ?? null,
    fastForwardActive,
    playingRequest?.fastForwardCutoffSeconds
      ? (longVideoFastForwardCap(playingRequest, longVideoFastForward) ?? fastForwardJoinSeconds)
      : (longVideoFastForwardCap(playingRequest, longVideoFastForward) ?? fastForwardCapSeconds) +
          fastForwardPerLikeSeconds * (playingRequest?.likes ?? 0),
  );
  const [fallbackNowPlayingId, setFallbackNowPlayingId] = useState<string | null>(null);
  // World/Japan Top 100 tracks from the backend; empty until resolved (or
  // permanently, with no YouTube API key configured), in which case the
  // static FALLBACK_VIDEO_IDS list below is used instead.
  const [fallbackTracks, setFallbackTracks] = useState<FallbackTrack[]>([]);
  // Admin-curated playlist (see AdminPage's PlaylistManagement): a plain,
  // ordered list of videos that takes priority over the World/Japan Top 100
  // fallback above whenever it's non-empty.
  const [playlistTracks, setPlaylistTracks] = useState<PlaylistTrack[]>([]);

  // The ready YouTube player (null while a fresh one is still loading —
  // see createPlayer), the one still loading, and the element they live in.
  const playerRef = useRef<YT.Player | null>(null);
  const pendingPlayerRef = useRef<YT.Player | null>(null);
  const playerHostRef = useRef<HTMLDivElement | null>(null);
  const loadedVideoIdRef = useRef<string | null>(null);
  const currentRequestIdRef = useRef<string | null>(null);
  const endedHandledRef = useRef(false);
  const claimedIdsRef = useRef<Set<string>>(new Set());
  // Mirrors fallbackTracks for the player event handlers below, which are
  // wired up once (see the `started`-only effect) and would otherwise close
  // over a stale empty list.
  const fallbackPoolRef = useRef<string[]>(FALLBACK_VIDEO_IDS);
  // Mirrors playlistTracks, for the same reason as fallbackPoolRef.
  const playlistPoolRef = useRef<PlaylistTrack[]>([]);
  // Which playlist track is "up next": preserved across interruptions so a
  // request pausing the playlist and finishing doesn't restart it from the
  // top. Cleared back to 0 only when a track finishes naturally.
  const playlistIndexRef = useRef(0);
  // How many seconds into the current playlist track playback was paused at
  // when a request interrupted it; used to resume from that point rather
  // than replaying the track from the start.
  const playlistPositionRef = useRef(0);
  // True while the currently loaded filler video is a playlistTracks entry
  // (shuffled, resumable) rather than a random fallback pick.
  const isPlaylistActiveRef = useRef(false);
  // Shuffle bag of playlist videoIds still to play this round: every track
  // plays once (in random order) before any repeats, then the bag refills
  // with a fresh shuffle. Entries the admin has since removed are dropped
  // when drawing (see nextShuffledPlaylistIndex).
  const playlistBagRef = useRef<string[]>([]);
  // False until the playlist has played at least once this session, so the
  // very first filler track is a random pick rather than always the first.
  const playlistStartedRef = useRef(false);
  // Last known-good playback position (seconds) and when it was last
  // checked, for the seek-guard effect below to tell normal playback apart
  // from someone dragging the seek bar (or skipping ahead any other way —
  // touch gesture, OS media controls, etc.) and snap straight back.
  const expectedTimeRef = useRef(0);
  const seekGuardTickRef = useRef<number | null>(null);
  // One-shot timer standing in for a non-YouTube video's ended event (see
  // nonYouTubeEmbedUrl); cleared whenever the target changes for any
  // reason so a stale timer can't fire against whatever's playing next.
  const nonYouTubeTimerRef = useRef<number | null>(null);
  // Wall-clock Date.now() when the current non-YouTube video started, used
  // by the cap-checking effect below as its getCurrentTime() equivalent
  // (niconico/vimeo's plain iframe has no real one). Null whenever
  // nonYouTubeEmbedUrl is null.
  const nonYouTubeStartRef = useRef<number | null>(null);
  // How long the current non-YouTube video's one-shot timer was set for,
  // so the periodic status can show its remaining time.
  const nonYouTubeTimerSecondsRef = useRef<number | null>(null);
  // Which platform the current non-YouTube iframe is showing (set
  // alongside nonYouTubeEmbedUrl) and a handle to the iframe element
  // itself, so sendNiconicoPlayCommand knows when/where to postMessage.
  const nonYouTubePlatformRef = useRef<string | null>(null);
  const nonYouTubeIframeRef = useRef<HTMLIFrameElement | null>(null);
  // Timers for the now-playing intro card / duration badge (see the state
  // declared above); cleared and re-armed each time a new video starts.
  const introHideTimerRef = useRef<number | null>(null);
  const durationBadgeShowTimerRef = useRef<number | null>(null);
  const durationBadgeHideTimerRef = useRef<number | null>(null);
  const periodicStatusHideTimerRef = useRef<number | null>(null);
  // New-request notice queue + whether one is currently being shown (see
  // enqueueNewRequestNotice). null after the very first poll seeds it, so
  // the existing backlog on page load doesn't fire a notice per request.
  const knownRequestIdsRef = useRef<Set<string> | null>(null);
  const newRequestQueueRef = useRef<{ id: string; title: string; videoId: string }[]>([]);
  const newRequestTimerRef = useRef<number | null>(null);
  // Vote-status badge bookkeeping: the last counts shown for whichever
  // request this refers to, so the watcher effect can tell "just started
  // playing" (id differs) apart from "a vote came in" (id matches, a count
  // went up) — see the effect below and showVoteStatus.
  const lastShownVoteCountsRef = useRef<(VoteStatus & { id: string }) | null>(null);
  const voteStatusHideTimerRef = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await api.adminListRequests();
      setRequests(data);

      // Notify (once each) for every request that showed up since the
      // last poll. The very first poll only seeds knownRequestIdsRef —
      // otherwise the entire pre-existing backlog would fire a notice on
      // every page load.
      const currentIds = new Set(data.map((r) => r.id));
      if (knownRequestIdsRef.current === null) {
        knownRequestIdsRef.current = currentIds;
      } else {
        const known = knownRequestIdsRef.current;
        for (const r of data) {
          if (!known.has(r.id)) {
            newRequestQueueRef.current.push({ id: r.id, title: r.title, videoId: r.videoId });
          }
        }
        knownRequestIdsRef.current = currentIds;
        showNextNewRequestNotice();
      }
    } catch {
      // Keep the last known state; the next poll will retry.
    }
  }, []);

  // Polled (not just fetched once) so a fast-forward window starting or
  // ending mid-session takes effect without reloading the viewer screen.
  useEffect(() => {
    const fetchConfig = () => {
      api
        .getConfig()
        .then((config) => {
          setCancelVoteTiers(config.cancelVoteTiers);
          setFastForwardActive(config.fastForwardActive);
          setFastForwardCapSeconds(config.fastForwardCapSeconds);
          setFastForwardPerLikeSeconds(config.fastForwardPerLikeSeconds ?? 0);
          setFastForwardJoinSeconds(config.fastForwardJoinSeconds ?? 120);
          setFastForwardCancelVoteTiers(config.fastForwardCancelVoteTiers);
          setDurationLimitThresholdSeconds(config.durationLimitThresholdSeconds);
          setDurationLimitCapSeconds(config.durationLimitCapSeconds);
          setLongVideoFastForward({
            active: config.longVideoModeActive ?? false,
            thresholdSeconds:
              config.longVideoFastForwardThresholdSeconds ?? DEFAULT_LONG_VIDEO_FAST_FORWARD.thresholdSeconds,
            capSeconds: config.longVideoFastForwardCapSeconds ?? DEFAULT_LONG_VIDEO_FAST_FORWARD.capSeconds,
          });
          setTwoMinuteRequestCapSeconds(config.twoMinuteRequestCapSeconds);
        })
        .catch(() => {});
    };
    fetchConfig();
    const interval = setInterval(fetchConfig, 30000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    api
      .getFallbackPlaylist()
      .then((tracks) => {
        if (tracks.length === 0) return;
        setFallbackTracks(tracks);
        fallbackPoolRef.current = tracks.map((t) => t.videoId);
      })
      .catch(() => {
        // Keep the static FALLBACK_VIDEO_IDS pool already in fallbackPoolRef.
      });
  }, []);

  // Poll the admin-curated playlist periodically so edits made mid-stream
  // take effect without reloading the viewer screen. If the list shrinks,
  // playlistIndexRef is clamped where it's used below.
  useEffect(() => {
    const fetchPlaylist = () => {
      api
        .getPlaylist()
        .then((tracks) => {
          setPlaylistTracks(tracks);
          playlistPoolRef.current = tracks;
        })
        .catch(() => {
          // Keep whatever playlist was last successfully fetched.
        });
    };
    fetchPlaylist();
    const interval = setInterval(fetchPlaylist, 15000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [refresh]);

  // While this screen is playing, it (not the server) advances the queue —
  // see VIEWER_HEARTBEAT_INTERVAL_MS.
  useEffect(() => {
    if (!started) return;
    const beat = () => {
      api.adminViewerHeartbeat().catch(() => {});
    };
    beat();
    const interval = setInterval(beat, VIEWER_HEARTBEAT_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [started]);

  // The admin actions below (play/done/finish) silently swallow failures so
  // a transient network blip doesn't interrupt playback — but that also
  // means a session that's gone invalid (e.g. the backend restarted, or the
  // cookie expired) fails the same way: finishRequest keeps 401ing forever,
  // and since nothing else notices, the same video just reloads from the
  // start on every natural end instead of advancing. Polling the session
  // independently catches that and drops back to the login screen instead.
  useEffect(() => {
    const interval = setInterval(() => {
      api
        .adminSession()
        .then(({ authenticated }) => {
          if (!authenticated) onSessionExpired();
        })
        .catch(() => {});
    }, 15000);
    return () => clearInterval(interval);
  }, [onSessionExpired]);

  // Every video gets a brand-new player instead of loadVideoById on one
  // long-lived player: after a while YouTube's own controls (the centre
  // "ll", the time readout and progress bar) can get stuck on screen while
  // playing, with no mouse involved, and nothing outside its cross-origin
  // iframe can hide them again — only a fresh player (as a page reload
  // shows) comes up clean. Recreating per video caps any such glitch at the
  // end of the current video. The old player is destroyed straight away so
  // nothing keeps reading its clock; playerRef stays null until the new
  // one is ready, which every caller already tolerates.
  const createPlayer = (YTApi: typeof YT, video?: VideoToLoad) => {
    const host = playerHostRef.current;
    if (!host) return;
    for (const old of [playerRef.current, pendingPlayerRef.current]) {
      try {
        old?.destroy();
      } catch {
        // Already torn down.
      }
    }
    playerRef.current = null;
    pendingPlayerRef.current = null;
    host.replaceChildren();
    const element = document.createElement("div");
    host.appendChild(element);
    const player: YT.Player = new YTApi.Player(element, {
      width: "100%",
      height: "100%",
      // controls left at YouTube's default: with controls=0 the embed draws
      // a big centre play/pause button ("ll") that often gets stuck on
      // screen after a video starts. With controls on, the control bar
      // autohides during playback and sits in the bottom band that the
      // container crops off (YT_CHROME_CROP_PX), so it's never reachable.
      // disablekb off: seeking to the end here fires the same
      // ENDED event handleEnded uses to advance the queue. iv_load_policy
      // drops the old annotations overlay; modestbranding/fs trim what
      // YouTube's own chrome would otherwise draw on top of the video —
      // though YouTube's branding requirements mean a small logo
      // watermark and (briefly, right as a video ends) its
      // related-videos end screen can't be suppressed via this API at
      // all. cc_load_policy=0 keeps captions off; since that alone can
      // still be overridden by the viewer's own YouTube caption settings,
      // the captions module is also unloaded whenever playback starts
      // (see onStateChange).
      playerVars: {
        autoplay: 1,
        rel: 0,
        playsinline: 1,
        disablekb: 1,
        modestbranding: 1,
        iv_load_policy: 3,
        fs: 0,
        cc_load_policy: 0,
      },
      events: {
        onReady: () => {
          if (pendingPlayerRef.current !== player) return;
          pendingPlayerRef.current = null;
          playerRef.current = player;
          setPlayerReady(true);
          if (video) player.loadVideoById(video);
        },
        onStateChange: (event) => {
          // A destroyed predecessor's late events must not drive the queue.
          if (playerRef.current !== player) return;
          if (event.data === YTApi.PlayerState.PLAYING) event.target.unloadModule("captions");
          // Undo a viewer click-pause: since the overlay is now pointer-events:none
          // (so YouTube's own UI chrome fades out normally), viewers can click the
          // player directly — immediately resume playback to keep it from pausing.
          if (event.data === YTApi.PlayerState.PAUSED) {
            event.target.playVideo();
          }
          if (event.data === YTApi.PlayerState.ENDED) {
            // stopVideo() on the video that just finished can deliver one
            // more ENDED after the next request has already been loaded;
            // taking it for the new video's end would try to finish it
            // immediately (rejected as too early) and then seek it back
            // to 0, losing its startSeconds. Only accept an ENDED that
            // belongs to the video currently loaded.
            const endedVideoId = playerRef.current?.getVideoData().video_id;
            if (endedVideoId && loadedVideoIdRef.current && endedVideoId !== loadedVideoIdRef.current) return;
            handleEnded();
          }
        },
        // YouTube itself refusing to play something (age restriction,
        // embedding disabled by the uploader, region lock, video
        // deleted, ...) never fires ENDED, so without this the screen
        // would just sit frozen forever. Treat it like a manual skip
        // (doneRequest, not finishRequest) since nothing actually
        // played — there's no reason to wait out
        // MinPlaybackBeforeFinish for a video that never started.
        onError: (event) => {
          if (playerRef.current !== player) return;
          console.warn("YouTube player error, skipping:", event.data);
          handleSkip();
        },
      },
    });
    pendingPlayerRef.current = player;
  };

  const loadVideo = (video: VideoToLoad) => {
    const YTApi = window.YT;
    if (!YTApi?.Player) return;
    createPlayer(YTApi, video);
  };

  // Create the player as soon as this screen mounts (autoplay:1 below, no
  // click needed). Relies on the browser allowing autoplay-with-sound with
  // no user gesture for this origin — Chrome blocks that by default unless
  // the site's Sound setting is set to Allow (chrome://settings/content/sound),
  // which only needs doing once per browser/device. A browser source inside
  // OBS isn't subject to this restriction. The same permission covers the
  // fresh player each video gets (see createPlayer).
  useEffect(() => {
    if (!started) return;

    let cancelled = false;
    loadYouTubeIframeApi().then((YTApi) => {
      if (cancelled) return;
      createPlayer(YTApi);
    });

    return () => {
      cancelled = true;
      for (const player of [playerRef.current, pendingPlayerRef.current]) {
        try {
          player?.destroy();
        } catch {
          // Already torn down.
        }
      }
      playerRef.current = null;
      pendingPlayerRef.current = null;
      setPlayerReady(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started]);

  // Rebase the seek-guard's expected position whenever a new video is
  // intentionally loaded, so the jump to startSeconds isn't itself flagged as
  // an unauthorized seek.
  const resetSeekGuard = (startSeconds = 0) => {
    expectedTimeRef.current = startSeconds;
    seekGuardTickRef.current = null;
  };

  const clearNonYouTubeTimer = () => {
    if (nonYouTubeTimerRef.current !== null) {
      window.clearTimeout(nonYouTubeTimerRef.current);
      nonYouTubeTimerRef.current = null;
    }
    nonYouTubeStartRef.current = null;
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

  // See NICONICO_ORIGIN's comment: niconico's embed needs an explicit
  // postMessage to actually start playing (and unmute/max the volume),
  // unlike every other platform here which honors a plain autoplay=1 URL
  // flag. Called from the iframe's onLoad, with a few delayed retries.
  const sendNiconicoPlayCommand = () => {
    for (const delay of NICONICO_COMMAND_RETRY_DELAYS_MS) {
      window.setTimeout(() => {
        // Bail if the target changed (a different video, or no longer
        // niconico) since this was scheduled.
        if (nonYouTubePlatformRef.current !== "niconico") return;
        const win = nonYouTubeIframeRef.current?.contentWindow;
        if (!win) return;
        const post = (eventName: string, data?: unknown) =>
          win.postMessage({ sourceConnectorType: 1, playerId: NICONICO_PLAYER_ID, eventName, data }, NICONICO_ORIGIN);
        post("play");
        post("mute", { mute: false });
        post("volumeChange", { volume: 1 });
      }, delay);
    }
  };

  // Kicks off the title-card + duration-badge sequence for a freshly
  // started video. getDurationSeconds is a callback (not a plain value) so
  // the YouTube path can read playerRef.current.getDuration() at the
  // moment the badge is about to show — right after loadVideoById, the
  // player hasn't buffered enough to report it yet.
  const startNowPlayingIntro = (
    title: string,
    channelTitle: string,
    videoId: string,
    getDurationSeconds: () => number | null,
    requesterName?: string,
  ) => {
    if (introHideTimerRef.current !== null) window.clearTimeout(introHideTimerRef.current);
    if (durationBadgeShowTimerRef.current !== null) window.clearTimeout(durationBadgeShowTimerRef.current);
    if (durationBadgeHideTimerRef.current !== null) window.clearTimeout(durationBadgeHideTimerRef.current);
    setDurationBadgeVisible(false);
    if (periodicStatusHideTimerRef.current !== null) {
      window.clearTimeout(periodicStatusHideTimerRef.current);
      periodicStatusHideTimerRef.current = null;
    }
    setPeriodicStatusVisible(false);

    setIntroContent({ title, channelTitle, videoId, requesterName });
    setIntroVisible(true);
    introHideTimerRef.current = window.setTimeout(() => {
      setIntroVisible(false);
      introHideTimerRef.current = null;
    }, NOW_PLAYING_INTRO_MS);

    durationBadgeShowTimerRef.current = window.setTimeout(() => {
      durationBadgeShowTimerRef.current = null;
      const duration = getDurationSeconds();
      if (!duration || duration <= 0) return;
      setDurationBadgeSeconds(duration);
      setDurationBadgeVisible(true);
      durationBadgeHideTimerRef.current = window.setTimeout(() => {
        setDurationBadgeVisible(false);
        durationBadgeHideTimerRef.current = null;
      }, DURATION_BADGE_VISIBLE_MS);
    }, DURATION_BADGE_DELAY_MS);
  };

  // Shows queued new-request notices one at a time (oldest first) so a
  // burst of simultaneous requests doesn't overlap; see refresh() for where
  // notices are enqueued.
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

  // Starts (or resumes) filler playback when nothing is requested: the
  // admin-curated playlist takes priority when non-empty, resuming at
  // playlistPositionRef; otherwise a random World/Japan Top 100 (or static)
  // fallback video plays instead.
  // Draws the next playlist index from the shuffle bag (refilling it with a
  // fresh shuffle once empty, avoiding an immediate repeat of
  // currentVideoId across the refill boundary).
  const nextShuffledPlaylistIndex = (pool: PlaylistTrack[], currentVideoId: string | null): number => {
    const ids = new Set(pool.map((t) => t.videoId));
    let bag = playlistBagRef.current.filter((id) => ids.has(id));
    if (bag.length === 0) {
      bag = Array.from(ids);
      for (let i = bag.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [bag[i], bag[j]] = [bag[j], bag[i]];
      }
      if (bag.length > 1 && bag[0] === currentVideoId) {
        [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1], bag[0]];
      }
    }
    const nextId = bag.shift();
    playlistBagRef.current = bag;
    const idx = pool.findIndex((t) => t.videoId === nextId);
    return idx >= 0 ? idx : 0;
  };

  const playFiller = () => {
    // Normally the server decides the filler track (and its position), so
    // this screen and every public player stay in sync; this screen's own
    // playlist/fallback picking below only runs when the server can't be
    // asked (see the server-filler effect).
    const serverFiller = serverFillerRef.current;
    if (serverFiller) {
      isPlaylistActiveRef.current = false;
      setIsFallbackPlaying(true);
      loadedVideoIdRef.current = serverFiller.videoId;
      currentRequestIdRef.current = null;
      endedHandledRef.current = false;
      loadedFillerSeqRef.current = serverFiller.seq;
      setFallbackNowPlayingId(serverFiller.videoId);
      // A few seconds in is just poll latency on a track that only just
      // started — start those from the top instead.
      const startSeconds = serverFiller.positionSeconds >= 5 ? serverFiller.positionSeconds : 0;
      resetSeekGuard(startSeconds);
      loadVideo({ videoId: serverFiller.videoId, startSeconds });
      startNowPlayingIntro(serverFiller.title, serverFiller.channelTitle, serverFiller.videoId, () => playerRef.current?.getDuration() ?? null);
      return;
    }
    loadedFillerSeqRef.current = null;

    const pool = playlistPoolRef.current;
    if (pool.length > 0) {
      if (!playlistStartedRef.current) {
        playlistStartedRef.current = true;
        playlistIndexRef.current = nextShuffledPlaylistIndex(pool, null);
        playlistPositionRef.current = 0;
      }
      const idx = Math.min(playlistIndexRef.current, pool.length - 1);
      playlistIndexRef.current = idx;
      const track = pool[idx];
      isPlaylistActiveRef.current = true;
      setIsFallbackPlaying(true);
      loadedVideoIdRef.current = track.videoId;
      currentRequestIdRef.current = null;
      endedHandledRef.current = false;
      setFallbackNowPlayingId(track.videoId);
      resetSeekGuard(playlistPositionRef.current);
      loadVideo({ videoId: track.videoId, startSeconds: playlistPositionRef.current });
      startNowPlayingIntro(track.title, track.channelTitle, track.videoId, () => playerRef.current?.getDuration() ?? null);
      return;
    }

    isPlaylistActiveRef.current = false;
    setIsFallbackPlaying(true);
    const videoId = pickRandomFallbackVideoId(fallbackPoolRef.current, null);
    loadedVideoIdRef.current = videoId;
    currentRequestIdRef.current = null;
    endedHandledRef.current = false;
    setFallbackNowPlayingId(videoId);
    resetSeekGuard();
    loadVideo(videoId);
    const fallbackInfo = fallbackTracks.find((t) => t.videoId === videoId);
    startNowPlayingIntro(
      fallbackInfo?.title ?? "自動再生",
      fallbackInfo?.channelTitle ?? "",
      videoId,
      () => playerRef.current?.getDuration() ?? null,
    );
  };

  // Shared by handleEnded (the player naturally reaching the end) and
  // handleSkip (the admin cutting the current video short): a real request
  // finishing plays the next queued one (handled by the effects below). A
  // playlist track finishing advances to the next one in shuffled order
  // (see nextShuffledPlaylistIndex); a random fallback video finishing just picks
  // another random one — either way the screen never goes idle while
  // nothing is requested. finishRequest differs between the two callers:
  // the natural-end path enforces MinPlaybackBeforeFinish server-side, the
  // admin skip doesn't.
  //
  // finishRequest can fail with ErrTooSoon: a video shorter than the
  // server's playback floor reaches its own natural end (or gets cut by a
  // cap) before that floor has elapsed. Rather than sitting on a stopped
  // player (or, worse, having the "load whatever should be showing" effect
  // mistake the still-"playing" request for a fresh target and reload it —
  // both of which read as "stuck"/"repeats" to a viewer), this replays the
  // same video immediately and un-sets endedHandledRef so the *next*
  // natural end retries — matching store.MinPlaybackBeforeFinish's
  // documented behavior of replaying a too-short video until its floor is
  // met, just without the visible stop/reload gap in between.
  //
  // Playlist tracks are never removed once played: the list loops
  // indefinitely until the admin edits it.
  const advanceQueue = (finishRequest: (id: string) => Promise<unknown>, fillerFailed = false) => {
    if (endedHandledRef.current) return;
    endedHandledRef.current = true;
    clearNonYouTubeTimer();
    setNonYouTubeEmbedUrl(null);
    if (voteStatusHideTimerRef.current !== null) {
      window.clearTimeout(voteStatusHideTimerRef.current);
      voteStatusHideTimerRef.current = null;
    }
    setVoteStatusVisible(false);

    const finishedRequestId = currentRequestIdRef.current;
    if (finishedRequestId) {
      const attemptFinish = (attempt: number) => {
        finishRequest(finishedRequestId)
          .then(() => {
            loadedVideoIdRef.current = null;
            currentRequestIdRef.current = null;
            playerRef.current?.stopVideo();
            refresh();
          })
          .catch(() => {
            if (attempt < ENDED_MAX_QUICK_RETRIES) {
              window.setTimeout(() => attemptFinish(attempt + 1), ENDED_RETRY_DELAY_MS);
              return;
            }
            endedHandledRef.current = false;
            resetSeekGuard();
            playerRef.current?.seekTo(0, true);
            playerRef.current?.playVideo();
          });
      };
      attemptFinish(0);
      return;
    }

    // A server filler play: tell the server, then the server-filler effect
    // loads whatever it moves on to (endedHandledRef stays set till then).
    if (loadedFillerSeqRef.current !== null) {
      reportFillerEndedRef.current(loadedFillerSeqRef.current, fillerFailed);
      return;
    }

    if (isPlaylistActiveRef.current) {
      const pool = playlistPoolRef.current;
      if (pool.length > 0) {
        playlistIndexRef.current = nextShuffledPlaylistIndex(pool, loadedVideoIdRef.current);
        playlistPositionRef.current = 0;
        const track = pool[playlistIndexRef.current];
        loadedVideoIdRef.current = track.videoId;
        endedHandledRef.current = false;
        setFallbackNowPlayingId(track.videoId);
        resetSeekGuard();
        loadVideo(track.videoId);
        startNowPlayingIntro(track.title, track.channelTitle, track.videoId, () => playerRef.current?.getDuration() ?? null);
        return;
      }
      isPlaylistActiveRef.current = false;
    }

    const nextVideoId = pickRandomFallbackVideoId(fallbackPoolRef.current, loadedVideoIdRef.current);
    loadedVideoIdRef.current = nextVideoId;
    endedHandledRef.current = false;
    setFallbackNowPlayingId(nextVideoId);
    resetSeekGuard();
    loadVideo(nextVideoId);
    const fallbackInfo = fallbackTracks.find((t) => t.videoId === nextVideoId);
    startNowPlayingIntro(
      fallbackInfo?.title ?? "自動再生",
      fallbackInfo?.channelTitle ?? "",
      nextVideoId,
      () => playerRef.current?.getDuration() ?? null,
    );
  };

  const handleEnded = () => advanceQueue(api.finishRequest);

  // Manual admin skip button (hidden in solo/OBS-capture mode): unlike the
  // natural-end path, this bypasses the server's MinPlaybackBeforeFinish
  // floor via doneRequest instead of finishRequest, since it's a deliberate
  // admin action rather than something anyone could trigger.
  const handleSkip = () => advanceQueue(api.doneRequest, true);

  const playing = requests.find((r) => r.status === "playing") ?? null;
  const pendingList = requests.filter((r) => r.status === "pending");
  const nextPending = pendingList[0] ?? null;
  const target = playing ?? nextPending;

  const {
    filler: serverFiller,
    failed: serverFillerFailed,
    reportEnded: reportFillerEnded,
  } = useFillerNowPlaying(started && !target);
  serverFillerRef.current = serverFiller;
  reportFillerEndedRef.current = reportFillerEnded;

  // The playback cap (in seconds from startSeconds) currently in force for
  // a real request, or null if it isn't capped — see the cap-checking
  // effect below for the rules.
  const capSecondsFor = (current: VideoRequest): number | null => {
    const caps: number[] = [];
    const joinedMidPlay = fastForwardActive && !!current.fastForwardCutoffSeconds;
    if (joinedMidPlay) {
      caps.push(current.fastForwardCutoffSeconds!);
      for (const tier of cancelVoteTiers) {
        if (current.cancelVotes >= tier.votes) caps.push(tier.capSeconds);
      }
      if (current.twoMinuteRequest) {
        caps.push(twoMinuteRequestCapSeconds);
      }
    } else if (fastForwardActive) {
      caps.push(longVideoFastForwardCap(current, longVideoFastForward) ?? fastForwardCapSeconds);
      for (const tier of fastForwardCancelVoteTiers) {
        if (current.cancelVotes >= tier.votes) caps.push(tier.capSeconds);
      }
    } else {
      for (const tier of cancelVoteTiers) {
        if (current.cancelVotes >= tier.votes) caps.push(tier.capSeconds);
      }
      if (current.twoMinuteRequest) {
        caps.push(twoMinuteRequestCapSeconds);
      }
    }
    if (durationLimitThresholdSeconds > 0 && getPlayableSeconds(current) >= durationLimitThresholdSeconds) {
      caps.push(durationLimitCapSeconds);
    }
    if (caps.length === 0) return null;
    // Likes extend whichever cap won (see store.playbackFloorLocked), so a
    // bad-voted or overlong request still gets its likes' extra time.
    return Math.min(...caps) + (fastForwardActive && !joinedMidPlay ? fastForwardPerLikeSeconds * current.likes : 0);
  };

  // If the request that's currently loaded disappears from the queue (e.g.
  // deleted by the admin), stop it immediately instead of waiting for it to
  // play out, so the claim effect can advance.
  useEffect(() => {
    if (!started || !currentRequestIdRef.current) return;
    const stillQueued = requests.some((r) => r.id === currentRequestIdRef.current);
    if (stillQueued) return;
    playerRef.current?.stopVideo();
    clearNonYouTubeTimer();
    setNonYouTubeEmbedUrl(null);
    if (voteStatusHideTimerRef.current !== null) {
      window.clearTimeout(voteStatusHideTimerRef.current);
      voteStatusHideTimerRef.current = null;
    }
    setVoteStatusVisible(false);
    loadedVideoIdRef.current = null;
    currentRequestIdRef.current = null;
  }, [started, requests]);

  // Vote-status badge: whenever the currently playing real request's
  // cancel-vote or like count changes. A different id than last time means
  // a new video just started — show its starting tally right away if it's
  // not zero (a video can arrive already liked/cancel-voted from before it
  // was picked up); the same id with a higher count means a vote came in
  // during playback, which should surface immediately regardless of the
  // starting tally.
  useEffect(() => {
    const requestId = currentRequestIdRef.current;
    if (!requestId) return;
    const current = requests.find((r) => r.id === requestId);
    if (!current) return;

    const last = lastShownVoteCountsRef.current;
    const status = voteStatusOf(current);
    if (!last || last.id !== requestId) {
      lastShownVoteCountsRef.current = { id: requestId, ...status };
      if (status.likes > 0 || status.suberu > 0) {
        showVoteStatus(status);
      }
      return;
    }
    if (hasVoteStatusIncrease(last, status)) {
      lastShownVoteCountsRef.current = { id: requestId, ...status };
      showVoteStatus(increasedVoteStatus(last, status));
    }
  }, [requests]);

  // Caps the currently playing request's remaining runtime once any
  // applicable condition is met, instead of letting it run to the end.
  // During a backlog fast-forward window (fastForwardCapSeconds, plus
  // fastForwardPerLikeSeconds per like — see AppConfig), every request is guaranteed that much playback as a
  // baseline — but enough cancel votes (the tightest reached rung of
  // fastForwardCancelVoteTiers) can still cut it shorter than that
  // guarantee, since a bad-voted request should work through the backlog
  // even faster. Otherwise (fast-forward inactive), enough cancel votes (the
  // tightest reached rung of cancelVoteTiers — see AppConfig.CancelVoteTier)
  // caps it, and a request made with the "2分でリクエスト" button
  // (twoMinuteRequestCapSeconds) caps it too — cancel votes can still cut a
  // twoMinuteRequest shorter than that, same as any other request. Either
  // way, the video being at least durationLimitThresholdSeconds
  // long (durationLimitCapSeconds — an admin opt-in for unusually long
  // requests, see AdminFeaturesPage) can still cap it further; whichever
  // applicable cap is smallest wins, and in a fast-forward window
  // fastForwardPerLikeSeconds per like is added on top. The exception is a
  // request that was already playing when the window started
  // (fastForwardCutoffSeconds set): it simply plays until that cutoff —
  // fastForwardJoinSeconds past the window's start, no like extension —
  // still cut shorter by the normal caps it had anyway. Requests are
  // never removed from the queue outright; this cap is the only consequence. Runs off the same
  // poll that refreshes `requests`, so the cutoff lands within one
  // POLL_INTERVAL_MS of the cap rather than exactly on it. Same rules for
  // every platform: YouTube uses playerRef.getCurrentTime() for elapsed
  // time, while non-YouTube platforms (see nonYouTubeEmbedUrl) have no such
  // API, so elapsed is instead wall-clock time since nonYouTubeStartRef —
  // their normal (no-cap) advance still runs off the separate one-shot
  // timer in the target-loading effect below; this effect only ever cuts
  // that short.
  useEffect(() => {
    if (!started || !playerReady || endedHandledRef.current) return;
    const requestId = currentRequestIdRef.current;
    if (!requestId) return;
    const current = requests.find((r) => r.id === requestId);
    if (!current) return;

    const capSeconds = capSecondsFor(current);
    if (capSeconds === null) return;

    const elapsed = nonYouTubeEmbedUrl
      ? nonYouTubeStartRef.current !== null
        ? (Date.now() - nonYouTubeStartRef.current) / 1000
        : null
      : (playerRef.current?.getCurrentTime() ?? 0) - (current.startSeconds ?? 0);
    if (typeof elapsed !== "number" || elapsed < capSeconds) return;

    endedHandledRef.current = true;
    api.finishRequest(requestId)
      .then(() => {
        loadedVideoIdRef.current = null;
        currentRequestIdRef.current = null;
        playerRef.current?.stopVideo();
        setNonYouTubeEmbedUrl(null);
        clearNonYouTubeTimer();
        refresh();
      })
      .catch(() => {
        // Floor not met yet — let it keep playing (rather than sitting
        // stopped) and re-check on the next poll, by which point more real
        // time will have elapsed toward that floor. Deliberately leaves
        // nonYouTubeTimerRef/nonYouTubeStartRef alone (rather than clearing
        // them, like the success path does) so a non-YouTube video's
        // elapsed time keeps accruing toward this same recheck, and its
        // fallback one-shot timer is still there as a backstop.
        endedHandledRef.current = false;
      });
  }, [
    started,
    playerReady,
    requests,
    cancelVoteTiers,
    fastForwardActive,
    fastForwardCapSeconds,
    fastForwardPerLikeSeconds,
    fastForwardCancelVoteTiers,
    durationLimitThresholdSeconds,
    durationLimitCapSeconds,
    twoMinuteRequestCapSeconds,
    nonYouTubeEmbedUrl,
    refresh,
  ]);

  // Remaining seconds of whatever's playing, counting any cap from
  // capSecondsFor; null when it can't be told yet (e.g. still buffering).
  const computeRemainingSeconds = (): number | null => {
    const requestId = currentRequestIdRef.current;
    const current = requestId ? (requests.find((r) => r.id === requestId) ?? null) : null;
    const cap = current ? capSecondsFor(current) : null;
    if (nonYouTubeEmbedUrl) {
      if (nonYouTubeStartRef.current === null || nonYouTubeTimerSecondsRef.current === null) return null;
      const total = cap !== null ? Math.min(cap, nonYouTubeTimerSecondsRef.current) : nonYouTubeTimerSecondsRef.current;
      return Math.max(0, total - (Date.now() - nonYouTubeStartRef.current) / 1000);
    }
    const player = playerRef.current;
    if (!player) return null;
    const now = player.getCurrentTime();
    const duration = player.getDuration();
    if (typeof now !== "number" || !Number.isFinite(now) || typeof duration !== "number" || !(duration > 0)) return null;
    let end = current?.endSeconds ? Math.min(current.endSeconds, duration) : duration;
    if (current && cap !== null) end = Math.min(end, (current.startSeconds ?? 0) + cap);
    return Math.max(0, end - now);
  };

  // Re-assigned every render so the interval effects below always read the
  // latest requests/caps without re-arming themselves.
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
  // spot) is up or about to be.
  useEffect(() => {
    if (!started || !playerReady) return;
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
  }, [started, playerReady]);

  // Count the remaining time down live while the periodic status is shown.
  useEffect(() => {
    if (!periodicStatusVisible) return;
    const interval = window.setInterval(() => setPeriodicStatus(readPeriodicStatusRef.current()), 1000);
    return () => window.clearInterval(interval);
  }, [periodicStatusVisible]);

  // Actively reverts any jump away from the expected playback position —
  // whether from the (visually hidden, but still reachable via keyboard
  // media keys, touch gestures, or OS-level media controls) seek bar, or any
  // other way of scrubbing the player — so nobody can skip ahead (or back)
  // in whatever's currently playing. This is enforced independently of the
  // disablekb/controls playerVars and the click-absorbing overlay below,
  // which only block the obvious on-screen interactions; this effect is the
  // backstop that catches everything else by comparing the player's own
  // clock against how much real time has actually passed.
  useEffect(() => {
    if (!started || !playerReady) return;
    const TICK_MS = 300;
    const TOLERANCE_SECONDS = 1.5;

    const interval = setInterval(() => {
      const player = playerRef.current;
      if (!player) return;
      const current = player.getCurrentTime();
      if (typeof current !== "number" || !Number.isFinite(current)) return;

      const now = performance.now();
      if (seekGuardTickRef.current === null) {
        // Only take the baseline once the player is actually playing: right
        // after loadVideoById it's still buffering and reports 0 (or the
        // previous video's position), and adopting that would make the
        // jump to the request's startSeconds look like a forbidden seek
        // and get reverted.
        if (player.getPlayerState() !== PLAYER_STATE_PLAYING) return;
        seekGuardTickRef.current = now;
        expectedTimeRef.current = current;
        return;
      }
      const elapsedSeconds = (now - seekGuardTickRef.current) / 1000;
      seekGuardTickRef.current = now;

      const allowedMax = expectedTimeRef.current + elapsedSeconds + TOLERANCE_SECONDS;
      const allowedMin = expectedTimeRef.current - TOLERANCE_SECONDS;

      if (current > allowedMax || current < allowedMin) {
        player.seekTo(expectedTimeRef.current, true);
        return;
      }

      expectedTimeRef.current = current;
    }, TICK_MS);

    return () => clearInterval(interval);
  }, [started, playerReady]);

  // Claim the next pending request when nothing is marked as playing yet.
  useEffect(() => {
    if (!started || playing || !nextPending) return;
    if (claimedIdsRef.current.has(nextPending.id)) return;
    claimedIdsRef.current.add(nextPending.id);
    api.playRequest(nextPending.id).catch(() => {}).finally(refresh);
  }, [started, playing, nextPending, refresh]);

  // Load whatever should be showing: a real request takes priority and
  // interrupts filler playback (remembering the playlist's position so it
  // can resume later); with nothing queued, start (and only start — looping
  // and advancing is handled by handleEnded) filler playback via playFiller.
  // A non-YouTube request (platform !== "youtube") is shown as a plain
  // iframe instead of driving the YouTube player, and its queue advance is
  // a one-shot duration timer rather than a real ended event — see
  // nonYouTubeEmbedUrl. That timer is only the backstop for normal
  // completion; cancel votes and backlog fast-forward can still cut it
  // short earlier, same as YouTube — see the cap-checking effect above.
  useEffect(() => {
    if (!started || !playerReady) return;

    if (target) {
      if (isPlaylistActiveRef.current && currentRequestIdRef.current === null) {
        const elapsed = playerRef.current?.getCurrentTime();
        if (typeof elapsed === "number" && Number.isFinite(elapsed)) {
          playlistPositionRef.current = elapsed;
        }
        isPlaylistActiveRef.current = false;
      }
      setIsFallbackPlaying(false);
      if (loadedVideoIdRef.current === target.videoId && currentRequestIdRef.current === target.id) return;
      loadedVideoIdRef.current = target.videoId;
      currentRequestIdRef.current = target.id;
      endedHandledRef.current = false;
      clearNonYouTubeTimer();
      loadedFillerSeqRef.current = null;

      if (target.platform !== "youtube" && target.embedUrl) {
        playerRef.current?.stopVideo();
        resetSeekGuard();
        nonYouTubePlatformRef.current = target.platform;
        setNonYouTubeEmbedUrl(target.embedUrl);
        nonYouTubeStartRef.current = Date.now();
        const durationLimited =
          durationLimitThresholdSeconds > 0 && getPlayableSeconds(target) >= durationLimitThresholdSeconds;
        // twoMinuteRequest relaxes the usual SHORTENED_PLAYBACK_SECONDS floor
        // down to the video's own length when it's shorter, matching the
        // backend's relaxed floor (see store.playbackFloorLocked) — otherwise
        // a short two-minute-request video would sit for the normal minimum
        // instead of ending right away.
        // The embed itself starts at startSeconds (baked into embedUrl), so
        // only the remainder of the video plays.
        const playableSeconds = getPlayableSeconds(target);
        const timerSeconds = durationLimited
          ? durationLimitCapSeconds
          : target.twoMinuteRequest
            ? Math.min(playableSeconds || twoMinuteRequestCapSeconds, twoMinuteRequestCapSeconds)
            : Math.min(
                Math.max(playableSeconds || NON_YOUTUBE_DEFAULT_DURATION_SECONDS, SHORTENED_PLAYBACK_SECONDS),
                NON_YOUTUBE_MAX_DURATION_SECONDS,
              );
        nonYouTubeTimerSecondsRef.current = timerSeconds;
        nonYouTubeTimerRef.current = window.setTimeout(() => {
          advanceQueue(api.finishRequest);
        }, timerSeconds * 1000);
        startNowPlayingIntro(target.title, target.channelTitle, target.videoId, () => playableSeconds || null, target.requesterName);
        return;
      }

      setNonYouTubeEmbedUrl(null);
      resetSeekGuard();
      loadVideo({
        videoId: target.videoId,
        startSeconds: target.startSeconds ?? 0,
        endSeconds: target.endSeconds || undefined,
      });
      startNowPlayingIntro(target.title, target.channelTitle, target.videoId, () => {
        const duration = playerRef.current?.getDuration();
        if (typeof duration !== "number") return null;
        return (target.endSeconds ? Math.min(target.endSeconds, duration) : duration) - (target.startSeconds ?? 0);
      }, target.requesterName);
      return;
    }

    setNonYouTubeEmbedUrl(null);
    // Filler playback itself is started by the server-filler effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, playerReady, target]);

  // With nothing requested, play the server's filler track — and switch to
  // each new one as the server moves on (it advances on its own clock, or
  // on an end report from advanceQueue). Only if the server can't be asked
  // at all does this screen fall back to picking its own (playFiller).
  useEffect(() => {
    if (!started || !playerReady || target || currentRequestIdRef.current) return;
    if (serverFiller) {
      if (loadedFillerSeqRef.current !== serverFiller.seq) playFiller();
      return;
    }
    if (serverFillerFailed && loadedVideoIdRef.current === null) playFiller();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, playerReady, target, serverFiller, serverFillerFailed]);

  const playlistNowPlaying = playlistTracks.find((t) => t.videoId === fallbackNowPlayingId) ?? null;
  const fallbackNowPlaying = fallbackTracks.find((t) => t.videoId === fallbackNowPlayingId) ?? null;

  const handleCreateRequest = async (url: string) => {
    const created = await api.createRequest(url, "");
    trackEvent("video_request_submit", {
      request_id: created.id,
      platform: created.platform,
      ui_source: "viewer",
    });
    await refresh();
  };

  return (
    <Box sx={{ position: "fixed", inset: 0, bgcolor: "black", display: "flex", flexDirection: "column" }}>
      <Box sx={{ flex: 1, minHeight: 0, display: "flex" }}>
        <Box
          sx={{
            flex: "1 1 0%",
            position: "relative",
            bgcolor: "black",
            overflow: "hidden",
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <>
            {/* Holds the YouTube player's iframe (created by createPlayer, not
                React). It overhangs the box top and bottom so overflow:hidden
                crops YouTube's title band and bottom chrome. */}
            <Box
              ref={playerHostRef}
              sx={{
                position: "absolute",
                left: 0,
                top: `-${YT_CHROME_CROP_PX}px`,
                width: "100%",
                height: `calc(100% + ${YT_CHROME_CROP_PX * 2}px)`,
                "& iframe": { display: "block", width: "100%", height: "100%", border: 0 },
              }}
            />
            {/* Transparent overlay: pointer-events:none lets mouse events reach the
                player so YouTube's own start-of-playback chrome fades out normally;
                onPAUSED above immediately resumes playback if a viewer clicks to pause. */}
            <Box sx={{ position: "absolute", inset: 0, pointerEvents: "none" }} />
            {/* niconico/vimeo: plain embed layered over the (stopped) YouTube player, with no seek-guard/click-blocking equivalent — see nonYouTubeEmbedUrl. */}
            {nonYouTubeEmbedUrl && (
              <Box
                component="iframe"
                ref={nonYouTubeIframeRef}
                src={nonYouTubeEmbedUrl}
                allow="autoplay; fullscreen"
                onLoad={() => {
                  if (nonYouTubePlatformRef.current === "niconico") sendNiconicoPlayCommand();
                }}
                sx={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  border: 0,
                  bgcolor: "black",
                }}
              />
            )}
            {isFallbackPlaying && (
              <Chip
                label={
                  playlistNowPlaying
                    ? `リクエスト待ち・プレイリスト再生中: ${playlistNowPlaying.title}`
                    : fallbackNowPlaying
                      ? `リクエスト待ち・${fallbackNowPlaying.region === "japan" ? "日本" : "世界"}Top100自動再生中: ${fallbackNowPlaying.title}`
                      : "リクエスト待ち・自動再生中"
                }
                size="small"
                sx={{
                  position: "absolute",
                  top: 16,
                  left: 16,
                  maxWidth: "calc(100% - 32px)",
                  bgcolor: "rgba(0,0,0,0.6)",
                  color: "white",
                  "& .MuiChip-label": { overflow: "hidden", textOverflow: "ellipsis" },
                }}
              />
            )}

            <PlayerOverlays
              introVisible={introVisible}
              introContent={introContent}
              todayThemes={todayThemes}
              longVideoMode={longVideoFastForward.active}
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
            {viewerComments && <ViewerCommentOverlay lines={commentLines} />}
          </>
        </Box>
      </Box>

      {!solo && <RequestBar onSubmit={handleCreateRequest} />}
    </Box>
  );
}

function RequestBar({ onSubmit }: { onSubmit: (url: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit(url.trim());
      setUrl("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "追加に失敗しました");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Box
      component="form"
      onSubmit={handleSubmit}
      sx={{
        flexShrink: 0,
        bgcolor: "#181818",
        borderTop: "1px solid rgba(255,255,255,0.12)",
        px: 2,
        py: 1.5,
      }}
    >
      <Stack direction="row" spacing={1.5} sx={{ alignItems: "center" }}>
        <TextField
          placeholder="動画のURL(YouTube・ニコニコ動画・Vimeo)を貼り付けてリクエスト"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          size="small"
          fullWidth
          sx={{
            "& .MuiOutlinedInput-root": { bgcolor: "rgba(255,255,255,0.06)", color: "white" },
            "& .MuiOutlinedInput-notchedOutline": { borderColor: "rgba(255,255,255,0.2)" },
          }}
        />
        <Button
          type="submit"
          variant="contained"
          disabled={submitting || !url.trim()}
          startIcon={<AddCircleIcon />}
          sx={{ whiteSpace: "nowrap", flexShrink: 0 }}
        >
          リクエスト
        </Button>
      </Stack>
      {error && (
        <Typography variant="caption" sx={{ color: "error.main", display: "block", mt: 0.5 }}>
          {error}
        </Typography>
      )}
    </Box>
  );
}

export default ViewerPage;
