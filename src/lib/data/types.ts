import type { ComponentRecord, Profile, Project } from "@/lib/types";
import type { VideoProvider } from "@/lib/video/providers";
import type { UploadOptions } from "@/lib/video/upload";
import type { TrackDef } from "@/lib/sim/types";

export interface Progress {
  userId: string;
  completedTopics: string[];
  bookmarks: string[];
  lastTopic: string | null;
  /** question ids answered correctly at least once (XP is only ever awarded once per question) */
  correctQuestions: string[];
  quizAttempts: QuizAttempt[];
  watchedVideos: string[];
  /** records per track: best lap etc. */
  records: Record<string, { bestLapS?: number; bestCompletion?: number; wins?: number }>;
}

export interface QuizAttempt {
  id: string;
  quizId: string;
  at: string;
  answers: Record<string, number>;
  correct: number;
  total: number;
  percent: number;
  passed: boolean;
  xpAwarded: number;
  /** Part of xpAwarded that is the quiz-pass bonus (null for attempts recorded before the breakdown existed). */
  passBonus?: number | null;
}

export type XpEventType =
  | "lesson-complete"
  | "question-correct"
  | "quiz-pass"
  | "project-created"
  | "validation-pass"
  | "code-check-pass"
  | "simulation-first"
  | "lap-complete"
  | "record-improved"
  | "sumo-win"
  | "track-created"
  | "competition-win"
  | "inactivity-penalty";

export interface XpEvent {
  id: string;
  userId: string;
  type: XpEventType;
  refId: string;
  amount: number;
  at: string;
  /** ledger category: build · quiz · challenge · learning · penalty · competition */
  source?: XpSource;
  description?: string | null;
  /** quiz attempt this XP came from */
  attemptId?: string | null;
}

export type XpSource = "build" | "quiz" | "challenge" | "learning" | "penalty" | "competition";

export const XP_SOURCE_LABEL: Record<XpSource, string> = {
  build: "Building & simulation",
  quiz: "Topic quiz",
  challenge: "Challenge",
  learning: "Lesson",
  penalty: "Daily learning penalty",
  competition: "Competition",
};

/** Source for ledger rows written before the source column existed (mirrors the 0007 backfill). */
export function sourceOf(e: Pick<XpEvent, "type" | "refId" | "source">): XpSource {
  if (e.source) return e.source;
  if (e.type === "quiz-pass") return e.refId.startsWith("topic:") ? "quiz" : "challenge";
  if (e.type === "question-correct") return "quiz";
  if (e.type === "lesson-complete") return "learning";
  if (e.type === "inactivity-penalty") return "penalty";
  if (e.type === "competition-win") return "competition";
  return "build";
}

export interface RankEvent {
  id: string;
  oldLevel: number | null;
  newLevel: number;
  /** lifetime XP when promoted */
  xpAt: number;
  at: string;
  /** the rank-up celebration has been shown */
  seen: boolean;
  note: string | null;
}

/** Leaderboard eligibility: strictly more than 50 lifetime XP. */
export const LEADERBOARD_MIN_XP = 50;

/**
 * Default XP rules. In cloud mode the amounts live in the Supabase `xp_rules` table (admins edit them in
 * /admin → XP Rules) and the server decides what each event is worth; in local mode admin overrides are
 * stored with the other admin content. XP rewards real work — own designs, own code, successful runs.
 */
export const XP_RULES: Record<XpEventType, { amount: number; label: string; description: string; limit?: number; editable: boolean }> = {
  "validation-pass": { amount: 60, label: "Designed a working robot", description: "Your own robot design (components, wiring, power) passes validation. Once per project; Garage designs don't count.", editable: true },
  "code-check-pass": { amount: 80, label: "Wrote own code that matches the circuit", description: "Your own program compiles and matches your wiring. Code that is mostly a starter template or Garage firmware earns nothing.", editable: true },
  "lap-complete": { amount: 150, label: "Completed a track with own code", description: "Your own code drives the robot round a track in the Simulation Arena. Once per project and track.", editable: true },
  "sumo-win": { amount: 150, label: "Won a sumo match with own code", description: "Your own code wins a sumo match. Once per arena and opponent level.", editable: true },
  "record-improved": { amount: 25, label: "Beat own best lap", description: "Your own code beats your previous best lap on a track.", editable: true },
  "track-created": { amount: 20, label: "Designed a track", description: "Saved a new track in the Track Designer.", limit: 5, editable: true },
  "competition-win": { amount: 200, label: "Won a competition", description: "Awarded for club competition wins.", editable: true },
  "lesson-complete": { amount: 20, label: "Completed a lesson", description: "Marked a Beast Topic as complete.", editable: true },
  "quiz-pass": { amount: 25, label: "Passed a quiz", description: "Bonus for passing a quiz (each question also carries its own XP).", editable: true },
  "question-correct": { amount: 0, label: "Answered a question correctly", description: "Each question carries its own XP, awarded once.", editable: false },
  "inactivity-penalty": { amount: 10, label: "Day without Beast Topics or quizzes", description: "Deducted for each day with no topic studied, video watched, lesson completed or quiz taken. Never takes XP below 0; staff are exempt.", editable: true },
  "project-created": { amount: 0, label: "Created a project", description: "Retired: creating or opening projects no longer earns XP (older history may still show it).", editable: false },
  "simulation-first": { amount: 0, label: "First simulation", description: "Retired: just running a simulation no longer earns XP — completing tracks with own code does.", editable: false },
};

