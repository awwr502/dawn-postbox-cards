"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";

const CARD_BASE_URL = "https://postbox.bericworks.com/card.html";

const SLIDE_WIDTH = 1080;
const SLIDE_HEIGHT = 1920;

// ---- 머무는 편지 (@dearpet.letter) 브랜드 상수 ----
// 독립 사이트·핸들이 바뀌면 이 블록만 교체하면 된다.
export const DEARPET_BRAND = Object.freeze({
  name: "머무는 편지",
  handle: "dearpet.letter",
  handleAt: "@dearpet.letter",
  siteUrl: "https://pet.bericworks.com",
  hashtags: Object.freeze(["#머무는편지", "#먼저떠나간아이", "#펫로스위로", "#반려견추모", "#반려묘추모"]),
  colors: Object.freeze({
    background: "#e8e2d8",
    card: "#f5f0e8",
    espresso: "#2f2923",
    muted: "#6e6357",
    gold: "#b08d57",
    burgundy: "#6e2c2e"
  })
});

// 유입 출처 파라미터 규칙: ?utm_source=<channel> (사이트 resolveVisitSource 와 같은 짧은 키)
export function buildDearpetLink(source = "") {
  const src = String(source || "").trim().toLowerCase();
  return src ? `${DEARPET_BRAND.siteUrl}?utm_source=${encodeURIComponent(src)}` : DEARPET_BRAND.siteUrl;
}

// 100뷰 테스트 풀 돌파형 타임라인 (12.0s, 30fps):
// - 0.0초 첫 프레임부터 배경 + 로고 + 1줄째가 opacity 1 (인스타 썸네일 까만 화면 방지, 페이드 없음)
// - 1.8초 2줄째, 4.0초 3줄째가 1.4초 동안 페이드인 + 살짝 위로(16px) 올라온다
// - 9.5초 마지막 2초 구간에 댓글 유도 CTA 줄이 페이드인 + 살짝 위로(12px)
// - 배경은 12초 동안 1.00 → 1.04 아주 느린 켄 번즈 줌인
// - 앞선 줄들은 끝까지 화면에 남고, 마지막 0.8초 영상 페이드아웃
//   (오디오는 기존처럼 10.5초부터 1.5초 페이드아웃)
export const REELS_FADEIN_TIMING = Object.freeze({
  totalDuration: 12.0,
  line2FadeStart: 1.8,
  line3FadeStart: 4.0,
  lineFadeDuration: 1.4,
  ctaFadeStart: 9.5,
  ctaFadeDuration: 1.2,
  lineRisePx: 16,
  ctaRisePx: 12,
  videoFadeOutStart: 11.2,
  videoFadeOutDuration: 0.8,
  audioFadeOutStart: 10.5,
  audioFadeOutDuration: 1.5,
  bgZoomStart: 1.0,
  bgZoomEnd: 1.04
});

// 영상 마지막 2초(9.5s~)에 페이드인되는 댓글 유도 CTA 한 줄.
export const REELS_CTA_TEXT = "오늘도 생각나는 아이가 있다면, 조용히 이름 한 줄 남겨 주세요.";

const WATERMARK_TEXT = DEARPET_BRAND.name;
const MAX_FADEIN_LINE_CHARS = 40;

const SANS_FONT_STACK =
  '"Noto Sans CJK KR", "Noto Sans KR", "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "맑은 고딕", system-ui, sans-serif';
const SERIF_FONT_STACK =
  '"Noto Serif KR", "Noto Serif CJK KR", "Nanum Myeongjo", "NanumMyeongjo", "Apple SD Gothic Neo", "Malgun Gothic", serif';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getArgMode() {
  const arg = process.argv.find((item) => item.startsWith("--mode="));
  return arg ? arg.split("=")[1] : "render";
}

