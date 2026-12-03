export type RequestStatus = "pending" | "playing" | "done";

export interface VideoRequest {
  id: string;
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  requesterName: string;
  status: RequestStatus;
  createdAt: string;
  cancelVotes: number;
  // Includes 2 per super like (see superLikes).
  likes: number;
  // How many of the likes are super likes (😍, worth two likes each).
  superLikes: number;
  // How many visitors pressed "スベってる" (😒). Just a tally — no penalty,
  // no quota; one press per visitor per request.
  suberu?: number;
  // When the request became "done" (ISO string). Zero-value
  // ("0001-01-01T00:00:00Z") for requests that finished before the backend
  // tracked this.
  finishedAt?: string;
  // Which video site videoId belongs to: "youtube" | "niconico" | "vimeo".
  // YouTube is driven by the IFrame Player API
  // (see ViewerPage); the others are shown as a plain
  // <iframe src={embedUrl}> with no
  // seek-guard/auto-advance-on-end/cancel-vote-shortening, since none of
  // those platforms expose an equivalent control API — queue advance for
  // them is a plain durationSeconds timer instead.
  platform: string;
  embedUrl?: string;
  durationSeconds?: number;
  // Offset (from the URL's t=/start=, niconico from=, Vimeo #t=) the video
  // begins playing at. Elapsed-time caps and the non-YouTube advance timer
  // count from here, not from 0.
  startSeconds?: number;
  // YouTube only: position (from the URL's end=) playback stops at instead
  // of running to the video's natural end.
  endSeconds?: number;
  // Public /api/requests only, while playing: seconds since the server
  // marked this request playing, so a player that loads it partway through
  // can start at the same point as everyone else.
  elapsedSeconds?: number;
  // Set when the requester used the "2分でリクエスト" button — see
  // AppConfig.twoMinuteRequestCapSeconds and ViewerPage's
  // playback-capping effect.
  twoMinuteRequest?: boolean;
  // Set when a fast-forward window became active while this request was
  // already playing: its playback (counted from its start) is cut at this
  // many seconds — AppConfig.fastForwardJoinSeconds past that moment — in
  // place of fastForwardCapSeconds. See ViewerPage's playback-capping effect.
  fastForwardCutoffSeconds?: number;
}

// One rung of the cancel-vote escalation ladder: once a request collects at
// least `votes` distinct cancel-voters, its playback is capped at
// `capSeconds` instead of playing out normally. See ViewerPage's
// playback-capping effect.
export interface CancelVoteTier {
  votes: number;
  capSeconds: number;
}

export interface AppConfig {
  searchEnabled: boolean;
  cancelVoteThreshold: number;
  likePriorityThreshold: number;
  // Ordered by ascending votes with descending capSeconds — more votes only
  // ever cuts playback shorter, never longer.
  cancelVoteTiers: CancelVoteTier[];
  // True 4x/day for 1 hour (00:00/06:00/12:00/18:00 JST), but only once
  // the pending queue has backed up past the backend's threshold — see
  // ViewerPage's playback-capping effect.
  fastForwardActive: boolean;
  fastForwardCapSeconds: number;
  // Seconds each like on a request adds to fastForwardCapSeconds while
  // fastForwardActive (any window; 0 when inactive — see
  // FastForwardWindow).
  fastForwardPerLikeSeconds: number;
  // How long a request already playing when the window started keeps
  // playing from that moment (see VideoRequest.fastForwardCutoffSeconds).
  fastForwardJoinSeconds: number;
  // Used instead of cancelVoteTiers while fastForwardActive is true —
  // tighter than the normal ladder, so a bad-voted request cuts shorter
  // than the plain fastForwardCapSeconds guarantee. See ViewerPage's
  // playback-capping effect.
  fastForwardCancelVoteTiers: CancelVoteTier[];
  // A request whose video is at least this long is capped at
  // durationLimitCapSeconds instead of playing out normally — see
  // ViewerPage's playback-capping effect and AdminFeaturesPage. 0 means the
  // admin has turned this off ("短縮しない").
  durationLimitThresholdSeconds: number;
  durationLimitCapSeconds: number;
  // 長い動画もOKモード (see AdminFeaturesPage): on the admin-chosen weekdays
  // durationLimitThresholdSeconds is already raised to cover videos up to
  // longVideoMaxSeconds, and while fastForwardActive a video longer than
  // longVideoFastForwardThresholdSeconds uses longVideoFastForwardCapSeconds
  // in place of fastForwardCapSeconds (and fastForwardJoinSeconds).
  longVideoModeActive?: boolean;
  longVideoMaxSeconds?: number;
  longVideoFastForwardThresholdSeconds?: number;
  longVideoFastForwardCapSeconds?: number;
  // A request made with the "2分でリクエスト" button (VideoRequest's
  // twoMinuteRequest) is capped at this many seconds — see ViewerPage's
  // playback-capping effect.
  twoMinuteRequestCapSeconds: number;
  // Visitor accounts + サポーター プラン (backend internal/api/account.go).
  // Absent/false until the backend's MEMBERSHIP_ENABLED is switched on —
  // the login/plan UI stays hidden and ads show for everyone until then.
  membershipEnabled?: boolean;
}