export interface XpRuleValue {
  amount: number;
  /** maximum number of times a student can earn this (null = unlimited) */
  limit: number | null;
}

export interface XpConfig {
  rules: Record<XpEventType, XpRuleValue>;
  penalty: { enabled: boolean; timezone: string; start: string; maxDaysBack: number };
}

export function defaultXpConfig(): XpConfig {
  const rules = Object.fromEntries(Object.entries(XP_RULES).map(([k, v]) => [k, { amount: v.amount, limit: v.limit ?? null }])) as Record<XpEventType, XpRuleValue>;
  return { rules, penalty: { enabled: true, timezone: "Asia/Kolkata", start: new Date().toISOString().slice(0, 10), maxDaysBack: 30 } };
}

export type LearningActivityKind = "topic" | "video" | "lesson" | "quiz";

export interface Video {
  id: string;
  title: string;
  url: string;
  thumbnail?: string;
  description: string;
  competition: "race" | "line" | "sumo" | "all";
  topicId?: string;
  difficulty: "beginner" | "intermediate" | "advanced";
  category: "Electronics" | "Arduino" | "Sensors" | "Motor Drivers" | "Chassis" | "Line Following" | "Robo Race" | "Robo War" | "Advanced Robotics";
  /** "url" (a link to a video platform — every older entry) or "upload" (a file in the private video bucket) */
  source?: "url" | "upload";
  provider?: VideoProvider;
  /** uploaded file: object path in the lesson-videos bucket */
  storagePath?: string;
  /** uploaded thumbnail: object path in the lesson-videos bucket (otherwise `thumbnail` is an https URL) */
  thumbnailPath?: string;
  mime?: string;
  sizeBytes?: number;
  /** portrait player (Shorts / Reels) */
  vertical?: boolean;
  /** drafts are visible to administrators only */
  published?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export const VIDEO_CATEGORIES: Video["category"][] = ["Electronics", "Arduino", "Sensors", "Motor Drivers", "Chassis", "Line Following", "Robo Race", "Robo War", "Advanced Robotics"];

export interface Announcement {
  id: string;
  title: string;
  body: string;
  at: string;
  kind: "announcement" | "competition" | "challenge";
}

export interface Mission {
  day: string;
  title: string;
  description: string;
  topicIds: string[];
}

export interface CompetitionRules {
  sumo: { maxLength_mm: number; maxWidth_mm: number; maxMass_g: number; matchTimeS: number; startDelayS: number };
  race: { laps: number; maxLength_mm: number; maxWidth_mm: number };
  line: { maxLength_mm: number; maxWidth_mm: number; timeLimitS: number };
  bluetoothAllowedInSumo: boolean;
}

export interface AdminContent {
  videos: Video[];
  announcements: Announcement[];
  missions: Mission[] | null; // null = default schedule
  rules: CompetitionRules;
  componentOverrides: Record<string, Partial<ComponentRecord>>;
  addedComponents: ComponentRecord[];
  featuredProjects: string[];
  topicOverrides: Record<string, { title?: string; summary?: string; extraNotes?: string }>;
  /** local mode only — cloud mode keeps XP settings in the xp_rules / xp_settings tables */
  xpConfig?: XpConfig;
  extraQuestions: { topicId: string; question: import("@/lib/learning/types").QuizQuestion }[];
}

export const DEFAULT_RULES: CompetitionRules = {
  sumo: { maxLength_mm: 100, maxWidth_mm: 100, maxMass_g: 500, matchTimeS: 180, startDelayS: 5 },
  race: { laps: 3, maxLength_mm: 300, maxWidth_mm: 250 },
  line: { maxLength_mm: 300, maxWidth_mm: 250, timeLimitS: 180 },
  bluetoothAllowedInSumo: false,
};

export interface StaffAccount {
  id: string;
  name: string;
  niatId: string | null;
  role: Profile["role"];
  createdAt: string;
}

export interface RoleAuditEntry {
  id: string;
  at: string;
  actorEmail: string | null;
  targetEmail: string | null;
  oldRole: string | null;
  newRole: string;
  action: "promote" | "revoke" | "bootstrap";
  note: string | null;
}

/** Contact and ID details only the student and administrators can read (cloud: table profile_private). */
export interface PrivateDetails {
  /** sign-in email (own account only) */
  email: string | null;
  /** +919876543210 */
  phone: string | null;
  /** e.g. N24H0180001 or N24H01B0002 — set at sign-up, cannot be changed by the student afterwards */
  niatId: string | null;
  /** student ID from before the NIAT format was enforced (kept, never reformatted) */
  legacyStudentId: string | null;
}

export interface NewAccountInput {
  niatId: string;
  name: string;
  campus: string;
  /** initial password chosen by the administrator */
  password: string;
  role: "student" | "admin";
}

/** Local mode only: the first account on this browser (cloud accounts are created by administrators). */
export interface SignUpInput {
  name: string;
  password: string;
  /** +919876543210 (optional) */
  phone?: string;
  /** e.g. N24H0180001 or N24H01B0002 */
  niatId: string;
  /** campus / college name, e.g. KKH */
  campus: string;
}

/** Daily activity streak (cloud: my_streak(), from the server-side streak_days table). */
export interface StreakInfo {
  current: number;
  longest: number;
  /** true only when there is activity in today's streak day (a day ends at 23:59 local time) */
  activeToday: boolean;
  lastActive: string | null;
  /** YYYY-MM-DD of the current streak day in the student's timezone */
  today: string;
  timezone: string;
}

export type NiatReviewIssue = "missing" | "legacy-invalid" | "legacy-duplicate" | "legacy-unclaimed" | "campus-missing";
export interface NiatReviewRow {
  id: string;
  name: string;
  email: string;
  campus: string;
  niatId: string | null;
  legacyStudentId: string | null;
  issue: NiatReviewIssue;
  createdAt: string;
}

export type AccountStatus = "active" | "unconfirmed" | "suspended";
export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  niatId: string | null;
  legacyStudentId: string | null;
  avatar: string | null;
  role: Profile["role"];
  xp: number;
  dailyXp: number;
  rankLevel: number;
  createdAt: string;
  lastSignInAt: string | null;
  status: AccountStatus;
  campus: string;
}
export interface AdminUserQuery {
  search?: string;
  role?: Profile["role"] | "";
  status?: AccountStatus | "";
  minRank?: number | null;
  maxRank?: number | null;
  /** campus name contains this text; "(none)" = no campus set */
  campus?: string;
  limit: number;
  offset: number;
}