function getWorkerConfig() {
  const workerUrl = String(process.env.AUTOPOST_WORKER_URL || "").trim().replace(/\/+$/, "");
  const adminSecret = String(process.env.AUTOPOST_ADMIN_SECRET || "").trim();
  if (!workerUrl || !adminSecret) {
    throw new Error("AUTOPOST_WORKER_URL 및 AUTOPOST_ADMIN_SECRET 환경변수가 필요합니다.");
  }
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

function listAudioTracks() {
  const audioDir = path.resolve(process.cwd(), "assets", "audio");
  if (!fs.existsSync(audioDir)) {
    return [];
  }
  return fs
    .readdirSync(audioDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && /\.mp3$/i.test(entry.name))
    .map((entry) => path.join(audioDir, entry.name))
    .sort((a, b) => a.localeCompare(b, "en"));
}

function pickAudioByDate(tracks, postDate) {
  if (!tracks || tracks.length === 0) return null;
  const epochMs = Date.parse(`${postDate}T00:00:00Z`);
  const dayNum = Number.isFinite(epochMs) ? Math.floor(epochMs / 86400000) : 0;
  return tracks[Math.abs(dayNum) % tracks.length];
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---- 릴스·쇼츠 3줄 순차 페이드인 (1080×1920, 12초) ----

export function normalizeFadeinLine(raw) {
  return String(raw ?? "")
    .replace(/[“”"]/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[#＃][^\s#＃]+/g, " ")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ---- 머무는 편지 전용 필터 ----
// 타로·연애·직장·일반 위로 문구와 초자연적 단정이 릴스·쇼츠로 새어 나가지 않게 막는다.
export const PET_LOSS_FORBIDDEN_PATTERNS = Object.freeze([
  /타로|운세|사주|궁합|별자리/,
  /연애|짝사랑|남자친구|여자친구|소개팅|썸타/,
  /출근|야근|회의|상사|동료|팀장|부장|월급|직장/,
  /하늘나라|무지개|구름\s*위|별(?:이|을|빛|처럼)|밤하늘|달빛|은하수|하늘\s*위에서|지켜보고\s*있|하늘에서.*(?:답장|편지|말)|영적\s*소통/,
  /괜찮아요|괜찮아질\s*거예요|잘\s*하셨어요|다\s*이해해요|시간이\s*해결해\s*줄|자책하지\s*마세요|힘내세요/,
  /새벽우체통|dawn_postbox/i
]);

// 먼저 떠나간 반려동물을 그리워하는 글이 맞는지 확인하는 최소 단서(하나라도 있어야 통과).
export const PET_LOSS_THEME_PATTERN =
  /(아이|반려|강아지|고양이|산책|산책줄|현관|밥그릇|물그릇|목줄|발바닥|발자국|발톱|꼬리|털|사진첩|동영상|사진|간식|장난감|담요|이불\s*(?:끝|속|위)|침대\s*옆|소파|방석|슬리퍼|양말|삑삑이|청소기|택배|우산|알람|신발장|문고리|쓰다듬|안아|그리움|그리워|보고\s*싶|빈\s*자리|떠나보|이름|집사|보호자|발소리|반겨|재촉)/;

export function isPetLossCopySafe(text) {
  const s = String(text ?? "").trim();
  if (!s) return false;
  return !PET_LOSS_FORBIDDEN_PATTERNS.some((re) => re.test(s));
}

// 워커 초안의 instagram.lines(3줄)가 반려동물 전용 조건을 모두 통과할 때만 사용한다.
export function filterPetFadeinLines(rawLines) {
  if (!Array.isArray(rawLines)) return null;
  const lines = rawLines.map(normalizeFadeinLine).filter(Boolean);
  if (lines.length !== 3) return null;
  if (!lines.every((line) => Array.from(line).length <= MAX_FADEIN_LINE_CHARS)) return null;
  if (!lines.every(isPetLossCopySafe)) return null;
  if (!PET_LOSS_THEME_PATTERN.test(lines.join(" "))) return null;
  return lines;
}

// 서울 실시간 날씨(Open-Meteo, 무료·키 없음). 실패하면 조용히 null로 폴백한다.
const SEOUL_LATITUDE = 37.5665;
const SEOUL_LONGITUDE = 126.978;
const WEATHER_TIMEOUT_MS = 4000;

function weatherCategoryFromCode(code) {
  if (!Number.isFinite(code)) return "any";
  if (code === 0 || code === 1) return "clear";
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) return "rain";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  return "cloudy"; // 2, 3, 45, 48
}

function weatherLabelFromCode(code) {
  if (!Number.isFinite(code)) return "";
  if (code === 0) return "맑음";
  if (code <= 2) return "구름 조금";
  if (code === 3) return "흐림";
  if (code === 45 || code === 48) return "안개";
  if (code >= 51 && code <= 57) return "이슬비";
  if (code >= 61 && code <= 67) return "비";
  if (code >= 71 && code <= 77) return "눈";
  if (code >= 80 && code <= 82) return "소나기";
  if (code === 85 || code === 86) return "눈 소나기";
  if (code >= 95) return "뇌우";
  return "";
}

export async function fetchSeoulWeather() {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${SEOUL_LATITUDE}&longitude=${SEOUL_LONGITUDE}` +
    "&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min" +
    "&timezone=Asia%2FSeoul&forecast_days=1";
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    const current = data?.current || {};
    const code = Number(current.weather_code);
    const temp = Number(current.temperature_2m);
    const tempMax = Number(data?.daily?.temperature_2m_max?.[0]);
    const tempMin = Number(data?.daily?.temperature_2m_min?.[0]);
    return {
      category: weatherCategoryFromCode(code),
      label: weatherLabelFromCode(code),
      code: Number.isFinite(code) ? code : null,
      temp: Number.isFinite(temp) ? Math.round(temp) : null,
      tempMax: Number.isFinite(tempMax) ? Math.round(tempMax) : null,
      tempMin: Number.isFinite(tempMin) ? Math.round(tempMin) : null,
      isDay: Boolean(current.is_day)
    };
  } catch (error) {
    console.log(`서울 날씨 조회 실패(날짜·시간 컨텍스트만 사용): ${error?.message || error}`);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

// 계절 · 시간대(KST) · 서울 실시간 날씨를 문구 선택 컨텍스트로 만든다.
export async function buildCopyContext(postDate, now = new Date()) {
  const month = Number(String(postDate || "").slice(5, 7)) || now.getMonth() + 1;
  const season =
    month >= 3 && month <= 5 ? "spring" : month >= 6 && month <= 8 ? "summer" : month >= 9 && month <= 11 ? "autumn" : "winter";
  const kstHour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour: "numeric", hourCycle: "h23" }).format(now)
  );
  const timeOfDay =
    kstHour >= 5 && kstHour < 11 ? "morning" : kstHour >= 11 && kstHour < 17 ? "day" : kstHour >= 17 && kstHour < 21 ? "evening" : "night";
  const weather = await fetchSeoulWeather();
  return {
    postDate,
    season,
    timeOfDay,
    hourKst: kstHour,
    weather,
    weatherCategory: weather?.category || "any",
    weatherSource: weather ? "open-meteo" : "fallback"
  };
}

// 머무는 편지 전용 짧은 3줄 문구 (해요체).
// 2026-12-28: 공개 표본 59개에서 뽑은 TOP 5 패턴을 요일 순환(1일 1회 · 주 7회)으로 쓴다.
//   월·목 = 몸이 먼저 움직이는 잔상(2회/주), 화 = 피식 웃는 구체 기억 / 사물 습관(1~2회/주),
//   수 = 미안함 → 아이 시선 관찰(1~2회/주), 금 = 그날의 단서(1회/주), 토 = 답 없는 짧은 질문(1회/주),
//   일 = 이름 한 번 불러 주세요(1회/주 고정글 결 · 매일 쓰지 않는다).
// 각 세트는 구체적인 생활 물건·장면을 품고, 추상적인 밤하늘·별·무지개 표현과
// 뻔한 위로 문구('괜찮아요' 등)는 쓰지 않는다.
export const DEARPET_PATTERN_LABELS = Object.freeze({
  afterimage: "몸이 먼저 움직이는 잔상",
  funny: "피식 웃는 구체 기억 / 사물 습관",
  guilt: "미안함 → 아이 시선 관찰",
  clue: "그날의 단서",
  question: "답 없는 짧은 질문",
  name: "이름 한 번 불러 주세요"
});
// getUTCDay() 기준 일~토. 월 afterimage, 화 funny, 수 guilt, 목 afterimage, 금 clue, 토 question, 일 name.
export const DEARPET_WEEKDAY_PATTERN = Object.freeze(["name", "afterimage", "funny", "guilt", "afterimage", "clue", "question"]);
// 태그(pattern / season / weather / time)로 날짜와 계절·날씨·시간대에 맞는 세트를 고른다.
export const SEED_COPY_SETS = Object.freeze([
  // ── 몸이 먼저 움직이는 잔상 (8개 · 주 2회) ────────────────────────────────
  {
    pattern: "afterimage", season: "any", weather: "any", time: "evening",
    lines: [
      "집에 돌아와 손을 씻으면 아직도 밥그릇을 먼저 보게 돼요.",
      "물은 이틀에 한 번 갈아 주는 버릇이 아직 남아 있어요.",
      "그 작은 습관이 아직도 나를 아이 곁에 붙어 있게 해요."
    ]
  },
  {
    pattern: "afterimage", season: "spring", weather: "rain", time: "day",
    lines: [
      "우산 꽂이에 아이의 작은 우산이 아직 꽂혀 있어요.",
      "비 오는 날만 되면 그 우산을 안 보이게 밀어 둬요.",
      "다음 날 아침이면 또 제자리에 돌려 놓는 나예요."
    ]
  },
  {
    pattern: "afterimage", season: "any", weather: "any", time: "night",
    lines: [
      "이불 끝이 한쪽만 접힌 채로 남아 있어요.",
      "자다가 발로 차고 나와 내 발등에 턱 얹던 아이.",
      "그 자리가 그대로라 이불만은 못 펴요."
    ]
  },
  {
    pattern: "afterimage", season: "any", weather: "any", time: "day",
    lines: [
      "청소기만 켜면 화장실 코너부터 보게 돼요.",
      "소리가 무서워 도망가던 아이 자리를 확인하느라요.",
      "그래서 청소기 날을 두 달째 그대로 두었어요."
    ]
  },
  {
    pattern: "afterimage", season: "any", weather: "any", time: "morning",
    lines: [
      "아침 여섯 시 반 알람을 아직 꺼 두지 못했어요.",
      "그 시간이면 이불 속으로 먼저 파고들던 아이의 발이 차가웠죠.",
      "지금은 알람만 울리고 나는 혼자 일어나요."
    ]
  },
  {
    pattern: "afterimage", season: "any", weather: "any", time: "evening",
    lines: [
      "문을 닫고 나서도 '다녀왔어'가 한 번 더 튀어나와요.",
      "인사가 두 번 나오는 버릇이 아직 안 고쳐졌어요.",
      "대답해 주던 아이가 없는데도 말이 먼저 나와요."
    ]
  },
  {
    pattern: "afterimage", season: "any", weather: "any", time: "evening",
    lines: [
      "현관 신발장 위에 슬리퍼가 아직 한 짝 있어요.",
      "한 짝은 베란다에, 한 짝은 현관에 있던 그대로예요.",
      "아이가 물고 놀던 자리를 아직 못 치웠어요."
    ]
  },
  {
    pattern: "afterimage", season: "winter", weather: "any", time: "evening",
    lines: [
      "택배 벨이 울리면 아직도 현관 쪽으로 고개가 가요.",
      "달려오던 발소리가 하나였는데 요즘은 들리지 않아요.",
      "그 하나가 없는 집이 아직도 낯설어요."
    ]
  },

  // ── 피식 웃는 구체 기억 / 사물 습관 (7개 · 주 1~2회) ────────────────────────
  {
    pattern: "funny", season: "any", weather: "any", time: "night",
    lines: [
      "이불 끝을 입에 물고 엉덩이를 들고 자던 아이.",
      "그 자세가 뭐가 그리 편했는지 볼 때마다 웃었죠.",
      "오늘도 그 엉뚱한 자리만 떠올리면 피식 웃어요."
    ]
  },
  {
    pattern: "funny", season: "any", weather: "any", time: "any",
    lines: [
      "간식 봉지 소리만 나도 귀를 쫑긋 세우던 아이.",
      "설거지 소리와는 끝까지 구분하더라고요.",
      "그 예민한 청력이 생각나면 지금도 웃어요."
    ]
  },
  {
    pattern: "funny", season: "winter", weather: "snow", time: "day",
    lines: [
      "내 양말을 한 짝씩 물고 다니던 아이.",
      "신발장 옆에서 혼자 잘근잘근 씹고 있었죠.",
      "그 젖은 양말을 보면 지금도 웃음이 나요."
    ]
  },
  {
    pattern: "funny", season: "summer", weather: "clear", time: "day",
    lines: [
      "삑삑이 공을 물면 세상에서 제일 시끄러웠어요.",
      "숨이 찰 때까지 혼자 파티를 열던 아이.",
      "그 시끄러운 소리가 이제는 너무 그리워요."
    ]
  },
  {
    pattern: "funny", season: "any", weather: "any", time: "evening",
    lines: [
      "장난감을 몰래 침대 밑으로 밀어 넣던 아이.",
      "꺼내 달라는 눈빛으로 한참을 앉아 있었죠.",
      "그 뻔뻔한 눈빛이 생각나면 혼자 웃게 돼요."
    ]
  },
  {
    pattern: "funny", season: "summer", weather: "any", time: "day",
    lines: [
      "목욕만 하면 거품 낀 채로 욕실 문을 박차고 나오던 아이.",
      "발바닥 자국을 거실에 잔뜩 남기고 다녔죠.",
      "그 소란스러운 목욕 시간이 문득 그리워요."
    ]
  },
  {
    pattern: "funny", season: "any", weather: "any", time: "any",
    lines: [
      "사진을 찍으려고 하면 고개를 딴 데로 돌리던 아이.",
      "겨우 찍은 사진도 반은 꼬리만 나왔죠.",
      "그 사진들이 지금은 제일 소중한 보물이에요."
    ]
  },

  // ── 미안함 → 아이 시선 관찰 (6개 · 주 1~2회) ────────────────────────────────
  {
    pattern: "guilt", season: "winter", weather: "clear", time: "night",
    lines: [
      "마지막에 병원 데려간 게 맞았을까, 오늘도 생각났어요.",
      "그날 아이는 낯선 복도에서 내 손끝만 보고 있었어요.",
      "그 결정이 아이에겐 어떤 밤이었을까 싶어요."
    ]
  },
  {
    pattern: "guilt", season: "any", weather: "any", time: "night",
    lines: [
      "간식 하나 더 줄걸, 그 생각이 아직 남아 있어요.",
      "그때 아이는 그 한 조각을 얼마나 기다렸을까요.",
      "남은 간식 봉지를 아직 열지 못하고 있어요."
    ]
  },
  {
    pattern: "guilt", season: "any", weather: "any", time: "evening",
    lines: [
      "퇴근길에 더 안아 줄걸, 현관에서 신발 벗다 멈춰요.",
      "그날 아이는 하루 종일 그 문 소리를 기다렸을 거예요.",
      "가방도 무겁고 나도 지쳐서 그냥 들어갔어요."
    ]
  },
  {
    pattern: "guilt", season: "any", weather: "rain", time: "day",
    lines: [
      "비 오는 날 산책을 못 가 준 게 아직 걸려요.",
      "그날 아이는 현관 쪽을 몇 번이나 보았을 거예요.",
      "우산을 챙겨 들었다가 다시 내려놓은 저녁이었어요."
    ]
  },
  {
    pattern: "guilt", season: "any", weather: "any", time: "night",
    lines: [
      "마지막 밥그릇을 절반만 채워 준 게 생각나요.",
      "그날 아이는 조금 더 먹고 싶었을 텐데요.",
      "빈 밥그릇을 씻다가 손이 멈추곤 해요."
    ]
  },
  {
    pattern: "guilt", season: "any", weather: "any", time: "any",
    lines: [
      "사진을 더 많이 찍어 둘걸 싶은 날이 있어요.",
      "그날 아이는 그냥 손잡고 걷는 게 좋았는지 내 곁을 따라왔죠.",
      "그 손의 온도만은 아직 그대로 기억나요."
    ]
  },

  // ── 그날의 단서 (4개 · 주 1회) ──────────────────────────────────────────────
  {
    pattern: "clue", season: "any", weather: "any", time: "morning",
    lines: [
      "그날 아이가 밥을 평소보다 조금 남겼어요.",
      "입맛이 없는 날인가 싶어 그냥 치워 두었죠.",
      "그게 마지막 밥이 될 줄은 그때는 몰랐어요."
    ]
  },
  {
    pattern: "clue", season: "any", weather: "any", time: "night",
    lines: [
      "전날 밤, 아이가 평소와 다르게 침대 옆에 바짝 붙어 잤어요.",
      "잠이 안 오는 날인가 보다 하고 그냥 눕혀 두었죠.",
      "그 밤이 마지막 밤이 될 줄은 몰랐어요."
    ]
  },
  {
    pattern: "clue", season: "any", weather: "any", time: "morning",
    lines: [
      "마지막 날 아침, 아이가 현관 쪽을 한참 바라봤어요.",
      "산책 가고 싶은 날인가 싶었어요.",
      "그게 마지막으로 문을 본 건 줄은 몰랐어요."
    ]
  },
  {
    pattern: "clue", season: "autumn", weather: "clear", time: "evening",
    lines: [
      "그날 가을 산책길에서 아이가 자꾸 내 뒤를 돌아봤어요.",
      "집에 가기 싫은 날인가 보다 하고 웃어 넘겼죠.",
      "그 길이 마지막 산책이 될 줄은 그때는 몰랐어요."
    ]
  },

  // ── 답 없는 짧은 질문 (3개 · 주 1회 · 본문에 링크·홍보 없음) ─────────────────
  {
    pattern: "question", season: "any", weather: "any", time: "night",
    lines: [
      "산책줄은 아직 현관 고리에 걸려 있어요.",
      "볼 때마다 정리해야 하나 싶다가도 손이 안 가요.",
      "다들 산책줄은 언제쯤 정리하셨나요?"
    ]
  },
  {
    pattern: "question", season: "any", weather: "any", time: "day",
    lines: [
      "밥그릇과 방석은 아직 치우지 못했어요.",
      "그냥 두는 게 나은지, 치우는 게 나은지 모르겠어요.",
      "다들 물그릇은 언제쯤 정리하셨나요?"
    ]
  },
  {
    pattern: "question", season: "any", weather: "any", time: "night",
    lines: [
      "며칠째인지 세다가 그만두었어요.",
      "아직도 현관 소리가 날 때마다 고개를 돌려요.",
      "다들 현관을 보는 마음은 언제쯤 옅어지던가요?"
    ]
  },

  // ── 이름 한 번 불러 주세요 (2개 · 주 1회 고정글 결 · 매일 쓰지 않음) ──────────
  {
    pattern: "name", season: "any", weather: "any", time: "night",
    lines: [
      "오늘은 아이 이름을 조용히 한 번 불러 주세요.",
      "이름을 부르면 그 아이가 있던 자리가 다시 또렷해져요.",
      "보고 싶은 이름 한 번, 댓글에 적어 두셔도 좋아요."
    ]
  },
  {
    pattern: "name", season: "any", weather: "any", time: "any",
    lines: [
      "우리 아이 이름, 오늘 하루에 몇 번이나 불러 보셨나요?",
      "이름을 부를 때마다 그 집 안에 있던 시간이 떠올라요.",
      "오늘은 그 이름 한 번, 천천히 불러 주세요."
    ]
  }
]);

function seedSetMatches(set, context) {
  const season = context?.season || "any";
  const time = context?.timeOfDay || "any";
  const weather = context?.weatherCategory || "any";
  if (set.season !== "any" && set.season !== season) return false;
  if (set.weather !== "any" && weather !== "any" && set.weather !== weather) return false;
  if (set.time !== "any" && set.time !== time) return false;
  return true;
}

function seedSetSpecificity(set, context) {
  const season = context?.season || "any";
  const time = context?.timeOfDay || "any";
  const weather = context?.weatherCategory || "any";
  let score = 0;
  if (set.season === season) score += 3;
  if (set.weather === weather && weather !== "any") score += 3;
  if (set.time === time) score += 2;
  return score;
}

// 요일별 패턴(TOP 5 + 일요일 이름 부르기) 안에서 계절·날씨·시간대에 맞는 세트를 날짜 순환으로 고른다.
// (같은 날 재실행이면 같은 문구, 연속된 날은 다른 패턴·다른 세트)
export function pickSeedCopySet(postDate, context = null) {
  const epochMs = Date.parse(`${postDate}T00:00:00Z`);
  const dayNum = Number.isFinite(epochMs) ? Math.floor(epochMs / 86400000) : 0;
  const weekday = Number.isFinite(epochMs) ? new Date(epochMs).getUTCDay() : 1;
  const pattern = DEARPET_WEEKDAY_PATTERN[weekday] || "afterimage";
  const patternSets = SEED_COPY_SETS.filter((set) => set.pattern === pattern);
  const matches = patternSets.filter((set) => seedSetMatches(set, context));
  const pool = matches.length > 0 ? matches : patternSets.length > 0 ? patternSets : SEED_COPY_SETS.slice();
  const ranked = pool
    .map((set) => ({ set, score: seedSetSpecificity(set, context) }))
    .sort((a, b) => b.score - a.score);
  const bestScore = ranked[0].score;
  // 최우선 세트가 하나뿐이면(예: 겨울·맑음·밤) 다음 순위 후보까지 넓혀 날마다 다른 세트가 돌게 한다.
  let top = ranked.filter((item) => item.score === bestScore).map((item) => item.set);
  if (top.length < 2) {
    top = ranked.filter((item) => item.score >= bestScore - 3).map((item) => item.set);
  }
  const chosen = top[Math.abs(dayNum) % top.length];
  return chosen.lines.slice();
}

// 워커 초안에 3줄(`instagram.lines`)이 있고 반려동물 전용 필터를 통과하면 그걸 쓰고,
// 없으면 계절·시간·서울 날씨 컨텍스트에 맞는 머무는 편지 시드 세트를 고른다.
export function resolveFadeinLines(draft, postDate, context = null) {
  const ig = draft?.instagram || {};
  const aiLines = filterPetFadeinLines(ig.lines);
  if (aiLines) {
    return { lines: aiLines, source: "ai_lines", context };
  }
  return { lines: pickSeedCopySet(postDate, context), source: "seed_pool", context };
}

function pickFadeinFontSize(maxChars) {
  if (maxChars <= 13) return 74;
  if (maxChars <= 17) return 68;
  if (maxChars <= 22) return 62;
  if (maxChars <= 27) return 56;
  if (maxChars <= 32) return 50;
  if (maxChars <= 38) return 46;
  return 42;
}

// 공식 로고 마크(downloads/meomuneun-logo-v2-open-flat.png 에서 투명 배경으로 추출)를 data URI로 읽는다.
function loadLogoDataUri() {
  try {
    const logoPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "logo-meomuneun.png");
    if (fs.existsSync(logoPath)) {
      return `data:image/png;base64,${fs.readFileSync(logoPath).toString("base64")}`;
    }
  } catch (error) {
    console.log(`로고 이미지 로드 실패(워드마크만 표시): ${error?.message || error}`);
  }
  return "";
}

// ---- 비주얼 프리셋: 증서 팔레트 3종 × 레이아웃 3종 ---------------------------------
// 2026-12-28: 매일 같은 프레임 해시가 반복되지 않도록 9개 조합을 날짜 순환한다.
// 연속된 날은 배경 톤과 레이아웃이 모두 달라진다.
export const DEARPET_VISUAL_TONES = Object.freeze(["cream", "beige", "navy"]);
export const DEARPET_VISUAL_LAYOUTS = Object.freeze(["centered", "diary", "clean"]);
const DEARPET_TONE_PALETTES = Object.freeze({
  cream: {
    label: "크림 양피지",
    bg: "#FBF7F0", bgTop: "#FFFDF8", bgBottom: "#EFE3D3",
    glow: "rgba(255, 251, 243, 0.96)", glow2: "rgba(183, 154, 102, 0.18)",
    ink: "#3A322A", muted: "#7A6C5C", gold: "#B79A66", goldRgb: "183, 154, 102",
    accent: "#6e2c2e", cta: "#6e2c2e",
    vignette: "rgba(58, 50, 42, 0.12)", textShadow: "0 1px 0 rgba(255, 255, 255, 0.6)",
    markFilter: "none", grainOpacity: "0.04", grainBlend: "multiply", dotRing: "rgba(251, 247, 240, 0.95)"
  },
  beige: {
    label: "소프트 베이지",
    bg: "#e8e2d8", bgTop: "#ece6db", bgBottom: "#d8d0c1",
    glow: "rgba(253, 249, 241, 0.92)", glow2: "rgba(176, 141, 87, 0.17)",
    ink: "#2f2923", muted: "#6e6357", gold: "#b08d57", goldRgb: "176, 141, 87",
    accent: "#6e2c2e", cta: "#6e2c2e",
    vignette: "rgba(47, 41, 35, 0.14)", textShadow: "0 1px 0 rgba(255, 255, 255, 0.45)",
    markFilter: "none", grainOpacity: "0.05", grainBlend: "multiply", dotRing: "rgba(232, 226, 216, 0.92)"
  },
  navy: {
    label: "밤하늘 네이비",
    bg: "#121926", bgTop: "#182236", bgBottom: "#0B111C",
    glow: "rgba(201, 168, 106, 0.16)", glow2: "rgba(111, 92, 62, 0.24)",
    ink: "#F4EEDF", muted: "#C3B9A3", gold: "#C9A86A", goldRgb: "201, 168, 106",
    accent: "#C9A86A", cta: "#C9A86A",
    vignette: "rgba(0, 0, 0, 0.42)", textShadow: "0 1px 0 rgba(0, 0, 0, 0.42)",
    markFilter: "brightness(0) invert(1)", grainOpacity: "0.07", grainBlend: "screen", dotRing: "rgba(18, 25, 38, 0.95)"
  }
});
// 3톤 × 3레이아웃 9조합을 모두 한 번씩 도는 순환(연속 조합은 톤·레이아웃이 둘 다 다름).
const DEARPET_VISUAL_COMBO_CYCLE = Object.freeze([
  [0, 0], [1, 1], [2, 2], [0, 1], [1, 2], [2, 0], [0, 2], [1, 0], [2, 1]
]);
export function selectFadeinVisual(postDate) {
  const epochMs = Date.parse(`${postDate}T00:00:00Z`);
  const dayNum = Number.isFinite(epochMs) ? Math.floor(epochMs / 86400000) : 0;
  const cycleIndex = ((dayNum % DEARPET_VISUAL_COMBO_CYCLE.length) + DEARPET_VISUAL_COMBO_CYCLE.length) % DEARPET_VISUAL_COMBO_CYCLE.length;
  const [toneIndex, layoutIndex] = DEARPET_VISUAL_COMBO_CYCLE[cycleIndex];
  return {
    tone: DEARPET_VISUAL_TONES[toneIndex],
    layout: DEARPET_VISUAL_LAYOUTS[layoutIndex],
    toneIndex,
    layoutIndex,
    cycleIndex
  };
}
function resolveVisual(visual) {
  const v = visual && typeof visual === "object" ? visual : {};
  const tone = DEARPET_VISUAL_TONES.includes(v.tone) ? v.tone : "beige";
  const layout = DEARPET_VISUAL_LAYOUTS.includes(v.layout) ? v.layout : "centered";
  return { tone, layout, palette: DEARPET_TONE_PALETTES[tone] || DEARPET_TONE_PALETTES.beige };
}

// 카드 위쪽에 은은하게 놓는 머무는 편지 로고 마크(열린 아치 + 앉은 강아지 + 하트 + 편지 봉투)
function buildLogoHtml() {
  const dataUri = loadLogoDataUri();
  if (!dataUri) return "";
  return `<img class="mark" src="${dataUri}" alt="" aria-hidden="true" />`;
}

// 종이 질감용 미세 노이즈 (외부 파일 없이 인라인 SVG feTurbulence)
const PAPER_GRAIN_URI =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='240' height='240'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E";

function buildBrandHtml() {
  return [
    `<div class="brand-rule" aria-hidden="true"></div>`,
    `<div class="brand-dot" aria-hidden="true"></div>`,
    `<footer class="brand">${escapeHtml(WATERMARK_TEXT)}</footer>`,
    `<div class="handle">${escapeHtml(DEARPET_BRAND.handleAt)}</div>`
  ].join("\n  ");
}

// 머무는 편지 비주얼: 3배경 톤(크림 양피지·소프트 베이지·밤하늘 네이비) × 3레이아웃.
function bgLayoutCss(layout, p) {
  const gold = p.goldRgb;
  if (layout === "diary") {
    return `
  .mark { left: 108px; top: 128px; width: 118px; transform: none; opacity: 0.9; }
  .rule { left: 108px; top: 292px; width: 864px; margin-left: 0; background: linear-gradient(90deg, rgba(${gold}, 0.82), rgba(${gold}, 0)); }
  .card-frame { display: none; }
  .brand-rule { left: 122px; top: 1478px; width: 104px; margin-left: 0; background: linear-gradient(90deg, rgba(${gold}, 0.78), rgba(${gold}, 0)); }
  .brand-dot { left: 108px; top: 1473px; width: 11px; height: 11px; margin-left: -5.5px; background: ${p.accent}; box-shadow: 0 0 0 3px ${p.dotRing}; }
  .brand { left: 108px; right: auto; top: 1504px; text-align: left; color: ${p.ink}; }
  .handle { left: 108px; right: auto; top: 1582px; text-align: left; color: ${p.muted}; }
`;
  }
  if (layout === "clean") {
    return `
  .mark { left: 50%; top: 116px; width: 126px; transform: translateX(-50%); opacity: 0.88; }
  .rule { left: 50%; top: 278px; width: 64px; margin-left: -32px; background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.9), rgba(${gold}, 0)); }
  .card-frame { display: block; position: absolute; left: 72px; right: 72px; top: 82px; height: 1328px; border: 1px solid rgba(${gold}, 0.3); border-radius: 24px; pointer-events: none; }
  .brand-rule { left: 50%; top: 1478px; width: 156px; margin-left: -78px; background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.75), rgba(${gold}, 0)); }
  .brand-dot { left: 50%; top: 1473px; width: 11px; height: 11px; margin-left: -5.5px; background: ${p.accent}; box-shadow: 0 0 0 3px ${p.dotRing}; }
  .brand { left: 0; right: 0; top: 1504px; text-align: center; color: ${p.ink}; }
  .handle { left: 0; right: 0; top: 1582px; text-align: center; color: ${p.muted}; }
`;
  }
  return `
  .mark { left: 50%; top: 142px; width: 236px; transform: translateX(-50%); opacity: 0.9; }
  .rule { left: 50%; top: 468px; width: 76px; margin-left: -38px; background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.9), rgba(${gold}, 0)); }
  .card-frame { display: none; }
  .brand-rule { left: 50%; top: 1478px; width: 156px; margin-left: -78px; background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.75), rgba(${gold}, 0)); }
  .brand-dot { left: 50%; top: 1473px; width: 11px; height: 11px; margin-left: -5.5px; background: ${p.accent}; box-shadow: 0 0 0 3px ${p.dotRing}; }
  .brand { left: 0; right: 0; top: 1504px; text-align: center; color: ${p.ink}; }
  .handle { left: 0; right: 0; top: 1582px; text-align: center; color: ${p.muted}; }
