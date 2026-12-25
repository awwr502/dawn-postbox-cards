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

// 3-cut crossfade timeline: 0~4.5 hook / 4.5~9.5 comfort reply / 9.5~14.0 card+CTA
// All lengths include the 0.5s crossfade overlaps (5.0 + 5.5 + 4.5 - 2*0.5 = 14.0s).
const REELS_TIMING = Object.freeze({
  slide1Duration: 5.0,
  slide2Duration: 5.5,
  slide3Duration: 4.5,
  crossfadeDuration: 0.5,
  crossfade1Offset: 4.5,
  crossfade2Offset: 9.5,
  totalDuration: 14.0,
  videoFadeOutStart: 13.2,
  videoFadeOutDuration: 0.8,
  audioFadeOutStart: 12.5,
  audioFadeOutDuration: 1.5
});

const DEFAULT_LABEL = "오늘 밤의 편지";
const DEFAULT_HOOK_FALLBACK = "오늘 밤, 마음에 걸리는 게 있죠.";
const DEFAULT_REPLY_FALLBACK = "잘 버티려고 애쓰는 중이에요. 오늘은 잠시 내려놓아도 괜찮아요.";
const DEFAULT_QUOTE_LINE = "밤에 적어 보내면, 새벽에 닿는 짧은 편지";
const MAX_HOOK_CHARS = 60;
const MAX_REPLY_CHARS = 100;

const SERIF_FONT_STACK =
  '"Noto Serif CJK KR", "Nanum Myeongjo", "NanumMyeongjo", "Noto Serif KR", "Batang", "바탕", "AppleMyungjo", Georgia, serif';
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

function cleanSingleLine(value, maxChars) {
  const text = String(value ?? "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("").trim() : text;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function normalizeCaptionText(raw) {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[#＃][^\s#＃]+/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function splitLongSegment(text, maxChars) {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return { head: text.trim(), rest: "" };
  }
  const budget = Math.max(1, maxChars - 1); // reserve one character for the ellipsis
  let cutIdx = budget;
  for (let i = budget; i >= Math.max(1, Math.floor(budget * 0.55)); i -= 1) {
    if (chars[i] === " ") {
      cutIdx = i;
      break;
    }
  }
  const headRaw = chars
    .slice(0, cutIdx)
    .join("")
    .trim()
    .replace(/[\s,;:·\-]+$/g, "");
  const restRaw = chars
    .slice(cutIdx)
    .join("")
    .trim()
    .replace(/^[\s,;:·\-]+/g, "");
  return { head: `${headRaw}…`, rest: restRaw };
}

function splitIntoSentenceSegments(text) {
  const segments = [];
  for (const rawLine of text.split(/\n+/)) {
    const line = rawLine.replace(/\s+/g, " ").trim();
    if (!line) continue;
    const parts = line.split(/(?<=[.!?…])\s+/);
    for (const rawPart of parts) {
      const part = rawPart.trim();
      if (part && /\p{L}|\p{N}/u.test(part)) {
        segments.push(part);
      }
    }
  }
  return segments;
}

export function splitCaptionForSlides(caption, options = {}) {
  const cardLabel = cleanSingleLine(options.cardLabel, 60);
  const cardLine = cleanSingleLine(options.cardLine, 60);
  const normalized = normalizeCaptionText(caption);
  const segments = splitIntoSentenceSegments(normalized);

  let hook = "";
  const remaining = [];

  if (segments.length > 0) {
    const first = splitLongSegment(segments[0], MAX_HOOK_CHARS);
    hook = first.head;
    if (first.rest) remaining.push(first.rest);
    for (let i = 1; i < segments.length; i += 1) {
      remaining.push(segments[i]);
    }
  }

  const replyParts = [];
  let replyLength = 0;
  for (const segment of remaining) {
    if (replyParts.length >= 2) break;
    const segLength = Array.from(segment).length;
    const projected = replyLength + (replyParts.length > 0 ? 1 : 0) + segLength;
    if (projected <= MAX_REPLY_CHARS) {
      replyParts.push(segment);
      replyLength = projected;
      continue;
    }
    if (replyParts.length === 0) {
      const { head } = splitLongSegment(segment, MAX_REPLY_CHARS);
      replyParts.push(head);
      replyLength = Array.from(head).length;
    }
    break;
  }

  let hookFromCardLabel = false;
  if (!hook) {
    if (cardLabel) {
      hook = cardLabel;
      hookFromCardLabel = true;
    } else {
      hook = DEFAULT_HOOK_FALLBACK;
    }
  }

  const reply = replyParts.join(" ").trim() || DEFAULT_REPLY_FALLBACK;
  const quote = cardLine && cardLine !== hook ? cardLine : DEFAULT_QUOTE_LINE;
  const eyebrow = hookFromCardLabel
    ? "오늘 밤의 한마디"
    : cleanSingleLine(cardLabel, 24) || DEFAULT_LABEL;

  return {
    hook,
    reply,
    eyebrow,
    quote,
    hookSource: hookFromCardLabel ? "card_label" : segments.length > 0 ? "caption" : "default",
    replySource: replyParts.length > 0 ? "caption" : "fallback"
  };
}

