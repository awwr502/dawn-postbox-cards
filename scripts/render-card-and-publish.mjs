"use strict";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";

const CARD_BASE_URL = "https://dawn-postbox.awwr502.workers.dev/card.html";

const SLIDE_WIDTH = 1080;
const SLIDE_HEIGHT = 1920;

// 3-line fade-in timeline (12.0s): line 1 is fully visible from t=0 so the
// Instagram thumbnail (frame 0) never shows a black screen; line 2 fades in at
// 3.0s and line 3 at 6.8s. Earlier lines stay on screen, then the completed
// 3-line screen holds for ~3s before the final 0.8s fade-out.
export const REELS_FADEIN_TIMING = Object.freeze({
  totalDuration: 12.0,
  line2FadeStart: 3.0,
  line3FadeStart: 6.8,
  lineFadeDuration: 1.4,
  videoFadeOutStart: 11.2,
  videoFadeOutDuration: 0.8,
  audioFadeOutStart: 10.5,
  audioFadeOutDuration: 1.5,
  skyZoomEnd: 1.045
});

const WATERMARK_TEXT = "새벽우체통";
const MAX_FADEIN_LINE_CHARS = 40;

const SANS_FONT_STACK =
  '"Noto Sans CJK KR", "Noto Sans KR", "Apple SD Gothic Neo", "Malgun Gothic", "맑은 고딕", system-ui, sans-serif';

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