`;
}

export function buildFadeinBgHtml(visual = null) {
  const { tone, layout, palette: p } = resolveVisual(visual);
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; }
  body { position: relative; background: ${p.bg}; -webkit-font-smoothing: antialiased; }
  .paper {
    position: absolute; inset: 0;
    background:
      radial-gradient(ellipse 940px 780px at 50% 13%, ${p.glow} 0%, rgba(0, 0, 0, 0) 64%),
      radial-gradient(ellipse 112% 58% at 50% 108%, ${p.glow2} 0%, rgba(0, 0, 0, 0) 72%),
      linear-gradient(180deg, ${p.bgTop} 0%, ${p.bg} 42%, ${p.bgBottom} 74%, ${p.bgBottom} 100%);
  }
  .grain {
    position: absolute; inset: 0; opacity: ${p.grainOpacity}; mix-blend-mode: ${p.grainBlend};
    background-image: url("${PAPER_GRAIN_URI}"); background-size: 240px 240px;
  }
  .halo {
    position: absolute; left: 50%; top: 52px; width: 560px; height: 560px; margin-left: -280px;
    border-radius: 50%;
    background: radial-gradient(circle, ${p.glow} 0%, rgba(0, 0, 0, 0) 68%);
  }
  .mark {
    position: absolute; height: auto; opacity: 0.9;
    filter: ${p.markFilter};
  }
  .rule { position: absolute; height: 1.5px; }
  .card-frame { display: none; }
  .vignette {
    position: absolute; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse 122% 92% at 50% 44%, rgba(0, 0, 0, 0) 56%, ${p.vignette} 100%);
  }
  .brand-rule { position: absolute; height: 1px; }
  .brand-dot { position: absolute; border-radius: 50%; }
  .brand {
    position: absolute;
    font-family: ${SERIF_FONT_STACK};
    font-size: 42px; font-weight: 500; letter-spacing: 0.42em; text-indent: 0.42em;
  }
  .handle {
    position: absolute;
    font-family: ${SANS_FONT_STACK};
    font-size: 22px; font-weight: 500; letter-spacing: 0.24em; text-indent: 0.24em;
  }
${bgLayoutCss(layout, p)}
</style>
</head>
<body data-tone="${tone}" data-layout="${layout}">
  <div class="paper"></div>
  <div class="halo"></div>
  <div class="card-frame"></div>
  ${buildLogoHtml()}
  <div class="rule"></div>
  <div class="grain"></div>
  <div class="vignette"></div>
  ${buildBrandHtml()}
</body>
</html>`;
}

