"use strict";

import fs from "node:fs";
import path from "node:path";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const YOUTUBE_RESUMABLE_UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";
const DAWN_POSTBOX_URL = "https://dawn-postbox.awwr502.workers.dev/";

const DEFAULT_PRIVACY_STATUS = "public";
const ALLOWED_PRIVACY_STATUS = ["public", "private", "unlisted"];
const SHORTS_TITLE_SUFFIX = " #Shorts";
const MAX_TITLE_LENGTH = 100;
const MAX_HOOK_LENGTH = 85;
const MAX_DESCRIPTION_LENGTH = 5000;

// 기본 새벽우체통 문구 (워커 dry-run 초안을 못 받아도 영상은 올라가게 폴백)
const DEFAULT_HOOK = "오늘 밤, 마음에 남는 한 문장";
const DEFAULT_CAPTION = [
  "잠들기 전, 오늘 마음에 남은 것들을 조용히 내려놓아 보세요.",
  "누군가에게 털어놓지 못한 마음은 여기에 두고 가셔도 괜찮아요.",
  "내일의 당신이 조금 더 가벼울 수 있도록, 오늘 밤의 편지를 남겨 둘게요."
].join("\n");
const YOUTUBE_TAGS = ["Shorts", "새벽감성", "위로글귀", "마음타로", "새벽우체통", "공감글"];
const DESCRIPTION_FOOTER = [
  "🌙 오늘 버거웠던 마음, 여기에 두고 가세요",
  "새벽우체통 · 위로 편지 + 마음 타로",
  DAWN_POSTBOX_URL,
  "#Shorts #새벽감성 #위로글귀 #마음타로 #새벽우체통"
].join("\n");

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

function buildTitle(instagram) {
  const captionFirstLine =
    String(instagram?.caption || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || "";

  const hook =
    sanitizeSingleLine(instagram?.card_line, MAX_HOOK_LENGTH) ||
    sanitizeSingleLine(captionFirstLine, MAX_HOOK_LENGTH) ||
    DEFAULT_HOOK;

  const title = `${hook}${SHORTS_TITLE_SUFFIX}`;
  return Array.from(title).slice(0, MAX_TITLE_LENGTH).join("").trim();
}

function buildHashtagLine(hashtags) {
  const list = Array.isArray(hashtags) ? hashtags : [];
  return list
    .map((tag) => String(tag || "").trim().replace(/\s+/g, ""))
    .filter(Boolean)
    .map((tag) => (tag.startsWith("#") ? tag : `#${tag}`))
    .join(" ");
}

function buildDescription(instagram) {
  const caption = stripForYouTube(String(instagram?.caption || "").trim()) || DEFAULT_CAPTION;
  const hashtagLine = buildHashtagLine(instagram?.hashtags);

  const blocks = [caption];
  if (hashtagLine) {
    blocks.push(hashtagLine);
  }
  blocks.push(DESCRIPTION_FOOTER);

  const description = blocks.join("\n\n");
  const chars = Array.from(description);
  return chars.length > MAX_DESCRIPTION_LENGTH
    ? chars.slice(0, MAX_DESCRIPTION_LENGTH).join("")
    : description;
}

function buildVideoMetadata(instagram, privacyStatus) {
  return {
    snippet: {
      title: buildTitle(instagram),
      description: buildDescription(instagram),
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
  const mp4Path = path.resolve(process.cwd(), "generated-cards", `${postDate}.mp4`);

  if (!fs.existsSync(mp4Path)) {
    log(`업로드할 MP4가 없어 건너뜁니다: ${mp4Path}`);
    return;
  }

  const mp4Buffer = fs.readFileSync(mp4Path);
  if (mp4Buffer.length === 0) {
    log(`MP4 파일이 비어 있어 건너뜁니다: ${mp4Path}`);
    return;
  }

  log(`Uploading ${path.basename(mp4Path)} (${mp4Buffer.length} bytes, postDate=${postDate})`);

  const { workerUrl, adminSecret } = getWorkerConfig();
  let instagram = null;
  if (workerUrl && adminSecret) {
    try {
      const { draft } = await fetchDailyDraft(workerUrl, adminSecret);
      instagram = draft.instagram;
      log("일일 초안 메타데이터를 불러왔습니다.");
    } catch (error) {
      log(`일일 초안 조회 실패 — 기본 새벽우체통 문구로 업로드를 계속합니다: ${error.message}`);
    }
  } else {
    log("AUTOPOST_WORKER_URL/AUTOPOST_ADMIN_SECRET이 없어 기본 새벽우체통 문구로 업로드를 계속합니다.");
  }

  const privacyStatus = getPrivacyStatus();
  const metadata = buildVideoMetadata(instagram, privacyStatus);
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

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `yt_video_id=${videoId}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `yt_video_url=https://youtube.com/shorts/${videoId}\n`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`[youtube-shorts] 업로드 실패: ${error.message}`);
  process.exit(1);
}