// GET /api/account/me (and the register/login/sync responses).
export interface AccountUser {
  username: string;
  plan: "supporter" | "free";
  subscription?: {
    // Stripe's status: "active", "trialing", "past_due", "canceled", ...
    status: string;
    // ISO 8601: the next renewal, or when a cancelled plan stops.
    periodEnd?: string;
    cancelAtPeriodEnd: boolean;
  };
  // Has a Stripe customer, so the billing portal can be opened.
  hasBilling: boolean;
}

export interface AccountMe {
  billingEnabled: boolean;
  user: AccountUser | null;
  supporterMaxPending: number;
  freeRequestIntervalMinutes: number;
  freeRequestWaitSeconds: number;
  // Free plan: how many of their songs may be in the queue at once (1 —
  // no new request while theirs is still queued or playing).
  freeMaxPending?: number;
  // Hourly いいね/bad allowance per plan (free = 1/5 of the usual).
  freeVoteLimits: { like: number; bad: number };
  supporterVoteLimits: { like: number; bad: number };
  // Set once when this browser was logged out because the same account
  // logged in somewhere else (only one browser per account).
  loggedOutElsewhere?: boolean;
}

// The admin panel's 意思表示 feature (see AdminBroadcastPage): a one-off
// text message or image, shown as a timed overlay on the viewer/play
// screens (see useBroadcastOverlay). null means nothing has ever been
// triggered. triggeredAt is what a poller compares against its own
// last-seen value to detect a *new* trigger — including a re-trigger of
// the exact same text/image, which is why kind/text/imageVersion alone
// can't be used for that.
export type BroadcastState = {
  kind: "message" | "image";
  text?: string;
  imageVersion?: number;
  triggeredAt: string;
} | null;

// This IP's remaining hourly like/bad allowance (backend store.VoteQuota).
// A super like costs 2 like points. The reset fields are seconds until the
// oldest spent point frees up again (0 while nothing is spent).
export interface VoteQuota {
  likeLimit: number;
  likeRemaining: number;
  likeResetSeconds: number;
  badLimit: number;
  badRemaining: number;
  badResetSeconds: number;
  // Set for an admin IP: likes are unlimited (no quota, no one-per-request).
  unlimitedLikes?: boolean;
}

export interface CancelVoteResult {
  threshold: number;
  quota: VoteQuota;
}

export interface LikeResult {
  likeCount: number;
  priorityThreshold: number;
  quota: VoteQuota;
}

export interface SearchResult {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
}

export interface AdminVideoRequest extends VideoRequest {
  requesterIP: string;
}

export type FallbackRegion = "world" | "japan";

export interface FallbackTrack {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  region: FallbackRegion;
}