function linesLayoutCss(layout, p) {
  if (layout === "diary") {
    return `
  .stage { left: 108px; right: 108px; top: 350px; height: 890px; align-items: center; }
  .lines { align-items: flex-start; text-align: left; gap: 40px; }
  .line { text-align: left; text-wrap: pretty; }
`;
  }
  if (layout === "clean") {
    return `
  .stage { left: 132px; right: 132px; top: 360px; height: 800px; align-items: center; }
  .lines { align-items: center; text-align: center; gap: 38px; }
  .line { text-align: center; text-wrap: balance; }
`;
  }
  return `
  .stage { left: 108px; right: 108px; top: 492px; height: 890px; align-items: center; }
  .lines { align-items: center; text-align: center; gap: 44px; }
  .line { text-align: center; text-wrap: balance; }
`;
}

// 3줄이 모두 같은 레이아웃 위치를 차지하고, visibleIndex 줄만 보이게 한다.
// (투명 PNG 3장을 같은 위치에 순서대로 페이드인 오버레이하기 위함)
export function buildFadeinLinesHtml(lines, visibleIndex, visual = null) {
  const { tone, layout, palette: p } = resolveVisual(visual);
  const normalized = [0, 1, 2].map((i) => normalizeFadeinLine(lines?.[i]) || "");
  const maxChars = Math.max(...normalized.map((line) => Array.from(line).length), 1);
  const fontSize = pickFadeinFontSize(maxChars);
  const linesHtml = normalized
    .map(
      (line, i) =>
        `<p class="line${i === visibleIndex ? "" : " hidden"}" style="font-size: ${fontSize}px;">${escapeHtml(line)}</p>`
    )
    .join("\n      ");

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; background: transparent; }
  body { position: relative; -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
  .stage {
    position: absolute;
    display: flex; justify-content: center;
  }
  .lines { width: 100%; display: flex; flex-direction: column; }
  .line {
    width: 100%;
    font-family: ${SERIF_FONT_STACK};
    font-weight: 500;
    line-height: 1.56;
    letter-spacing: -0.012em;
    color: ${p.ink};
    word-break: keep-all;
    overflow-wrap: break-word;
    text-shadow: ${p.textShadow};
  }
  .line.hidden { visibility: hidden; }
${linesLayoutCss(layout, p)}
</style>
</head>
<body data-tone="${tone}" data-layout="${layout}">
  <main class="stage">
    <div class="lines">
      ${linesHtml}
    </div>
  </main>
</body>
</html>`;
}

function ctaLayoutCss(layout, p) {
  const gold = p.goldRgb;
  if (layout === "diary") {
    return `
  .cta { left: 108px; right: 108px; top: 1240px; align-items: flex-start; text-align: left; }
  .cta-rule { background: linear-gradient(90deg, rgba(${gold}, 0.9), rgba(${gold}, 0)); }
`;
  }
  if (layout === "clean") {
    return `
  .cta { left: 160px; right: 160px; top: 1210px; align-items: center; text-align: center; }
  .cta-rule { background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.9), rgba(${gold}, 0)); }