export interface Backend {
  readonly mode: "local" | "supabase";
  currentUser(): Promise<Profile | null>;
  /** Local mode only: true while this browser has no accounts yet (the first one becomes its Super Admin). */
  needsSetup(): Promise<boolean>;
  /** Local mode only: create this browser's first account (its Super Admin). Cloud mode has no public sign-up. */
  setupDevice(input: SignUpInput): Promise<Profile>;
  /** The signed-in student's own phone / NIAT ID. */
  getMyDetails(): Promise<PrivateDetails>;
  /** Adds missing details. A NIAT ID can be set once; the phone can be updated. Validated on the server. */
  completeMyDetails(input: { niatId?: string; phone?: string }): Promise<PrivateDetails>;
  /** True if the NIAT ID is well-formed and not registered yet (rate limited). */
  niatIdAvailable(niatId: string): Promise<boolean>;
  /** Uploads a profile picture (validated, resized and re-encoded) and returns the updated profile. */
  setAvatar(file: Blob): Promise<Profile>;
  removeAvatar(): Promise<Profile>;
  /** Admins: registered accounts with contact details (cloud: admin_list_users). */
  adminListUsers(q: AdminUserQuery): Promise<{ rows: AdminUserRow[]; total: number }>;
  /** Admins: correct a student's campus name (validated on the server, logged). Returns the stored value. */
  adminSetCampus(userId: string, campus: string): Promise<string>;
  /** Admins: set or correct a NIAT ID after checking it (validated, unique, logged). */
  adminSetNiat(userId: string, niatId: string): Promise<string>;
  /** Admins: accounts whose NIAT ID or campus needs attention. Read-only. */
  adminNiatReview(): Promise<NiatReviewRow[]>;
  /** Admins: campus names in use with their student counts (for the filter). */
  adminCampuses(): Promise<{ campus: string; students: number }[]>;
  /** The signed-in student's daily streak. */
  myStreak(): Promise<StreakInfo | null>;
  /** Admins: every video including drafts, newest first. Students get published videos through getContent(). */
  adminListVideos(): Promise<Video[]>;
  /** Admins: create or update one video (links and uploads alike). */
  saveVideo(v: Video): Promise<Video>;
  /** Admins: delete a video and its uploaded files. */
  deleteVideo(v: Video): Promise<void>;
  /** Admins: upload a video file or thumbnail for a video id; resolves to the stored object path. */
  uploadVideoAsset(kind: "video" | "thumb", videoId: string, file: File, opts?: UploadOptions): Promise<string>;
  /** A playable / displayable URL for an uploaded file (cloud: a signed URL valid for an hour). */
  videoAssetUrl(path: string): Promise<string | null>;
  /** NIAT ID + password. Cloud mode: checked on the server (/api/auth/login), which sets the session cookies. */
  signIn(niatId: string, password: string): Promise<Profile>;
  /** Admins: create an account (no email is involved; role "admin" only by the Super Admin). */
  adminCreateAccount(input: NewAccountInput): Promise<{ userId?: string; message: string }>;
  /** Admins: reset a password, or deactivate / activate an account. Resolves with a message for the admin. */
  adminAccountAction(userId: string, action: "reset_password" | "deactivate" | "activate", password?: string): Promise<string>;
  /** Admins: is this NIAT ID free for a new account? */
  adminNiatAvailable(niatId: string): Promise<boolean>;
  /** One simulator heartbeat (about once a minute) for the admin health report. Cloud mode only. */
  simHeartbeat?(p: { id: string; mode: string; ended: boolean; fpsAvg: number | null; fpsMin: number | null; errors: number; heapMb: number | null }): Promise<void>;
  signOut(): Promise<void>;
  updateProfile(p: Partial<Profile> & { id: string }): Promise<Profile>;
  listProfiles(): Promise<Profile[]>;
  /** Super Admin only: set a user's role to student or admin (enforced on the server in cloud mode, audited). */
  setRole(userId: string, role: "student" | "admin", note?: string): Promise<void>;
  /** Super Admin only: find a registered account by NIAT ID. */
  findUserByNiat(niatId: string): Promise<StaffAccount | null>;
  /** Admins: accounts with admin or super_admin role. */
  listStaff(): Promise<StaffAccount[]>;
  /** Admins: role-change history, newest first. */
  listRoleAudit(): Promise<RoleAuditEntry[]>;

