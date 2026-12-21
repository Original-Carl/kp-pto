// Operate stage: the domain still points where it should. Node built-ins only.
//   1. DNS matches BASELINE: apex A/AAAA are GitHub Pages; www is a CNAME to
//      GitHub; MX, SPF, and DKIM are Google Workspace's (so PTO email isn't
//      broken); DMARC is the published policy; the GitHub Pages
//      domain-verification TXT record is still there; CAA lets only Let's
//      Encrypt (GitHub Pages' certificate authority) issue for the domain.
//   2. http://, http://www., and https://www. all redirect to https://kp-pto.org/.
//   3. The TLS certificate is valid and has more than MIN_CERT_DAYS left
//      (GitHub Pages renews it automatically; this catches renewal failing).
//   4. /.well-known/security.txt is served, has a Contact, and its Expires
//      is more than MIN_SECURITY_TXT_DAYS away (refresh it yearly in a PR).
// DNS is asked of public resolvers, not the runner's, so a stale local cache
// can't hide a change. The baseline was recorded 2026-10-20 and re-checked
// 2026-10-28 (DMARC added that day; its rua report address added 2026-12-21);
// if Carl changes DNS on purpose, update
// BASELINE in the same PR. See docs/RUNBOOK.md → Monitoring.
// Run: node scripts/check-domain.mjs
import { Resolver } from "node:dns/promises";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";

export const DOMAIN = "kp-pto.org";
export const MIN_CERT_DAYS = 14;
export const MIN_SECURITY_TXT_DAYS = 30;

export const BASELINE = {
  A: ["185.199.108.153", "185.199.109.153", "185.199.110.153", "185.199.111.153"],
  AAAA: ["2606:50c0:8000::153", "2606:50c0:8001::153", "2606:50c0:8002::153", "2606:50c0:8003::153"],
  wwwCname: "original-carl.github.io",
  MX: ["1 smtp.google.com"],
  SPF: "v=spf1 include:_spf.google.com ~all",
  // Only checks that a DKIM key is published; Google can rotate the key itself.
  dkimPrefix: "v=DKIM1;",
  // At _dmarc. Aggregate reports go to the dmarc@ Workspace group (rua, added
  // 2026-12-21). Moving to p=quarantine is planned once those reports show
  // p=none running clean; change this in the same PR as the DNS change.
  DMARC: "v=DMARC1; p=none; rua=mailto:dmarc@kp-pto.org",
  pagesChallenge: "2e31216c0053eaec4710667307bb7d",
  // Added 2026-12-21. Only Let's Encrypt may issue certificates for kp-pto.org
  // (and, with no issuewild record, for *.kp-pto.org too). GitHub Pages gets
  // its certificate from Let's Encrypt, and GitHub's docs require this value
  // whenever a CAA record exists. Removing it fails this check, not the site.
  CAA: ['0 issue "letsencrypt.org"'],
  // At _smtp._tls (added 2026-12-21): TLS-RPT, daily reports from senders whose
  // encrypted delivery to @kp-pto.org failed. Same dmarc@ group as DMARC.
  tlsRpt: "v=TLSRPTv1; rua=mailto:dmarc@kp-pto.org",
};

const sameSet = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
const show = (list) => (list.length ? list.join(", ") : "(none)");

// observed: { A, AAAA, wwwCname, MX, apexTxt, dkimTxt, dmarcTxt, challengeTxt, CAA, tlsRptTxt }, each a
// list of strings (TXT records already joined from their chunks; CAA records as
// `<flags> <tag> "<value>"`).
export function compareDns(observed, baseline = BASELINE) {
  const errors = [];
  for (const type of ["A", "AAAA", "MX", "CAA"]) {
    if (!sameSet(observed[type], baseline[type])) {
      errors.push(`${type} for ${DOMAIN} is ${show(observed[type])}; expected ${baseline[type].join(", ")}`);
    }
  }
  if (!sameSet(observed.wwwCname, [baseline.wwwCname])) {
    errors.push(`www.${DOMAIN} CNAME is ${show(observed.wwwCname)}; expected ${baseline.wwwCname}`);
  }
  const spf = observed.apexTxt.filter((t) => t.startsWith("v=spf1"));
  if (!sameSet(spf, [baseline.SPF])) errors.push(`SPF for ${DOMAIN} is ${show(spf)}; expected "${baseline.SPF}"`);
  if (!observed.dkimTxt.some((t) => t.replace(/\s/g, "").startsWith(baseline.dkimPrefix))) {
    errors.push(`no DKIM key at google._domainkey.${DOMAIN}`);
  }
  const dmarc = observed.dmarcTxt.filter((t) => t.startsWith("v=DMARC1"));
  if (!sameSet(dmarc, [baseline.DMARC])) errors.push(`DMARC at _dmarc.${DOMAIN} is ${show(dmarc)}; expected "${baseline.DMARC}"`);
  const tlsRpt = observed.tlsRptTxt.filter((t) => t.startsWith("v=TLSRPTv1"));
  if (!sameSet(tlsRpt, [baseline.tlsRpt])) errors.push(`TLS-RPT at _smtp._tls.${DOMAIN} is ${show(tlsRpt)}; expected "${baseline.tlsRpt}"`);
  if (!observed.challengeTxt.includes(baseline.pagesChallenge)) {
    errors.push(`GitHub Pages verification TXT record (_github-pages-challenge-Original-Carl.${DOMAIN}) is ${show(observed.challengeTxt)}; expected ${baseline.pagesChallenge}`);
  }
  return errors;
}