// GA4 Realtime active users — see backend/internal/ga4heatmap. The backend
// resolves GA4's city names to coordinates itself, so no city name is sent.
export interface HeatmapReport {
  points: { lat: number; lng: number; prefecture: string; activeUsers: number }[];
  prefectures: { prefecture: string; activeUsers: number }[];
  // Visitors outside Japan, per country (no map bubble — the map is Japan-only).
  // Optional so an older backend that omits it still type-checks.
  countries?: { code: string; country: string; activeUsers: number }[];
}

export interface BannedIP {
  ip: string;
  bannedAt: string;
  reason: string;
  // Present only for a temporary ban (admin panel's 1時間BAN button) — the
  // time it will be automatically lifted. Absent for a permanent (手動BAN)
  // or automatic ban.
  expiresAt?: string;
  // Present only for a ban tied to a specific request (the title-keyword
  // auto-ban) — see backend/internal/banlist.RequestedVideo. A
  // keyword-matched request is rejected before ever becoming a queued
  // request, so this is the only place it's recorded.
  request?: {
    title: string;
    channelTitle?: string;
    url: string;
    matchedKeyword?: string;
  };
}

// A device fingerprint (backend/internal/fingerprint) currently sighted
// from several distinct IPs in a short span — a heuristic for one device
// rotating through a proxy/VPN pool to look like many visitors. Shown on
// the admin BAN page's プロクシっぽいユーザー section for the admin to
// review and ban some or all of `ips` by hand; nothing here is ever banned
// automatically.
export interface SuspiciousFingerprint {
  fingerprint: string;
  ips: string[];
  lastSeen: string;
}

// A banned device (1-hour or permanent ban, backend/internal/banevasion)
// that has since been seen from other IPs — likely the same person back via
// a VPN / mobile data / another line. The fingerprint is coarse, so an
// unrelated visitor with the same device model can match; shown on the admin
// BAN page for review, never banned automatically.
export interface BanEvasion {
  fingerprint: string;
  banned: { ip: string; reason: string; bannedAt: string }[];
  matches: { ip: string; lastSeen: string }[];
  lastSeen: string;
}

// An IP (backend/internal/devicemix) currently sighted with more than one
// device class (desktop vs. mobile, by User-Agent) in a short span — a
// heuristic for more than one physical device (e.g. a PC and a phone)
// posting from behind the same address, most commonly a shared home/office
// network. Unlike SuspiciousFingerprint (one fingerprint, many IPs), this
// is the mirror case: one IP, several device classes. Shown on the admin
// BAN page's 複数端末から投稿しているIP section for the admin to review;
// nothing here is ever banned automatically.
export interface MultiDeviceIP {
  ip: string;
  classes: string[];
  lastSeen: string;
}

// An IP that has cast at least one cancel vote (BAD投票) within the last
// hour and has never itself submitted a request
// (backend/internal/store.Store.VoteOnlyVoters, windowed by
// VoteOnlyVoterWindow). Shown on the admin BAN page for the admin to
// review and ban by hand; nothing here is ever banned automatically.
export interface VoteOnlyVoter {
  ip: string;
  voteCount: number;
  lastVoteAt: string;
}

// An IP that has cast at least one cancel vote (BAD投票) within the last
// few minutes (backend/internal/store.Store.RecentBadVoters). Unlike
// VoteOnlyVoter, this includes IPs that have also submitted requests
// themselves — it's about who's actively pressing "bad" right now.
// Time-boxed on the backend so the list stays a manageable size. Shown on
// the admin BAN page for the admin to review and ban by hand; nothing here
// is ever banned automatically.
// One cancel vote making up a RecentBadVoter's votes — which video it was
// cast against.
export interface RecentBadVote {
  requestId: string;
  title: string;
  thumbnailUrl: string;
  votedAt: string;
}