`;
  }
  return `
  .cta { left: 120px; right: 120px; top: 1228px; align-items: center; text-align: center; }
  .cta-rule { background: linear-gradient(90deg, rgba(${gold}, 0), rgba(${gold}, 0.9), rgba(${gold}, 0)); }
`;
}

// 9.5초~ 마지막 2초 동안 페이드인되는 CTA 줄 레이어(투명 PNG).
// 3줄 스테이지 아래, 브랜드 구분선(1478px) 위에 조용히 놓는다.
export function buildFadeinCtaHtml(text = REELS_CTA_TEXT, visual = null) {
  const { tone, layout, palette: p } = resolveVisual(visual);
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; background: transparent; }
  body { position: relative; -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility; }
  .cta {
    position: absolute;
    display: flex; flex-direction: column; gap: 22px;
  }
  .cta-rule { width: 54px; height: 1.5px; }
  .cta-text {
    font-family: ${SERIF_FONT_STACK};
    font-weight: 500;
    font-size: 33px;
    line-height: 1.62;
    letter-spacing: -0.008em;
    color: ${p.cta};
    word-break: keep-all;
    overflow-wrap: break-word;
    text-wrap: balance;
    text-shadow: ${p.textShadow};
  }
${ctaLayoutCss(layout, p)}
</style>
</head>
<body data-tone="${tone}" data-layout="${layout}">
  <section class="cta">
    <span class="cta-rule" aria-hidden="true"></span>
    <p class="cta-text">${escapeHtml(text)}</p>
  </section>
</body>
</html>`;
}

