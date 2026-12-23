"use strict";

import fs from "node:fs";
import path from "node:path";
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

  const cardAspect = String(process.env.CARD_ASPECT || "4:5").trim();
  const feedStyle = String(process.env.FEED_STYLE || "fit").trim();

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

        // 9:16 원본(1080x1920) 그대로 추출
        if (aspect === "9:16") {
          return srcCanvas.toDataURL("image/png");
        }

        // Instagram Feed API 필수 비율 4:5 (1080x1350) 대응
        const outW = 1080;
        const outH = 1350;
        const outCanvas = document.createElement("canvas");
        outCanvas.width = outW;
        outCanvas.height = outH;
        const octx = outCanvas.getContext("2d");

        if (style === "crop") {
          // 중앙 크림 카드 영역 중심 크롭
          octx.drawImage(srcCanvas, 0, 246, 1080, 1350, 0, 0, outW, outH);
        } else {
          // fit: 전체 1080x1920 카드를 손실 없이 1080x1350 남색 배경 중앙에 맞춤 배치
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
    const outDir = path.resolve(process.cwd(), "generated-cards");
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `${postDate}.png`);
    fs.writeFileSync(outPath, Buffer.from(base64Body, "base64"));

    console.log(`Saved card PNG: ${outPath} (aspect=${cardAspect}, style=${feedStyle})`);

    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `post_date=${postDate}\n`);
    }
  } finally {
    await browser.close();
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

  const rawUrl = `https://raw.githubusercontent.com/${repo}/${branch}/generated-cards/${postDate}.png`;
  await waitForPublicRawUrl(rawUrl);

  const resp = await fetch(`${workerUrl}/admin/publish`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${adminSecret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      channel: "instagram",
      slot: "daily",
      image_url: rawUrl
    })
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