  listProjects(ownerId: string): Promise<Project[]>;
  listAllProjects(): Promise<Project[]>;
  saveProject(p: Project): Promise<void>;
  deleteProject(id: string): Promise<void>;

  listTracks(ownerId: string | null): Promise<TrackDef[]>;
  saveTrack(t: TrackDef): Promise<void>;
  deleteTrack(id: string): Promise<void>;

  getProgress(userId: string): Promise<Progress>;
  saveProgress(p: Progress): Promise<void>;

  /** Server-validated XP award: idempotent per (user, type, refId). Returns XP actually awarded. */
  awardXp(userId: string, type: XpEventType, refId: string, amount?: number, description?: string): Promise<{ awarded: number; total: number }>;
  /** Students with more than LEADERBOARD_MIN_XP lifetime XP, highest first (filtered by the database in cloud mode). */
  listLeaderboard(): Promise<Profile[]>;
  listRankHistory(userId: string): Promise<RankEvent[]>;
  /** Marks rank-up celebrations as shown so they never replay. */
  markRankSeen(ids: string[]): Promise<void>;
  listXpEvents(userId?: string): Promise<XpEvent[]>;
  /** XP amounts and the inactivity-penalty settings (everyone can read; admins can save). */
  getXpConfig(): Promise<XpConfig>;
  saveXpConfig(cfg: XpConfig): Promise<void>;
  /** Records today's learning activity (studying a topic, watching a video) so the day isn't penalised. */
  recordActivity(kind: LearningActivityKind, ref: string): Promise<void>;
  /** Applies the daily penalty for past days without learning activity (server-side in cloud mode). */
  applyInactivityPenalties(): Promise<{ deducted: number; days: number }>;
  /**
   * Graded on the server in Supabase mode (answer keys are not readable by students).
   * Idempotent per attempt: the client creates `attemptId` (a UUID) when the attempt starts and sends the same id
   * on every retry. A repeat returns the stored result and awards no XP; only a new attempt id is a new attempt.
   */
  submitQuiz(userId: string, quizId: string, answers: Record<string, number>, attemptId?: string): Promise<QuizAttempt>;

  getContent(): Promise<AdminContent>;
  saveContent(c: Partial<AdminContent>): Promise<AdminContent>;
}

export type { TrackDef };