function pickHookFontSize(text) {
  const len = Array.from(text).length;
  if (len <= 18) return 84;
  if (len <= 28) return 76;
  if (len <= 40) return 68;
  if (len <= 52) return 62;
  return 56;
}

function pickReplyFontSize(text) {
  const len = Array.from(text).length;
  if (len <= 28) return 62;
  if (len <= 46) return 56;
  if (len <= 68) return 50;
  if (len <= 86) return 46;
  return 42;
}

function starPath(cx, cy, r) {
  return `M ${cx} ${cy - r} Q ${cx} ${cy} ${cx + r} ${cy} Q ${cx} ${cy} ${cx} ${cy + r} Q ${cx} ${cy} ${cx - r} ${cy} Q ${cx} ${cy} ${cx} ${cy - r} Z`;
}

function buildSkySvg(slideKey) {
  return `<svg class="sky" width="${SLIDE_WIDTH}" height="460" viewBox="0 0 ${SLIDE_WIDTH} 460" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <radialGradient id="moonGlow-${slideKey}" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#e4bd7b" stop-opacity="0.42"/>
      <stop offset="48%" stop-color="#d4a359" stop-opacity="0.13"/>
      <stop offset="100%" stop-color="#d4a359" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="moonFill-${slideKey}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#ebc98c"/>
      <stop offset="100%" stop-color="#c69146"/>
    </linearGradient>
    <mask id="moonMask-${slideKey}" maskUnits="userSpaceOnUse" x="500" y="130" width="86" height="90">
      <rect x="500" y="130" width="86" height="90" fill="#000000"/>
      <circle cx="540" cy="175" r="34" fill="#ffffff"/>
      <circle cx="555" cy="168.2" r="28.6" fill="#000000"/>
    </mask>
  </defs>
  <circle cx="540" cy="175" r="172" fill="url(#moonGlow-${slideKey})"/>
  <rect x="500" y="135" width="86" height="86" fill="url(#moonFill-${slideKey})" mask="url(#moonMask-${slideKey})"/>
  <path d="${starPath(430, 150, 14)}" fill="rgba(212, 163, 89, 0.88)"/>
  <path d="${starPath(652, 196, 12)}" fill="rgba(212, 163, 89, 0.80)"/>
  <path d="${starPath(324, 222, 8)}" fill="rgba(245, 238, 220, 0.46)"/>
  <path d="${starPath(760, 130, 9)}" fill="rgba(245, 238, 220, 0.52)"/>
  <path d="${starPath(286, 92, 5)}" fill="rgba(212, 163, 89, 0.58)"/>
  <path d="${starPath(796, 276, 5)}" fill="rgba(212, 163, 89, 0.50)"/>
  <circle cx="246" cy="170" r="2.2" fill="rgba(245, 238, 220, 0.42)"/>
  <circle cx="390" cy="296" r="2.2" fill="rgba(245, 238, 220, 0.36)"/>
  <circle cx="684" cy="312" r="2.4" fill="rgba(245, 238, 220, 0.34)"/>
  <circle cx="842" cy="190" r="2.0" fill="rgba(245, 238, 220, 0.38)"/>
  <circle cx="540" cy="76" r="2.0" fill="rgba(245, 238, 220, 0.32)"/>
  <circle cx="170" cy="250" r="1.8" fill="rgba(245, 238, 220, 0.28)"/>
  <circle cx="902" cy="88" r="1.8" fill="rgba(245, 238, 220, 0.30)"/>
</svg>`;
}

function buildDotsHtml(activeIndex) {
  const dots = [0, 1, 2]
    .map((i) => `<span class="dot${i === activeIndex ? " active" : ""}"></span>`)
    .join("");
  return `<div class="dots" aria-label="페이지 ${activeIndex + 1} / 3">${dots}</div>`;
}

