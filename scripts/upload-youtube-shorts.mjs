"use strict";

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const YOUTUBE_RESUMABLE_UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";

// ---- 머무는 편지 (@dearpet.letter) 브랜드 상수 ----
// 독립 사이트·핸들이 바뀌면 이 블록만 교체하면 된다. (render-card-and-publish.mjs 와 같은 값)
export const DEARPET_BRAND = Object.freeze({
  name: "머무는 편지",
  handle: "dearpet.letter",
  handleAt: "@dearpet.letter",
  siteUrl: "https://pet.bericworks.com",
  hashtags: Object.freeze(["#머무는편지", "#먼저떠나간아이", "#펫로스위로", "#반려견추모", "#반려묘추모"])
});

// 유입 출처 파라미터 규칙: ?utm_source=<channel> (사이트 resolveVisitSource 와 같은 짧은 키)
export function buildDearpetLink(source = "") {
  const src = String(source || "").trim().toLowerCase();
  return src ? `${DEARPET_BRAND.siteUrl}?utm_source=${encodeURIComponent(src)}` : DEARPET_BRAND.siteUrl;
}

export const DEARPET_SITE_URL = buildDearpetLink("youtube");

// ---- 머무는 편지 전용 필터 ----
// 워커 초안이 옛 일반 위로·타로 문구이거나 초자연적 단정이면 쇼츠에 그대로 올리지 않는다.
export const PET_LOSS_FORBIDDEN_PATTERNS = Object.freeze([
  /타로|운세|사주|궁합|별자리/,
  /연애|짝사랑|남자친구|여자친구|소개팅|썸타/,
  /출근|야근|회의|상사|동료|팀장|부장|월급|직장/,
  /하늘나라|무지개|구름\s*위|별(?:이|을|빛|처럼)|밤하늘|달빛|은하수|하늘\s*위에서|지켜보고\s*있|하늘에서.*(?:답장|편지|말)|영적\s*소통/,
  /괜찮아요|괜찮아질\s*거예요|잘\s*하셨어요|다\s*이해해요|시간이\s*해결해\s*줄|자책하지\s*마세요|힘내세요/,
  /새벽우체통|dawn_postbox/i
]);
export const PET_LOSS_THEME_PATTERN =
  /(아이|반려|강아지|고양이|산책|산책줄|현관|밥그릇|물그릇|목줄|발바닥|발자국|발톱|꼬리|털|사진첩|동영상|사진|간식|장난감|담요|이불\s*(?:끝|속|위)|침대\s*옆|소파|방석|슬리퍼|양말|삑삑이|청소기|택배|우산|알람|신발장|문고리|쓰다듬|안아|그리움|그리워|보고\s*싶|빈\s*자리|떠나보|이름|집사|보호자|발소리|반겨|재촉)/;

export function isPetLossCopySafe(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  return !PET_LOSS_FORBIDDEN_PATTERNS.some((re) => re.test(s));
}

function isDearpetCopy(text) {
  return isPetLossCopySafe(text) && PET_LOSS_THEME_PATTERN.test(String(text || ""));
}

const DEFAULT_PRIVACY_STATUS = "public";
const ALLOWED_PRIVACY_STATUS = ["public", "private", "unlisted"];
const MAX_TITLE_LENGTH = 100;
const MAX_HOOK_LENGTH = 85;
const MAX_DESCRIPTION_LENGTH = 5000;

// 기본 머무는 편지 문구 (워커 dry-run 초안을 못 받아도 쇼츠는 반려동물 위로 전용으로 올라가게 폴백)
const DEFAULT_HOOK = "먼저 떠나간 아이에게, 다 못 전한 말이 있으면";
const DEFAULT_CAPTION = [
  "간식 하나 더 줄걸, 그 생각이 아직 남아 있어요.",
  "그때는 남은 한 조각을 내일 주려고 아꼈어요.",
  "그 아낌도 아이를 오래 곁에 두려던 마음이었어요.",
  "오늘 문득 그런 작은 후회가 떠오르셨나요?"
].join("\n");
// 캡션 끝에 붙는 댓글·저장 유도 한 줄 — 과한 홍보 티 없이 기억을 조용히 남기게 한다.
export const ENGAGEMENT_CTA =
  "오늘 유독 떠오르는 아이의 이름이나 작은 버릇이 있다면, 댓글에 조용히 남겨 두고 가세요. 다시 보고 싶은 날에는 저장해 두셔도 좋아요.";