export interface RecentBadVoter {
  ip: string;
  voteCount: number;
  lastVoteAt: string;
  // Newest first. Empty for a vote whose request has since been deleted —
  // it still counts toward voteCount, but there's no title/thumbnail left.
  votes: RecentBadVote[];
}

// A "semi-banned" keyword (see backend/internal/keywordlimit): unlike
// BannedKeyword-style outright bans, a title/channel-title match here is
// perfectly allowed content — it just can't have more than limit requests
// pending/playing in the queue at once. A positive cooldownMinutes also
// allows only one matching request (by anyone) per that many minutes.
export interface KeywordLimit {
  keyword: string;
  limit: number;
  cooldownMinutes?: number;
}

// The admin-configured long-video shortening rule (see
// backend/internal/durationlimit): any request whose video is at least
// thresholdSeconds long is capped at capSeconds instead of playing out
// normally. thresholdSeconds of 0 means the feature is off ("短縮しない");
// capSeconds isn't itself editable.
export interface DurationLimit {
  thresholdSeconds: number;
  capSeconds: number;
  // 長い動画もOKモードの曜日 (JST, 0=日曜 … 6=土曜) and its fixed limits.
  longVideoWeekdays: number[];
  longVideoMaxSeconds: number;
  longVideoFastForwardThresholdSeconds: number;
  longVideoFastForwardCapSeconds: number;
}

// A daily fast-forward window (see backend/internal/fastforward): starting
// at hour (0-23, JST) and running for durationMinutes, during which a
// backed-up queue plays each request for only fastForwardCapSeconds
// (AppConfig) instead of the normal minimum, extended by
// fastForwardPerLikeSeconds per like on the request. likeExtend windows
// use a shorter base (90 seconds instead of 2 minutes). The window only
// applies while at least minPending requests are pending.
export interface FastForwardWindow {
  hour: number;
  durationMinutes: number;
  likeExtend: boolean;
  minPending: number;
}

// A single entry in the admin-curated playlist the viewer screen plays, in
// order, whenever the request queue is empty. Distinct from FallbackTrack
// (the automatic World/Japan Top 100 fallback): this list is a plain,
// ordered list of URLs the admin controls directly.
export interface PlaylistTrack {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  url: string;
}

export interface PlaylistResolveError {
  line: number;
  url: string;
  message: string;
}

export interface PlaylistUpdateResult {
  tracks: PlaylistTrack[];
  errors: PlaylistResolveError[];
}

// Result of expanding a YouTube playlist URL into its member videos' watch
// URLs (see AdminPlaylistPage) — these aren't saved yet, just handed back
// for the admin to review/prune before the existing save flow resolves them.
export interface PlaylistImportResult {
  urls: string[];
}

// One video's counters (backend/internal/analytics.VideoStat) over whatever
// date range produced them (a day, a week, or all time), tallied across
// every request for it in that range, including requests long since
// finished and dropped from the live queue.
export interface VideoStat {
  platform: string;
  videoId: string;
  title: string;
  channelTitle: string;
  requestCount: number;
  totalLikes: number;
  totalCancelVotes: number;
  // スベってる(😒) presses; missing from an older backend.
  totalSuberu?: number;
}

// One channel/artist's request count over the same range, summed across
// every video seen under that exact channel title.
export interface ChannelStat {
  channelTitle: string;
  requestCount: number;
}

// One requester name's likes received over the same range
// (backend/internal/analytics.RequesterStat). Only requests submitted with a
// name are counted, grouped by exact name.
export interface RequesterStat {
  name: string;
  totalLikes: number;
}

export type StatsPeriod = "day" | "week" | "all";

// backend/internal/analytics.TimeSlot — a broad part of the JST day
// (morning 08-13, daytime 14-19, evening 20-01, midnight 02-07) a stats
// query can restrict itself to, on top of period/date. "" (omitted) means
// every time of day, matching the pre-existing (unfiltered) behavior.
export type TimeSlot = "" | "morning" | "daytime" | "evening" | "midnight";