async function waitForFontsReady(page) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      try {
        await document.fonts.ready;
      } catch {
        // ignore font-loading timeout; system fallback fonts still render
      }
    }
  });
}

async function fitFadeinLines(page) {
  await page.evaluate(() => {
    const stage = document.querySelector(".stage");
    const linesWrap = document.querySelector(".lines");
    const lineEls = Array.from(document.querySelectorAll(".line"));
    if (!stage || !linesWrap || lineEls.length === 0) return;

    const stageRect = stage.getBoundingClientRect();
    const fits = () => {
      const wrapRect = linesWrap.getBoundingClientRect();
      if (wrapRect.top < stageRect.top - 1 || wrapRect.bottom > stageRect.bottom + 1) return false;
      return lineEls.every((el) => {
        const rect = el.getBoundingClientRect();
        return (
          rect.left >= stageRect.left - 1 &&
          rect.right <= stageRect.right + 1 &&
          el.scrollWidth <= el.clientWidth + 1
        );
      });
    };

    let guard = 0;
    while (!fits() && guard < 24) {
      for (const el of lineEls) {
        const current = parseFloat(window.getComputedStyle(el).fontSize) || 48;
        el.style.fontSize = `${Math.max(30, current - 2)}px`;
      }
      guard += 1;
    }
  });
}

export async function renderFadeinLayers(browser, lines, tempDir, postDate) {
  const bgPath = path.join(tempDir, `fadein-bg-${postDate}.png`);
  const linePaths = [0, 1, 2].map((i) => path.join(tempDir, `fadein-line${i + 1}-${postDate}.png`));
  const ctaPath = path.join(tempDir, `fadein-cta-${postDate}.png`);

  const page = await browser.newPage({
    viewport: { width: SLIDE_WIDTH, height: SLIDE_HEIGHT },
    deviceScaleFactor: 1
  });

  const visual = selectFadeinVisual(postDate);
  try {
    await page.setContent(buildFadeinBgHtml(visual), { waitUntil: "load" });
    await waitForFontsReady(page);
    await page.screenshot({ path: bgPath, type: "png" });

    for (let i = 0; i < 3; i += 1) {
      await page.setContent(buildFadeinLinesHtml(lines, i, visual), { waitUntil: "load" });
      await waitForFontsReady(page);
      await fitFadeinLines(page);
      await page.screenshot({ path: linePaths[i], type: "png", omitBackground: true });
    }

    await page.setContent(buildFadeinCtaHtml(REELS_CTA_TEXT, visual), { waitUntil: "load" });
    await waitForFontsReady(page);
    await page.screenshot({ path: ctaPath, type: "png", omitBackground: true });
  } finally {
    await page.close();
  }

  return { bgPath, linePaths, ctaPath, visual };
}

// 배경 줌(zoompan) 슈퍼샘플링 배율.
// ffmpeg zoompan 은 크롭 크기(w=in_w/zoom 정수 절삭)와 크롭 좌표(x/y 정수 절삭)를 입력 픽셀 단위로 반올림한다.
// 1080×1920 입력이면 1.00→1.04 초느린 줌에서도 몇 프레임마다 크롭이 1px씩 계단처럼 튀어 화면이 '부르르' 떨린다.
// 4배(4320×7680)로 슈퍼샘플링한 뒤 zoompan → lanczos 다운스케일하면 계단이 1/4px(0.25px)로 줄어 육안상 매끄럽다.
export const REELS_BG_SUPERSAMPLE = 4;

