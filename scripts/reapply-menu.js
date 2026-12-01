/**
 * Used by server-scrape.sh after a rejected push: copies the restaurants that
 * the given commit changed into the current docs/menu-data.json, leaving
 * everyone else's newer data alone. No re-scraping needed.
 *
 * usage: node scripts/reapply-menu.js <commit>
 */
const { execFileSync } = require("child_process");
const { readData, writeData, upsertRestaurant } = require("../scrapers/utils");

function dataAt(ref) {
  return JSON.parse(
    execFileSync("git", ["show", `${ref}:docs/menu-data.json`], {
      encoding: "utf-8",
      maxBuffer: 20 * 1024 * 1024,
    }),
  );
}

const commit = process.argv[2];
const before = new Map(
  dataAt(`${commit}~1`).restaurants.map((r) => [r.name, JSON.stringify(r)]),
);
const data = readData();
let applied = 0;
for (const restaurant of dataAt(commit).restaurants) {
  if (before.get(restaurant.name) !== JSON.stringify(restaurant)) {
    upsertRestaurant(data, restaurant);
    applied++;
  }
}
if (applied > 0) writeData(data);
console.log(`Znovu použito ${applied} restaurací na aktuální data`);
