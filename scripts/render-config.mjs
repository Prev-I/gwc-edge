#!/usr/bin/env node
// Render the deployment config from the committed wrangler.jsonc, which stays
// a template (no database id, no route, a placeholder CANONICAL_URL):
//
//   node scripts/render-config.mjs <in.jsonc> <out.json> \
//     --canonical-url http://gwc.example.org/ --database-id <uuid>
//
// It sets vars.CANONICAL_URL, the D1 binding's database_id and one Custom
// Domain route for the canonical host (ADR-0015). Comments are dropped; the
// output is plain JSON, which wrangler reads like JSONC.
//
// With --instance <name> it renders a test instance beside production: its own
// Worker, D1 databases and rate-limit namespaces, never advertising, on a host
// that starts with <name>. (the structural guard that keeps it off production's
// Custom Domain), and never on production's: --production-url is required with
// it, and a host equal to production's or sharing its first label is refused.
// `names <in.jsonc> <field> [instance]` prints one derived name (production's
// without an instance), so deploy.sh and teardown.sh never repeat the rule.
// Options are parsed strictly: an unknown, repeated or valueless one is an error.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * Remove // and /* *\/ comments, then trailing commas before } or ]; string
 * contents are left intact in both passes.
 */
export function stripJsonc(text) {
  return scan(scan(text, true), false);
}

function scan(text, comments) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
      }
      out += text.slice(start, i + 1);
    } else if (comments && c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (comments && c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) throw new Error("unterminated comment");
      i++;
    } else if (!comments && c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] !== "}" && text[j] !== "]") out += c;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * The Worker's rule for names that cannot be public (cache_url::PRIVATE_TLDS
 * and may_be_public in crates/gwc-core/src/cache_url.rs, ADR-0017): both are
 * tested on crates/gwc-core/testdata/hostnames.json.
 */
const PRIVATE_TLDS = [
  "localhost", "test", "example", "invalid", "local", "onion", "alt", "arpa",
  "internal", "localdomain", "lan", "home", "corp", "mail",
];