export function checkRedirect(from, status, location, expected = `https://${DOMAIN}/`) {
  if (status === 301 || status === 308) {
    if (location === expected) return [];
    return [`${from} redirects to ${location}; expected ${expected}`];
  }
  return [`${from} answered ${status}; expected a permanent redirect to ${expected}`];
}

export function checkCert({ authorized, authorizationError, validTo }, now = new Date(), minDays = MIN_CERT_DAYS) {
  if (!authorized) return [`TLS certificate for ${DOMAIN} isn't trusted: ${authorizationError}`];
  const days = (new Date(validTo) - now) / 86_400_000;
  if (!(days > minDays)) return [`TLS certificate for ${DOMAIN} expires ${validTo} (${Math.floor(days)} days left; minimum ${minDays})`];
  return [];
}

// Node returns a CAA record as { critical, <tag>: value }, plus type: "CAA" in
// Node 24, e.g. { critical: 0, type: "CAA", issue: "letsencrypt.org" } →
// '0 issue "letsencrypt.org"'.
export function formatCaa(record) {
  const [tag, value] = Object.entries(record).find(([key]) => key !== "critical" && key !== "type") ?? ["?", ""];
  return `${record.critical} ${tag} "${value}"`;
}

// security.txt (RFC 9116): at least one Contact, and one Expires that's a
// valid date more than minDays away. Field names are case-insensitive.
export function checkSecurityTxt(text, now = new Date(), minDays = MIN_SECURITY_TXT_DAYS) {
  const fields = String(text).split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .map((line) => /^([A-Za-z-]+):\s*(.*?)\s*$/.exec(line))
    .filter(Boolean)
    .map(([, name, value]) => [name.toLowerCase(), value]);
  const errors = [];
  if (!fields.some(([name, value]) => name === "contact" && value)) errors.push("security.txt has no Contact");
  const expires = fields.filter(([name]) => name === "expires");
  if (expires.length !== 1) {
    errors.push(`security.txt needs exactly one Expires (found ${expires.length})`);
    return errors;
  }
  const date = new Date(expires[0][1]);
  if (Number.isNaN(date.getTime())) return [...errors, `security.txt Expires "${expires[0][1]}" isn't a date`];
  const daysLeft = Math.floor((date - now) / 86_400_000);
  if (daysLeft <= minDays) {
    errors.push(`security.txt expires ${expires[0][1]} (${daysLeft} days left); refresh Expires in .well-known/security.txt`);
  }
  return errors;
}

// ---------- CLI ----------

async function lookupDns() {
  const resolver = new Resolver({ timeout: 5000, tries: 3 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  // A missing record (ENODATA/ENOTFOUND) is an empty list; anything else is a real failure.
  const ask = (fn) => fn().catch((e) => (["ENODATA", "ENOTFOUND"].includes(e.code) ? [] : Promise.reject(e)));
  const txt = async (name) => (await ask(() => resolver.resolveTxt(name))).map((chunks) => chunks.join(""));
  return {
    A: await ask(() => resolver.resolve4(DOMAIN)),
    AAAA: await ask(() => resolver.resolve6(DOMAIN)),
    wwwCname: await ask(() => resolver.resolveCname(`www.${DOMAIN}`)),
    MX: (await ask(() => resolver.resolveMx(DOMAIN))).map((r) => `${r.priority} ${r.exchange}`),
    apexTxt: await txt(DOMAIN),
    dkimTxt: await txt(`google._domainkey.${DOMAIN}`),
    dmarcTxt: await txt(`_dmarc.${DOMAIN}`),
    challengeTxt: await txt(`_github-pages-challenge-Original-Carl.${DOMAIN}`),
    CAA: (await ask(() => resolver.resolveCaa(DOMAIN))).map(formatCaa),
    tlsRptTxt: await txt(`_smtp._tls.${DOMAIN}`),
  };
}

async function lookupSecurityTxt() {
  const url = `https://${DOMAIN}/.well-known/security.txt`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (res.status !== 200) return [`${url} answered ${res.status}; expected 200`];
  return checkSecurityTxt(await res.text());
}

async function lookupRedirect(from) {
  const res = await fetch(from, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  return checkRedirect(from, res.status, res.headers.get("location"));
}

// Verifies the certificate as browsers do: an untrusted one (expired, wrong
// name, bad chain) fails the connection, which main() reports as "TLS: …".
function lookupCert() {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: DOMAIN, port: 443, servername: DOMAIN }, () => {
      const { valid_to: validTo } = socket.getPeerCertificate();
      resolve({ authorized: socket.authorized, authorizationError: socket.authorizationError, validTo });
      socket.end();
    });
    socket.setTimeout(15_000, () => socket.destroy(new Error("TLS connection timed out")));
    socket.on("error", reject);
  });
}

async function main() {
  const errors = [];
  const step = async (name, fn) => {
    try {
      errors.push(...await fn());
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  };
  await step("DNS", async () => compareDns(await lookupDns()));
  for (const from of [`http://${DOMAIN}/`, `http://www.${DOMAIN}/`, `https://www.${DOMAIN}/`]) {
    await step(from, () => lookupRedirect(from));
  }
  let cert;
  await step("TLS", async () => checkCert(cert = await lookupCert()));
  await step("security.txt", lookupSecurityTxt);
  if (errors.length) {
    process.stderr.write(`Domain check failed (${errors.length}):\n${errors.map((e) => `  - ${e}`).join("\n")}\n`);
    process.exit(1);
  }
  process.stdout.write(`Domain check passed: DNS matches the baseline, redirects go to https://${DOMAIN}/, TLS certificate valid until ${cert.validTo}, security.txt current.\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
