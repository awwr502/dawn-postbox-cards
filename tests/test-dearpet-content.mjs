// 머무는 편지 (@dearpet.letter) 전용 전환 검증 — scripts/render-card-and-publish.mjs · scripts/upload-youtube-shorts.mjs
// 실행: node tests/test-dearpet-content.mjs   (저장소 루트 기준, playwright 패키지 필요 — import 만 하고 브라우저는 띄우지 않음)
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const render = await import(pathToFileURL(path.join(ROOT, "scripts/render-card-and-publish.mjs")).href);
const yt = await import(pathToFileURL(path.join(ROOT, "scripts/upload-youtube-shorts.mjs")).href);

let pass = 0;
let fail = 0;
const fails = [];
function check(name, cond, detail = "") {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${name}`);
  } else {
    fail += 1;
    fails.push(name);
    console.log(`FAIL  ${name}${detail ? " — " + detail : ""}`);
  }
}

const BRAND_HASHTAGS = ["#머무는편지", "#먼저떠나간아이", "#펫로스위로", "#반려견추모", "#반려묘추모"];
const BANNED = /타로|운세|사주|궁합|연애|직장|출근|야근|하늘나라|무지개|별(?:이|을|빛|처럼)|밤하늘|달빛|은하수|지켜보고\s*있|새벽우체통|dawn_postbox|괜찮아요|괜찮아질\s*거예요|잘\s*하셨어요|다\s*이해해요|시간이\s*해결해\s*줄|자책하지\s*마세요|힘내세요/i;
const PET_CUE = /(아이|반려|강아지|고양이|산책|산책줄|현관|밥그릇|물그릇|목줄|발바닥|발자국|꼬리|털|사진첩|동영상|사진|간식|장난감|담요|이불|침대\s*옆|소파|방석|슬리퍼|양말|삑삑이|청소기|택배|우산|알람|신발장|문고리|쓰다듬|안아|그리움|그리워|보고\s*싶|빈\s*자리|떠나보|이름|집사|보호자|발소리|반겨|재촉)/;

// ============================================================================
// A. 카드 렌더 스크립트 — 브랜드 상수
// ============================================================================
console.log("\n=== A. 브랜드 상수 (render-card-and-publish.mjs) ===");
const B = render.DEARPET_BRAND;
check("A1. 브랜드명 머무는 편지", B.name === "머무는 편지", B.name);
check("A2. 핸들 @dearpet.letter", B.handleAt === "@dearpet.letter" && B.handle === "dearpet.letter", `${B.handle} / ${B.handleAt}`);
check("A3. 링크 https://pet.bericworks.com", B.siteUrl === "https://pet.bericworks.com", B.siteUrl);
check("A4. 해시태그 5종 정확 일치", JSON.stringify([...B.hashtags]) === JSON.stringify(BRAND_HASHTAGS), JSON.stringify(B.hashtags));
check("A5. 색상 팔레트(석고 베이지·카드·에스프레소·골드·버건디)", B.colors.background === "#e8e2d8" && B.colors.card === "#f5f0e8" && B.colors.espresso === "#2f2923" && B.colors.gold === "#b08d57" && B.colors.burgundy === "#6e2c2e", JSON.stringify(B.colors));
check("A6. 출처 파라미터 규칙: ?utm_source=youtube", render.buildDearpetLink("youtube") === "https://pet.bericworks.com?utm_source=youtube", render.buildDearpetLink("youtube"));
check("A7. 출처 파라미터 규칙: ?utm_source=instagram / 없으면 원본", render.buildDearpetLink("instagram") === "https://pet.bericworks.com?utm_source=instagram" && render.buildDearpetLink("") === "https://pet.bericworks.com");

// ============================================================================
// B. 시드 카피 풀 — 반려동물 전용 3줄 에세이
// ============================================================================
console.log("\n=== B. 시드 카피 풀 ===");
check("B1. 시드 세트 26개 이상", render.SEED_COPY_SETS.length >= 26, String(render.SEED_COPY_SETS.length));
check("B2. 모든 세트 정확히 3줄", render.SEED_COPY_SETS.every((s) => Array.isArray(s.lines) && s.lines.length === 3));
check("B3. 모든 줄 40자 이하", render.SEED_COPY_SETS.every((s) => s.lines.every((l) => Array.from(l).length <= 40)));
check("B4. 모든 세트가 반려동물 전용 필터 통과", render.SEED_COPY_SETS.every((s) => s.lines.every((l) => render.isPetLossCopySafe(l))));
check("B5. 모든 세트에 반려동물 단서 존재", render.SEED_COPY_SETS.every((s) => render.PET_LOSS_THEME_PATTERN.test(s.lines.join(" "))));
check("B6. 옛 일반 위로 문구 없음(버스 창밖·카톡·회의 등)", !render.SEED_COPY_SETS.some((s) => /버스 창밖|카톡|회의|알람을 끄고 5분만 더 하고|불을 다 끄고 나면 그제야/.test(s.lines.join(" "))));
check("B7. 타로·연애·직장·초자연·옛 브랜드 금지어 0건", !render.SEED_COPY_SETS.some((s) => BANNED.test(s.lines.join(" "))));
check("B8. 소재 태그: 계절·날씨·시간대 분산", new Set(render.SEED_COPY_SETS.map((s) => s.season)).size >= 4 && new Set(render.SEED_COPY_SETS.map((s) => s.weather)).size >= 4 && new Set(render.SEED_COPY_SETS.map((s) => s.time)).size >= 4);
check("B9. pickSeedCopySet: 같은 날 같은 세트 · 다음 날 다른 세트", (() => {
  const ctx = { season: "winter", timeOfDay: "night", weatherCategory: "clear" };
  const a = render.pickSeedCopySet("2026-12-27", ctx).join("|");
  const a2 = render.pickSeedCopySet("2026-12-27", ctx).join("|");
  const b = render.pickSeedCopySet("2026-12-28", ctx).join("|");
  return a === a2 && a !== b;
})());
check("B10. pickSeedCopySet: 컨텍스트 없이도 반려동물 세트 반환", (() => {
  const lines = render.pickSeedCopySet("2026-12-27", null);
  return lines.length === 3 && lines.every((l) => render.isPetLossCopySafe(l)) && PET_CUE.test(lines.join(" "));
})());
check("B11. pickSeedCopySet: 30일 모두 반려동물 세트(누락 0)", (() => {
  for (let i = 0; i < 30; i += 1) {
    const d = new Date(Date.UTC(2026, 11, 1 + i)).toISOString().slice(0, 10);
    for (const ctx of [null, { season: "winter", timeOfDay: "night", weatherCategory: "clear" }, { season: "summer", timeOfDay: "day", weatherCategory: "rain" }, { season: "spring", timeOfDay: "morning", weatherCategory: "any" }]) {
      const lines = render.pickSeedCopySet(d, ctx);
      if (!(lines.length === 3 && lines.every((l) => render.isPetLossCopySafe(l)) && PET_CUE.test(lines.join(" ")))) return false;
    }
  }
  return true;
})());
const patternCounts = render.SEED_COPY_SETS.reduce((acc, s) => { acc[s.pattern] = (acc[s.pattern] || 0) + 1; return acc; }, {});
check("B12. TOP 5 + 이름 패턴 6종 · 시드 30개(잔상 8·피식 7·미안 6·단서 4·질문 3·이름 2)", render.SEED_COPY_SETS.length === 30 && JSON.stringify(patternCounts) === JSON.stringify({ afterimage: 8, funny: 7, guilt: 6, clue: 4, question: 3, name: 2 }), JSON.stringify(patternCounts));
check("B13. 요일 순환 = 월·목 잔상 · 화 피식 · 수 미안 · 금 단서 · 토 질문 · 일 이름", JSON.stringify([...render.DEARPET_WEEKDAY_PATTERN]) === JSON.stringify(["name", "afterimage", "funny", "guilt", "afterimage", "clue", "question"]) && render.SEED_COPY_SETS.every((s) => Object.prototype.hasOwnProperty.call(render.DEARPET_PATTERN_LABELS, s.pattern)));
check("B14. 2주 순환 빈도: 잔상 4 · 피식 2 · 미안 2 · 단서 2 · 질문 2 · 이름 2 (이름은 연속일 0)", (() => {
  const byLineSet = new Map(render.SEED_COPY_SETS.map((s) => [s.lines.join("|"), s.pattern]));
  const ctx = { season: "winter", timeOfDay: "night", weatherCategory: "clear" };
  const got = { afterimage: 0, funny: 0, guilt: 0, clue: 0, question: 0, name: 0 };
  let prev = null;
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(Date.UTC(2026, 11, 28 + i)).toISOString().slice(0, 10);
    const pat = byLineSet.get(render.pickSeedCopySet(d, ctx).join("|"));
    if (!pat) return false;
    got[pat] += 1;
    if (pat === "name" && prev === "name") return false;
    prev = pat;
  }
  return JSON.stringify(got) === JSON.stringify({ afterimage: 4, funny: 2, guilt: 2, clue: 2, question: 2, name: 2 });
})());
check("B15. 모든 세트에 구체 생활 명사 존재", render.SEED_COPY_SETS.every((s) => /밥그릇|물그릇|우산|이불|청소기|알람|현관|슬리퍼|택배|양말|삑삑이|간식|사진|손끝|손|문|산책줄|산책길|방석|침대|밥|이름/.test(s.lines.join(" "))));

// ============================================================================
// C. 반려동물 전용 필터 — AI 3줄 필터
// ============================================================================
console.log("\n=== C. 반려동물 전용 필터 ===");
const PET_LINES = [
  "산책 가던 시간만 되면 아직도 현관 쪽을 보게 되는 날이 있어요.",
  "그게 이상한 게 아니라 오래 사랑했다는 뜻이에요.",
  "오늘도 그 자리에 잠시 서 있다가 다시 불을 켜요."
];
check("C1. 반려동물 3줄 통과", JSON.stringify(render.filterPetFadeinLines(PET_LINES)) === JSON.stringify(PET_LINES));
check("C2. 옛 일반 3줄 거절", render.filterPetFadeinLines(["버스 창밖을 보다가 내릴 정류장을 지나칠 뻔했다.", "이어폰엔 노래가 나오는데, 머릿속엔 아까 못한 말만 맴돈다.", "오늘은 그냥 이불 덮고 내일의 나한테 미뤄 두려 한다."]) === null);
check("C3. 타로·연애·직장 문구 거절", render.filterPetFadeinLines(["오늘의 타로 카드를 뽑아 봤어요.", "연애운이 좋아진대요.", "내일은 더 좋은 일이 있을 거예요."]) === null && render.filterPetFadeinLines(["퇴근길에 아이 생각이 나요.", "회의 때 했던 말이 맴돌아요.", "오늘은 일찍 잠들어요."]) === null);
check("C4. 초자연적 단정 거절(하늘나라·무지개다리·지켜보고 있)", render.filterPetFadeinLines(["하늘나라에서 아이가 편지를 보냈어요.", "보고 싶다는 말이 들려요.", "울지 말라고 하네요."]) === null && render.filterPetFadeinLines(["무지개다리를 건넌 우리 아이.", "별이 되어 지켜보고 있어요.", "오늘도 나를 보고 있대요."]) === null);
check("C5. 3줄 아니거나 40자 초과면 거절", render.filterPetFadeinLines(PET_LINES.slice(0, 2)) === null && render.filterPetFadeinLines([PET_LINES[0], PET_LINES[1], "아이 이야기".repeat(12)]) === null);
check("C6. 옛 브랜드 표기 3줄 거절", render.filterPetFadeinLines(["새벽우체통에서 편지가 왔어요.", "아이 생각이 나요.", "오늘은 조용히 있어요."]) === null);
check("C7. 추상 밤하늘·별·달빛·은하수·무지개 3줄 거절", ["별이 유난히 맑게 보이는 밤이에요.", "밤하늘에 달빛이 흐르고 있어요.", "은하수 너머로 무지개가 보여요."].every((l) => !render.isPetLossCopySafe(l)) && render.filterPetFadeinLines(["별이 유난히 맑게 보이는 밤이에요.", "창가 자리에 앉아 있던 아이가 생각나요.", "오늘은 그 자리에 앉아 밖을 봤어요."]) === null);
check("C8. 뻔한 위로 상투구 3줄 거절('괜찮아요' 등)", ["괜찮아요", "잘 하셨어요", "다 이해해요", "시간이 해결해 줄 거예요", "자책하지 마세요"].every((c) => !render.isPetLossCopySafe(`아이 생각이 나면 ${c}`)));
check("C9. 구체 장면 3줄 통과(우산 꽂이)", JSON.stringify(render.filterPetFadeinLines(["우산 꽂이에 아이의 작은 우산이 아직 꽂혀 있어요.", "비 오는 날만 되면 그 우산을 안 보이게 밀어 둬요.", "다음 날 아침이면 또 제자리에 돌려 놓는 나예요."])) !== "null");

// ============================================================================
// D. resolveFadeinLines — 초안 있으면 반려동물 필터 후 사용, 아니면 시드
// ============================================================================
console.log("\n=== D. resolveFadeinLines ===");
const ctx = { season: "winter", timeOfDay: "night", weatherCategory: "clear" };
const rSeed = render.resolveFadeinLines(null, "2026-12-27", ctx);
check("D1. 초안 없음 → seed_pool 반려동물 3줄", rSeed.source === "seed_pool" && rSeed.lines.length === 3 && rSeed.lines.every((l) => render.isPetLossCopySafe(l)));
const rAi = render.resolveFadeinLines({ instagram: { lines: PET_LINES } }, "2026-12-27", ctx);
check("D2. 반려동물 AI 3줄 → ai_lines 채택", rAi.source === "ai_lines" && JSON.stringify(rAi.lines) === JSON.stringify(PET_LINES));
const rOldAi = render.resolveFadeinLines({ instagram: { lines: ["버스 창밖을 보다가 내릴 정류장을 지나칠 뻔했다.", "이어폰엔 노래가 나오는데, 머릿속엔 아까 못한 말만 맴돈다.", "오늘은 그냥 이불 덮고 내일의 나한테 미뤄 두려 한다."] } }, "2026-12-27", ctx);
check("D3. 옛 일반 AI 3줄(옛 워커 초안) → 시드로 폴백", rOldAi.source === "seed_pool" && rOldAi.lines.every((l) => render.isPetLossCopySafe(l)));
const rTooLong = render.resolveFadeinLines({ instagram: { lines: [PET_LINES[0], PET_LINES[1], "가".repeat(41)] } }, "2026-12-27", ctx);
check("D4. 40자 초과 AI 3줄 → 시드로 폴백", rTooLong.source === "seed_pool");
const rCelestial = render.resolveFadeinLines({ instagram: { lines: ["별이 유난히 맑게 보이는 밤이에요.", "밤하늘에 달빛이 흐르고 있어요.", "창가에 앉아 있던 아이가 생각나요."] } }, "2026-12-27", ctx);
check("D5. 추상 밤하늘 AI 3줄 → 시드로 폴백", rCelestial.source === "seed_pool");
const rCliché = render.resolveFadeinLines({ instagram: { lines: ["현관문을 열면 아직도 발밑을 살펴요.", "아이 생각이 나도 괜찮아요.", "잘 하셨어요, 이제 놓아 주세요."] } }, "2026-12-27", ctx);
check("D6. 뻔한 위로 상투구 AI 3줄 → 시드로 폴백", rCliché.source === "seed_pool");

// ============================================================================
// E. 비주얼 템플릿 — 따뜻한 석고 베이지 + 에스프레소 + 로고 마크
// ============================================================================
console.log("\n=== E. 비주얼 템플릿 ===");
const bgHtml = render.buildFadeinBgHtml();
check("E1. 배경: 석고 베이지 #e8e2d8 · 카드 톤", bgHtml.includes("#e8e2d8") && bgHtml.includes("#ece6db"));
check("E2. 텍스트: 에스프레소 #2f2923 계열", bgHtml.includes("#2f2923") || bgHtml.includes("47, 41, 35"));
check("E3. 포인트: 앤틱 골드 #b08d57 · 버건디 #6e2c2e", bgHtml.includes("176, 141, 87") && bgHtml.includes("#6e2c2e"));
check("E4. 공식 로고 마크(data URI) 포함", bgHtml.includes("data:image/png;base64,") && bgHtml.includes('class="mark"'));
check("E5. 워드마크 ‘머무는 편지’ + 핸들 @dearpet.letter", bgHtml.includes(">머무는 편지<") && bgHtml.includes("@dearpet.letter"));
check("E6. 옛 밤하늘 다크 톤(#060a15·별·달·✦) 제거", !bgHtml.includes("#060a15") && !bgHtml.includes("class=\"stars\"") && !bgHtml.includes("class=\"moon\"") && !bgHtml.includes("✦"));
check("E7. 옛 브랜드 표기 없음", !bgHtml.includes("새벽우체통"));

const lineHtml = render.buildFadeinLinesHtml(PET_LINES, 0);
check("E8. 3줄 HTML: 세리프 폰트(Noto Serif KR) + 에스프레소 텍스트", lineHtml.includes("Noto Serif KR") && lineHtml.includes("#2f2923"));
check("E9. 3줄 HTML: 옛 흰색 텍스트(#f6f1e6) 제거", !lineHtml.includes("#f6f1e6"));
check("E10. visibleIndex=0 → 1줄만 보이고 2·3줄 hidden", (lineHtml.match(/class="line"/g) || []).length === 1 && (lineHtml.match(/class="line hidden"/g) || []).length === 2);
const lineHtml2 = render.buildFadeinLinesHtml(PET_LINES, 1);
check("E11. visibleIndex=1 → 2줄만 보임", (lineHtml2.match(/class="line"/g) || []).length === 1 && new RegExp(`<p class="line" style="font-size: \\d+px;">${PET_LINES[1]}</p>`).test(lineHtml2), lineHtml2.slice(lineHtml2.indexOf("<div class=\"lines\">")));

const TONES = render.DEARPET_VISUAL_TONES;
const LAYOUTS = render.DEARPET_VISUAL_LAYOUTS;
check("E12. 비주얼 프리셋: 톤 3종(크림·베이지·네이비) × 레이아웃 3종(센터·다이어리·클린)", JSON.stringify([...TONES]) === JSON.stringify(["cream", "beige", "navy"]) && JSON.stringify([...LAYOUTS]) === JSON.stringify(["centered", "diary", "clean"]));
check("E13. 9일 조합 순환: 모든 조합 1회씩 · 연속일은 톤과 레이아웃이 둘 다 다름", (() => {
  const seen = new Set();
  let prev = null;
  for (let i = 0; i < 9; i += 1) {
    const d = new Date(Date.UTC(2026, 11, 28 + i)).toISOString().slice(0, 10);
    const v = render.selectFadeinVisual(d);
    if (!TONES.includes(v.tone) || !LAYOUTS.includes(v.layout)) return false;
    if (prev && (prev.tone === v.tone || prev.layout === v.layout)) return false;
    const key = `${v.tone}|${v.layout}`;
    if (seen.has(key)) return false;
    seen.add(key);
    prev = v;
  }
  return seen.size === 9;
})());
const creamBg = render.buildFadeinBgHtml({ tone: "cream", layout: "centered" });
const navyBg = render.buildFadeinBgHtml({ tone: "navy", layout: "centered" });
check("E14. 배경 톤 3종: 크림 #FBF7F0 · 소프트 베이지 #e8e2d8 · 밤하늘 네이비 #121926", creamBg.includes("#FBF7F0") && creamBg.includes('data-tone="cream"') && render.buildFadeinBgHtml({ tone: "beige", layout: "centered" }).includes("#e8e2d8") && navyBg.includes("#121926") && navyBg.includes('data-tone="navy"'));
check("E15. 네이비 톤 고대비: 아이보리 텍스트 #F4EEDF · 로고 라이트 반전 · 금색 포인트 #C9A86A", navyBg.includes("#F4EEDF") && navyBg.includes("filter: brightness(0) invert(1)") && navyBg.includes("#C9A86A") && navyBg.includes(">머무는 편지<") && navyBg.includes("@dearpet.letter"));
const diaryBg = render.buildFadeinBgHtml({ tone: "beige", layout: "diary" });
const diaryLines = render.buildFadeinLinesHtml(PET_LINES, 0, { tone: "beige", layout: "diary" });
check("E16. 다이어리 레이아웃: 좌측 정렬 · 상단 구분선 · 로고 좌상단", diaryBg.includes('data-layout="diary"') && diaryBg.includes(".mark { left: 108px; top: 128px; width: 118px") && diaryBg.includes(".rule { left: 108px; top: 292px") && diaryBg.includes("text-align: left") && diaryLines.includes("text-align: left") && diaryLines.includes("align-items: flex-start"));
const cleanBg = render.buildFadeinBgHtml({ tone: "cream", layout: "clean" });
const cleanLines = render.buildFadeinLinesHtml(PET_LINES, 0, { tone: "cream", layout: "clean" });
const cleanCta = render.buildFadeinCtaHtml(render.REELS_CTA_TEXT, { tone: "cream", layout: "clean" });
check("E17. 클린 레이아웃: 작은 상단 로고 + 카드 프레임 + 하단 정리", cleanBg.includes('data-layout="clean"') && cleanBg.includes(".mark { left: 50%; top: 116px; width: 126px") && cleanBg.includes(".card-frame { display: block") && cleanLines.includes("top: 360px") && cleanCta.includes('data-layout="clean"'));
check("E18. 9조합 모두 로고·워드마크·핸들 유지 + 연속일 배경/3줄 HTML 서로 다름", (() => {
  let prevBg = ""; let prevLine = "";
  for (let i = 0; i < 9; i += 1) {
    const v = { tone: TONES[i % 3], layout: LAYOUTS[Math.floor(i / 3)] };
    const bg = render.buildFadeinBgHtml(v);
    const ln = render.buildFadeinLinesHtml(PET_LINES, 0, v);
    if (!bg.includes('class="mark"') || !bg.includes(">머무는 편지<") || !bg.includes("@dearpet.letter")) return false;
    if (i > 0 && (bg === prevBg || ln === prevLine)) return false;
    prevBg = bg; prevLine = ln;
  }
  return true;
})());
const navyCta = render.buildFadeinCtaHtml(render.REELS_CTA_TEXT, { tone: "navy", layout: "centered" });
check("E19. CTA 색 대비: 밤하늘 네이비는 골드 #C9A86A · 밝은 톤은 버건디 #6e2c2e", navyCta.includes("#C9A86A") && navyCta.includes("201, 168, 106") && render.buildFadeinCtaHtml(render.REELS_CTA_TEXT, { tone: "beige", layout: "centered" }).includes("#6e2c2e"));

// ============================================================================
// F. 페이드인 타이밍 · 모션 · 첫 프레임 규칙 · 해상도
// ============================================================================
console.log("\n=== F. 타이밍·모션·첫 프레임 ===");
const T = render.REELS_FADEIN_TIMING;
check("F1. 12초 · 1.8초 2줄 · 4.0초 3줄 · 페이드 1.4초 · CTA 9.5초", T.totalDuration === 12.0 && T.line2FadeStart === 1.8 && T.line3FadeStart === 4.0 && T.lineFadeDuration === 1.4 && T.ctaFadeStart === 9.5 && T.ctaFadeDuration > 0 && T.ctaFadeStart + T.ctaFadeDuration < T.videoFadeOutStart + 0.8);
check("F2. 영상 페이드아웃 11.2초/0.8초 · 오디오 10.5초/1.5초 · 줌 1.00→1.04", T.videoFadeOutStart === 11.2 && T.videoFadeOutDuration === 0.8 && T.audioFadeOutStart === 10.5 && T.audioFadeOutDuration === 1.5 && T.bgZoomStart === 1.0 && T.bgZoomEnd === 1.04);
check("F3. 9:16 1080×1920 뷰포트", bgHtml.includes("width=1080, height=1920") && lineHtml.includes("width=1080, height=1920"));

const filter = render.buildReelsFilterComplex();
check("F4. 0.0초 첫 프레임: 배경·1줄 페이드 없음(opacity 1)", /\[0:v\][^;]*zoompan=z='min\(1\+/.test(filter) && filter.includes("[1:v]format=rgba[l1]") && !/\[1:v\][^;]*fade=/.test(filter) && !/\[0:v\][^;]*fade=t=in/.test(filter));
check("F5. 배경 켄 번즈 줌 1.00 → 1.04 (12초·30fps)", filter.includes("zoompan=z='min(1+0.000111*on,1.04)'"));
check("F6. 2·3줄·CTA 페이드인 + 살짝 위로(overlay y)", filter.includes("fade=t=in:st=1.8:d=1.4:alpha=1[l2]") && filter.includes("fade=t=in:st=4:d=1.4:alpha=1[l3]") && filter.includes("fade=t=in:st=9.5:d=1.2:alpha=1[l4]") && filter.includes("[o1][l2]overlay=0:'16*max(0,min(1,1-(t-1.8)/1.4))'") && filter.includes("[o2][l3]overlay=0:'16*max(0,min(1,1-(t-4)/1.4))'") && filter.includes("[o3][l4]overlay=0:'12*max(0,min(1,1-(t-9.5)/1.2))'"));
const ctaHtml = render.buildFadeinCtaHtml();
check("F7. CTA 레이어: 문구·투명 배경·버건디·골드 선", ctaHtml.includes(render.REELS_CTA_TEXT) && ctaHtml.includes("background: transparent") && ctaHtml.includes("#6e2c2e") && ctaHtml.includes("176, 141, 87"));
check("F8. CTA 문구: 반려동물 전용 안전·금지어 없음·40자 이하", render.isPetLossCopySafe(render.REELS_CTA_TEXT) && PET_CUE.test(render.REELS_CTA_TEXT) && Array.from(render.REELS_CTA_TEXT).length <= 40 && !BANNED.test(render.REELS_CTA_TEXT), render.REELS_CTA_TEXT);
const ffargs = render.buildReelsFfmpegArgs({ bgPngPath: "bg.png", linePngPaths: ["l1.png", "l2.png", "l3.png"], ctaPngPath: "cta.png", mp3Path: "a.mp3", mp4Path: "out.mp4" });
check("F9. ffmpeg 입력: CTA PNG 포함 · H.264 yuv420p 30fps faststart · 오디오 [5:a]", ffargs.some((a, i) => a === "-i" && ffargs[i + 1] === "cta.png") && ffargs.includes("libx264") && ffargs.includes("yuv420p") && ffargs.includes("+faststart") && ffargs.includes("30") && filter.includes("[5:a]") && filter.includes("s=4320x7680:fps=30") && filter.includes("scale=1080:1920:flags=lanczos,setsar=1,format=yuv420p[bg]"));
const bgChain = filter.split(";")[0];
check("F10. 배경 4배 슈퍼샘플링: PNG 1회 확대 → 4320×7680 zoompan → 1080×1920 lanczos 다운스케일(zoompan 정수 크롭 1px 떨림 제거)", render.REELS_BG_SUPERSAMPLE === 4 && bgChain === `[0:v]trim=end_frame=1,scale=4320:7680:flags=lanczos,zoompan=z='min(1+0.000111*on,1.04)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=360:s=4320x7680:fps=30,scale=1080:1920:flags=lanczos,setsar=1,format=yuv420p[bg]`, bgChain);

// ============================================================================
// G. 유튜브 쇼츠 스크립트
// ============================================================================
console.log("\n=== G. 유튜브 쇼츠 (upload-youtube-shorts.mjs) ===");
const YB = yt.DEARPET_BRAND;
check("G1. 쇼츠 브랜드 상수 일치(머무는 편지·@dearpet.letter·/pet)", YB.name === "머무는 편지" && YB.handleAt === "@dearpet.letter" && YB.siteUrl === "https://pet.bericworks.com");
check("G2. 쇼츠 해시태그 5종 일치", JSON.stringify([...YB.hashtags]) === JSON.stringify(BRAND_HASHTAGS));
check("G3. 쇼츠 링크 = /pet?utm_source=youtube", yt.DEARPET_SITE_URL === "https://pet.bericworks.com?utm_source=youtube", yt.DEARPET_SITE_URL);

// YouTube 업로드 해시태그 금지 검증용 — 제목·설명에 '#태그' 형태가 하나도 없어야 한다.
const HASHTAG_RE = /(?:^|\s)#[\p{L}\p{N}_]+/u;
const metaNull = yt.buildVideoMetadata(null, "public");
check("G4. 초안 없음 → 기본 머무는 편지 제목 (해시태그 없음)", !HASHTAG_RE.test(metaNull.snippet.title) && metaNull.snippet.title === "먼저 떠나간 아이에게, 다 못 전한 말이 있으면" && metaNull.snippet.title.length <= 100, metaNull.snippet.title);
check("G5. 초안 없음 설명: 기본 캡션(간식 장면) + 머무는 편지 푸터 + 추적 링크 · 해시태그 0개", metaNull.snippet.description.includes("간식 하나 더 줄걸") && !HASHTAG_RE.test(metaNull.snippet.description) && metaNull.snippet.description.includes("머무는 편지 (@dearpet.letter)") && metaNull.snippet.description.includes("https://pet.bericworks.com?utm_source=youtube"));
check("G6. 쇼츠 설명·태그에 옛 새벽우체통/타로 없음", !/새벽우체통|새벽감성|마음타로|위로 편지 \+ 마음 타로|새벽우체통 ·/.test(metaNull.snippet.description + " " + metaNull.snippet.tags.join(" ")) && !metaNull.snippet.tags.some((t) => /새벽|타로/.test(t)));
check("G7. 쇼츠 태그: 머무는편지·반려견추모·반려묘추모 포함 + Shorts", ["Shorts", "머무는편지", "반려견추모", "반려묘추모"].every((t) => metaNull.snippet.tags.includes(t)), JSON.stringify(metaNull.snippet.tags));
check("G8. 설명 길이 5000자 이하", Array.from(metaNull.snippet.description).length <= 5000);

// buildVideoMetadata(instagram, privacyStatus) 는 draft.instagram 객체를 받는다 (main() 과 동일).
const petIg = { card_line: "산책 가던 시간만 되면 아직도 현관 쪽을 보게 돼요", caption: "산책 가던 시간만 되면 아직도 현관 쪽을 보게 되는 날이 있어요.\n그게 이상한 게 아니라 오래 사랑했다는 뜻이에요.\n오늘은 우리 아이 생각이 유난히 많이 나는 날이었나요?", hashtags: ["#머무는편지", "#먼저떠나간아이", "#펫로스위로", "#반려견추모", "#반려묘추모"] };
const metaPet = yt.buildVideoMetadata(petIg, "public");
check("G9. 반려동물 초안 제목 = card_line (해시태그 없음)", metaPet.snippet.title === "산책 가던 시간만 되면 아직도 현관 쪽을 보게 돼요" && !HASHTAG_RE.test(metaPet.snippet.title), metaPet.snippet.title);
check("G10. 반려동물 초안 캡션 그대로 사용", metaPet.snippet.description.startsWith(petIg.caption));

const oldIg = { card_line: "마음이 조용해지는 밤, 잠시 쉬어가도 괜찮아요", caption: "오늘 하루도 애쓰셨어요. 밤에는 조금 내려놓아도 괜찮아요.", hashtags: ["#새벽우체통", "#새벽감성", "#공감글"] };
const metaOld = yt.buildVideoMetadata(oldIg, "public");
check("G11. 옛 일반 초안(오늘 캐시 등) → 제목·캡션 모두 머무는 편지 기본값으로 대체", !metaOld.snippet.title.includes("마음이 조용해지는 밤") && metaOld.snippet.title.includes("먼저 떠나간 아이에게") && !metaOld.snippet.description.includes("오늘 하루도 애쓰셨어요"));
check("G12. 옛 일반 초안이어도 설명에는 해시태그 0개", !HASHTAG_RE.test(metaOld.snippet.description) && !metaOld.snippet.description.includes("#새벽우체통"));
check("G13. 초안 hashtags 5종을 줘도 설명에 해시태그 미부착", !HASHTAG_RE.test(metaPet.snippet.description) && !metaPet.snippet.description.includes(BRAND_HASHTAGS[0]) && !HASHTAG_RE.test(metaOld.snippet.description));
check("G14. 초자연적 초안 거절", yt.buildVideoMetadata({ card_line: "하늘나라에서 아이가 보낸 답장", caption: "하늘나라에서 아이가 말하고 있어요. 지켜보고 있대요.", hashtags: [] }, "public").snippet.title.includes("먼저 떠나간 아이에게"));
check("G15. 쇼츠 기본 문구 자체도 반려동물 전용·금지어 없음", (() => {
  const d = metaNull.snippet.description;
  return !BANNED.test(d) && PET_CUE.test(d);
})());
const petDesc = metaPet.snippet.description;
check("G16. 쇼츠 캡션 끝에 댓글·저장 유도 CTA 한 줄 포함(중복 없음)", petDesc.includes(yt.ENGAGEMENT_CTA) && petDesc.split(yt.ENGAGEMENT_CTA).length === 2 && metaNull.snippet.description.includes(yt.ENGAGEMENT_CTA) && yt.appendEngagementCta(petIg.caption) === `${petIg.caption}\n${yt.ENGAGEMENT_CTA}` && yt.appendEngagementCta(`x\n${yt.ENGAGEMENT_CTA}`) === `x\n${yt.ENGAGEMENT_CTA}`);
check("G17. 캡션 CTA 문구: 댓글·저장 신호 포함 · 금지어 없음 · 반려동물 전용", /댓글/.test(yt.ENGAGEMENT_CTA) && /저장/.test(yt.ENGAGEMENT_CTA) && !BANNED.test(yt.ENGAGEMENT_CTA) && PET_CUE.test(yt.ENGAGEMENT_CTA));
check("G18. 쇼츠 필터: 별·밤하늘·무지개 · 괜찮아요 상투구 거절", ["별이 유난히 맑게 보이는 밤이에요", "밤하늘을 봐요", "달빛이 예뻐요", "은하수 아래 아이", "무지개다리", "아이 생각이 나도 괜찮아요", "잘 하셨어요"].every((t) => !yt.isPetLossCopySafe(t)));
const ytUploadState = yt.loadYoutubeUploadState(ROOT);
check("G19. YouTube KST 날짜 중복 가드: 2026-12-28은 이미 업로드로 스킵 · 2026-12-29는 진행", yt.isYoutubeUploadedDate(ytUploadState, "2026-12-28") && !yt.isYoutubeUploadedDate(ytUploadState, "2026-12-29"));
check("G20. 업로드 성공 날짜 기록: 새 날짜 추가 + 중복 제거", (() => {
  const next = yt.addYoutubeUploadedDate(ytUploadState, "2026-12-29");
  return next.uploaded_dates.includes("2026-12-28") && next.uploaded_dates.includes("2026-12-29") && !yt.isYoutubeUploadedDate(ytUploadState, "2026-12-29");
})());
check("G21. 중복 가드: 로컬 2026-12-28 스킵 · 2026-12-29 진행 · 원격 KV 기록 시 스킵", yt.shouldSkipYoutubeUpload(ytUploadState, "2026-12-28", false) && !yt.shouldSkipYoutubeUpload(ytUploadState, "2026-12-29", false) && yt.shouldSkipYoutubeUpload(ytUploadState, "2026-12-29", true));
check("G22. 유튜브 메타데이터 제목·설명 전체 해시태그 0개 (#Shorts·브랜드 5종 포함)", [metaNull, metaPet, metaOld].every((m) => !HASHTAG_RE.test(m.snippet.title) && !HASHTAG_RE.test(m.snippet.description)) && !metaNull.snippet.description.includes("#Shorts") && !metaPet.snippet.description.includes("#Shorts"));
check("G23. 쇼츠 설명은 사이트 링크 한 줄로 끝나고 pet.bericworks.com은 정확히 1회", [metaNull, metaPet, metaOld].every((m) => {
  const d = m.snippet.description;
  return d.endsWith(yt.DEARPET_SITE_URL) && (d.match(/pet\.bericworks\.com/g) || []).length === 1 && Array.from(d).length <= 5000;
}));
check("G24. 링크 없을 때만 설명 끝에 '머무는 편지 · 링크' 한 줄 추가(중복 방지·'무료' 없음)", (() => {
  const noLink = "본문만 있어요";
  const withLink = yt.ensureDescriptionSiteLink(noLink);
  const already = yt.ensureDescriptionSiteLink(`본문\n${yt.DEARPET_SITE_URL}`);
  return withLink === `${noLink}\n${yt.DESCRIPTION_SITE_LINK_LINE}` && yt.DESCRIPTION_SITE_LINK_LINE === `머무는 편지 · ${yt.DEARPET_SITE_URL}` && !/무료/.test(yt.DESCRIPTION_SITE_LINK_LINE) && already === `본문\n${yt.DEARPET_SITE_URL}` && yt.ensureDescriptionSiteLink("") === yt.DESCRIPTION_SITE_LINK_LINE;
})());

// ============================================================================
// G-OVERRIDE. 승인된 같은 영상(.mp4 URL) · 검수 제목/본문 오버라이드 (2026-12-31)
// ============================================================================
console.log("\n=== G-OVERRIDE. 승인된 제목·본문·영상 URL ===");
const approvedTitle = "머무는 자리 안은 이렇게 꾸려져 있어요";
const approvedCaption = "머무는 자리는\n4자리 암호로 여는\n비공개 추모 공간이에요.\n\n안에는 아이 사진을 담은 액자와\n화병, 촛불, 명패가\n월넛 선반 위에 놓여 있고,\n잔잔한 피아노 소리가\n배경으로 흐릅니다.\n\n아무도 모르는 곳에서\n조용히 머물고 싶은 날,\n언제든 찾아올 수 있는\n그런 자리로 만들었어요.";
const metaOverride = yt.buildVideoMetadata(null, "public", { title: approvedTitle, caption: approvedCaption });
check("G25. 오버라이드 제목: 반려동물 단서 필터 없이 검수 제목 그대로(해시태그 없음 · 100자 이하)", metaOverride.snippet.title === approvedTitle && !HASHTAG_RE.test(metaOverride.snippet.title) && Array.from(metaOverride.snippet.title).length <= 100, metaOverride.snippet.title);
check("G26. 오버라이드 설명: 검수 본문 그대로 시작 + 머무는 편지 푸터 + 링크 정확히 1회(해시태그 0개)", metaOverride.snippet.description.startsWith(approvedCaption) && metaOverride.snippet.description.includes("머무는 편지 (@dearpet.letter)") && (metaOverride.snippet.description.match(/pet\.bericworks\.com/g) || []).length === 1 && metaOverride.snippet.description.endsWith(yt.DEARPET_SITE_URL) && !HASHTAG_RE.test(metaOverride.snippet.description) && Array.from(metaOverride.snippet.description).length <= 5000, metaOverride.snippet.description);
check("G27. 오버라이드가 비면 기존 dry-run 경로 그대로(제목·설명 불변)", (() => {
  const m = yt.buildVideoMetadata(petIg, "public", { title: "", caption: "" });
  return m.snippet.title === metaPet.snippet.title && m.snippet.description === metaPet.snippet.description;
})());
check("G28. 오버라이드 제목만 있고 본문이 없으면 제목만 교체 · 설명은 기존 규칙", (() => {
  const m = yt.buildVideoMetadata(null, "public", { title: approvedTitle, caption: "" });
  return m.snippet.title === approvedTitle && m.snippet.description === metaNull.snippet.description;
})());
check("G29. getUploadOverrides: VIDEO_URL·OVERRIDE_TITLE·OVERRIDE_CAPTION 앞뒤 공백 제거 · 없으면 빈값", (() => {
  const o = yt.getUploadOverrides({ VIDEO_URL: " https://example.com/a.mp4 ", OVERRIDE_TITLE: " 제목 ", OVERRIDE_CAPTION: " 본문 " });
  const e = yt.getUploadOverrides({});
  return o.videoUrl === "https://example.com/a.mp4" && o.title === "제목" && o.caption === "본문" && e.videoUrl === "" && e.title === "" && e.caption === "";
})());
check("G30. 오버라이드 설명도 <, > 제거 · '무료' 없음 · 링크 1회", (() => {
  const m = yt.buildVideoMetadata(null, "public", { title: "제목", caption: "<b>본문</b>" });
  return !/[<>]/.test(m.snippet.description) && !/무료/.test(m.snippet.description) && m.snippet.description.startsWith("b본문/b") && (m.snippet.description.match(/pet\.bericworks\.com/g) || []).length === 1;
})());
check("G31. 승인 파일 ig-ops/2026-12-31/shorts-override.json: 오늘 릴스 영상 URL·검수 제목·본문 로드", (() => {
  const o = yt.loadShortsOverride("2026-12-31", ROOT);
  return Boolean(o) && o.videoUrl === "https://raw.githubusercontent.com/awwr502/dawn-postbox-cards/main/ig-ops/2026-12-31/reels.mp4" && o.title === approvedTitle && o.caption === approvedCaption;
})());
check("G32. getUploadOverrides: 입력 없으면 오늘 승인 파일 값 • 환경변수가 있으면 환경변수 우선", (() => {
  const fromFile = yt.getUploadOverrides({}, "2026-12-31", ROOT);
  const envWin = yt.getUploadOverrides({ VIDEO_URL: "https://example.com/x.mp4", OVERRIDE_TITLE: "새 제목" }, "2026-12-31", ROOT);
  return fromFile.videoUrl === "https://raw.githubusercontent.com/awwr502/dawn-postbox-cards/main/ig-ops/2026-12-31/reels.mp4" && fromFile.title === approvedTitle && fromFile.caption === approvedCaption && envWin.videoUrl === "https://example.com/x.mp4" && envWin.title === "새 제목" && envWin.caption === approvedCaption;
})());
check("G33. hasShortsOverride: 2026-12-31 만 true · 다른 날은 false · 승인 파일 경로 ig-ops/<date>/shorts-override.json", render.hasShortsOverride("2026-12-31", ROOT) === true && render.hasShortsOverride("2026-12-30", ROOT) === false && render.shortsOverrideFilePath("2026-12-31", ROOT) === path.join(ROOT, "ig-ops/2026-12-31/shorts-override.json"));

console.log(`\n===== RESULT: ${pass} PASS / ${fail} FAIL =====`);
if (fail > 0) {
  console.log("FAILED:", fails.join(" | "));
  process.exit(1);
}