// ffmpeg filter_complex 문자열(순수 함수 — 테스트에서 첫 프레임·페이드·줌 규칙을 검증한다).
// 입력 순서: 0 배경 PNG · 1 1줄 PNG · 2 2줄 PNG · 3 3줄 PNG · 4 CTA PNG · 5 오디오 MP3
export function buildReelsFilterComplex(t = REELS_FADEIN_TIMING, fps = 30) {
  const zoomStep = (t.bgZoomEnd - t.bgZoomStart) / (t.totalDuration * fps);
  const riseExpr = (start, duration, px) => `${px}*max(0,min(1,1-(t-${start})/${duration}))`;
  const bgFrames = Math.round(t.totalDuration * fps);
  const bgW = SLIDE_WIDTH * REELS_BG_SUPERSAMPLE;
  const bgH = SLIDE_HEIGHT * REELS_BG_SUPERSAMPLE;

  return [
    // 배경: 0.0초부터 선택된 톤 그대로(페이드인 없음) + 12초 동안 1.00 → 1.04 아주 느린 줌
    // 슈퍼샘플링: 배경 PNG는 첫 프레임 1회만 4배로 확대(trim)하고, zoompan d=전체 프레임 수로 4배 해상도에서 줌한 뒤 1080×1920으로 되돌린다.
    `[0:v]trim=end_frame=1,scale=${bgW}:${bgH}:flags=lanczos,zoompan=z='min(${t.bgZoomStart}+${zoomStep.toFixed(6)}*on,${t.bgZoomEnd})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${bgFrames}:s=${bgW}x${bgH}:fps=${fps},scale=${SLIDE_WIDTH}:${SLIDE_HEIGHT}:flags=lanczos,setsar=1,format=yuv420p[bg]`,
    // 1줄째는 0.0초 첫 프레임부터 opacity 1(썸네일 까만 화면 방지) — 페이드 없음
    "[1:v]format=rgba[l1]",
    `[2:v]format=rgba,fade=t=in:st=${t.line2FadeStart}:d=${t.lineFadeDuration}:alpha=1[l2]`,
    `[3:v]format=rgba,fade=t=in:st=${t.line3FadeStart}:d=${t.lineFadeDuration}:alpha=1[l3]`,
    `[4:v]format=rgba,fade=t=in:st=${t.ctaFadeStart}:d=${t.ctaFadeDuration}:alpha=1[l4]`,
    "[bg][l1]overlay=0:0:format=auto:shortest=1[o1]",
    // 2줄·3줄·CTA는 페이드인과 함께 페이드 길이만큼 살짝 위로 올라온다(16px → 0 / 12px → 0)
    `[o1][l2]overlay=0:'${riseExpr(t.line2FadeStart, t.lineFadeDuration, t.lineRisePx)}':format=auto[o2]`,
    `[o2][l3]overlay=0:'${riseExpr(t.line3FadeStart, t.lineFadeDuration, t.lineRisePx)}':format=auto[o3]`,
    `[o3][l4]overlay=0:'${riseExpr(t.ctaFadeStart, t.ctaFadeDuration, t.ctaRisePx)}':format=auto[o4]`,
    `[o4]fade=t=out:st=${t.videoFadeOutStart}:d=${t.videoFadeOutDuration},format=yuv420p[v]`,
    `[5:a]volume=-3dB,afade=t=in:st=0:d=1,afade=t=out:st=${t.audioFadeOutStart}:d=${t.audioFadeOutDuration}[a]`
  ].join(";");
}

export function buildReelsFfmpegArgs({ bgPngPath, linePngPaths, ctaPngPath, mp3Path, mp4Path }, fps = 30) {
  const t = REELS_FADEIN_TIMING;
  const inputT = String(t.totalDuration);
  return [
    "-y",
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", bgPngPath,
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[0],
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[1],
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[2],
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", ctaPngPath,
    "-stream_loop", "-1", "-t", inputT, "-i", mp3Path,
    "-filter_complex", buildReelsFilterComplex(t, fps),
    "-map", "[v]",
    "-map", "[a]",
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "19",
    "-pix_fmt", "yuv420p",
    "-r", String(fps),
    "-g", "60",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ar", "44100",
    "-ac", "2",
    "-movflags", "+faststart",
    "-t", inputT,
    mp4Path
  ];
}

export function buildReelsMp4({ bgPngPath, linePngPaths, ctaPngPath, mp3Path, mp4Path }) {
  execFileSync("ffmpeg", buildReelsFfmpegArgs({ bgPngPath, linePngPaths, ctaPngPath, mp3Path, mp4Path }), {
    stdio: "inherit"
  });
}

// 2026-12-31 — 승인된 릴스(.mp4 URL) 오버라이드 파일 ig-ops/<YYYY-MM-DD>/shorts-override.json 이 있으면
// 그날은 카드 렌더(render)와 인스타 게시(publish)를 건너뛰고, 뒤의 쇼츠 업로드 단계만 승인된 영상으로 돈다.
// (GitHub App 이 .github/workflows 를 직접 수정할 수 없어 workflow_dispatch 입력 없이도 동작하게 하는 경로)
export function shortsOverrideFilePath(postDate, baseDir = process.cwd()) {
  return path.resolve(baseDir, "ig-ops", String(postDate || "").trim(), "shorts-override.json");
}

export function hasShortsOverride(postDate, baseDir = process.cwd()) {
  try {
    return fs.existsSync(shortsOverrideFilePath(postDate, baseDir));
  } catch {
    return false;
  }
}

