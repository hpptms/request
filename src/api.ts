import type {
  AccountMe,
  AdminVideoRequest,
  AppConfig,
  BannedIP,
  BroadcastState,
  CancelVoteResult,
  DurationLimit,
  FallbackTrack,
  FastForwardWindow,
  HeatmapReport,
  ChatMessage,
  InquiryMessage,
  CopyrightClaim,
  CopyrightClaimStatus,
  CopyrightClaimSubmission,
  InquiryThread,
  KeywordLimit,
  LikeRank,
  LikeResult,
  MultiDeviceIP,
  NowLiveItem,
  PlaylistImportResult,
  PlaylistTrack,
  FillerNowPlaying,
  PlaylistUpdateResult,
  RecentBadVoter,
  SearchResult,
  StatsSummary,
  SuspiciousFingerprint,
  AdminThemes,
  PastTheme,
  Poll,
  ThemeBallot,
  BanEvasion,
  SafeIP,
  Watchlist,
  TimeSlot,
  VideoRequest,
  VoteOnlyVoter,
  VoteQuota,
} from "./types";
import { getDeviceFingerprint } from "./lib/deviceFingerprint";

// Relative by default: works both behind the Docker/nginx reverse proxy and
// with the Vite dev server proxy configured in vite.config.ts. Override via
// VITE_API_BASE_URL only if the API is served from a different origin.
// Exported so components that need a plain URL rather than a JSON fetch
// (BroadcastOverlay's <img src>) can build one without duplicating this
// logic.
export const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "/api";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      "Content-Type": "application/json",
      // See deviceFingerprint.ts / backend/internal/fingerprint: a
      // heuristic signal only, read solely by the admin BAN page — sent on
      // every call for simplicity, harmless on endpoints that ignore it.
      "X-Device-Fingerprint": getDeviceFingerprint(),
    },
    // Needed so the admin session cookie is sent/stored now that the API is
    // a separate origin (api.request.tokyo) from the frontend; harmless
    // no-op for same-origin dev (npm run dev / Docker preview).
    credentials: "include",
    ...init,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error ?? `request failed: ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export const api = {
  getConfig: () => request<AppConfig>("/config"),

  // Visitor accounts + サポーター プラン (see lib/account.ts). These routes
  // only exist while the backend has memberships switched on
  // (AppConfig.membershipEnabled).
  accountMe: () => request<AccountMe>("/account/me"),
  accountRegister: (username: string, password: string) =>
    request<AccountMe>("/account/register", { method: "POST", body: JSON.stringify({ username, password }) }),
  accountLogin: (username: string, password: string) =>
    request<AccountMe>("/account/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  accountLogout: () => request<void>("/account/logout", { method: "POST" }),
  // Returns Stripe-hosted page URLs to send the browser to.
  billingCheckout: () => request<{ url: string }>("/billing/checkout", { method: "POST" }),
  billingPortal: () => request<{ url: string }>("/billing/portal", { method: "POST" }),
  // Re-reads the plan from Stripe (on return from Checkout, in case the
  // webhook hasn't arrived yet).
  billingSync: () => request<AccountMe>("/billing/sync", { method: "POST" }),

  // Whether the caller's own IP is currently banned — used to redirect a
  // banned visitor to /notice (see App.tsx's BanRedirect). Never cached
  // (per-IP), unlike getConfig above.
  getBanStatus: () => request<{ banned: boolean }>("/ban-status"),

  // Public request/like/bad-vote rankings (backend/internal/analytics) for
  // one day, one week, or all recorded history — shown on both the public
  // board page and the admin panel's stats screen.
  getStats: (period: "day" | "week" | "all", date?: string, timeOfDay?: TimeSlot) => {
    const params = new URLSearchParams({ period });
    if (date) params.set("date", date);
    if (timeOfDay) params.set("timeOfDay", timeOfDay);
    return request<StatsSummary>(`/stats?${params}`);
  },

  listRequests: () => request<VideoRequest[]>("/requests"),

  createRequest: (url: string, requesterName: string, twoMinuteRequest = false) =>
    request<VideoRequest>("/requests", {
      method: "POST",
      body: JSON.stringify({ url, requesterName, twoMinuteRequest }),
    }),

  // Admin-only test tool (see AdminInterruptPage): queues url past the
  // same-video cooldown and to the front of the pending queue. The backend
  // rejects adminInterrupt from anyone without an admin session with 403.
  adminInterruptRequest: (url: string) =>
    request<VideoRequest>("/requests", {
      method: "POST",
      body: JSON.stringify({ url, requesterName: "", adminInterrupt: true }),
    }),

  playRequest: (id: string) =>
    request<VideoRequest>(`/requests/${id}/play`, { method: "POST" }),

  doneRequest: (id: string) =>
    request<VideoRequest>(`/requests/${id}/done`, { method: "POST" }),

  // Called by the viewer screen when a video finishes playing on its own,
  // to advance the queue. Requires the same admin session the viewer
  // screen itself is gated behind.
  finishRequest: (id: string) =>
    request<VideoRequest>(`/requests/${id}/finish`, { method: "POST" }),

  deleteRequest: (id: string) =>
    request<void>(`/requests/${id}`, { method: "DELETE" }),

  // Self-service withdrawal: the server only allows this for the request's
  // own submitter (matched by IP), unlike deleteRequest above (admin-only).
  cancelMyRequest: (id: string) =>
    request<void>(`/requests/${id}/mine`, { method: "DELETE" }),

  voteCancel: (id: string) =>
    request<CancelVoteResult>(`/requests/${id}/cancel-vote`, { method: "POST" }),

  // isSuper: 超いいね(😍) — counts as two likes and spends two of the
  // hourly like points.
  likeRequest: (id: string, isSuper = false) =>
    request<LikeResult>(`/requests/${id}/${isSuper ? "super-like" : "like"}`, { method: "POST" }),

  // スベってる(😒): counted once per visitor per request, no quota/penalty.
  suberu: (id: string) =>
    request<{ suberuCount: number }>(`/requests/${id}/suberu`, { method: "POST" }),

  // Remaining hourly like/bad allowance for the caller's IP.
  getMyVoteQuota: () => request<VoteQuota>("/my-vote-quota"),

  search: (query: string) =>
    request<SearchResult[]>(`/search?q=${encodeURIComponent(query)}`),

  // World/Japan Top 100 tracks played by the viewer screen when its queue is
  // empty. May be an empty list if the backend hasn't resolved any yet (or
  // has no YouTube API key configured) — callers should fall back to
  // fallbackPlaylist.ts's static list in that case.
  getFallbackPlaylist: () => request<FallbackTrack[]>("/fallback-playlist"),

  // Admin-curated playlist played, in order, whenever the request queue is
  // empty. Takes priority over getFallbackPlaylist above when non-empty.
  getPlaylist: () => request<PlaylistTrack[]>("/playlist"),

  // What plays while the request queue is empty, decided by the server so
  // every player stays in sync (see useFillerNowPlaying).
  getFiller: () => request<{ nowPlaying: FillerNowPlaying | null }>("/filler"),
  // A player reporting that filler play seq ended (or, failed, couldn't be
  // played at all) — the server ignores implausibly early reports.
  reportFillerEnded: (seq: number, failed = false) =>
    request<{ advanced: boolean }>("/filler/ended", { method: "POST", body: JSON.stringify({ seq, failed }) }),

  // GA4 Realtime active users (map points + prefecture totals) (see backend/internal/ga4heatmap) —
  // may have empty points if the backend hasn't refreshed yet, or has no
  // GA4 property configured; callers should fall back to
  // activeUsersHeatmap.ts's MOCK_ACTIVE_USERS in that case (empty points).
  // Finished time slots (last 7 days) where the caller's IP ranked in the
  // top 5 by likes received (see backend handleMyLikeRanks).
  getMyLikeRanks: () => request<{ ranks: LikeRank[] }>("/my-like-ranks"),

  // Visitor -> admin message, and the admin's replies to the caller's IP
  // (best-effort: matched by IP only, see backend/internal/inquiry).
  sendInquiry: (text: string) =>
    request<{ ok: boolean }>("/inquiries", { method: "POST", body: JSON.stringify({ text }) }),
  getMyReplies: () => request<{ replies: InquiryMessage[] }>("/my-replies"),
  ackReplies: (ids: number[]) =>
    request<void>("/my-replies/ack", { method: "POST", body: JSON.stringify({ ids }) }),

  // Live-stream links shown in the board page's NOW LIVE box.
  getNowLive: () => request<{ items: NowLiveItem[] }>("/now-live"),
  adminGetNowLive: () => request<{ items: NowLiveItem[] }>("/admin/now-live"),
  adminSetNowLive: (urls: Record<string, string>) =>
    request<{ items: NowLiveItem[] }>("/admin/now-live", { method: "PUT", body: JSON.stringify({ urls }) }),

  // 今日のテーマ (backend/internal/theme): texts is empty while there's no
  // approved theme to draw from.
  getTodayTheme: () => request<{ texts: string[]; date: string }>("/theme/today"),
  // Visitor suggestion, shown to the admin for approval before it can be drawn.
  suggestTheme: (text: string) =>
    request<{ ok: boolean }>("/themes", { method: "POST", body: JSON.stringify({ text }) }),
  // アンケート (backend/internal/poll): open polls first. answerPoll with no
  // choices withdraws the caller's answer; both answer with the full list.
  getPolls: () => request<{ polls: Poll[] }>("/polls"),
  answerPoll: (id: number, choices: number[]) =>
    request<{ polls: Poll[] }>(`/polls/${id}/answer`, { method: "POST", body: JSON.stringify({ choices }) }),
  adminListPolls: () => request<{ polls: Poll[] }>("/admin/polls"),
  // deadline is an ISO instant, or omitted / null for a poll that never closes.
  adminCreatePoll: (question: string, options: string[], multiple: boolean, deadline?: string) =>
    request<{ polls: Poll[] }>("/admin/polls", { method: "POST", body: JSON.stringify({ question, options, multiple, deadline }) }),
  adminSetPollDeadline: (id: number, deadline: string | null) =>
    request<{ polls: Poll[] }>(`/admin/polls/${id}/deadline`, { method: "POST", body: JSON.stringify({ deadline }) }),
  adminClosePoll: (id: number) => request<{ polls: Poll[] }>(`/admin/polls/${id}/close`, { method: "POST" }),
  adminReopenPoll: (id: number) => request<{ polls: Poll[] }>(`/admin/polls/${id}/reopen`, { method: "POST" }),
  adminDeletePoll: (id: number) => request<{ polls: Poll[] }>(`/admin/polls/${id}`, { method: "DELETE" }),
  // The vote on a coming day's themes; themeId 0 withdraws the caller's vote.
  getThemeBallot: () => request<ThemeBallot>("/theme/vote"),
  voteTheme: (themeId: number) =>
    request<ThemeBallot>("/theme/vote", { method: "POST", body: JSON.stringify({ themeId }) }),
  // Themes that went live, newest first.
  getThemeHistory: () => request<{ history: PastTheme[] }>("/theme/history"),
  // Every admin theme call answers with the updated list, today's picks and
  // tomorrow's reservations. slot picks which of the day's themes to change.
  adminListThemes: () => request<AdminThemes>("/admin/themes"),
  adminAddTheme: (text: string) =>
    request<AdminThemes>("/admin/themes", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  adminApproveTheme: (id: number) => request<AdminThemes>(`/admin/themes/${id}/approve`, { method: "POST" }),
  adminDeleteTheme: (id: number) => request<AdminThemes>(`/admin/themes/${id}`, { method: "DELETE" }),
  adminSetTodayTheme: (id: number, slot: number) =>
    request<AdminThemes>(`/admin/themes/${id}/today?slot=${slot}`, { method: "POST" }),
  adminRedrawTheme: (slot: number) => request<AdminThemes>(`/admin/themes/redraw?slot=${slot}`, { method: "POST" }),
  adminSetNextTheme: (id: number, slot: number) =>
    request<AdminThemes>(`/admin/themes/${id}/next?slot=${slot}`, { method: "POST" }),
  adminRedrawNextTheme: (slot: number) => request<AdminThemes>(`/admin/themes/redraw-next?slot=${slot}`, { method: "POST" }),
  // Hands a pinned slot of tomorrow's back to the vote.
  adminUnpinNextTheme: (slot: number) => request<AdminThemes>(`/admin/themes/unpin-next?slot=${slot}`, { method: "POST" }),

  // /play's throwaway chat (backend/internal/chat).
  // viewerComments: whether /viewer shows these (the admin 機能 tab switch).
  getChat: (afterId: number) =>
    request<{ messages: ChatMessage[]; viewerComments?: boolean }>(`/chat?after=${afterId}`),
  sendChat: (text: string) =>
    request<{ ok: boolean }>("/chat", { method: "POST", body: JSON.stringify({ text }) }),

  adminListInquiries: () => request<{ threads: InquiryThread[]; unread: number }>("/admin/inquiries"),
  adminReadInquiry: (ip: string) =>
    request<void>(`/admin/inquiries/${encodeURIComponent(ip)}/read`, { method: "POST" }),
  adminReplyInquiry: (ip: string, text: string) =>
    request<{ ok: boolean }>(`/admin/inquiries/${encodeURIComponent(ip)}/reply`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  adminDeleteInquiry: (ip: string) =>
    request<void>(`/admin/inquiries/${encodeURIComponent(ip)}`, { method: "DELETE" }),

  // Copyright holders' takedown requests (backend/internal/copyrightclaim).
  submitCopyrightClaim: (claim: CopyrightClaimSubmission) =>
    request<{ ok: boolean }>("/copyright-claims", { method: "POST", body: JSON.stringify(claim) }),
  adminListCopyrightClaims: () =>
    request<{ claims: CopyrightClaim[]; newCount: number }>("/admin/copyright-claims"),
  adminUpdateCopyrightClaim: (id: number, status: CopyrightClaimStatus, adminNote: string) =>
    request<CopyrightClaim>(`/admin/copyright-claims/${id}`, {
      method: "PUT",
      body: JSON.stringify({ status, adminNote }),
    }),
  adminDeleteCopyrightClaim: (id: number) => request<void>(`/admin/copyright-claims/${id}`, { method: "DELETE" }),

  getHeatmap: () => request<HeatmapReport>("/heatmap"),

  adminSetPlaylist: (urls: string[]) =>
    request<PlaylistUpdateResult>("/admin/playlist", {
      method: "PUT",
      body: JSON.stringify({ urls }),
    }),

  // Expands a YouTube playlist URL into its member videos' watch URLs.
  // Doesn't save anything by itself — the caller appends the result into
  // the playlist textarea for review, then saves via adminSetPlaylist.
  adminImportYouTubePlaylist: (url: string) =>
    request<PlaylistImportResult>("/admin/playlist/import", {
      method: "POST",
      body: JSON.stringify({ url }),
    }),

  adminLogin: (username: string, password: string) =>
    request<{ ok: boolean }>("/admin/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),

  adminLogout: () => request<void>("/admin/logout", { method: "POST" }),

  adminSession: () => request<{ authenticated: boolean }>("/admin/session"),

  adminListRequests: () => request<AdminVideoRequest[]>("/admin/requests"),

  // Sent periodically by the viewer screen while it's driving the queue;
  // without it (nobody has /viewer open) the server advances the queue on
  // its own clock instead (see backend api.RunAutoAdvance).
  adminViewerHeartbeat: () => request<void>("/admin/viewer-heartbeat", { method: "POST" }),

  adminListBans: () => request<BannedIP[]>("/admin/bans"),

  // temporary: true bans for 1 hour (auto-lifted); omitted/false bans
  // permanently until an admin manually unbans.
  adminBanIP: (ip: string, temporary?: boolean) =>
    request<{ ok: boolean }>("/admin/bans", {
      method: "POST",
      body: JSON.stringify({ ip, temporary: !!temporary }),
    }),

  adminUnbanIP: (ip: string) =>
    request<void>(`/admin/bans/${encodeURIComponent(ip)}`, { method: "DELETE" }),

  // Device fingerprints currently sighted from several distinct IPs in a
  // short span — a heuristic for someone rotating through a proxy/VPN pool
  // (see backend/internal/fingerprint). Never banned automatically.
  adminListSuspiciousFingerprints: () =>
    request<SuspiciousFingerprint[]>("/admin/suspicious-fingerprints"),

  // Banned devices seen again from a different IP (BAN回避の疑い — see
  // backend/internal/banevasion). Never banned automatically.
  adminListBanEvasion: () => request<BanEvasion[]>("/admin/ban-evasion"),

  // IPs currently sighted with more than one device class (desktop vs.
  // mobile) in a short span — a heuristic for more than one physical
  // device (e.g. a PC and a phone) sharing one network (see
  // backend/internal/devicemix). Never banned automatically.
  adminListMultiDeviceIPs: () => request<MultiDeviceIP[]>("/admin/multi-device-ips"),

  // IPs that have cast a cancel vote (BAD投票) within the last hour (see
  // backend's VoteOnlyVoterWindow) but never submitted a request
  // themselves. Never banned automatically.
  adminListVoteOnlyVoters: () => request<VoteOnlyVoter[]>("/admin/vote-only-voters"),

  // IPs that have cast a cancel vote (BAD投票) within the last few minutes
  // (see backend's RecentBadVoteWindow), including IPs that have also
  // submitted requests themselves. Never banned automatically.
  adminListRecentBadVoters: () => request<RecentBadVoter[]>("/admin/recent-bad-voters"),

  adminListKeywords: () => request<string[]>("/admin/keywords"),

  adminAddKeyword: (keyword: string) =>
    request<{ ok: boolean }>("/admin/keywords", {
      method: "POST",
      body: JSON.stringify({ keyword }),
    }),

  adminRemoveKeyword: (keyword: string) =>
    request<void>(`/admin/keywords/${encodeURIComponent(keyword)}`, { method: "DELETE" }),

  // Words allowed to contain a banned keyword (e.g. 裸足 contains 裸): they
  // are ignored when a requested title is checked against the ban list.
  adminListSafeWords: () => request<string[]>("/admin/safewords"),

  adminAddSafeWord: (word: string) =>
    request<{ ok: boolean }>("/admin/safewords", {
      method: "POST",
      body: JSON.stringify({ word }),
    }),

  adminRemoveSafeWord: (word: string) =>
    request<void>(`/admin/safewords/${encodeURIComponent(word)}`, { method: "DELETE" }),

  // 制限モード (backend/internal/watchlist): lift a ban on probation, with
  // stricter keyword checks and an automatic re-ban after repeated strikes.
  adminGetWatchlist: () => request<Watchlist>("/admin/watchlist"),

  adminAddWatchlist: (ip: string, note = "") =>
    request<{ ok: boolean }>("/admin/watchlist", {
      method: "POST",
      body: JSON.stringify({ ip, note }),
    }),

  // Moves every permanent manual ban (手動BAN) to restricted mode at once.
  adminConvertPermanentBans: () =>
    request<{ converted: number }>("/admin/watchlist/convert-permanent-bans", { method: "POST" }),

  adminRemoveWatchlist: (ip: string) =>
    request<void>(`/admin/watchlist/users/${encodeURIComponent(ip)}`, { method: "DELETE" }),

  adminAddWatchlistKeyword: (keyword: string) =>
    request<{ ok: boolean }>("/admin/watchlist/keywords", {
      method: "POST",
      body: JSON.stringify({ keyword }),
    }),

  adminRemoveWatchlistKeyword: (keyword: string) =>
    request<void>(`/admin/watchlist/keywords/${encodeURIComponent(keyword)}`, { method: "DELETE" }),

  // Safe IPs: keep working even while banned and are never auto-banned
  // (backend/internal/safeip).
  adminListSafeIPs: () => request<SafeIP[]>("/admin/safe-ips"),

  adminAddSafeIP: (ip: string, note: string) =>
    request<{ ok: boolean }>("/admin/safe-ips", {
      method: "POST",
      body: JSON.stringify({ ip, note }),
    }),

  adminRemoveSafeIP: (ip: string) =>
    request<void>(`/admin/safe-ips/${encodeURIComponent(ip)}`, { method: "DELETE" }),

  adminListKeywordLimits: () => request<KeywordLimit[]>("/admin/keywordlimits"),

  adminSetKeywordLimits: (entries: KeywordLimit[]) =>
    request<KeywordLimit[]>("/admin/keywordlimits", {
      method: "PUT",
      body: JSON.stringify({ entries }),
    }),

  adminListFastForward: () => request<FastForwardWindow[]>("/admin/fastforward"),

  adminSetFastForward: (windows: FastForwardWindow[]) =>
    request<FastForwardWindow[]>("/admin/fastforward", {
      method: "PUT",
      body: JSON.stringify({ windows }),
    }),

  adminGetCommentOverlay: () => request<{ enabled: boolean }>("/admin/comment-overlay"),

  adminSetCommentOverlay: (enabled: boolean) =>
    request<{ enabled: boolean }>("/admin/comment-overlay", {
      method: "PUT",
      body: JSON.stringify({ enabled }),
    }),

  adminGetDurationLimit: () => request<DurationLimit>("/admin/durationlimit"),

  // Omitted fields are left unchanged.
  adminSetDurationLimit: (settings: { thresholdSeconds?: number; longVideoWeekdays?: number[] }) =>
    request<DurationLimit>("/admin/durationlimit", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),

  // Polled by useBroadcastOverlay (viewer/play screens) to detect a new
  // 意思表示 via its triggeredAt.
  getBroadcast: () => request<BroadcastState>("/broadcast"),

  adminBroadcastMessage: (text: string) =>
    request<BroadcastState>("/admin/broadcast/message", {
      method: "POST",
      body: JSON.stringify({ text }),
    }),

  // imageDataUrl is a data: URL, as produced by FileReader.readAsDataURL on
  // the file the admin picked — see AdminBroadcastPage.
  adminBroadcastImage: (imageDataUrl: string) =>
    request<BroadcastState>("/admin/broadcast/image", {
      method: "POST",
      body: JSON.stringify({ imageDataUrl }),
    }),
};

// URL for the current broadcast image (see BroadcastState.imageVersion) —
// not fetched via request()/api above since it's rendered directly as an
// <img src>, not JSON.
export function broadcastImageUrl(imageVersion: number): string {
  return `${API_BASE}/broadcast/image?v=${imageVersion}`;
}
