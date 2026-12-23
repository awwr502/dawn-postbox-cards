"use strict";

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";

const CARD_BASE_URL = "https://dawn-postbox.awwr502.workers.dev/card.html";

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

function buildReelsMp4(pngPath, mp3Path, mp4Path) {
  const ffmpegArgs = [
    "-y",
    "-loop", "1",
    "-framerate", "30",
    "-t", "12",
    "-i", pngPath,
    "-stream_loop", "-1",
    "-t", "12",
    "-i", mp3Path,
    "-filter_complex",
    "[0:v]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=#141b2d,fade=t=in:st=0:d=0.8,fade=t=out:st=11.2:d=0.8,format=yuv420p[v];[1:a]volume=-3dB,afade=t=in:st=0:d=1,afade=t=out:st=10.5:d=1.5[a]",
    "-map", "[v]",
    "-map", "[a]",
    "-c:v", "libx264",
    "-tune", "stillimage",
    "-r", "30",
    "-g", "60",
    "-c:a", "aac",
    "-b:a", "128k",
    "-ar", "44100",
    "-ac", "2",
    "-movflags", "+faststart",
    "-t", "12",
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
  } finally {
    await browser.close();
  }

  let outputMediaType = "IMAGE";
  if (selectedMp3) {
    console.log(`Selected audio track: ${path.basename(selectedMp3)}`);
    buildReelsMp4(pngPath, selectedMp3, mp4Path);
    if (fs.existsSync(pngPath)) {
      fs.unlinkSync(pngPath);
    }
    outputMediaType = "REELS";
    console.log(`Generated Reels MP4: ${mp4Path}`);
  } else {
    if (fs.existsSync(mp4Path)) {
      fs.unlinkSync(mp4Path);
    }
    console.log("assets/audio/에 .mp3 파일이 없어 PNG IMAGE 모드로 폴백합니다.");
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

  const resp = await fetch(`${workerUrl}/admin/publish`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${adminSecret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `인스타그램 발행 실패 (${resp.status})`);
  }

  console.log("Instagram publish result:", JSON.stringify(data));
}

const mode = getArgMode();
if (mode === "render") {
  await runRenderMode();
} else if (mode === "publish") {
  await runPublishMode();
} else {
  throw new Error(`알 수 없는 실행 모드: ${mode}`);
}