// backend/internal/api.statsResponse — the admin stats screen's view of
// every ranking for one period (and, if any, time-of-day slot), each
// already sorted highest-first and capped at the backend's topN.
// rangeStart/rangeEnd (both YYYY-MM-DD) are omitted for period "all" and
// otherwise echo back exactly what the server computed (e.g. today's date,
// or the Monday-Sunday week containing it), so the admin UI's prev/next
// navigation stays in sync with the server rather than re-deriving "today"
// itself.
export interface StatsSummary {
  period: StatsPeriod;
  rangeStart?: string;
  rangeEnd?: string;
  timeOfDay?: TimeSlot;
  // True for period "day" when today (the default, or the selected slot's
  // portion of today) had nothing recorded yet, so rangeStart/rangeEnd and
  // every ranking below were substituted from the most recent day that does
  // — see backend/internal/api.handleStats.
  previousDayFallback?: boolean;
  // Whether search engines may index this page: false for time-of-day
  // slots and for days/weeks with too few requests — see backend/internal/
  // api.statsIndexable. Absent from older backends.
  indexable?: boolean;
  topChannelsByRequests: ChannelStat[];
  // Best-effort guess from titles/channel names (backend analytics/artist.go).
  topArtistsByRequests?: ArtistStat[];
  topVideosByRequests: VideoStat[];
  topVideosByLikes: VideoStat[];
  topVideosByCancelVotes: VideoStat[];
  // Only videos with at least one スベってる; missing from an older backend.
  topVideosBySuberu?: VideoStat[];
  // Only names with at least one like; missing from an older backend.
  topRequestersByLikes?: RequesterStat[];
}

// backend/internal/analytics.IPLikeRank — a finished JST clock hour
// (date, hour 0-23) in which the caller's IP placed in the top 5 by likes
// received (on requests that finished playing in that hour).
export interface LikeRank {
  date: string;
  hour: number;
  rank: number;
  likes: number;
}

// backend/internal/inquiry.Message — one line of a visitor <-> admin thread.
export interface InquiryMessage {
  id: number;
  ip: string;
  fromAdmin: boolean;
  text: string;
  createdAt: string;
  seen: boolean;
}

// backend/internal/inquiry.Thread — every message exchanged with one IP.
export interface InquiryThread {
  ip: string;
  messages: InquiryMessage[];
  unread: number;
  lastAt: string;
}

// backend/internal/copyrightclaim.Submission — what the 著作権に関する
// お問い合わせ form sends.
export interface CopyrightClaimSubmission {
  videoUrls: string[];
  claimant: "owner" | "agent";
  name: string;
  organization: string;
  rightsHolder: string;
  basis: string;
  proofUrl: string;
  email: string;
  phone: string;
  stopSite: boolean;
  stopStream: boolean;
  details: string;
  agreed: boolean;
}

export type CopyrightClaimStatus = "new" | "in_progress" | "done" | "rejected";

// backend/internal/copyrightclaim.Claim — a stored submission plus the
// admin's handling of it.
export interface CopyrightClaim extends CopyrightClaimSubmission {
  id: number;
  ip: string;
  createdAt: string;
  status: CopyrightClaimStatus;
  adminNote: string;
  updatedAt: string;
}

// backend/internal/chat.Message — ageMs is how long ago it was sent.
// source is "site" for the /play form, or the live platform it was relayed
// from.
export interface ChatMessage {
  id: number;
  source: "site" | NowLiveItem["key"];
  text: string;
  ageMs: number;
}

// backend/internal/analytics.ArtistStat
export interface ArtistStat {
  artist: string;
  requestCount: number;
}

// backend/internal/nowlive.Item — a live-streaming platform and its URL
// (the public endpoint only returns platforms that have one).
export interface NowLiveItem {
  key: "youtube" | "niconico" | "fc2";
  label: string;
  url: string;
}