// 사용자가 OK한 짧은 3줄 "~다 / ~한다" 담백한 에세이 톤 세트.
// 구조: 1줄 = 구체적 하루 끝 장면, 2줄 = 담백한 속마음, 3줄 = 작은 정리/내일 여운.
// 태그(season / weather / time)로 계절·날씨·시간대에 맞는 세트를 고른다.
// 워커 초안에 `instagram.lines`(3줄)가 있으면 그쪽을 우선 쓰고, 없으면 이 풀을 쓴다.
export const SEED_COPY_SETS = Object.freeze([
  {
    season: "any", weather: "any", time: "evening",
    lines: [
      "버스 창밖을 보다가 내릴 정류장을 지나칠 뻔했다.",
      "이어폰엔 노래가 나오는데, 머릿속엔 아까 못한 말만 맴돈다.",
      "오늘은 그냥 이불 덮고 내일의 나한테 미뤄 두려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "아무 약속 없는 주말인데 막상 쉬려니 괜히 불안했다.",
      "평일엔 쉬는 날만 기다렸으면서, 쉬는 법을 잊은 기분이다.",
      "아무것도 안 한 하루도 가끔은 꼭 필요한 일정인 것 같다."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "퇴근길에 부는 바람이 생각보다 차가워서 목을 움츠렸다.",
      "별일 없이 지나간 하루였는데, 집에 오는 길이 유난히 길게 느껴진다.",
      "오늘은 따뜻한 물로 씻고 일찍 잠자리에 들려 한다."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "집에 오는 길에 손이 시려서 주머니에 꽁꽁 넣고 걸었다.",
      "하늘에 별이 유난히 맑게 보이는 밤이다.",
      "오늘은 따뜻하게 씻고 일찍 자려고 마음먹었다."
    ]
  },
  {
    season: "winter", weather: "clear", time: "night",
    lines: [
      "밤 공기가 차가워서 숨을 쉴 때마다 하얗게 보인다.",
      "이런 밤엔 괜히 따뜻한 국물 생각이 나고 누군가가 보고 싶어진다.",
      "오늘은 일찍 누워서 내일 얘기는 내일 하기로 한다."
    ]
  },
  {
    season: "winter", weather: "any", time: "night",
    lines: [
      "창문에 김이 서린 걸 보니 오늘도 제법 추운 밤이다.",
      "따뜻한 방에 있어도 괜히 마음 한쪽이 허전할 때가 있다.",
      "오늘은 별생각 없이 잠드는 걸로 하루를 마무리하려 한다."
    ]
  },
  {
    season: "winter", weather: "cloudy", time: "night",
    lines: [
      "하루가 유난히 짧게 느껴지는 밤이다.",
      "해가 일찍 지는 만큼 집에 일찍 들어가고 싶어지는 계절이다.",
      "오늘은 따뜻한 이불 속에 들어가면 다 잊으려 한다."
    ]
  },
  {
    season: "any", weather: "rain", time: "any",
    lines: [
      "비 오는 소리가 창밖에서 들려서 괜히 멈춰 섰다.",
      "우산 챙기라는 말이 그리운 날은 대개 이런 날이다.",
      "집에 돌아와 젖은 옷부터 널고 오늘은 일찍 눕기로 했다."
    ]
  },
  {
    season: "any", weather: "cloudy", time: "day",
    lines: [
      "하늘이 잔뜩 흐린 걸 보니 하루 종일 마음도 조금 가라앉았다.",
      "날씨 탓으로 돌리면 조금은 덜 무거워져서 다행이다.",
      "오늘은 따뜻한 차 한 잔으로 하루를 넘겨 보려 한다."
    ]
  },
  {
    season: "spring", weather: "clear", time: "day",
    lines: [
      "따뜻한 바람이 불길래 잠깐 걸으려고 나왔는데 괜히 멍하니 서 있었다.",
      "봄 냄새가 나면 유독 지난 일들이 더 또렷하게 떠오른다.",
      "오늘은 그냥 이 계절을 온몸으로 받아 두기로 했다."
    ]
  },
  {
    season: "spring", weather: "rain", time: "any",
    lines: [
      "봄비가 내려서 공기가 괜히 조금 더 촉촉하다.",
      "비 오는 날은 유독 집에 가고 싶은 마음이 커진다.",
      "오늘은 따뜻하게 씻고 일찍 누워 보려 한다."
    ]
  },
  {
    season: "summer", weather: "rain", time: "night",
    lines: [
      "장마철 습한 밤은 왜 이렇게 잠이 안 오는지 모르겠다.",
      "선풍기 소리만 한참 듣다가 결국 휴대폰을 집어 들었다.",
      "오늘은 창문 조금 열어 두고 일찍 자 보려고 한다."
    ]
  },
  {
    season: "summer", weather: "clear", time: "evening",
    lines: [
      "퇴근길 해가 아직 남아 있어서 저녁인지도 잠깐 헷갈렸다.",
      "해가 길수록 집에 가는 길이 더 멀게만 느껴진다.",
      "오늘은 냉장고에 있는 걸로 대충 먹고 일찍 쉬려 한다."
    ]
  },
  {
    season: "autumn", weather: "clear", time: "evening",
    lines: [
      "퇴근길에 차가운 공기가 불어서 이제 가을도 끝나가는구나 싶었다.",
      "낮에는 아직 따뜻한데 저녁만 되면 괜히 몸이 움츠러든다.",
      "오늘은 겉옷 잘 챙겨 입었다는 걸 위안 삼으며 집으로 간다."
    ]
  },
  {
    season: "any", weather: "snow", time: "any",
    lines: [
      "잘 자다 눈 소리에 눈을 떴다.",
      "창밖이 조용히 하얗게 덮인 걸 보니 괜히 마음이 놓인다.",
      "오늘은 길 미끄럽다고 들었으니 조금 일찍 나가려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "잠자리에 누웠는데 낮에 했던 말이 자꾸 떠오른다.",
      "그냥 넘길걸 그랬나 싶다가도, 그땐 그게 최선이었겠지 한다.",
      "오늘은 여기까지만 생각하고 그냥 눈을 감아 보려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "밤 11시가 넘으면 괜히 오래된 대화창을 다시 열어보게 된다.",
      "보내지 않을 문장을 썼다가 지우고, 그냥 스크롤만 내려 본다.",
      "한참 만에 닫으면서 오늘은 이걸로 충분하다고 생각한다."
    ]
  },
  {
    season: "any", weather: "any", time: "evening",
    lines: [
      "현관문을 닫고 신발을 벗자마자 한숨이 먼저 나왔다.",
      "누가 뭐라고 한 것도 아닌데 하루 종일 꽤 애썼나 보다.",
      "씻고 물 한 잔 마시고 오늘은 일찍 눕기로 했다."
    ]
  },
  {
    season: "any", weather: "any", time: "day",
    lines: [
      "점심 뭐 먹었냐는 카톡에 괜히 오래 답장을 보게 됐다.",
      "별거 아닌 대화였는데 그게 오늘 제일 나아 보이는 순간이었다.",
      "나도 누군가한테 먼저 물어봐 줘야겠다."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "주말 내내 아무것도 안 했는데 왜 월요일이 벌써 다가오는지 모르겠다.",
      "쉬어도 쉰 것 같지 않아서 조금 억울하다.",
      "오늘은 아무 기대 없이 그냥 하루만 버텨 보려 한다."
    ]
  },
  {
    season: "any", weather: "cloudy", time: "any",
    lines: [
      "회의 때 하려던 말을 결국 삼켰다.",
      "집에 와서 그 장면을 몇 번이나 되감아 보게 된다.",
      "다음엔 짧게라도 꺼내 보자고 마음먹어 둔다."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "괜찮냐는 말에 반사적으로 괜찮다고 대답했다.",
      "설명하기 귀찮아서였는지, 나도 내 맘이 뭔지 몰라서였는지 모르겠다.",
      "그래도 메모장에 오늘 좀 버거웠다고 한 줄 적어 둔다."
    ]
  },
  {
    season: "any", weather: "clear", time: "any",
    lines: [
      "하루 종일 아무 생각 없이 폰만 들여다본 날이다.",
      "쉬려고 했는데 오히려 더 피곤해진 게 이상하다.",
      "오늘은 폰을 조금 멀리 두고 그냥 눈부터 감아 보려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "night",
    lines: [
      "불을 다 끄고 나면 그제야 하루가 끝난 기분이 든다.",
      "그때가 제일 조용해서 그런지 이상하게 생각이 많아진다.",
      "물 한 잔 마시고 오늘 얘기는 여기서 접어 두려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "any",
    lines: [
      "잘 지내냐는 말이 제일 어려운 것 같다.",
      "잘 지내고는 싶은데 잘 지내는 게 뭔지 모르겠어서.",
      "오늘은 그냥 무사히 잠드는 걸 잘 지내는 걸로 하려 한다."
    ]
  },
  {
    season: "any", weather: "any", time: "morning",
    lines: [
      "알람을 끄고 5분만 더 하고 누웠는데 결국 30분이 지났다.",
      "이런 아침은 대개 시작부터 하루가 조금 무겁다.",
      "오늘은 대충이라도 챙겨 먹고 나가 보려 한다."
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

// 워커 초안에 브런치 톤 3줄(`instagram.lines`)이 있으면 그걸 쓰고,
// 없으면(현재) 계절·시간·서울 날씨 컨텍스트에 맞는 정적 시드 세트를 고른다.
export function resolveFadeinLines(draft, postDate, context = null) {
  const ig = draft?.instagram || {};
  const aiLines = Array.isArray(ig.lines) ? ig.lines.map(normalizeFadeinLine).filter(Boolean) : [];
  if (aiLines.length === 3 && aiLines.every((line) => Array.from(line).length <= MAX_FADEIN_LINE_CHARS)) {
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

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function starPath(cx, cy, r) {
  return `M ${cx} ${cy - r} Q ${cx} ${cy} ${cx + r} ${cy} Q ${cx} ${cy} ${cx} ${cy + r} Q ${cx} ${cy} ${cx - r} ${cy} Q ${cx} ${cy} ${cx} ${cy - r} Z`;
}

function buildStarsSvg() {
  const rand = mulberry32(20261226);
  const parts = [];
  for (let i = 0; i < 64; i += 1) {
    const x = Math.round(rand() * SLIDE_WIDTH);
    const y = Math.round(30 + rand() * 1540);
    const inTextZone = x > 110 && x < 970 && y > 380 && y < 1400;
    const r = 0.9 + rand() * 1.9;
    const alpha = Math.min(0.72, (0.22 + rand() * 0.5) * (inTextZone ? 0.55 : 1));
    parts.push(
      `<circle cx="${x}" cy="${y}" r="${r.toFixed(1)}" fill="rgba(245, 238, 220, ${alpha.toFixed(2)})"/>`
    );
  }
  const sparklePoints = [
    [188, 218, 13],
    [884, 262, 11],
    [780, 520, 8],
    [244, 742, 8],
    [866, 936, 7],
    [152, 1250, 9],
    [922, 1388, 8],
    [468, 128, 6]
  ];
  for (const [x, y, r] of sparklePoints) {
    parts.push(`<path d="${starPath(x, y, r)}" fill="rgba(212, 163, 89, 0.62)"/>`);
  }
  return `<svg class="stars" width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}" viewBox="0 0 ${SLIDE_WIDTH} ${SLIDE_HEIGHT}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${parts.join("")}</svg>`;
}

function buildMoonSvg() {
  return `<svg class="moon" width="${SLIDE_WIDTH}" height="640" viewBox="0 0 ${SLIDE_WIDTH} 640" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <radialGradient id="fadeinMoonGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ead0a0" stop-opacity="0.36"/>
      <stop offset="45%" stop-color="#d4a359" stop-opacity="0.11"/>
      <stop offset="100%" stop-color="#d4a359" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="fadeinMoonFill" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f0d7a3"/>
      <stop offset="100%" stop-color="#c9964c"/>
    </linearGradient>
    <mask id="fadeinMoonMask" maskUnits="userSpaceOnUse" x="470" y="232" width="140" height="140">
      <rect x="470" y="232" width="140" height="140" fill="#000000"/>
      <circle cx="540" cy="302" r="48" fill="#ffffff"/>
      <circle cx="561" cy="290" r="40.5" fill="#000000"/>
    </mask>
  </defs>
  <circle cx="540" cy="302" r="236" fill="url(#fadeinMoonGlow)"/>
  <rect x="470" y="232" width="140" height="140" fill="url(#fadeinMoonFill)" mask="url(#fadeinMoonMask)"/>
</svg>`;
}

function buildBrandHtml() {
  return `<footer class="brand"><span class="star" aria-hidden="true">✦</span>${WATERMARK_TEXT}</footer>`;
}

export function buildFadeinBgHtml() {
  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; }
  body { position: relative; background: #060a15; -webkit-font-smoothing: antialiased; }
  .sky {
    position: absolute; inset: 0;
    background:
      radial-gradient(circle 560px at 50% 20%, rgba(228, 189, 123, 0.16) 0%, rgba(228, 189, 123, 0.05) 42%, rgba(228, 189, 123, 0) 72%),
      radial-gradient(ellipse 130% 42% at 50% 106%, rgba(212, 163, 89, 0.13) 0%, rgba(212, 163, 89, 0.04) 45%, rgba(212, 163, 89, 0) 75%),
      linear-gradient(180deg, #060a15 0%, #0a1124 26%, #101a33 52%, #162240 68%, #0a1020 100%);
  }
  .stars { position: absolute; top: 0; left: 0; display: block; }
  .moon { position: absolute; top: 0; left: 0; display: block; }
  .vignette {
    position: absolute; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse 118% 88% at 50% 46%, rgba(0, 0, 0, 0) 54%, rgba(2, 5, 12, 0.58) 100%);
  }
  .brand {
    position: absolute; left: 0; right: 0; top: 1548px; text-align: center;
    font-family: ${SANS_FONT_STACK};
    font-size: 28px; font-weight: 500; letter-spacing: 0.3em;
    color: rgba(245, 238, 220, 0.52);
  }
  .brand .star { color: rgba(212, 163, 89, 0.8); font-size: 20px; letter-spacing: 0; margin-right: 14px; vertical-align: 2px; }
</style>
</head>
<body>
  <div class="sky"></div>
  ${buildStarsSvg()}
  ${buildMoonSvg()}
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
    position: absolute; left: 110px; right: 110px; top: 380px; height: 1020px;
    display: flex; align-items: center; justify-content: center;
  }
  .lines { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 46px; text-align: center; }
  .line {
    width: 100%;
    font-family: ${SANS_FONT_STACK};
    font-weight: 600;
    line-height: 1.5;
    letter-spacing: -0.02em;
    color: #f6f1e6;
    word-break: keep-all;
    overflow-wrap: break-word;
    text-wrap: balance;
    text-shadow: 0 3px 26px rgba(2, 5, 12, 0.62), 0 1px 3px rgba(2, 5, 12, 0.55);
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
  } finally {
    await page.close();
  }

  return { bgPath, linePaths };
}

export function buildReelsMp4(bgPngPath, linePngPaths, mp3Path, mp4Path) {
  const t = REELS_FADEIN_TIMING;
  const fps = 30;
  const zoomStep = (t.skyZoomEnd - 1) / (t.totalDuration * fps);

  const filterComplex = [
    // 배경: 0초부터 밤하늘 그대로(페이드인 없음) + 아주 느린 줌(미세한 움직임)
    `[0:v]scale=1080:1920:flags=lanczos,zoompan=z='min(1+${zoomStep.toFixed(6)}*on,${t.skyZoomEnd})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=${fps},setsar=1,format=yuv420p[bg]`,
    // 1줄째는 0초부터 완전히 보이게(썸네일 검은 화면 방지) — 페이드 없음
    "[1:v]format=rgba[l1]",
    `[2:v]format=rgba,fade=t=in:st=${t.line2FadeStart}:d=${t.lineFadeDuration}:alpha=1[l2]`,
    `[3:v]format=rgba,fade=t=in:st=${t.line3FadeStart}:d=${t.lineFadeDuration}:alpha=1[l3]`,
    "[bg][l1]overlay=0:0:format=auto:shortest=1[o1]",
    "[o1][l2]overlay=0:0:format=auto[o2]",
    "[o2][l3]overlay=0:0:format=auto[o3]",
    `[o3]fade=t=out:st=${t.videoFadeOutStart}:d=${t.videoFadeOutDuration},format=yuv420p[v]`,
    `[4:a]volume=-3dB,afade=t=in:st=0:d=1,afade=t=out:st=${t.audioFadeOutStart}:d=${t.audioFadeOutDuration}[a]`
  ].join(";");

  const inputT = String(t.totalDuration);
  const ffmpegArgs = [
    "-y",
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", bgPngPath,
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[0],
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[1],
    "-loop", "1", "-framerate", String(fps), "-t", inputT, "-i", linePngPaths[2],
    "-stream_loop", "-1", "-t", inputT, "-i", mp3Path,
    "-filter_complex", filterComplex,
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
  execFileSync("ffmpeg", ffmpegArgs, { stdio: "inherit" });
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
            bg.addColorStop(0, "#141b2d");
            bg.addColorStop(1, "#202a42");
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
          `Rendered 3-line fade-in layers (source=${fadeinCopy.source}, lines=${JSON.stringify(fadeinCopy.lines)})`
        );
      }
    } finally {
      await browser.close();
    }

    if (selectedMp3 && slidePaths) {
      console.log(`Selected audio track: ${path.basename(selectedMp3)}`);
      buildReelsMp4(slidePaths.bgPath, slidePaths.linePaths, selectedMp3, mp4Path);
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
