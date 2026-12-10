"use strict";
/* Shared encryption helpers + voting + admin logic. No external libraries. */
const ITER = 600000, POINTS = [50, 30, 15, 5], ORD = ["1st", "2nd", "3rd", "4th"];
const enc = new TextEncoder(), dec = new TextDecoder();
const $ = id => document.getElementById(id);
const b64 = buf => { let s = ""; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const rand = n => crypto.getRandomValues(new Uint8Array(n));

async function passKey(password, salt) {
  const base = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt: unb64(salt), iterations: ITER, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function seal(key, obj) {
  const iv = rand(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(obj)));
  return { iv: b64(iv), ct: b64(ct) };
}
async function unseal(key, box) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv) }, key, unb64(box.ct));
  return JSON.parse(dec.decode(pt));
}
const RSA = { name: "RSA-OAEP", hash: "SHA-256" };
const EC = { name: "ECDSA", namedCurve: "P-256" }, SIG = { name: "ECDSA", hash: "SHA-256" };

async function ballotId(code) {
  const h = await crypto.subtle.digest("SHA-256", enc.encode(code));
  return Array.from(new Uint8Array(h).slice(0, 5), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
}
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;   // textContent only: no HTML injection
  if (cls) e.className = cls;
  return e;
}
function table(head, rows) {
  const t = el("table"), h = t.createTHead().insertRow(), body = t.createTBody();
  head.forEach(x => h.appendChild(el("th", x)));
  rows.forEach(r => { const tr = body.insertRow(); r.forEach(x => tr.appendChild(el("td", String(x)))); });
  return t;
}
function download(name, text) {
  const a = el("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
}

/* ---------- Voting ---------- */
async function voterLogin(password) {
  const C = window.ELECTION, key = await passKey(password.trim().toUpperCase(), C.voterSalt);
  for (const box of C.voters) { try { return await unseal(key, box); } catch (e) { /* not this slot */ } }
  return null;
}
async function makeBallot(v, ranking) {
  const C = window.ELECTION;
  const msg = JSON.stringify({ election: C.id, voter: v.index, ranking });
  const signKey = await crypto.subtle.importKey("jwk", v.signKey, EC, false, ["sign"]);
  const sig = b64(await crypto.subtle.sign(SIG, signKey, enc.encode(msg)));
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const box = await seal(aes, { msg, sig });
  const pub = await crypto.subtle.importKey("jwk", C.adminPublic, RSA, false, ["encrypt"]);
  box.k = b64(await crypto.subtle.encrypt(RSA, pub, await crypto.subtle.exportKey("raw", aes)));
  return "EV1." + btoa(JSON.stringify(box)) + ".END";
}

/* ---------- Counting ---------- */
async function adminLogin(password) {
  const C = window.ELECTION, data = await unseal(await passKey(password, C.adminSalt), C.admin);
  data.priv = await crypto.subtle.importKey("jwk", data.privateKey, RSA, false, ["decrypt"]);
  return data;
}
async function openBallot(A, code) {
  const C = window.ELECTION, box = JSON.parse(atob(code.slice(4, -4)));
  const raw = await crypto.subtle.decrypt(RSA, A.priv, unb64(box.k));
  const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  const { msg, sig } = await unseal(aes, box), m = JSON.parse(msg);
  if (m.election !== C.id || !Number.isInteger(m.voter) || !C.verify[m.voter]) throw new Error("wrong election");
  const vk = await crypto.subtle.importKey("jwk", C.verify[m.voter], EC, false, ["verify"]);
  if (!await crypto.subtle.verify(SIG, vk, unb64(sig), enc.encode(msg))) throw new Error("bad signature");
  const r = m.ranking;
  if (!Array.isArray(r) || r.length !== 4 || new Set(r).size !== 4 ||
      r.some(i => !Number.isInteger(i) || i < 0 || i > 4 || i === m.voter)) throw new Error("invalid ranking");
  return m;
}
async function count(A, text) {
  const codes = text.replace(/\s+/g, "").match(/EV1\.[A-Za-z0-9+/=]+\.END/g) || [];
  const ballots = {}, notes = [];
  for (let n = 0; n < codes.length; n++) {
    try {
      const m = await openBallot(A, codes[n]), old = ballots[m.voter];
      if (!old) ballots[m.voter] = { ranking: m.ranking, id: await ballotId(codes[n]) };
      else if (old.id !== await ballotId(codes[n]))
        notes.push("A second, different ballot from " + A.names[m.voter] + " was ignored (the first one entered is counted).");
    } catch (e) { notes.push("Code no. " + (n + 1) + " rejected: damaged, forged or from another election."); }
  }
  const rows = A.names.map((name, i) => ({ name, i, total: 0, places: [0, 0, 0, 0] }));
  Object.values(ballots).forEach(b => b.ranking.forEach((c, p) => { rows[c].total += POINTS[p]; rows[c].places[p]++; }));
  const cmp = (a, b) => b.total - a.total || b.places[0] - a.places[0] || b.places[1] - a.places[1] || b.places[2] - a.places[2];
  rows.sort(cmp);
  rows.forEach((r, k) => r.rank = k && cmp(rows[k - 1], r) === 0 ? rows[k - 1].rank : k + 1);
  return { rows, ballots, notes, cast: Object.keys(ballots).length };
}

/* ---------- Report ---------- */
const texEsc = s => String(s).replace(/[\\&%$#_{}~^]/g, c =>
  c === "\\" ? "\\textbackslash{}" : c === "~" ? "\\textasciitilde{}" : c === "^" ? "\\textasciicircum{}" : "\\" + c);
const status = R => R.cast === 5 ? "Final result: all 5 ballots counted" : "PROVISIONAL: " + R.cast + " of 5 ballots counted";
const winners = R => R.cast ? R.rows.filter(r => r.rank === 1).map(r => r.name).join(" and ") : "None";
const RULE = "Points per ballot: 1st = 50, 2nd = 30, 3rd = 15, 4th = 5. No self-voting. " +
  "Equal totals are separated by the number of 1st, then 2nd, then 3rd preferences.";

function makeTex(A, R, detail) {
  const tab = (spec, head, rows) => ["\\begin{center}", "\\begin{tabular}{" + spec + "}", "\\toprule",
    head.map(h => "\\textbf{" + texEsc(h) + "}").join(" & ") + " \\\\", "\\midrule",
    ...rows.map(r => r.map(texEsc).join(" & ") + " \\\\"), "\\bottomrule", "\\end{tabular}", "\\end{center}"];
  let L = ["\\documentclass[11pt,a4paper]{article}", "\\usepackage[utf8]{inputenc}", "\\usepackage[T1]{fontenc}",
    "\\usepackage[margin=2.3cm]{geometry}", "\\usepackage{booktabs}", "\\renewcommand{\\arraystretch}{1.35}",
    "\\begin{document}", "\\begin{center}", "{\\LARGE\\bfseries " + texEsc(A.title) + "}\\\\[6pt]",
    "{\\large Official Election Result}\\\\[4pt]", "\\today", "\\end{center}", "\\noindent\\rule{\\linewidth}{0.8pt}",
    "\\begin{center}", texEsc(status(R)) + "\\\\[8pt]",
    "{\\Large " + (R.cast === 5 ? "Elected" : "Leading") + ": \\textbf{" + texEsc(winners(R)) + "}}", "\\end{center}",
    ...tab("clccccr", ["Rank", "Candidate", ...ORD, "Points"], R.rows.map(r => [r.rank, r.name, ...r.places, r.total])),
    "\\noindent\\small " + texEsc(RULE), "\\subsection*{Ballot receipts}",
    ...tab("c", ["Receipt ID"], Object.values(R.ballots).map(b => [b.id]).sort())];
  if (detail) L = L.concat("\\subsection*{Confidential: individual ballots}",
    tab("lllll", ["Voter", ...ORD], Object.entries(R.ballots).map(([v, b]) => [A.names[v], ...b.ranking.map(i => A.names[i])])));
  return L.concat("\\vspace{2cm}", "\\noindent\\rule{6cm}{0.4pt}\\\\", "Returning Officer", "\\end{document}", "").join("\n");
}
function showReport(A, R, detail) {
  const box = $("report"); box.textContent = "";
  box.append(el("h1", A.title), el("p", "Official Election Result", "center"),
    el("p", new Date().toLocaleDateString("en-IN", { dateStyle: "long" }), "center"), el("hr"),
    el("p", status(R), "center"), el("h2", (R.cast === 5 ? "Elected: " : "Leading: ") + winners(R), "center"),
    table(["Rank", "Candidate", ...ORD, "Points"], R.rows.map(r => [r.rank, r.name, ...r.places, r.total])),
    el("p", RULE, "small"), el("h3", "Ballot receipts"),
    el("p", Object.values(R.ballots).map(b => b.id).sort().join("   ") || "None"));
  if (detail) box.append(el("h3", "Confidential: individual ballots"),
    table(["Voter", ...ORD], Object.entries(R.ballots).map(([v, b]) => [A.names[v], ...b.ranking.map(i => A.names[i])])));
  box.append(el("p", "______________________", "sign"), el("p", "Returning Officer"));
}

/* ---------- Page wiring (election.html only) ---------- */
function initPage() {
  if (!window.ELECTION) { $("notice").textContent = "The election has not been set up yet."; return; }
  let voter = null, admin = null, result = null, files = "";
  const tab = name => ["vote", "admin"].forEach(t => {
    $(t).hidden = t !== name; $("tab-" + t).classList.toggle("on", t === name); });
  $("tab-vote").onclick = () => tab("vote");
  $("tab-admin").onclick = () => tab("admin");
  const storeKey = () => "ballot-" + window.ELECTION.id + "-" + voter.index;
  const done = async code => {
    $("ballotForm").hidden = true; $("done").hidden = false;
    $("code").value = code; $("receipt").textContent = await ballotId(code);
  };

  $("voterForm").onsubmit = async e => {
    e.preventDefault(); $("voterMsg").textContent = "Checking...";
    voter = await voterLogin($("voterPass").value); $("voterPass").value = "";
    if (!voter) { $("voterMsg").textContent = "Wrong password."; return; }
    $("voterMsg").textContent = ""; $("voterForm").hidden = true;
    $("hello").textContent = voter.title + ": welcome, " + voter.names[voter.index];
    let saved = null; try { saved = localStorage.getItem(storeKey()); } catch (e) {}
    if (saved) return done(saved);
    const box = $("prefs"); box.textContent = "";
    ORD.forEach((o, p) => {
      const label = el("label", o + " preference (" + POINTS[p] + " points)"), s = el("select");
      s.required = true; s.add(new Option("Choose...", ""));
      voter.names.forEach((n, i) => { if (i !== voter.index) s.add(new Option(n, i)); });
      label.appendChild(s); box.appendChild(label);
    });
    $("ballotForm").hidden = false;
  };
  $("ballotForm").onsubmit = async e => {
    e.preventDefault();
    const picks = Array.from($("prefs").querySelectorAll("select"), s => Number(s.value));
    if (new Set(picks).size !== 4) { $("ballotMsg").textContent = "Choose a different candidate for each preference."; return; }
    const list = picks.map((i, p) => ORD[p] + ": " + voter.names[i]).join("\n");
    if (!confirm("You can vote only once.\n\n" + list + "\n\nSubmit?")) return;
    const code = await makeBallot(voter, picks);
    try { localStorage.setItem(storeKey(), code); } catch (e) {}
    done(code);
  };
  $("copy").onclick = () => navigator.clipboard.writeText($("code").value)
    .then(() => $("copy").textContent = "Copied", () => $("code").select());
  $("save").onclick = () => download("ballot-" + $("receipt").textContent + ".txt", $("code").value);

  $("adminForm").onsubmit = async e => {
    e.preventDefault(); $("adminMsg").textContent = "Checking...";
    try { admin = await adminLogin($("adminPass").value); }
    catch (e) { $("adminMsg").textContent = "Wrong password."; return; }
    $("adminPass").value = ""; $("adminMsg").textContent = "";
    $("adminForm").hidden = true; $("panel").hidden = false;
  };
  $("files").onchange = async () => files = (await Promise.all(Array.from($("files").files, f => f.text()))).join("\n");
  $("count").onclick = async () => {
    result = await count(admin, $("codes").value + "\n" + files);
    $("notes").textContent = "";
    $("notes").append(el("p", status(result)));
    const missing = admin.names.filter((n, i) => !result.ballots[i]);
    if (missing.length) $("notes").append(el("p", "Not yet received: " + missing.join(", ")));
    result.notes.forEach(n => $("notes").append(el("p", n, "warn")));
    showReport(admin, result, $("detail").checked); $("exports").hidden = false;
  };
  $("detail").onchange = () => result && showReport(admin, result, $("detail").checked);
  $("pdf").onclick = () => window.print();
  $("tex").onclick = () => download("election-result.tex", makeTex(admin, result, $("detail").checked));
  $("logout").onclick = () => location.reload();
}
if (typeof document !== "undefined" && document.getElementById("voterForm")) initPage();