export function buildSlideHtml(slide = {}) {
  const index = slide.index === 1 ? 1 : 0;
  const isReply = index === 1;
  const text =
    String(slide.text || "").trim() || (isReply ? DEFAULT_REPLY_FALLBACK : DEFAULT_HOOK_FALLBACK);
  const eyebrow = String(
    slide.eyebrow || (isReply ? "오늘 밤의 답장" : DEFAULT_LABEL)
  ).trim();
  const quote = String(slide.quote || DEFAULT_QUOTE_LINE).trim();
  const slideKey = isReply ? "reply" : "hook";

  const contentHtml = isReply
    ? `<main class="stage fit-zone">
    <div class="eyebrow">${escapeHtml(eyebrow)}</div>
    <section class="letter-card">
      <div class="seal" aria-hidden="true">✦</div>
      <div class="card-inner">
        <div class="reply-mark" aria-hidden="true">“</div>
        <p class="reply main-text" style="font-size: ${pickReplyFontSize(text)}px;">${escapeHtml(text)}</p>
        <div class="reply-hairline"></div>
      </div>
    </section>
  </main>`
    : `<main class="stage fit-zone">
    <div class="eyebrow">${escapeHtml(eyebrow)}</div>
    <div class="quote-mark" aria-hidden="true">“</div>
    <h1 class="hook main-text" style="font-size: ${pickHookFontSize(text)}px;">${escapeHtml(text)}</h1>
    <div class="hairline"></div>
    <p class="quote-line">“${escapeHtml(quote)}”</p>
  </main>`;

  const hookCss = `
  .quote-mark {
    margin-top: 44px; height: 64px; line-height: 64px;
    font-family: Georgia, "Noto Serif CJK KR", serif;
    font-size: 112px; font-weight: 700;
    color: rgba(212, 163, 89, 0.68);
    text-shadow: 0 4px 24px rgba(0, 0, 0, 0.25);
  }
  .hook {
    max-width: 800px;
    font-family: ${SERIF_FONT_STACK};
    font-weight: 700;
    line-height: 1.58;
    letter-spacing: -0.025em;
    color: #f7f3eb;
    text-shadow: 0 3px 28px rgba(4, 8, 18, 0.55);
  }
  .hairline {
    width: 112px; height: 2px; margin: 44px 0 32px;
    background: linear-gradient(90deg, rgba(212, 163, 89, 0), #d4a359 50%, rgba(212, 163, 89, 0));
    opacity: 0.88;
  }
  .quote-line {
    max-width: 760px;
    font-family: ${SERIF_FONT_STACK};
    font-size: 34px; font-weight: 600; line-height: 1.55; letter-spacing: -0.01em;
    color: #d8ad6a;
    word-break: keep-all; overflow-wrap: break-word; text-wrap: balance;
    text-shadow: 0 2px 16px rgba(4, 8, 18, 0.42);
  }`;

  const replyCss = `
  .letter-card {
    position: relative;
    width: 800px;
    margin-top: 58px;
    padding: 86px 64px 70px;
    border-radius: 46px;
    background:
      radial-gradient(ellipse 95% 55% at 50% 0%, rgba(245, 238, 220, 0.20) 0%, rgba(245, 238, 220, 0.05) 52%, rgba(245, 238, 220, 0.01) 100%),
      linear-gradient(155deg, rgba(245, 238, 220, 0.14) 0%, rgba(212, 163, 89, 0.075) 52%, rgba(245, 238, 220, 0.035) 100%);
    border: 2px solid rgba(212, 163, 89, 0.50);
    box-shadow:
      0 36px 96px rgba(2, 5, 14, 0.60),
      0 10px 34px rgba(2, 5, 14, 0.34),
      inset 0 1px 0 rgba(245, 238, 220, 0.22),
      inset 0 0 70px rgba(212, 163, 89, 0.06);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
  }
  .letter-card::before {
    content: ""; position: absolute; inset: 18px; border-radius: 32px;
    border: 1.5px solid rgba(212, 163, 89, 0.24);
    pointer-events: none;
  }
  .letter-card::after {
    content: ""; position: absolute; top: 0; left: 50%; width: 520px; height: 124px;
    transform: translateX(-50%);
    background: linear-gradient(180deg, rgba(245, 238, 220, 0.10) 0%, rgba(245, 238, 220, 0) 100%);
    clip-path: polygon(0 0, 100% 0, 50% 100%);
    pointer-events: none; opacity: 0.8;
  }
  .seal {
    position: absolute; z-index: 3; top: -40px; left: 50%; transform: translateX(-50%);
    width: 78px; height: 78px; border-radius: 50%;
    background: radial-gradient(circle at 38% 30%, #e7c283 0%, #cf9c54 42%, #b17a2f 100%);
    box-shadow: 0 14px 28px rgba(3, 6, 14, 0.45), inset 0 0 0 2px rgba(255, 248, 232, 0.18);
    display: flex; align-items: center; justify-content: center;
    color: #fff8ea; font-family: ${SANS_FONT_STACK}; font-size: 32px; font-weight: 700;
  }
  .seal::after {
    content: ""; position: absolute; inset: 8px; border-radius: 50%;
    border: 2px solid rgba(255, 248, 232, 0.42);
  }
  .card-inner { position: relative; z-index: 2; display: flex; flex-direction: column; align-items: center; }
  .reply-mark {
    height: 48px; line-height: 48px; margin-bottom: 22px;
    font-family: Georgia, "Noto Serif CJK KR", serif;
    font-size: 78px; font-weight: 700;
    color: rgba(212, 163, 89, 0.64);
  }
  .reply {
    max-width: 672px;
    font-family: ${SERIF_FONT_STACK};
    font-weight: 600;
    line-height: 1.72;
    letter-spacing: -0.018em;
    color: #f7f3eb;
    text-shadow: 0 2px 22px rgba(4, 8, 18, 0.42);
  }
  .reply-hairline {
    width: 96px; height: 2px; margin-top: 42px;
    background: linear-gradient(90deg, rgba(212, 163, 89, 0), #d4a359 50%, rgba(212, 163, 89, 0));
    opacity: 0.78;
  }`;

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${SLIDE_WIDTH}, height=${SLIDE_HEIGHT}, initial-scale=1" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; overflow: hidden; background: #0d1220; }
  body {
    position: relative;
    width: ${SLIDE_WIDTH}px;
    height: ${SLIDE_HEIGHT}px;
    overflow: hidden;
    font-family: ${SERIF_FONT_STACK};
    color: #f7f3eb;
    background:
      radial-gradient(circle 520px at 50% 14%, rgba(212, 163, 89, 0.20) 0%, rgba(212, 163, 89, 0.06) 38%, rgba(212, 163, 89, 0) 70%),
      radial-gradient(ellipse 115% 80% at 50% 34%, #1f2942 0%, #141b2d 50%, #0d1220 100%);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  .vignette {
    position: absolute; inset: 0; pointer-events: none;
    background: radial-gradient(ellipse 120% 92% at 50% 46%, rgba(0, 0, 0, 0) 56%, rgba(4, 7, 15, 0.56) 100%);
  }
  .sky { position: absolute; top: 0; left: 0; display: block; }
  .stage {
    position: absolute; left: 140px; right: 140px; top: 340px; bottom: 540px;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center;
  }
  .eyebrow {
    display: inline-flex; align-items: center; justify-content: center;
    padding: 14px 34px 13px; border-radius: 999px;
    background: rgba(212, 163, 89, 0.14);
    border: 2px solid rgba(184, 132, 57, 0.55);
    color: #e2b978;
    font-family: ${SANS_FONT_STACK};
    font-size: 30px; font-weight: 700; letter-spacing: 0.08em; line-height: 1.2;
    box-shadow: 0 8px 30px rgba(3, 6, 14, 0.26), inset 0 1px 0 rgba(245, 238, 220, 0.08);
    max-width: 720px;
    word-break: keep-all;
  }
  .main-text { word-break: keep-all; overflow-wrap: break-word; text-wrap: balance; }
  .dots { position: absolute; left: 0; right: 0; top: 1400px; display: flex; align-items: center; justify-content: center; gap: 18px; }
  .dot { display: block; width: 15px; height: 15px; border-radius: 50%; border: 2px solid rgba(245, 238, 220, 0.32); background: transparent; }
  .dot.active { border-color: #d4a359; background: #d4a359; box-shadow: 0 0 18px rgba(212, 163, 89, 0.55); }
  .brand {
    position: absolute; left: 0; right: 0; top: 1478px; text-align: center;
    font-family: ${SERIF_FONT_STACK};
    font-size: 26px; font-weight: 600; letter-spacing: 0.26em;
    color: rgba(245, 238, 220, 0.56);
  }
  .brand .star { color: rgba(212, 163, 89, 0.82); font-size: 19px; letter-spacing: 0; margin-right: 12px; vertical-align: 1px; }
${isReply ? replyCss : hookCss}
</style>
</head>
<body>
  <div class="vignette"></div>
  ${buildSkySvg(slideKey)}
  ${contentHtml}
  ${buildDotsHtml(index)}
  <footer class="brand"><span class="star" aria-hidden="true">✦</span>새벽우체통</footer>
</body>
</html>`;
}

async function renderComfortSlides(browser, slideCopy, tempDir, postDate) {
  const slide1Path = path.join(tempDir, `slide1-${postDate}.png`);
  const slide2Path = path.join(tempDir, `slide2-${postDate}.png`);

  const slides = [
    {
      filePath: slide1Path,
      html: buildSlideHtml({
        index: 0,
        eyebrow: slideCopy.eyebrow,
        text: slideCopy.hook,
        quote: slideCopy.quote
      })
    },
    {
      filePath: slide2Path,
      html: buildSlideHtml({
        index: 1,
        eyebrow: "오늘 밤의 답장",
        text: slideCopy.reply
      })
    }
  ];

  const page = await browser.newPage({
    viewport: { width: SLIDE_WIDTH, height: SLIDE_HEIGHT },
    deviceScaleFactor: 1
  });

  try {
    for (const slide of slides) {
      await page.setContent(slide.html, { waitUntil: "load" });
      await page.evaluate(async () => {
        if (document.fonts && document.fonts.ready) {
          try {
            await document.fonts.ready;
          } catch {
            // ignore font-loading timeout; system fallback fonts still render
          }
        }

        const stage = document.querySelector(".stage");
        const textEl = document.querySelector(".main-text");
        if (!stage || !textEl) return;

        const stageRect = stage.getBoundingClientRect();
        const fits = () =>
          Array.from(stage.children).every((el) => {
            const rect = el.getBoundingClientRect();
            return (
              rect.top >= stageRect.top - 1 &&
              rect.bottom <= stageRect.bottom + 1 &&
              el.scrollWidth <= el.clientWidth + 1
            );
          });

        let size = parseFloat(window.getComputedStyle(textEl).fontSize) || 48;
        let guard = 0;
        while (!fits() && size > 30 && guard < 40) {
          size -= 2;
          textEl.style.fontSize = `${size}px`;
          guard += 1;
        }
      });
      await page.screenshot({ path: slide.filePath, type: "png" });
    }
  } finally {
    await page.close();
  }

  return { slide1Path, slide2Path };
}

export function buildReelsMp4(slide1Path, slide2Path, cardPngPath, mp3Path, mp4Path) {
  const t = REELS_TIMING;
  const normalizeVideo = [
    "scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos:out_color_matrix=bt709",
    "pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=#141b2d",
    "setsar=1",
    "fps=30",
    "format=yuv420p"
  ].join(",");

  const filterComplex = [
    `[0:v]${normalizeVideo}[v0]`,
    `[1:v]${normalizeVideo}[v1]`,
    `[2:v]${normalizeVideo}[v2]`,
    `[v0][v1]xfade=transition=fade:duration=${t.crossfadeDuration}:offset=${t.crossfade1Offset}[x1]`,
    `[x1][v2]xfade=transition=fade:duration=${t.crossfadeDuration}:offset=${t.crossfade2Offset}[x2]`,
    `[x2]fade=t=out:st=${t.videoFadeOutStart}:d=${t.videoFadeOutDuration}[v]`,
    `[3:a]volume=-3dB,afade=t=in:st=0:d=1,afade=t=out:st=${t.audioFadeOutStart}:d=${t.audioFadeOutDuration}[a]`
  ].join(";");

  const ffmpegArgs = [
    "-y",
    "-loop", "1", "-framerate", "30", "-t", String(t.slide1Duration), "-i", slide1Path,
    "-loop", "1", "-framerate", "30", "-t", String(t.slide2Duration), "-i", slide2Path,
    "-loop", "1", "-framerate", "30", "-t", String(t.slide3Duration), "-i", cardPngPath,
    "-stream_loop", "-1", "-t", String(t.totalDuration), "-i", mp3Path,
    "-filter_complex", filterComplex,
    "-map", "[v]",
    "-map", "[a]",
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "19",
    "-pix_fmt", "yuv420p",
    "-r", "30",
    "-g", "60",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ar", "44100",
    "-ac", "2",
    "-movflags", "+faststart",
    "-t", String(t.totalDuration),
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
        const slideCopy = splitCaptionForSlides(ig.caption, {
          cardLabel: ig.card_label,
          cardLine: ig.card_line
        });
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `dawn-reels-${postDate}-`));
        slidePaths = await renderComfortSlides(browser, slideCopy, tempDir, postDate);
        console.log(
          `Rendered 2 comfort slides for 3-cut crossfade (hook=${slideCopy.hookSource}, reply=${slideCopy.replySource})`
        );
      }
    } finally {
      await browser.close();
    }

    if (selectedMp3 && slidePaths) {
      console.log(`Selected audio track: ${path.basename(selectedMp3)}`);
      buildReelsMp4(slidePaths.slide1Path, slidePaths.slide2Path, pngPath, selectedMp3, mp4Path);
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
