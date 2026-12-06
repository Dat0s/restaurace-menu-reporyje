const fs = require("fs");
const path = require("path");

const DATA_PATH = path.join(__dirname, "..", "docs", "menu-data.json");

function readData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_PATH, "utf-8"));
  } catch {
    return { lastUpdated: null, restaurants: [] };
  }
}

function writeData(data) {
  data.lastUpdated = new Date().toISOString();
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2), "utf-8");
}

function upsertRestaurant(data, restaurant) {
  const idx = data.restaurants.findIndex((r) => r.name === restaurant.name);
  if (idx >= 0) {
    data.restaurants[idx] = restaurant;
  } else {
    data.restaurants.push(restaurant);
  }
  return data;
}

// Returns false when menuDate clearly refers to a past week (before Monday of
// the current week) so stale OCR results are discarded instead of displayed.
// Empty or unparseable dates return true — we can't judge them, keep current behavior.
// Handles the formats parseMenuText produces: "2.6. - 6.6.", "1.6.2026", "8.6."
function isMenuFresh(menuDate, now = new Date()) {
  if (!menuDate) return true;

  let day, month, year;
  const range = menuDate.match(
    /(\d{1,2})\.\s*(\d{1,2})\.?\s*[-–—]\s*(\d{1,2})\.\s*(\d{1,2})/,
  );
  if (range) {
    // For a week range, freshness is decided by the end date
    day = parseInt(range[3]);
    month = parseInt(range[4]);
  } else {
    const single = menuDate.match(/(\d{1,2})\.\s*(\d{1,2})\.?\s*(\d{4})?/);
    if (!single) return true;
    day = parseInt(single[1]);
    month = parseInt(single[2]);
    if (single[3]) year = parseInt(single[3]);
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) return true;

  let date;
  if (year) {
    date = new Date(year, month - 1, day);
  } else {
    // No year on the menu — pick the candidate year closest to today
    // (handles December menus seen in January and vice versa)
    const y = now.getFullYear();
    date = [y - 1, y, y + 1]
      .map((cy) => new Date(cy, month - 1, day))
      .sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  }

  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const upper = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 14);

  return date >= monday && date <= upper;
}

// A weekly-menu day that only carries a closure note instead of dishes
// (e.g. "STÁTNÍ SVÁTEK" on a public-holiday Monday). Parsers keep such a
// line as the day's only item and exempt it from the items-per-day check.
const CLOSED_DAY_RE = /sv[aá]tek|zav[řr]eno|nevař[ií]me|dovolen[aá]/i;

// Allergen codes (EU list 1-14) that OCR glues onto a dish name: "(1,3,7)",
// "A: 1,3,7" or trailing "1,3,7" / "15357" / "13:7", often with the "A" prefix
// misread as "L", "NA", "Al" ("tatarská omáčka NA7", "zabijačková L3,7,9").
// A code list never starts with 0, so volumes like "0,5" survive.
const ALLERGEN_CODES = String.raw`[1-9]\d*(?:\s*[,.:;/]\s*\d+)*`;
const ALLERGEN_PARENS_RE = new RegExp(
  String.raw`\s*\(\s*(?:[A-Za-z]{1,2}\s*[:.]?\s*)?${ALLERGEN_CODES}\s*\)`,
  "g",
);
const ALLERGEN_TRAILING_RE = new RegExp(
  String.raw`\s+(?:(?:alergeny|[A-Za-z]{1,2})\s*[:.]?\s*)?${ALLERGEN_CODES}\s*[.,]?$`,
  "i",
);

// Use on every OCR'd dish name (not on raw lines - dates and prices must stay).
function stripAllergens(name) {
  let s = name.replace(ALLERGEN_PARENS_RE, "");
  let prev;
  do {
    prev = s;
    s = s.replace(ALLERGEN_TRAILING_RE, "");
  } while (s !== prev);
  return s.replace(/[.\-–—,:;]+$/, "").trim();
}

// Mon-Fri range ("28.9. - 2.10.") of the working week a post belongs to, for
// menus whose image carries no date. Weekend posts announce the next week.
function weekRangeOf(date) {
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dow = monday.getDay();
  monday.setDate(monday.getDate() + (dow === 0 ? 1 : dow === 6 ? 2 : 1 - dow));
  const friday = new Date(monday);
  friday.setDate(monday.getDate() + 4);
  const fmt = (d) => `${d.getDate()}.${d.getMonth() + 1}.`;
  return `${fmt(monday)} - ${fmt(friday)}`;
}

// Czech OCR via tesseract.js. Two failure modes of Tesseract.recognize() make
// it unsafe in an unattended scrape when the language-data download fails
// ("TypeError: fetch failed", seen in CI on 2026-12-02):
//  - without an errorHandler it *throws* from a worker message handler — an
//    uncaught exception that kills the whole scrape, past every try/catch;
//  - with a no-op errorHandler the promise never settles (the job hangs).
// So we own the worker: the errorHandler rejects our own promise, a timeout
// backstops silent hangs, and one retry covers transient CDN/network blips.
async function ocrOnce(buffer, workerOptions, timeoutMs) {
  const { createWorker } = require("tesseract.js");
  let fail;
  const failed = new Promise((_, reject) => (fail = reject));
  failed.catch(() => {});
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("OCR timed out")), timeoutMs);
  });
  timedOut.catch(() => {});
  const creating = createWorker("ces", 1, {
    ...workerOptions,
    errorHandler: (e) => fail(e instanceof Error ? e : new Error(String(e))),
  });
  creating.catch(() => {});
  try {
    const worker = await Promise.race([creating, failed, timedOut]);
    return await Promise.race([worker.recognize(buffer), failed, timedOut]);
  } finally {
    clearTimeout(timer);
    // Also reaps a worker that finished starting after we gave up on it
    creating.then((w) => w.terminate()).catch(() => {});
  }
}

async function ocrImage(
  buffer,
  { attempts = 2, timeoutMs = 120000, workerOptions = {} } = {},
) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await ocrOnce(buffer, workerOptions, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr;
}

module.exports = {
  readData,
  writeData,
  upsertRestaurant,
  isMenuFresh,
  CLOSED_DAY_RE,
  stripAllergens,
  weekRangeOf,
  ocrImage,
  DATA_PATH,
};