/** Whether an IPv4 address (four numbers) is public unicast, as addr::is_public_unicast. */
function isPublic([a, b, c, d]) {
  const n = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const blocks = [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
    ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
    ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ];
  return !blocks.some(([base, bits]) => {
    const b = base.split(".").reduce((acc, o) => ((acc << 8) | Number(o)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

/** Whether a lowercase DNS name could be public by its form (may_be_public). */
export function mayBePublic(host) {
  const labels = host.split(".");
  if (PRIVATE_TLDS.includes(labels.at(-1))) return false;
  const tokens = labels.flatMap((l) => l.split("-"));
  const octet = (t) => (/^[0-9]{1,3}$/.test(t) && Number(t) <= 255 ? Number(t) : null);
  for (let i = 0; i + 4 <= tokens.length; i++) {
    const o = tokens.slice(i, i + 4).map(octet);
    if (o.every((x) => x !== null) && !isPublic(o)) return false;
  }
  for (const t of tokens) {
    if (/^[0-9a-f]{8}$/.test(t)) {
      const n = parseInt(t, 16);
      if (!isPublic([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])) return false;
    }
  }
  return true;
}

/**
 * The host of a canonical URL, or an error. The rule is narrower than the
 * Worker's own (`cache_url::normalize`) and accepts only URLs it leaves
 * unchanged, so a URL that renders also passes the Worker's configuration
 * check and is listed exactly as given: plain http://, port 80, a lowercase
 * DNS name, printable ASCII without | ? # @ \, 12 to 255 characters, and a
 * path that Shareaza's clean-up (strip trailing . and /, keep one /) keeps.
 */
export function canonicalHost(url) {
  const fail = (why) => {
    throw new Error(`CANONICAL_URL ${why}: ${url}`);
  };
  if (!/^[\x21-\x7e]+$/.test(url) || /[|?#@\\]/.test(url)) fail("has a forbidden character");
  if (url.length < 12 || url.length > 255) fail("must be 12 to 255 characters");
  const m = /^http:\/\/([^/:]+)(\/.*)$/.exec(url);
  if (!m) fail("must be http://<host>/<path>, port 80");
  const [, host, path] = m;
  const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => label.test(l)) || !/^[a-z]/.test(labels.at(-1))) {
    fail("must be on a lowercase DNS name");
  }
  // The same names cache_url::normalize refuses as non-public by their form.
  if (!mayBePublic(host)) fail("must be on a public DNS name");
  const kept = path.replace(/[./]+$/, "");
  if (path !== (path.endsWith("/") || kept === "" ? `${kept}/` : kept)) {
    fail("would be rewritten by Shareaza's clean-up (trailing . or //)");
  }
  return host;
}

/**
 * The template's top-level keys the instance render understands. The instance
 * renames the Worker, the D1 binding and the rate-limit namespaces; any other
 * resource a template grew (KV, R2, queues, Durable Objects, services, a second
 * D1 binding, environments...) would be shared with production, so an instance
 * refuses it until the render learns to rename it and the key is listed here.
 */
const INSTANCE_TEMPLATE_KEYS = [
  "name", "main", "compatibility_date", "workers_dev", "preview_urls", "build",
  "d1_databases", "vars", "ratelimits", "triggers", "observability",
];

/** Suffixes the project already uses on its own names. */
const RESERVED_INSTANCES = ["g1"];
/** The test instance's rate-limit namespaces: production's ids plus this. One instance at a time. */
const NAMESPACE_OFFSET = 100;

/**
 * Every name a deployment uses, from the template's Worker and database names
 * and the optional instance. No instance: production's names, unchanged.
 * The one place the naming rule lives.
 */
export function instanceNames({ worker, database }, instance) {
  if (instance === undefined) {
    return { worker, database, g1Database: `${database}-g1`, namespaceOffset: 0, hostPrefix: null };
  }
  if (!/^[a-z][a-z0-9]{1,15}$/.test(instance)) {
    throw new Error(`instance name must match ^[a-z][a-z0-9]{1,15}$: ${instance}`);
  }
  if (RESERVED_INSTANCES.includes(instance)) {
    throw new Error(`instance name is reserved: ${instance}`);
  }
  return {
    worker: `${worker}-${instance}`,
    database: `${database}-${instance}`,
    g1Database: `${database}-${instance}-g1`,
    namespaceOffset: NAMESPACE_OFFSET,
    hostPrefix: `${instance}.`,
  };
}

/**
 * A test instance's host must start with its name and must not be production's
 * host or share its first label: the Custom Domain wrangler attaches replaces
 * whatever Worker held that host, so this is the boundary that keeps a test
 * deploy off production. productionUrl is validated like any canonical URL.
 */
export function checkInstanceHost(host, prefix, productionUrl) {
  if (!productionUrl) throw new Error("a test instance needs the production URL (GWC_PRODUCTION_URL)");
  const production = canonicalHost(productionUrl);
  if (host === production || host.split(".")[0] === production.split(".")[0]) {
    throw new Error(`the host of a test instance must not be production's or share its first label: ${host}`);
  }
  if (!host.startsWith(prefix)) {
    throw new Error(`the host of a test instance must start with ${prefix}: ${host}`);
  }
}

export function render(
  template,
  { canonicalUrl, databaseId, g1DatabaseId, advertise = "off", instance, productionUrl },
) {
  const config = JSON.parse(stripJsonc(template));
  const host = canonicalHost(canonicalUrl);
  if (!/^[0-9a-f-]{36}$/.test(databaseId)) {
    throw new Error(`not a D1 database id: ${databaseId}`);
  }
  if (advertise !== "off" && advertise !== "on") {
    throw new Error(`advertise must be off or on: ${advertise}`);
  }
  config.vars = { ...config.vars, CANONICAL_URL: canonicalUrl, ADVERTISE: advertise };
  const db = config.d1_databases?.find((d) => d.binding === "DB");
  if (!db) throw new Error("no D1 binding named DB");
  const names = instanceNames({ worker: config.name, database: db.database_name }, instance);
  if (instance !== undefined) {
    if (advertise === "on") throw new Error("a test instance never advertises");
    const shared = Object.keys(config).filter((k) => !INSTANCE_TEMPLATE_KEYS.includes(k));
    if (shared.length > 0 || config.d1_databases.length !== 1) {
      throw new Error(
        `a test instance renames only the Worker, the DB binding and the rate limits; the template also has: ${[
          ...shared,
          ...(config.d1_databases.length !== 1 ? ["more than one d1_databases entry"] : []),
        ].join(", ")}`,
      );
    }
    checkInstanceHost(host, names.hostPrefix, productionUrl);
    config.name = names.worker;
    db.database_name = names.database;
    for (const r of config.ratelimits ?? []) {
      if (!/^[0-9]+$/.test(String(r.namespace_id))) {
        throw new Error(`rate-limit namespace_id is not an integer: ${r.namespace_id}`);
      }
      r.namespace_id = String(Number(r.namespace_id) + names.namespaceOffset);
    }
  }
  db.database_id = databaseId;
  if (g1DatabaseId !== undefined) {
    if (!/^[0-9a-f-]{36}$/.test(g1DatabaseId) || databaseId === g1DatabaseId) {
      throw new Error("G1 needs a distinct D1 database id");
    }
    config.d1_databases.push({
      ...db,
      binding: "G1_DB",
      database_name: names.g1Database,
      database_id: g1DatabaseId,
    });
    config.ratelimits.push({
      name: "G1_GROUP_LIMITER",
      namespace_id: String(4803 + names.namespaceOffset),
      simple: { limit: 4, period: 60 },
    });
    config.vars.G1 = "on";
    config.triggers.crons.push("5,15,25,35,45,55 * * * *");
  }
  config.routes = [{ pattern: host, custom_domain: true }];
  config.workers_dev = false;
  config.preview_urls = false;
  return JSON.stringify(config, null, 2) + "\n";
}

function names(argv) {
  const [input, field, ...more] = argv;
  const instance = more.length === 1 ? more[0] : undefined; // "" is an error, not production
  if (!input || !field || more.length > 1) throw new Error("usage: names <in.jsonc> <field> [instance]");
  const config = JSON.parse(stripJsonc(readFileSync(input, "utf8")));
  const db = config.d1_databases?.find((d) => d.binding === "DB");
  if (!db) throw new Error("no D1 binding named DB");
  const all = instanceNames({ worker: config.name, database: db.database_name }, instance);
  if (!Object.hasOwn(all, field)) throw new Error(`unknown name: ${field}`);
  process.stdout.write(`${all[field]}\n`);
}

function main(argv) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    allowPositionals: true,
    tokens: true,
    options: {
      "canonical-url": { type: "string" },
      "database-id": { type: "string" },
      "g1-database-id": { type: "string" },
      advertise: { type: "string" },
      instance: { type: "string" },
      "production-url": { type: "string" },
    },
  });
  const seen = new Set();
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    if (seen.has(t.name)) throw new Error(`repeated option --${t.name}`);
    seen.add(t.name);
  }
  if (positionals.length !== 2) throw new Error("usage: <in.jsonc> <out.json> --canonical-url ... --database-id ...");
  for (const required of ["canonical-url", "database-id"]) {
    if (values[required] === undefined) throw new Error(`missing --${required}`);
  }
  const [input, output] = positionals;
  const text = render(readFileSync(input, "utf8"), {
    canonicalUrl: values["canonical-url"],
    databaseId: values["database-id"],
    g1DatabaseId: values["g1-database-id"],
    ...(values.advertise !== undefined ? { advertise: values.advertise } : {}),
    instance: values.instance,
    productionUrl: values["production-url"],
  });
  writeFileSync(output, text);
}

// Run as a script, not when imported by the tests.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "names") names(argv.slice(1));
    else main(argv);
  } catch (e) {
    console.error(`render-config: ${e.message}`);
    process.exit(1);
  }
}
