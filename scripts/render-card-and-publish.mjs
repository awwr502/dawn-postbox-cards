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
  /출근|퇴근|야근|회의|상사|동료|팀장|부장|월급|직장/,
  /하늘나라|무지개\s*다리|구름\s*위|별이\s*되었|하늘\s*위에서|지켜보고\s*있|하늘에서.*(?:답장|편지|말)|영적\s*소통/,
  /새벽우체통|dawn_postbox/i
]);

// 먼저 떠나간 반려동물을 그리워하는 글이 맞는지 확인하는 최소 단서(하나라도 있어야 통과).
export const PET_LOSS_THEME_PATTERN =
  /(아이|반려|강아지|고양이|산책|현관|밥그릇|물그릇|목줄|발바닥|발자국|꼬리|털|사진첩|동영상|간식|장난감|담요|침대\s*옆|소파|쓰다듬|안아|그리움|그리워|보고\s*싶|빈\s*자리|떠나보|이름|집사|보호자|발소리|반겨|재촉)/;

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

// 머무는 편지 전용 짧은 3줄 위로 에세이 (해요체).
// 구조: 1줄 = 아이와 이어진 구체적 장면, 2줄 = 담백한 그리움, 3줄 = 오늘을 이어 가는 작은 정리.
// 타로·연애·직장·일반 위로 문구는 넣지 않고, "하늘나라에서 말하고 있다" 같은 초자연적 단정도 쓰지 않는다.
// 태그(season / weather / time)로 계절·날씨·시간대에 맞는 세트를 고른다.
// 워커 초안에 `instagram.lines`(3줄)가 있고 반려동물 전용 필터를 통과하면 그쪽을 우선 쓰고, 없으면 이 풀을 쓴다.
export const SEED_COPY_SETS = Object.freeze([
  {
    season: "any", weather: "any", time: "evening",
    lines: [
      "산책 가던 시간만 되면 아직도 현관 쪽을 보게 되는 날이 있어요.",
      "그게 이상한 게 아니라 오래 사랑했다는 뜻이에요.",
      "오늘도 그 자리에 잠시 서 있다가 다시 불을 켜요."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "사진첩을 넘기다 멈추는 순간이 있어요.",
      "웃고 있는 얼굴이 아직도 선명하죠.",
      "기억 속에서 아이는 늘 거기 있어요."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "창문에 김이 서린 걸 보니 오늘도 제법 추운 밤이에요.",
      "추운 날이면 배를 따뜻하게 대 주던 아이가 생각나요.",
      "오늘은 따뜻한 이불 속에서 그 기억을 한 번 꺼내 봐요."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "밤 공기가 차가워서 숨을 쉴 때마다 하얗게 보여요.",
      "이런 밤에는 산책할 때 발을 동동 구르던 아이가 떠올라요.",
      "오늘은 그때보다 조금 더 두꺼운 외투를 꺼내 두었어요."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "별이 유난히 맑게 보이는 밤이에요.",
      "이런 밤이면 창가 자리를 차지하고 앉아 있던 아이가 생각나요.",
      "오늘은 그 자리에 앉아 잠깐 같이 밖을 봤어요."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "손이 시려서 주머니에 꽁꽁 넣고 걸었어요.",
      "차가운 바닥에 배를 대고 자던 아이가 생각났어요.",
      "오늘은 집에 오자마자 따뜻한 물로 손부터 씻었어요."
    ]
  },
  {
    season: "winter", weather: "any", time: "night",
    lines: [
      "집에 돌아와 손을 씻으면 아직도 밥그릇을 먼저 보게 돼요.",
      "물은 이틀에 한 번 갈아 주는 버릇이 아직 남아 있어요.",
      "그 작은 습관이 아직도 나를 아이 곁에 붙어 있게 해요."
    ]
  },
  {
    season: "winter", weather: "cloudy", time: "night",
    lines: [
      "해가 일찍 지는 만큼 오늘은 집에 일찍 들어왔어요.",
      "문을 열 때마다 반겨 주던 발소리가 아직 귀에 남아 있어요.",
      "오늘은 그 소리를 생각하며 천천히 저녁을 챙겨 먹어요."
    ]
  },
  {
    season: "winter", weather: "any", time: "day",
    lines: [
      "해가 짧아진 걸 보니 겨울이 깊어졌어요.",
      "겨울이면 담요 속으로 파고들던 아이가 떠올라요.",
      "오늘은 그 담요를 꺼내 두고 한 번 쓰다듬어 보았어요."
    ]
  },
  {
    season: "any", weather: "rain", time: "any",
    lines: [
      "비 오는 소리가 창밖에서 들려서 괜히 멈춰 섰어요.",
      "비 오는 날 산책을 싫어하던 아이가 생각났어요.",
      "오늘은 우산을 챙겨 들었다가 다시 내려놓았어요."
    ]
  },
  {
    season: "any", weather: "cloudy", time: "day",
    lines: [
      "하늘이 잔뜩 흐린 걸 보니 마음도 조금 가라앉아요.",
      "흐린 날이면 소파에 붙어 있던 아이 털이 생각나요.",
      "오늘은 그 털이 남은 담요를 한 번 털어 봤어요."
    ]
  },
  {
    season: "spring", weather: "clear", time: "day",
    lines: [
      "따뜻한 바람이 불길래 잠깐 걸으려고 나왔어요.",
      "봄 냄새가 나면 유독 같이 산책하던 길이 더 또렷해져요.",
      "오늘은 그 길을 천천히 끝까지 걸어 봤어요."
    ]
  },
  {
    season: "spring", weather: "rain", time: "any",
    lines: [
      "봄비가 내려서 공기가 괜히 조금 더 촉촉해요.",
      "비 오는 날이면 발바닥을 닦아 주던 생각이 나요.",
      "오늘은 창가에 앉아 그 소리를 한참 듣다가 일어났어요."
    ]
  },
  {
    season: "summer", weather: "rain", time: "night",
    lines: [
      "장마철 습한 밤은 왜 이렇게 생각이 많은지 모르겠어요.",
      "천둥이 칠 때면 이불 속으로 숨던 아이가 떠올라요.",
      "오늘은 아이가 좋아하던 담요를 꺼내 두었어요."
    ]
  },
  {
    season: "summer", weather: "clear", time: "evening",
    lines: [
      "저녁이 되었는데도 해가 남아 있어서 잠깐 헷갈렸어요.",
      "해가 길수록 같이 산책하던 저녁이 더 생각나요.",
      "오늘은 집에 가는 길을 평소보다 조금 천천히 걸었어요."
    ]
  },
  {
    season: "autumn", weather: "clear", time: "evening",
    lines: [
      "집에 가는 길에 찬 공기가 불어서 가을도 끝나가는구나 싶었어요.",
      "낙엽 밟는 소리를 좋아하던 아이가 생각났어요.",
      "오늘은 겉옷 주머니에 손을 넣은 채 그 길을 걸었어요."
    ]
  },
  {
    season: "any", weather: "snow", time: "any",
    lines: [
      "잘 자다 눈 소리에 눈을 떴어요.",
      "눈 위에 찍히던 작은 발자국이 생각났어요.",
      "오늘은 그 발자국을 떠올리며 창밖을 한참 봤어요."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "자려고 불을 끄면 그제야 하루가 끝난 기분이 들어요.",
      "그때가 제일 조용해서 그런지 아이 생각이 제일 많이 나요.",
      "오늘도 잘 자라고 한 번 말해 보고 눈을 감아요."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "잠자리에 누웠는데 현관 소리가 자꾸 떠올라요.",
      "택배 소리만 나도 한 번씩 귀를 기울이게 돼요.",
      "그게 이상한 게 아니라고, 오늘도 스스로에게 말해 봐요."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "밤 11시가 넘으면 괜히 예전 동영상을 다시 틀어 봐요.",
      "소리 없는 화면인데도 꼬리 흔드는 게 다 보여요.",
      "한참 보다가 끄고, 오늘은 이걸로 충분하다고 생각해요."
    ]
  },
  {
    season: "any", weather: "any", time: "evening",
    lines: [
      "현관문을 열고 들어오자마자 습관처럼 바닥을 봐요.",
      "그 자리를 비워 둔 게 아닌데도 자꾸 비어 보여요.",
      "오늘은 그 자리에 아이가 좋아하던 간식을 한 조각 놓아 두었어요."
    ]
  },
  {
    season: "any", weather: "any", time: "day",
    lines: [
      "점심시간에 아무 생각 없이 동물 영상을 보다가 멈췄어요.",
      "비슷한 색깔의 아이를 보면 괜히 오래 보게 돼요.",
      "오늘은 그 화면을 닫고 우리 아이 사진을 한 장 열어 봤어요."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "이름을 부르던 습관이 아직 남아 있어요.",
      "혼잣말처럼 한 번 부르고 나면 괜히 웃음이 나요.",
      "그 이름을 부르는 일은 앞으로도 그대로 두기로 했어요."
    ]
  },
  {
    season: "any", weather: "cloudy", time: "any",
    lines: [
      "아침에 눈을 뜨면 침대 옆을 한 번 내려다보게 돼요.",
      "그 자리가 비어 있다는 게 아직도 낯설어요.",
      "오늘은 그 옆자리에 손을 한 번 얹어 보고 일어났어요."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "괜찮아졌냐는 말에 그냥 웃어 넘겼어요.",
      "아이 생각이 덜 나는 날도 있고, 아닌 날도 있는 것 같아요.",
      "오늘은 아닌 날 쪽이라 조금만 천천히 지내 보려고요."
    ]
  },
  {
    season: "any", weather: "any", time: "morning",
    lines: [
      "알람을 끄고 5분만 더 누워 있었어요.",
      "그런 아침마다 발밑에 와서 재촉하던 아이가 떠올라요.",
      "오늘은 그 덕분에 일찍 일어났다며 혼자 웃어 봤어요."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "산책길에서 마주친 강아지를 한참 바라봤어요.",
      "예전에는 그냥 지나쳤을 아이인데 오늘은 괜히 반가웠어요.",
      "인사하고 나니 마음이 조금 가벼워져서 그 길을 더 걸었어요."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "처음 만난 날 사진을 다시 꺼내 봤어요.",
      "그때는 이렇게 오래 함께할 줄도, 이렇게 그리울 줄도 몰랐어요.",
      "그래도 그날 그 아이를 고른 건 잘한 일이었다고 생각해요."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "기억이 조금씩 흐려지는 게 무서울 때가 있어요.",
      "그래도 사진첩과 영상이 그 자리를 대신 지켜 주고 있어요.",
      "오늘은 그중에 제일 좋아하는 사진 한 장을 골라 두었어요."
    ]
  },
  {
    season: "any", weather: "any", time: "evening",
    lines: [
      "현관문을 닫고 신발을 벗자마자 한숨이 먼저 나왔어요.",
      "오늘은 유난히 아이가 보고 싶은 저녁이에요.",
      "씻고 물 한 잔 마시고, 사진 한 장 보다가 일찍 눕기로 했어요."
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

// 계절·날씨·시간대에 맞는 세트 중 가장 구체적인 것들 안에서 날짜 순환으로 하루에 하나 고른다.
// (같은 날 재실행이면 같은 문구, 연속된 날은 다른 세트)
export function pickSeedCopySet(postDate, context = null) {
  const matches = SEED_COPY_SETS.filter((set) => seedSetMatches(set, context));
  const pool = matches.length > 0 ? matches : SEED_COPY_SETS.slice();
  const ranked = pool
    .map((set) => ({ set, score: seedSetSpecificity(set, context) }))
    .sort((a, b) => b.score - a.score);
  const bestScore = ranked[0].score;
  // 최우선 세트가 하나뿐이면(예: 겨울·맑음·밤) 다음 순위 후보까지 넓혀 날마다 다른 세트가 돌게 한다.
  let top = ranked.filter((item) => item.score === bestScore).map((item) => item.set);
  if (top.length < 2) {
    top = ranked.filter((item) => item.score >= bestScore - 3).map((item) => item.set);
  }
  const epochMs = Date.parse(`${postDate}T00:00:00Z`);
  const dayNum = Number.isFinite(epochMs) ? Math.floor(epochMs / 86400000) : 0;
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

// 머무는 편지 비주얼: 따뜻한 스튜디오 석고 베이지(#e8e2d8 / 카드 #f5f0e8)
// + 에스프레소 브라운(#2f2923) + 앤틱 골드(#b08d57) / 버건디(#6e2c2e) 포인트.
export function buildFadeinBgHtml() {
  const c = DEARPET_BRAND.colors;
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; }
  body { position: relative; background: ${c.background}; -webkit-font-smoothing: antialiased; }
  .paper {
    position: absolute; inset: 0;
    background:
      radial-gradient(ellipse 940px 780px at 50% 13%, rgba(253, 249, 241, 0.92) 0%, rgba(253, 249, 241, 0) 64%),
      radial-gradient(ellipse 112% 58% at 50% 108%, rgba(176, 141, 87, 0.17) 0%, rgba(176, 141, 87, 0) 72%),
      linear-gradient(180deg, #ece6db 0%, ${c.background} 42%, #e2dbce 74%, #d8d0c1 100%);
  }
  .grain {
    position: absolute; inset: 0; opacity: 0.05; mix-blend-mode: multiply;
    background-image: url("${PAPER_GRAIN_URI}"); background-size: 240px 240px;
  }
  .halo {
    position: absolute; left: 50%; top: 52px; width: 560px; height: 560px; margin-left: -280px;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(255, 252, 246, 0.72) 0%, rgba(255, 252, 246, 0) 68%);
  }
  .mark {
    position: absolute; left: 50%; top: 142px; width: 236px; height: auto;
    transform: translateX(-50%); opacity: 0.9;
  }
  .rule {
    position: absolute; left: 50%; top: 468px; width: 76px; height: 1.5px; margin-left: -38px;
    background: linear-gradient(90deg, rgba(176, 141, 87, 0), rgba(176, 141, 87, 0.9), rgba(176, 141, 87, 0));
  }
  .vignette {
    position: absolute; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse 122% 92% at 50% 44%, rgba(47, 41, 35, 0) 56%, rgba(47, 41, 35, 0.14) 100%);
  }
  .brand-rule {
    position: absolute; left: 50%; top: 1478px; width: 156px; height: 1px; margin-left: -78px;
    background: linear-gradient(90deg, rgba(176, 141, 87, 0), rgba(176, 141, 87, 0.75), rgba(176, 141, 87, 0));
  }
  .brand-dot {
    position: absolute; left: 50%; top: 1473px; width: 11px; height: 11px; margin-left: -5.5px;
    border-radius: 50%; background: ${c.burgundy};
    box-shadow: 0 0 0 3px rgba(232, 226, 216, 0.92);
  }
  .brand {
    position: absolute; left: 0; right: 0; top: 1504px; text-align: center;
    font-family: ${SERIF_FONT_STACK};
    font-size: 42px; font-weight: 500; letter-spacing: 0.42em; text-indent: 0.42em;
    color: rgba(47, 41, 35, 0.9);
  }
  .handle {
    position: absolute; left: 0; right: 0; top: 1582px; text-align: center;
    font-family: ${SANS_FONT_STACK};
    font-size: 22px; font-weight: 500; letter-spacing: 0.24em; text-indent: 0.24em;
    color: rgba(110, 99, 87, 0.95);
  }
</style>
</head>
<body>
  <div class="paper"></div>
  <div class="halo"></div>
  ${buildLogoHtml()}
  <div class="rule"></div>
  <div class="grain"></div>
  <div class="vignette"></div>
  ${buildBrandHtml()}
</body>
</html>`;
}

// 3줄이 모두 같은 레이아웃 위치를 차지하고, visibleIndex 줄만 보이게 한다.
// (투명 PNG 3장을 같은 위치에 순서대로 페이드인 오버레이하기 위함)
export function buildFadeinLinesHtml(lines, visibleIndex) {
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
    position: absolute; left: 108px; right: 108px; top: 492px; height: 890px;
    display: flex; align-items: center; justify-content: center;
  }
  .lines { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 44px; text-align: center; }
  .line {
    width: 100%;
    font-family: ${SERIF_FONT_STACK};
    font-weight: 500;
    line-height: 1.56;
    letter-spacing: -0.012em;
    color: ${DEARPET_BRAND.colors.espresso};
    word-break: keep-all;
    overflow-wrap: break-word;
    text-wrap: balance;
    text-shadow: 0 1px 0 rgba(255, 255, 255, 0.45);
  }
  .line.hidden { visibility: hidden; }
</style>
</head>
<body>
  <main class="stage">
    <div class="lines">
      ${linesHtml}
    </div>
  </main>
</body>
</html>`;
}

// 9.5초~ 마지막 2초 동안 페이드인되는 CTA 줄 레이어(투명 PNG).
// 3줄 스테이지(492~1382px) 아래, 브랜드 구분선(1478px) 위에 조용히 놓는다.
export function buildFadeinCtaHtml(text = REELS_CTA_TEXT) {
  const c = DEARPET_BRAND.colors;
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
    position: absolute; left: 120px; right: 120px; top: 1228px;
    display: flex; flex-direction: column; align-items: center; gap: 22px; text-align: center;
  }
  .cta-rule {
    width: 54px; height: 1.5px;
    background: linear-gradient(90deg, rgba(176, 141, 87, 0), rgba(176, 141, 87, 0.9), rgba(176, 141, 87, 0));
  }
  .cta-text {
    font-family: ${SERIF_FONT_STACK};
    font-weight: 500;
    font-size: 33px;
    line-height: 1.62;
    letter-spacing: -0.008em;
    color: ${c.burgundy};
    word-break: keep-all;
    overflow-wrap: break-word;
    text-wrap: balance;
    text-shadow: 0 1px 0 rgba(255, 255, 255, 0.4);
  }
</style>
</head>
<body>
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

  try {
    await page.setContent(buildFadeinBgHtml(), { waitUntil: "load" });
    await waitForFontsReady(page);
    await page.screenshot({ path: bgPath, type: "png" });

    for (let i = 0; i < 3; i += 1) {
      await page.setContent(buildFadeinLinesHtml(lines, i), { waitUntil: "load" });
      await waitForFontsReady(page);
      await fitFadeinLines(page);
      await page.screenshot({ path: linePaths[i], type: "png", omitBackground: true });
    }

    await page.setContent(buildFadeinCtaHtml(), { waitUntil: "load" });
    await waitForFontsReady(page);
    await page.screenshot({ path: ctaPath, type: "png", omitBackground: true });
  } finally {
    await page.close();
  }

  return { bgPath, linePaths, ctaPath };
}

// ffmpeg filter_complex 문자열(순수 함수 — 테스트에서 첫 프레임·페이드·줌 규칙을 검증한다).
// 입력 순서: 0 배경 PNG · 1 1줄 PNG · 2 2줄 PNG · 3 3줄 PNG · 4 CTA PNG · 5 오디오 MP3
export function buildReelsFilterComplex(t = REELS_FADEIN_TIMING, fps = 30) {
  const zoomStep = (t.bgZoomEnd - t.bgZoomStart) / (t.totalDuration * fps);
  const riseExpr = (start, duration, px) => `${px}*max(0,min(1,1-(t-${start})/${duration}))`;

  return [
    // 배경: 0.0초부터 석고 베이지 그대로(페이드인 없음) + 12초 동안 1.00 → 1.04 아주 느린 줌
    `[0:v]scale=1080:1920:flags=lanczos,zoompan=z='min(${t.bgZoomStart}+${zoomStep.toFixed(6)}*on,${t.bgZoomEnd})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=${fps},setsar=1,format=yuv420p[bg]`,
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

async function runRenderMode() {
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