function kstDateToday() {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function runRenderMode() {
  const overrideDate = kstDateToday();
  if (hasShortsOverride(overrideDate)) {
    console.log(`shorts-override.json 있음(${overrideDate}) — 카드 렌더를 건너뛰고 승인된 릴스 영상으로 쇼츠만 업로드합니다.`);
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `post_date=${overrideDate}\n`);
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `media_type=REELS\n`);
    }
    return;
  }
  const { workerUrl, adminSecret } = getWorkerConfig();
  const { postDate, draft } = await fetchDailyDraft(workerUrl, adminSecret);
  const ig = draft.instagram;

  const params = new URLSearchParams({
    k: String(ig.card_label || "").slice(0, 20),
    m: String(ig.card_line || "").slice(0, 60),
    t: String(ig.card_tag || "").slice(0, 40),
    d: String(draft.dot_date || postDate.replace(/-/g, "."))
  });
  const targetUrl = `${CARD_BASE_URL}?${params.toString()}`;

  const tracks = listAudioTracks();
  const selectedMp3 = pickAudioByDate(tracks, postDate);
  const cardAspect = selectedMp3 ? String(process.env.CARD_ASPECT || "9:16").trim() : "4:5";
  const feedStyle = String(process.env.FEED_STYLE || "fit").trim();

  const outDir = path.resolve(process.cwd(), "generated-cards");
  fs.mkdirSync(outDir, { recursive: true });
  const pngPath = path.join(outDir, `${postDate}.png`);
  const mp4Path = path.join(outDir, `${postDate}.mp4`);

  let tempDir = null;
  let slidePaths = null;
  let outputMediaType = "IMAGE";

  try {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
      await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 30000 });

      await page.waitForFunction(
        () => {
          const btn = document.getElementById("save-png-btn");
          const img = document.getElementById("card-preview-img");
          return Boolean(btn && !btn.disabled && img && img.complete && img.naturalWidth > 0);
        },
        { timeout: 15000 }
      );

      const dataUrl = await page.evaluate(
        ({ aspect, style }) => {
          const srcCanvas = document.getElementById("story-canvas");
          if (!srcCanvas) {
            throw new Error("story-canvas 요소를 찾을 수 없습니다.");
          }

          if (aspect === "9:16") {
            return srcCanvas.toDataURL("image/png");
          }

          // MP3 미보유로 IMAGE 폴백 시 피드 비율 4:5 (1080x1350) 대응
          const outW = 1080;
          const outH = 1350;
          const outCanvas = document.createElement("canvas");
          outCanvas.width = outW;
          outCanvas.height = outH;
          const octx = outCanvas.getContext("2d");

          if (style === "crop") {
            octx.drawImage(srcCanvas, 0, 246, 1080, 1350, 0, 0, outW, outH);
          } else {
            const bg = octx.createLinearGradient(0, 0, 0, outH);
            bg.addColorStop(0, "#ece6db");
            bg.addColorStop(1, "#d8d0c1");
            octx.fillStyle = bg;
            octx.fillRect(0, 0, outW, outH);

            const drawH = outH;
            const drawW = Math.round((srcCanvas.width / srcCanvas.height) * drawH);
            const drawX = Math.round((outW - drawW) / 2);
            octx.drawImage(srcCanvas, 0, 0, srcCanvas.width, srcCanvas.height, drawX, 0, drawW, drawH);
          }

          return outCanvas.toDataURL("image/png");
        },
        { aspect: cardAspect, style: feedStyle }
      );

      const base64Body = dataUrl.replace(/^data:image\/png;base64,/, "");
      fs.writeFileSync(pngPath, Buffer.from(base64Body, "base64"));
      console.log(`Saved card PNG: ${pngPath} (aspect=${cardAspect})`);

      if (selectedMp3) {
        const copyContext = await buildCopyContext(postDate);
        console.log(
          `Copy context: season=${copyContext.season}, time=${copyContext.timeOfDay} (KST ${copyContext.hourKst}시), ` +
            `seoul_weather=${copyContext.weather ? `${copyContext.weather.label} ${copyContext.weather.temp}°C` : "fallback"}`
        );
        const fadeinCopy = resolveFadeinLines(draft, postDate, copyContext);
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `dawn-reels-${postDate}-`));
        slidePaths = await renderFadeinLayers(browser, fadeinCopy.lines, tempDir, postDate);
        console.log(
          `Rendered 3-line + CTA fade-in layers (source=${fadeinCopy.source}, lines=${JSON.stringify(fadeinCopy.lines)})`
        );
      }
    } finally {
      await browser.close();
    }

    if (selectedMp3 && slidePaths) {
      console.log(`Selected audio track: ${path.basename(selectedMp3)}`);
      buildReelsMp4({
        bgPngPath: slidePaths.bgPath,
        linePngPaths: slidePaths.linePaths,
        ctaPngPath: slidePaths.ctaPath,
        mp3Path: selectedMp3,
        mp4Path
      });
      outputMediaType = "REELS";
      console.log(`Generated Reels MP4: ${mp4Path}`);
      if (fs.existsSync(pngPath)) {
        fs.unlinkSync(pngPath);
      }
    } else if (!selectedMp3) {
      if (fs.existsSync(mp4Path)) {
        fs.unlinkSync(mp4Path);
      }
      console.log("assets/audio/에 .mp3 파일이 없어 PNG IMAGE 모드로 폴백합니다.");
    }
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `post_date=${postDate}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `media_type=${outputMediaType}\n`);
  }
}

async function waitForPublicRawUrl(rawUrl) {
  await sleep(3000);
  for (let i = 0; i < 4; i += 1) {
    const resp = await fetch(rawUrl, { method: "HEAD" });
    if (resp.ok) return;
    await sleep(2500);
  }
  throw new Error(
    `raw.githubusercontent.com 접근 실패 (${rawUrl}): 저장소가 Public인지 확인해 주세요.`
  );
}

// ---- Instagram 발행 대기·재시도 설정 ----
// Worker(dawn-postbox-autopost) 안의 릴스 컨테이너 상태 폴링은 12회 × 5초 ≈ 60초가 상한이라,
// 한 번의 /admin/publish 호출로는 Meta 영상 인코딩이 끝나지 않으면
// "Instagram 릴스 영상 처리 대기 시간이 초과되었습니다 (IN_PROGRESS)." (HTTP 502)로 끝난다.
// 이 타임아웃은 media_publish 호출 "이전" 단계라서 다시 호출해도 중복 게시가 생기지 않는다.
// 3회 시도(1차 + 재시도 2회) × 약 60초 ≈ 누적 180초 이상 대기한다.
const PUBLISH_MAX_ATTEMPTS = 3;
const PUBLISH_RETRY_DELAY_MS = 5000; // IN_PROGRESS 타임아웃 후 재시도 전 대기
const PUBLISH_AMBIGUOUS_SETTLE_MS = 15000; // 5xx(응답 유실 가능) 후 already_published 확인 전 대기

function isInProgressTimeoutMessage(message) {
  const text = String(message || "");
  return /IN_PROGRESS/i.test(text) || text.includes("처리 대기 시간이 초과");
}

function isTransientServerStatus(status) {
  return [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(Number(status));
}

// Worker D1(autopost_logs)의 오늘 instagram/daily 기록을 /admin/status로 확인한다.
// 재시도 전에 이미 발행 완료(OK)된 기록이 있으면 다시 게시하지 않고 종료해 중복 게시를 막는다.
async function fetchInstagramDailyLogStatus(workerUrl, adminSecret, postDate) {
  try {
    const resp = await fetch(`${workerUrl}/admin/status`, {
      headers: { Authorization: `Bearer ${adminSecret}` }
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) return null;
    const logs = Array.isArray(data.recent_logs) ? data.recent_logs : [];
    const todayKst = String(data.today_kst || "").trim();
    const match = logs.find(
      (log) =>
        log?.channel === "instagram" &&
        log?.slot === "daily" &&
        (log?.post_date === postDate || (todayKst && log?.post_date === todayKst))
    );
    if (!match) return null;
    return {
      status: String(match.status || "").toUpperCase(),
      remoteId: match.remote_id || null
    };
  } catch (error) {
    console.log(`Worker 발행 로그 확인 실패(무시하고 계속): ${error.message}`);
    return null;
  }
}

async function runPublishMode() {
  const { workerUrl, adminSecret } = getWorkerConfig();
  const repo = String(process.env.GITHUB_REPOSITORY || "").trim();
  const branch = String(process.env.GITHUB_REF_NAME || "main").trim();
  const postDate = String(process.env.POST_DATE || "").trim();

  if (hasShortsOverride(postDate || kstDateToday())) {
    console.log(`shorts-override.json 있음(${postDate}) — 승인된 릴스로 이미 수동 게시했으므로 인스타 게시 단계를 건너뜁니다(중복 게시 방지).`);
    return;
  }

  if (!repo || !postDate) {
    throw new Error("GITHUB_REPOSITORY 또는 POST_DATE 환경변수가 비어 있습니다.");
  }

  const mediaType = String(process.env.MEDIA_TYPE || "").trim().toUpperCase();
  const isReels =
    mediaType === "REELS"
      ? true
      : mediaType === "IMAGE"
        ? false
        : fs.existsSync(path.resolve(process.cwd(), "generated-cards", `${postDate}.mp4`));
  const ext = isReels ? "mp4" : "png";

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/generated-cards/${postDate}.${ext}`;
  await waitForPublicRawUrl(rawUrl);

  const payload = isReels
    ? { channel: "instagram", slot: "daily", media_type: "REELS", video_url: rawUrl }
    : { channel: "instagram", slot: "daily", media_type: "IMAGE", image_url: rawUrl };

  const startedAt = Date.now();
  let lastErrorMessage = "";

  for (let attempt = 1; attempt <= PUBLISH_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      const waitMs = isInProgressTimeoutMessage(lastErrorMessage)
        ? PUBLISH_RETRY_DELAY_MS
        : PUBLISH_AMBIGUOUS_SETTLE_MS;
      console.log(
        `Instagram publish retry ${attempt}/${PUBLISH_MAX_ATTEMPTS} in ${Math.round(waitMs / 1000)}s ` +
          `(elapsed ${elapsedSec}s, last error: ${lastErrorMessage})`
      );
      await sleep(waitMs);

      // 재시도 직전 중복 게시 방지: Worker D1 로그에 OK(발행 완료)가 있으면 게시하지 않고 종료한다.
      const existing = await fetchInstagramDailyLogStatus(workerUrl, adminSecret, postDate);
      if (existing?.status === "OK") {
        console.log(
          `Instagram already published (log status OK, remote_id=${existing.remoteId}); skipping retry.`
        );
        return;
      }
    }

    const resp = await fetch(`${workerUrl}/admin/publish`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${adminSecret}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.ok) {
      console.log("Instagram publish result:", JSON.stringify(data));
      return;
    }

    const message = data.error || `인스타그램 발행 실패 (${resp.status})`;
    lastErrorMessage = message;

    // IN_PROGRESS 타임아웃(발행 전 단계)과 일시적 5xx만 재시도한다. 4xx(인증·요청 오류)는 즉시 실패.
    const retryable = isInProgressTimeoutMessage(message) || isTransientServerStatus(resp.status);
    console.log(
      `Instagram publish attempt ${attempt}/${PUBLISH_MAX_ATTEMPTS} failed ` +
        `(status=${resp.status}, retryable=${retryable}, elapsed ${Math.round((Date.now() - startedAt) / 1000)}s): ${message}`
    );

    if (!retryable || attempt === PUBLISH_MAX_ATTEMPTS) {
      throw new Error(message);
    }
  }
}

async function main() {
  const mode = getArgMode();
  if (mode === "render") {
    await runRenderMode();
  } else if (mode === "publish") {
    await runPublishMode();
  } else {
    throw new Error(`알 수 없는 실행 모드: ${mode}`);
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  await main();
}
