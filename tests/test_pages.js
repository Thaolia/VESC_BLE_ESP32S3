/* Ce que les pages promettent sans navigateur : tout texte dans les deux langues, aucune requête
 * réseau, des scripts sans DOM, et aucune écriture vers le contrôleur. Lancer par tests/run.sh. */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");

const WEB = path.join(__dirname, "..", "src", "web");
const read = (name) => fs.readFileSync(path.join(WEB, name), "utf8");
// sampled.html et vesc.js sont testés dans le projet d'analyse, où vivent leurs originaux.
const PAGES = ["index.html", "analysis.html", "logger.html", "flash.html"];
const SCRIPTS = ["gateway.js", "esp_flash.js", "analysis.js"];

function inlineScript(html) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  return scripts[0][1];
}

function textTable(script) {
  const literal = script.match(/const TEXT = (\{[\s\S]*?\n  \});/);
  assert.ok(literal, "TEXT table not found");
  return { table: vm.runInNewContext(`(${literal[1]})`), rest: script.replace(literal[0], "") };
}

/** Forme d'une valeur de la table : ses clés, ses longueurs, le nombre d'arguments de ses fonctions. */
function shape(value) {
  if (typeof value === "function") return `function/${value.length}`;
  if (Array.isArray(value)) return value.map(shape);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shape(inner)]));
  return typeof value;
}

for (const page of PAGES) {
  test(`${page} says everything in both languages`, () => {
    const html = read(page);
    const { table, rest } = textTable(inlineScript(html));
    assert.deepEqual(Object.keys(table), ["en", "fr"]);
    assert.deepEqual(shape(table.fr), shape(table.en));

    const attributes = (name) => [...html.matchAll(new RegExp(`${name}="([^"]+)"`, "g"))].map((m) => m[1]);
    const used = new Set(["locale", ...attributes("data-i18n"), ...attributes("data-i18n-label")]);
    for (const key of used) assert.equal(typeof table.en[key], "string", `${key} is not a text`);
    for (const choice of attributes("data-choice")) {
      used.add("choices");
      assert.equal(table.en.choices[choice].length, 2, `choice ${choice}`);
    }
    for (const [, key] of rest.matchAll(/\bT\.([A-Za-z]+)/g)) {
      used.add(key);
      assert.ok(key in table.en, `T.${key} is not in the table`);
    }
    // Pas de texte orphelin : ce que la table contient, la page s'en sert.
    assert.deepEqual(Object.keys(table.en).filter((key) => !used.has(key)), []);

    // Le balisage ne porte aucun mot : tout texte visible vient de la table.
    const body = html.slice(html.indexOf("<body>"), html.indexOf("<script"));
    const words = body.replace(/<[^>]+>/g, " ").replace(/[—.\s]/g, "");
    assert.equal(words, "");
  });

  test(`${page} loads nothing from the network`, () => {
    const html = read(page);
    for (const [tag] of html.matchAll(/<(?:script|link|img|iframe|source)\b[^>]*>/g)) {
      assert.doesNotMatch(tag, /(?:src|href)="(?:[a-z]+:)?\/\//, tag);
    }
    assert.doesNotMatch(inlineScript(html), /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|import\(/);
    for (const [, file] of html.matchAll(/(?:src|href)="([^":#]+\.(?:js|css|html))"/g)) {
      assert.ok(fs.existsSync(path.join(WEB, file)), `${file} is missing`);
    }
  });
}

for (const script of SCRIPTS) {
  test(`${script} has no page access and no network`, () => {
    const source = read(script);
    assert.doesNotMatch(source, /\bdocument\b|\bwindow\b|\bnavigator\b|\balert\(|\bfetch\(|XMLHttpRequest|WebSocket/);
  });
}

test("the logger page never writes to the controller", () => {
  // Le loggeur ne connaît que son service ; le service série du pont (6e40…) n'y figure pas.
  const source = read("gateway.js") + read("logger.html");
  assert.doesNotMatch(source, /6e400001|6e400002|6e400003/i);
  assert.doesNotMatch(read("logger.html"), /vesc\.js/);
});

test("every tool page has the same tool bar, marking itself", () => {
  const tools = ["sampled.html", "analysis.html", "logger.html", "flash.html"];
  for (const page of tools) {
    const nav = read(page).match(/<nav class="tools"[^>]*>([\s\S]*?)<\/nav>/);
    assert.ok(nav, `${page} has no tool bar`);
    const links = [...nav[1].matchAll(/<a href="([^"]+)"([^>]*)>/g)];
    assert.deepEqual(links.map(([, href]) => href), tools, page);
    assert.deepEqual(links.filter(([, , rest]) => rest.includes('aria-current="page"')).map(([, href]) => href), [page]);
  }
  for (const [, href] of read("index.html").matchAll(/<a href="([^"]+)"/g)) assert.ok(tools.includes(href), href);
});

test("the analysis page reads files only: no Bluetooth, no serial port, no controller script", () => {
  const source = read("analysis.html") + read("analysis.js");
  assert.doesNotMatch(source, /\bbluetooth\b|\bserial\b|vesc\.js|gateway\.js|esp_flash\.js/i);
});