// 캡션 끝에 댓글·저장 유도 한 줄을 붙인다. 이미 들어 있으면 중복으로 붙이지 않는다.
export function appendEngagementCta(caption) {
  const base = String(caption || "").trim();
  if (!base) return ENGAGEMENT_CTA;
  if (base.includes("댓글에 조용히")) return base;
  return `${base}\n${ENGAGEMENT_CTA}`;
}

// ---- YouTube KST 날짜 중복 업로드 가드 -------------------------------------
// 같은 KST 날짜에 이미 업로드한 기록이 있으면 다시 올리지 않는다.
// 기록 파일은 workflow가 커밋해 다음 실행에서도 유지된다.
const YT_UPLOAD_STATE_FILE = "youtube-uploaded.json";
function isIsoKstDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "").trim());
}
function youtubeUploadStatePath(baseDir = process.cwd()) {
  return path.join(baseDir, "generated-cards", YT_UPLOAD_STATE_FILE);
}
export function loadYoutubeUploadState(baseDir = process.cwd()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(youtubeUploadStatePath(baseDir), "utf8"));
    const dates = Array.isArray(parsed?.uploaded_dates) ? parsed.uploaded_dates.map((d) => String(d).trim()).filter(isIsoKstDate) : [];
    return { ...parsed, uploaded_dates: Array.from(new Set(dates)).sort() };
  } catch {
    return { uploaded_dates: [] };
  }
}
export function saveYoutubeUploadState(state, baseDir = process.cwd()) {
  const dates = Array.isArray(state?.uploaded_dates) ? state.uploaded_dates.map((d) => String(d).trim()).filter(isIsoKstDate) : [];
  const payload = { uploaded_dates: Array.from(new Set(dates)).sort(), updated_at: new Date().toISOString() };
  const target = youtubeUploadStatePath(baseDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return payload;
}
export function isYoutubeUploadedDate(state, postDate) {
  const date = String(postDate || "").trim();
  if (!isIsoKstDate(date)) return false;
  const dates = Array.isArray(state?.uploaded_dates) ? state.uploaded_dates.map((d) => String(d).trim()) : [];
  return dates.includes(date);
}
export function addYoutubeUploadedDate(state, postDate) {
  const date = String(postDate || "").trim();
  const dates = Array.isArray(state?.uploaded_dates) ? state.uploaded_dates.map((d) => String(d).trim()).filter(isIsoKstDate) : [];
  if (isIsoKstDate(date) && !dates.includes(date)) dates.push(date);
  return { ...state, uploaded_dates: Array.from(new Set(dates)).sort() };
}
export function shouldSkipYoutubeUpload(state, postDate, remoteUploaded = false) {
  return isYoutubeUploadedDate(state, postDate) || remoteUploaded === true;
}

async function fetchYoutubeUploadedStatus(workerUrl, adminSecret, postDate) {
  if (!workerUrl || !adminSecret || !isIsoKstDate(postDate)) return null;
  try {
    const resp = await fetch(`${workerUrl}/admin/youtube-uploaded?date=${encodeURIComponent(postDate)}`, {
      headers: { Authorization: `Bearer ${adminSecret}` }
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) return null;
    return { uploaded: data.uploaded === true, uploaded_at: data.uploaded_at || null };
  } catch (error) {
    log(`YouTube 업로드 기록 조회 실패(로컬 기록으로 계속): ${error.message}`);
    return null;
  }
}

async function markYoutubeUploadedInWorker(workerUrl, adminSecret, postDate) {
  if (!workerUrl || !adminSecret || !isIsoKstDate(postDate)) return false;
  try {
    const resp = await fetch(`${workerUrl}/admin/youtube-uploaded`, {
      method: "POST",
      headers: { Authorization: `Bearer ${adminSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ date: postDate })
    });
    const data = await resp.json().catch(() => ({}));
    return resp.ok && data.ok === true;
  } catch (error) {
    log(`YouTube 업로드 날짜 기록 실패: ${error.message}`);
    return false;
  }
}
const YOUTUBE_TAGS = ["Shorts", "머무는편지", "먼저떠나간아이", "펫로스", "펫로스위로", "반려견추모", "반려묘추모", "반려동물추모"];
// YouTube 업로드에는 해시태그를 붙이지 않는다. (2026-12-29 사용자 지시: 유튜브 자동화에 해시태그 금지)
// 설명 푸터에는 브랜드 한 줄과 추적 링크만 넣는다.
const DESCRIPTION_FOOTER = [
  "🐾 먼저 떠나간 아이에게, 다 못 전한 말이 있다면",
  "머무는 편지 (@dearpet.letter) · 반려동물 추모 위로 편지",
  DEARPET_SITE_URL
].join("\n");

// 설명 끝에 사이트 링크가 없을 때만 붙이는 한 줄(중복 방지). 푸터에 이미 링크가 있으면 그대로 둔다.
export const DESCRIPTION_SITE_LINK_LINE = `머무는 편지 · ${DEARPET_SITE_URL}`;
export function ensureDescriptionSiteLink(description) {
  const base = String(description ?? "").trimEnd();
  if (base.includes("pet.bericworks.com")) return base;
  if (!base) return DESCRIPTION_SITE_LINK_LINE;
  return `${base}\n${DESCRIPTION_SITE_LINK_LINE}`;
}


function log(message) {
  console.log(`[youtube-shorts] ${message}`);
}

function getKstDateString(now = new Date()) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function getPrivacyStatus() {
  const raw = String(process.env.YT_PRIVACY_STATUS || DEFAULT_PRIVACY_STATUS).trim().toLowerCase();
  return ALLOWED_PRIVACY_STATUS.includes(raw) ? raw : DEFAULT_PRIVACY_STATUS;
}

function getYouTubeCredentials() {
  return {
    clientId: String(process.env.YT_CLIENT_ID || "").trim(),
    clientSecret: String(process.env.YT_CLIENT_SECRET || "").trim(),
    refreshToken: String(process.env.YT_REFRESH_TOKEN || "").trim()
  };
}

function getWorkerConfig() {
  const workerUrl = String(process.env.AUTOPOST_WORKER_URL || "").trim().replace(/\/+$/, "");
  const adminSecret = String(process.env.AUTOPOST_ADMIN_SECRET || "").trim();
  return { workerUrl, adminSecret };
}

async function fetchDailyDraft(workerUrl, adminSecret) {
  const resp = await fetch(`${workerUrl}/admin/dry-run`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${adminSecret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({})
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok || !data.draft?.instagram) {
    throw new Error(data.error || `dry-run 조회 실패 (${resp.status})`);
  }
  return { postDate: data.date, draft: data.draft };
}

async function getAccessToken({ clientId, clientSecret, refreshToken }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token"
  });
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.access_token) {
    const reason = data.error_description || data.error || `HTTP ${resp.status}`;
    throw new Error(`Google OAuth 토큰 교환 실패: ${reason}`);
  }
  return data.access_token;
}

function stripForYouTube(text) {
  // YouTube 제목·설명에는 <, > 문자를 넣을 수 없습니다.
  return String(text || "").replace(/[<>]/g, "");
}

function sanitizeSingleLine(value, maxLength) {
  const text = stripForYouTube(value)
    .replace(/#Shorts\b/gi, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  const chars = Array.from(text);
  if (chars.length <= maxLength) return text;
  return chars.slice(0, maxLength).join("").trim();
}

export function buildTitle(instagram) {
  const captionFirstLine =
    String(instagram?.caption || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";

  const cardLine = sanitizeSingleLine(instagram?.card_line, MAX_HOOK_LENGTH);
  const captionHook = sanitizeSingleLine(captionFirstLine, MAX_HOOK_LENGTH);
  const hook =
    (isDearpetCopy(cardLine) ? cardLine : "") ||
    (isDearpetCopy(captionHook) ? captionHook : "") ||
    DEFAULT_HOOK;

  // 제목에 #Shorts 같은 해시태그를 붙이지 않는다. (쇼츠 분류는 세로 영상·길이로 자동 판별)
  const title = hook;
  return Array.from(title).slice(0, MAX_TITLE_LENGTH).join("").trim();
}

export function buildDescription(instagram) {
  const rawCaption = stripForYouTube(String(instagram?.caption || "").trim());
  const caption = appendEngagementCta(isDearpetCopy(rawCaption) ? rawCaption : DEFAULT_CAPTION);

  // 본문 캡션 + 브랜드 푸터만. instagram.hashtags 등 자동 해시태그 줄은 넣지 않는다.
  const blocks = [caption, DESCRIPTION_FOOTER];

  // 설명 끝에는 사이트 링크가 항상 있어야 한다(이미 있으면 중복으로 붙이지 않는다).
  const description = ensureDescriptionSiteLink(blocks.join("\n\n"));
  const chars = Array.from(description);
  return chars.length > MAX_DESCRIPTION_LENGTH
    ? chars.slice(0, MAX_DESCRIPTION_LENGTH).join("")
    : description;
}

// ---- 승인된 같은 영상(.mp4 URL) · 검수 제목/본문 오버라이드 (2026-12-31) ----
// ① workflow_dispatch 입력(VIDEO_URL · OVERRIDE_TITLE · OVERRIDE_CAPTION)이 있으면 그 값을,
// ② 없으면 저장소의 승인 파일 ig-ops/<YYYY-MM-DD>/shorts-override.json 을 읽는다.
//    (GitHub App 이 .github/workflows 를 직접 수정할 수 없어, 입력 없이 dispatch 해도 오늘 승인분을 쓸 수 있게 하는 경로)
// 오버라이드가 있으면 card.html 렌더 대신 그 릴스 mp4 를 그대로 올리고,
// flash-lite /admin/dry-run 초안 대신 검수 완료 제목·본문을 쓴다. 없으면 기존 동작 그대로.
export function shortsOverridePath(postDate, baseDir = process.cwd()) {
  return path.join(baseDir, "ig-ops", String(postDate || "").trim(), "shorts-override.json");
}

export function loadShortsOverride(postDate, baseDir = process.cwd()) {
  try {
    const file = shortsOverridePath(postDate, baseDir);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const pick = (v) => (typeof v === "string" ? v.trim() : "");
    const override = {
      videoUrl: pick(parsed?.video_url ?? parsed?.videoUrl),
      title: pick(parsed?.title ?? parsed?.override_title),
      caption: pick(parsed?.caption ?? parsed?.override_caption)
    };
    if (!override.videoUrl && !override.title && !override.caption) return null;
    return override;
  } catch {
    return null;
  }
}

export function getUploadOverrides(env = process.env, postDate = "", baseDir = process.cwd()) {
  const pick = (key) => String(env?.[key] ?? "").trim();
  const fromFile = postDate ? loadShortsOverride(postDate, baseDir) : null;
  return {
    videoUrl: pick("VIDEO_URL") || fromFile?.videoUrl || "",
    title: pick("OVERRIDE_TITLE") || fromFile?.title || "",
    caption: pick("OVERRIDE_CAPTION") || fromFile?.caption || ""
  };
}

export function buildOverrideTitle(title) {
  return sanitizeSingleLine(title, MAX_TITLE_LENGTH);
}

export function buildOverrideDescription(caption) {
  const body = stripForYouTube(String(caption ?? "").trim());
  const blocks = body ? [body, DESCRIPTION_FOOTER] : [DESCRIPTION_FOOTER];
  // 설명 끝에는 사이트 링크가 항상 있어야 한다(이미 있으면 중복으로 붙이지 않는다).
  const description = ensureDescriptionSiteLink(blocks.join("\n\n"));
  const chars = Array.from(description);
  return chars.length > MAX_DESCRIPTION_LENGTH
    ? chars.slice(0, MAX_DESCRIPTION_LENGTH).join("")
    : description;
}

export function buildVideoMetadata(instagram, privacyStatus, overrides = null) {
  const overrideTitle = String(overrides?.title ?? "").trim();
  const overrideCaption = String(overrides?.caption ?? "").trim();
  const title = (overrideTitle ? buildOverrideTitle(overrideTitle) : "") || buildTitle(instagram);
  const description = overrideCaption ? buildOverrideDescription(overrideCaption) : buildDescription(instagram);
  return {
    snippet: {
      title,
      description,
      tags: YOUTUBE_TAGS,
      categoryId: "22"
    },
    status: {
      privacyStatus,
      selfDeclaredMadeForKids: false
    }
  };
}

async function uploadWithResumableSession({ accessToken, metadata, mp4Buffer }) {
  const initResp = await fetch(
    `${YOUTUBE_RESUMABLE_UPLOAD_URL}?uploadType=resumable&part=snippet,status`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(mp4Buffer.length),
        "X-Upload-Content-Type": "video/mp4"
      },
      body: JSON.stringify(metadata)
    }
  );

  if (!initResp.ok) {
    const detail = await initResp.text().catch(() => "");
    throw new Error(`YouTube 업로드 세션 생성 실패 (${initResp.status}): ${detail.slice(0, 500)}`);
  }

  const uploadUrl = initResp.headers.get("location");
  if (!uploadUrl) {
    throw new Error("YouTube 업로드 세션 URL(location 헤더)을 받지 못했습니다.");
  }

  const uploadResp = await fetch(uploadUrl, {
    method: "PUT",
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(mp4Buffer.length)
    },
    body: mp4Buffer
  });

  const result = await uploadResp.json().catch(() => ({}));
  if (!uploadResp.ok || !result.id) {
    const reason = result?.error?.message || `HTTP ${uploadResp.status}`;
    throw new Error(`YouTube 영상 업로드 실패: ${reason}`);
  }
  return result;
}

async function downloadVideo(videoUrl) {
  const resp = await fetch(videoUrl, { redirect: "follow" });
  if (!resp.ok) {
    throw new Error(`영상 다운로드 실패 (${resp.status}): ${videoUrl}`);
  }
  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.length === 0) {
    throw new Error(`내려받은 영상이 비어 있습니다: ${videoUrl}`);
  }
  return buffer;
}

async function main() {
  const credentials = getYouTubeCredentials();
  const missingSecrets = Object.entries({
    YT_CLIENT_ID: credentials.clientId,
    YT_CLIENT_SECRET: credentials.clientSecret,
    YT_REFRESH_TOKEN: credentials.refreshToken
  })
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missingSecrets.length > 0) {
    log(`유튜브 시크릿이 없어 업로드를 건너뜁니다 (누락: ${missingSecrets.join(", ")}).`);
    return;
  }

  const postDate = String(process.env.POST_DATE || "").trim() || getKstDateString();
  const { workerUrl, adminSecret } = getWorkerConfig();
  const { videoUrl, title: overrideTitle, caption: overrideCaption } = getUploadOverrides(process.env, postDate);
  const hasOverrides = Boolean(overrideTitle || overrideCaption);
  let uploadState = loadYoutubeUploadState();
  let remoteUploaded = false;
  if (!isYoutubeUploadedDate(uploadState, postDate)) {
    const remote = await fetchYoutubeUploadedStatus(workerUrl, adminSecret, postDate);
    remoteUploaded = remote?.uploaded === true;
    if (remoteUploaded) uploadState = addYoutubeUploadedDate(uploadState, postDate);
  }
  if (shouldSkipYoutubeUpload(uploadState, postDate, remoteUploaded)) {
    log(`YouTube Shorts already uploaded for ${postDate} (KST) — skipping duplicate upload (local/remote guard).`);
    return;
  }
  let mp4Buffer;
  if (videoUrl) {
    // 승인된 릴스 영상(.mp4 공개 URL)을 그대로 내려받아 올린다 — card.html 렌더 생략.
    log(`승인된 영상을 내려받습니다: ${videoUrl}`);
    mp4Buffer = await downloadVideo(videoUrl);
    log(`Downloaded ${mp4Buffer.length} bytes (postDate=${postDate})`);
  } else {
    const mp4Path = path.resolve(process.cwd(), "generated-cards", `${postDate}.mp4`);

    if (!fs.existsSync(mp4Path)) {
      log(`업로드할 MP4가 없어 건너뜁니다: ${mp4Path}`);
      return;
    }

    mp4Buffer = fs.readFileSync(mp4Path);
    if (mp4Buffer.length === 0) {
      log(`MP4 파일이 비어 있어 건너뜁니다: ${mp4Path}`);
      return;
    }

    log(`Uploading ${path.basename(mp4Path)} (${mp4Buffer.length} bytes, postDate=${postDate})`);
  }
  if (mp4Buffer.length === 0) {
    log("MP4 버퍼가 비어 있어 건너뜁니다.");
    return;
  }

  let instagram = null;
  if (hasOverrides) {
    log("승인된 제목·본문 오버라이드를 사용합니다(일일 dry-run 초안 조회 생략).");
  } else if (workerUrl && adminSecret) {
    try {
      const { draft } = await fetchDailyDraft(workerUrl, adminSecret);
      instagram = draft.instagram;
      log("일일 초안 메타데이터를 불러왔습니다.");
    } catch (error) {
      log(`일일 초안 조회 실패 — 기본 머무는 편지 문구로 업로드를 계속합니다: ${error.message}`);
    }
  } else {
    log("AUTOPOST_WORKER_URL/AUTOPOST_ADMIN_SECRET이 없어 기본 머무는 편지 문구로 업로드를 계속합니다.");
  }

  const privacyStatus = getPrivacyStatus();
  const metadata = buildVideoMetadata(instagram, privacyStatus, hasOverrides ? { title: overrideTitle, caption: overrideCaption } : null);
  log(`Title: ${metadata.snippet.title}`);

  const accessToken = await getAccessToken(credentials);
  const uploaded = await uploadWithResumableSession({ accessToken, metadata, mp4Buffer });

  const videoId = uploaded.id;
  const uploadedPrivacy = uploaded.status?.privacyStatus || privacyStatus;
  log(`Uploaded video ID: ${videoId}`);
  log(`Privacy status: ${uploadedPrivacy}`);
  if (uploaded.status?.uploadStatus && uploaded.status.uploadStatus !== "uploaded") {
    log(`Upload status: ${uploaded.status.uploadStatus}`);
  }
  log(`Shorts URL: https://youtube.com/shorts/${videoId}`);
  saveYoutubeUploadState(addYoutubeUploadedDate(uploadState, postDate));
  const remoteRecorded = await markYoutubeUploadedInWorker(workerUrl, adminSecret, postDate);
  log(`Recorded YouTube upload date (KST): ${postDate} (worker=${remoteRecorded ? "ok" : "fallback"})`);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `yt_video_id=${videoId}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `yt_video_url=https://youtube.com/shorts/${videoId}\n`);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  try {
    await main();
  } catch (error) {
    console.error(`[youtube-shorts] 업로드 실패: ${error.message}`);
    process.exit(1);
  }
}