// backend/internal/theme.Theme — one 今日のテーマ candidate. "pending" is a
// visitor suggestion awaiting the admin's approval; only "approved" themes
// are drawn.
export interface Theme {
  id: number;
  text: string;
  status: "pending" | "approved";
  source: "admin" | "user";
  submitterIp?: string;
  createdAt: string;
  pickCount: number;
  lastPickedAt?: string;
}

// backend/internal/theme.Today — one of the themes drawn for one JST date
// (empty text/date when there's no approved theme to fill that slot).
export interface TodayTheme {
  date: string;
  themeId: number;
  text: string;
}

// backend/internal/theme.Option — a theme visitors can vote for.
export interface ThemeOption {
  id: number;
  text: string;
  votes: number;
  pickCount: number;
}

// backend/internal/theme.Ballot — the vote on a coming theme day's themes
// (date), closing at closesAt (5:00 JST that morning). open is how many of
// its slots the vote decides (the rest the admin pinned); myVote is the
// caller's theme ID, 0 if it hasn't voted.
export interface ThemeBallot {
  date: string;
  closesAt: string;
  open: number;
  options: ThemeOption[];
  myVote: number;
  // Tomorrow's themes once its vote has closed (the vote is on the day
  // after by then).
  tomorrow?: string[];
}

// backend/internal/theme.Past — a theme that went live; votes is how many
// votes won it its slot (0 when drawn or set by the admin).
export interface PastTheme {
  date: string;
  slot: number;
  themeId: number;
  text: string;
  votes: number;
}

// The admin theme endpoints' response: today holds one entry per slot
// (backend theme.Slots), and next the themes reserved for tomorrow's theme
// day, which the admin can swap before they go live. nextPinned marks the
// ones the admin chose (they win over the vote), nextVotes how many votes
// won a slot (0 if drawn).
export interface AdminThemes {
  themes: Theme[];
  today: TodayTheme[];
  next: TodayTheme[];
  nextPinned: boolean[];
  nextVotes: number[];
  ballot: ThemeBallot;
}

// backend/internal/poll.View — a poll (アンケート) with its totals: votes
// per option, how many visitors answered, and the caller's own answer
// (option indexes, empty if none). multiple polls take several options.
// closed is also true once the deadline (absent for none) has passed.
export interface Poll {
  id: number;
  question: string;
  options: string[];
  multiple: boolean;
  closed: boolean;
  deadline?: string;
  createdAt: string;
  votes: number[];
  voters: number;
  myChoices: number[];
}

// backend/internal/safeip.Entry — an IP that keeps working (requests,
// votes, ...) even while banned, and is never auto-banned.
export interface SafeIP {
  ip: string;
  note: string;
  addedAt: string;
}

// 制限モード (backend/internal/watchlist): a user whose permanent ban an
// admin lifted on probation. Requests matching the watchlist keywords (title
// or channel title), global banned keywords, blocked uploaders or
// sensitive/age-restricted videos are refused and counted as strikes;
// strikeLimit strikes ban them permanently again.
export interface WatchlistLinkedIP {
  ip: string;
  linkedAt: string;
}

export interface WatchlistStrike {
  at: string;
  ip: string;
  title?: string;
  channelTitle?: string;
  url?: string;
  reason: string;
}

export interface WatchlistUser {
  ip: string;
  note: string;
  banReason?: string;
  addedAt: string;
  fingerprints: string[];
  linkedIPs: WatchlistLinkedIP[];
  strikeCount: number;
  strikes: WatchlistStrike[];
  // Set once the user reached strikeLimit and was banned again.
  bannedAt?: string;
}

export interface Watchlist {
  users: WatchlistUser[];
  keywords: string[];
  strikeLimit: number;
}

// GET /api/filler: what every player shows while the request queue is
// empty (backend internal/filler). seq changes with every new track (even
// a repeat of the same video); positionSeconds is where in the video
// playback is right now.
export interface FillerNowPlaying {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  source: "playlist" | "fallback";
  seq: number;
  positionSeconds: number;
  durationSeconds?: number;
}
