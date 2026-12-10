
"use strict";

/* =====================================================
   SHARED ENCRYPTION HELPERS + VOTING + ADMIN LOGIC
   ===================================================== */

const ITER = 600000;
const POINTS = [50, 30, 15, 5];
const ORD = ["1st", "2nd", "3rd", "4th"];

const enc = new TextEncoder();
const dec = new TextDecoder();

const $ = id => document.getElementById(id);

const b64 = buf => {
  let s = "";
  new Uint8Array(buf).forEach(b => {
    s += String.fromCharCode(b);
  });
  return btoa(s);
};

const unb64 = s =>
  Uint8Array.from(atob(s), c => c.charCodeAt(0));

const rand = n =>
  crypto.getRandomValues(new Uint8Array(n));


/* ---------- Password encryption ---------- */

async function passKey(password, salt) {

  const base = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: unb64(salt),
      iterations: ITER,
      hash: "SHA-256"
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}


async function seal(key, obj) {

  const iv = rand(12);

  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    enc.encode(JSON.stringify(obj))
  );

  return {
    iv: b64(iv),
    ct: b64(ct)
  };
}


async function unseal(key, box) {

  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(box.iv) },
    key,
    unb64(box.ct)
  );

  return JSON.parse(dec.decode(pt));
}


const RSA = {
  name: "RSA-OAEP",
  hash: "SHA-256"
};

const EC = {
  name: "ECDSA",
  namedCurve: "P-256"
};

const SIG = {
  name: "ECDSA",
  hash: "SHA-256"
};


/* ---------- Ballot receipt ID ---------- */

async function ballotId(code) {

  const h = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(code)
  );

  return Array.from(
    new Uint8Array(h).slice(0, 5),
    b => b.toString(16).padStart(2, "0")
  ).join("").toUpperCase();
}


/* ---------- HTML helpers ---------- */

function el(tag, text, cls) {

  const e = document.createElement(tag);

  if (text !== undefined) {
    e.textContent = text;
  }

  if (cls) {
    e.className = cls;
  }

  return e;
}


function table(head, rows) {

  const t = el("table");

  const h = t.createTHead().insertRow();
  const body = t.createTBody();

  head.forEach(x => {
    h.appendChild(el("th", x));
  });

  rows.forEach(r => {

    const tr = body.insertRow();

    r.forEach(x => {
      tr.appendChild(el("td", String(x)));
    });

  });

  return t;
}


function download(name, text) {

  const a = el("a");

  const url = URL.createObjectURL(
    new Blob([text], { type: "text/plain" })
  );

  a.href = url;
  a.download = name;

  document.body.appendChild(a);
  a.click();
  a.remove();

  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


/* =====================================================
   VOTING
   ===================================================== */


async function voterLogin(password) {

  const C = window.ELECTION;

  const key = await passKey(
    password.trim().toUpperCase(),
    C.voterSalt
  );

  for (const box of C.voters) {

    try {
      return await unseal(key, box);
    } catch (e) {
      // Try the next voter slot.
    }

  }

  return null;
}


async function makeBallot(v, ranking) {

  const C = window.ELECTION;

  const msg = JSON.stringify({
    election: C.id,
    voter: v.index,
    ranking
  });

  const signKey = await crypto.subtle.importKey(
    "jwk",
    v.signKey,
    EC,
    false,
    ["sign"]
  );

  const sig = b64(
    await crypto.subtle.sign(
      SIG,
      signKey,
      enc.encode(msg)
    )
  );

  const aes = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt"]
  );

  const box = await seal(aes, { msg, sig });

  const pub = await crypto.subtle.importKey(
    "jwk",
    C.adminPublic,
    RSA,
    false,
    ["encrypt"]
  );

  box.k = b64(
    await crypto.subtle.encrypt(
      RSA,
      pub,
      await crypto.subtle.exportKey("raw", aes)
    )
  );

  return "EV1." + btoa(JSON.stringify(box)) + ".END";
}


/* =====================================================
   ADMIN LOGIN AND BALLOT VERIFICATION
   ===================================================== */


async function adminLogin(password) {

  const C = window.ELECTION;

  const data = await unseal(
    await passKey(password, C.adminSalt),
    C.admin
  );

  data.priv = await crypto.subtle.importKey(
    "jwk",
    data.privateKey,
    RSA,
    false,
    ["decrypt"]
  );

  return data;
}


async function openBallot(A, code) {

  const C = window.ELECTION;

  if (!code.startsWith("EV1.") ||
      !code.endsWith(".END")) {
    throw new Error("Invalid ballot format");
  }

  const box = JSON.parse(
    atob(code.slice(4, -4))
  );

  const raw = await crypto.subtle.decrypt(
    RSA,
    A.priv,
    unb64(box.k)
  );

  const aes = await crypto.subtle.importKey(
    "raw",
    raw,
    "AES-GCM",
    false,
    ["decrypt"]
  );

  const { msg, sig } = await unseal(aes, box);

  const m = JSON.parse(msg);

  if (
    m.election !== C.id ||
    !Number.isInteger(m.voter) ||
    !C.verify[m.voter]
  ) {
    throw new Error("Wrong election");
  }

  const vk = await crypto.subtle.importKey(
    "jwk",
    C.verify[m.voter],
    EC,
    false,
    ["verify"]
  );

  if (
    !await crypto.subtle.verify(
      SIG,
      vk,
      unb64(sig),
      enc.encode(msg)
    )
  ) {
    throw new Error("Bad signature");
  }

  const r = m.ranking;

  if (
    !Array.isArray(r) ||
    r.length !== 4 ||
    new Set(r).size !== 4 ||
    r.some(i =>
      !Number.isInteger(i) ||
      i < 0 ||
      i >= A.names.length ||
      i === m.voter
    )
  ) {
    throw new Error("Invalid ranking");
  }

  return m;
}


/* =====================================================
   COUNTING + ADMIN BALLOT EXCLUSION
   ===================================================== */


async function count(A, text, excludeText = "") {

  const codes =
    text.replace(/\s+/g, "")
    .match(/EV1\.[A-Za-z0-9+/=]+\.END/g) || [];

  /* Receipt IDs entered by the administrator */

  const excluded = new Set(
    excludeText
      .toUpperCase()
      .split(/[\s,;]+/)
      .filter(Boolean)
  );

  const ballots = {};
  const notes = [];
  const matchedExcluded = new Set();

  /* Verify every submitted ballot */

  for (let n = 0; n < codes.length; n++) {

    try {

      const m = await openBallot(A, codes[n]);

      const id = await ballotId(codes[n]);

      /* Exclude selected mistaken ballots */

      if (excluded.has(id)) {

        matchedExcluded.add(id);

        notes.push(
          "Ballot " + id +
          " excluded by administrator."
        );

        continue;
      }

      const old = ballots[m.voter];

      if (!old) {

        ballots[m.voter] = {
          ranking: m.ranking,
          id
        };

      } else if (old.id !== id) {

        notes.push(
          "A second, different ballot from " +
          A.names[m.voter] +
          " was ignored. The first valid ballot entered is counted."
        );

      }

    } catch (e) {

      notes.push(
        "Code no. " + (n + 1) +
        " rejected: damaged, forged or from another election."
      );

    }

  }

  /* Warn about unmatched exclusion IDs */

  excluded.forEach(id => {

    if (!matchedExcluded.has(id)) {

      notes.push(
        "Exclusion ID " + id +
        " was not found among the supplied valid ballots."
      );

    }

  });


  /* Create candidate result rows */

  const rows = A.names.map((name, i) => ({

    name,
    i,
    total: 0,

    // Number of votes received at each preference
    places: [0, 0, 0, 0],

    // Points earned from each preference
    points: [0, 0, 0, 0],

    percentage: 0

  }));


  /* Calculate points */

  Object.values(ballots).forEach(b => {

    b.ranking.forEach((candidate, p) => {

      rows[candidate].places[p]++;

      rows[candidate].points[p] += POINTS[p];

      rows[candidate].total += POINTS[p];

    });

  });


  /* Total points for percentage calculation */

  const totalPoints = rows.reduce(
    (sum, r) => sum + r.total,
    0
  );

  rows.forEach(r => {

    r.percentage = totalPoints
      ? 100 * r.total / totalPoints
      : 0;

  });


  /* Ranking and tie-breaking */

  const cmp = (a, b) =>

    b.total - a.total ||

    b.places[0] - a.places[0] ||

    b.places[1] - a.places[1] ||

    b.places[2] - a.places[2];


  rows.sort(cmp);

  rows.forEach((r, k) => {

    r.rank = k &&
      cmp(rows[k - 1], r) === 0
      ? rows[k - 1].rank
      : k + 1;

  });


  return {

    rows,
    ballots,
    notes,

    cast: Object.keys(ballots).length,

    totalPoints

  };

}


/* =====================================================
   REPORT HELPERS
   ===================================================== */


const texEsc = s =>

  String(s).replace(/[\\&%$#_{}~^]/g, c =>

    c === "\\"
      ? "\\textbackslash{}"

      : c === "~"
      ? "\\textasciitilde{}"

      : c === "^"
      ? "\\textasciicircum{}"

      : "\\" + c

  );


const status = R =>

  R.cast === 5
    ? "Final result: all 5 ballots counted"
    : "PROVISIONAL: " + R.cast + " of 5 ballots counted";


const winners = R =>

  R.cast
    ? R.rows
        .filter(r => r.rank === 1)
        .map(r => r.name)
        .join(" and ")
    : "None";


const RULE =

  "Points per ballot: 1st = 50, 2nd = 30, " +
  "3rd = 15, 4th = 5. No self-voting. " +
  "Equal totals are separated by the number " +
  "of 1st, then 2nd, then 3rd preferences.";


/* =====================================================
   PIE CHART GENERATOR
   ===================================================== */


function makePie(title, items) {

  const wrap = el("div");

  wrap.className = "pie-section";

  wrap.appendChild(el("h3", title));

  const colors = [

    "#2563eb",
    "#dc2626",
    "#16a34a",
    "#d97706",
    "#9333ea",
    "#0891b2",
    "#db2777"

  ];

  const total = items.reduce(
    (s, x) => s + x.value,
    0
  );


  const chart = el("div");

  chart.className = "pie-chart";

  chart.style.width = "190px";
  chart.style.height = "190px";
  chart.style.borderRadius = "50%";
  chart.style.margin = "15px auto";

  if (total > 0) {

    let current = 0;

    const segments = items.map((x, i) => {

      const start = current;

      current += x.value / total * 100;

      return (
        colors[i % colors.length] +
        " " + start + "% " + current + "%"
      );

    });

    chart.style.background =
      "conic-gradient(" + segments.join(",") + ")";

  } else {

    chart.style.background = "#dddddd";

  }

  wrap.appendChild(chart);


  /* Chart legend */

  items.forEach((x, i) => {

    const line = el("p");

    line.className = "pie-legend";

    const swatch = el("span");

    swatch.style.display = "inline-block";
    swatch.style.width = "12px";
    swatch.style.height = "12px";
    swatch.style.marginRight = "8px";
    swatch.style.background =
      colors[i % colors.length];

    line.appendChild(swatch);

    line.appendChild(
      document.createTextNode(

        x.name + ": " +
        x.value + " points (" +

        (
          total
            ? (100 * x.value / total).toFixed(2)
            : "0.00"
        ) +

        "%)"

      )
    );

    wrap.appendChild(line);

  });

  return wrap;

}


/* =====================================================
   LATEX REPORT
   ===================================================== */


function makeTex(A, R, detail) {

  const tab = (spec, head, rows) => [

    "\\begin{center}",

    "\\begin{tabular}{" + spec + "}",

    "\\toprule",

    head.map(h =>
      "\\textbf{" + texEsc(h) + "}"
    ).join(" & ") + " \\\\",

    "\\midrule",

    ...rows.map(r =>
      r.map(texEsc).join(" & ") + " \\\\"
    ),

    "\\bottomrule",

    "\\end{tabular}",

    "\\end{center}"

  ];


  const candidateRows = R.rows.map(r => [

    r.rank,
    r.name,

    r.places[0],
    r.points[0],

    r.places[1],
    r.points[1],

    r.places[2],
    r.points[2],

    r.places[3],
    r.points[3],

    r.total,
    r.percentage.toFixed(2) + "\\%"

  ]);


  const prefRows = POINTS.map((p, i) => {

    const points = R.rows.reduce(
      (sum, r) => sum + r.points[i],
      0
    );

    return [

      ORD[i],
      p,
      points,
      R.totalPoints
        ? (100 * points / R.totalPoints).toFixed(2) + "\\%"
        : "0.00\\%"

    ];

  });


  let L = [

    "\\documentclass[11pt,a4paper]{article}",

    "\\usepackage[utf8]{inputenc}",

    "\\usepackage[T1]{fontenc}",

    "\\usepackage[margin=2cm]{geometry}",

    "\\usepackage{booktabs}",

    "\\usepackage{array}",

    "\\usepackage{longtable}",

    "\\usepackage{pgf-pie}",

    "\\renewcommand{\\arraystretch}{1.3}",

    "\\begin{document}",

    "\\begin{center}",

    "{\\LARGE\\bfseries " +
      texEsc(A.title) + "}\\\\[6pt]",

    "{\\large Official Election Result}\\\\[4pt]",

    "\\today",

    "\\end{center}",

    "\\noindent\\rule{\\linewidth}{0.8pt}",

    "\\begin{center}",

    texEsc(status(R)) + "\\\\[8pt]",

    "{\\Large " +

      (R.cast === 5 ? "Elected" : "Leading") +

      ": \\textbf{" + texEsc(winners(R)) + "}}",

    "\\end{center}",

    "\\section*{Candidate-wise Results}",

    "\\small",

    ...tab(

      "clrrrrrrrrrr",

      [
        "Rank",
        "Candidate",
        "1st N",
        "1st P",
        "2nd N",
        "2nd P",
        "3rd N",
        "3rd P",
        "4th N",
        "4th P",
        "Total",
        "Share"
      ],

      candidateRows

    ),

    "\\normalsize",

    "\\noindent\\small N = number of votes; P = points earned.",

    "\\section*{Preference-wise Contribution}",

    ...tab(

      "lrrr",

      [
        "Preference",
        "Points per vote",
        "Total points",
        "Share"
      ],

      prefRows

    ),

    "\\section*{Candidate-wise Points Distribution}",

    "\\begin{center}",

    "\\begin{tikzpicture}",

    "\\pie{ " +

      R.rows.map(r =>
        r.total + "/" + texEsc(r.name)
      ).join(",") +

    " }",

    "\\end{tikzpicture}",

    "\\end{center}",

    "\\section*{Preference-wise Points Distribution}",

    "\\begin{center}",

    "\\begin{tikzpicture}",

    "\\pie{ " +

      prefRows.map(r =>
        r[2] + "/" + r[0]
      ).join(",") +

    " }",

    "\\end{tikzpicture}",

    "\\end{center}",

    "\\noindent\\small " + texEsc(RULE),

    "\\subsection*{Ballot receipts}",

    ...tab(

      "c",

      ["Receipt ID"],

      Object.values(R.ballots)
        .map(b => [b.id])
        .sort()

    )

  ];


  if (detail) {

    L = L.concat(

      "\\subsection*{Confidential: individual ballots}",

      tab(

        "lllll",

        ["Voter", ...ORD],

        Object.entries(R.ballots).map(
          ([v, b]) => [

            A.names[v],

            ...b.ranking.map(i => A.names[i])

          ]
        )

      )

    );

  }


  return L.concat(

    "\\vspace{2cm}",

    "\\noindent\\rule{6cm}{0.4pt}\\\\",

    "Returning Officer",

    "\\end{document}",

    ""

  ).join("\n");

}


/* =====================================================
   DISPLAY REPORT
   ===================================================== */


function showReport(A, R, detail) {

  const box = $("report");

  box.textContent = "";


  /* Header */

  box.append(

    el("h1", A.title),

    el("p", "Official Election Result", "center"),

    el(

      "p",

      new Date().toLocaleDateString(
        "en-IN",
        { dateStyle: "long" }
      ),

      "center"

    ),

    el("hr"),

    el("p", status(R), "center"),

    el(

      "h2",

      (R.cast === 5 ? "Elected: " : "Leading: ") +
      winners(R),

      "center"

    )

  );


  /* Detailed candidate table */

  const candidateRows = R.rows.map(r => [

    r.rank,
    r.name,

    r.places[0],
    r.points[0],

    r.places[1],
    r.points[1],

    r.places[2],
    r.points[2],

    r.places[3],
    r.points[3],

    r.total,

    r.percentage.toFixed(2) + "%"

  ]);


  box.append(

    el("h3", "Candidate-wise Results"),

    table(

      [
        "Rank",
        "Candidate",
        "1st Votes",
        "1st Points",
        "2nd Votes",
        "2nd Points",
        "3rd Votes",
        "3rd Points",
        "4th Votes",
        "4th Points",
        "Total Points",
        "Points %"
      ],

      candidateRows

    )

  );


  /* Preference contribution table */

  const preferenceRows = POINTS.map((p, i) => {

    const votes = R.rows.reduce(
      (sum, r) => sum + r.places[i],
      0
    );

    const points = R.rows.reduce(
      (sum, r) => sum + r.points[i],
      0
    );

    return [

      ORD[i] + " preference",

      p,

      votes,

      points,

      R.totalPoints
        ? (100 * points / R.totalPoints).toFixed(2) + "%"
        : "0.00%"

    ];

  });


  box.append(

    el("h3", "Preference-wise Contribution"),

    table(

      [
        "Preference",
        "Points per Vote",
        "Votes Received",
        "Total Points",
        "Contribution %"
      ],

      preferenceRows

    )

  );


  /* Pie charts */

  const candidatePoints = R.rows.map(r => ({

    name: r.name,
    value: r.total

  }));


  const preferencePoints = POINTS.map((p, i) => ({

    name: ORD[i] + " preference",

    value: R.rows.reduce(
      (sum, r) => sum + r.points[i],
      0
    )

  }));


  box.append(

    makePie(
      "Candidate-wise Share of Total Points",
      candidatePoints
    ),

    makePie(
      "Preference-wise Contribution",
      preferencePoints
    )

  );


  /* Rules */

  box.append(

    el("p", RULE, "small"),

    el("h3", "Ballot Receipts"),

    el(

      "p",

      Object.values(R.ballots)
        .map(b => b.id)
        .sort()
        .join("   ") || "None"

    )

  );


  /* Confidential section */

  if (detail) {

    box.append(

      el(
        "h3",
        "Confidential: Individual Ballots"
      ),

      table(

        ["Voter", ...ORD],

        Object.entries(R.ballots).map(
          ([v, b]) => [

            A.names[v],

            ...b.ranking.map(i => A.names[i])

          ]
        )

      )

    );

  }


  /* Signature */

  box.append(

    el("p", "______________________", "sign"),

    el("p", "Returning Officer")

  );

}


/* =====================================================
   PAGE WIRING
   election.html only
   ===================================================== */


function initPage() {

  if (!window.ELECTION) {

    $("notice").textContent =
      "The election has not been set up yet.";

    return;

  }


  let voter = null;
  let admin = null;
  let result = null;
  let files = "";


  /* Navigation */

  const tab = name => {

    ["vote", "admin"].forEach(t => {

      $(t).hidden = t !== name;

      $("tab-" + t).classList.toggle(
        "on",
        t === name
      );

    });

  };


  $("tab-vote").onclick = () => tab("vote");

  $("tab-admin").onclick = () => tab("admin");


  /* Voter storage key */

  const storeKey = () =>

    "ballot-" +
    window.ELECTION.id +
    "-" +
    voter.index;


  /* Display submitted ballot */

  const done = async code => {

    $("ballotForm").hidden = true;

    $("done").hidden = false;

    $("code").value = code;

    $("receipt").textContent =
      await ballotId(code);

  };


  /* =================================================
     VOTER LOGIN
     ================================================= */


  $("voterForm").onsubmit = async e => {

    e.preventDefault();

    $("voterMsg").textContent = "Checking...";

    try {

      voter = await voterLogin(
        $("voterPass").value
      );

    } catch (err) {

      voter = null;

    }

    $("voterPass").value = "";


    if (!voter) {

      $("voterMsg").textContent = "Wrong password.";

      return;

    }


    $("voterMsg").textContent = "";

    $("voterForm").hidden = true;


    $("hello").textContent =

      voter.title +
      ": welcome, " +
      voter.names[voter.index];


    let saved = null;

    try {

      saved = localStorage.getItem(storeKey());

    } catch (e) {}


    if (saved) {

      return done(saved);

    }


    /* Preference selection */

    const box = $("prefs");

    box.textContent = "";


    ORD.forEach((o, p) => {

      const label = el(
        "label",
        o + " preference (" +
        POINTS[p] + " points)"
      );

      const s = el("select");

      s.required = true;

      s.add(new Option("Choose...", ""));


      voter.names.forEach((n, i) => {

        if (i !== voter.index) {

          s.add(new Option(n, i));

        }

      });


      label.appendChild(s);

      box.appendChild(label);

    });


    $("ballotForm").hidden = false;

  };


  /* =================================================
     BALLOT SUBMISSION
     ================================================= */


  $("ballotForm").onsubmit = async e => {

    e.preventDefault();

    const picks = Array.from(

      $("prefs").querySelectorAll("select"),

      s => Number(s.value)

    );


    if (new Set(picks).size !== 4) {

      $("ballotMsg").textContent =
        "Choose a different candidate for each preference.";

      return;

    }


    const list = picks.map(
      (i, p) => ORD[p] + ": " + voter.names[i]
    ).join("\n");


    if (!confirm(

      "You can vote only once.\n\n" +

      list +

      "\n\nSubmit?"

    )) {

      return;

    }


    try {

      const code = await makeBallot(
        voter,
        picks
      );

      try {

        localStorage.setItem(
          storeKey(),
          code
        );

      } catch (e) {}


      await done(code);

    } catch (err) {

      $("ballotMsg").textContent =
        "Ballot generation failed. Please try again.";

    }

  };


  /* Copy ballot */

  $("copy").onclick = () => {

    navigator.clipboard.writeText(
      $("code").value
    ).then(

      () => $("copy").textContent = "Copied",

      () => $("code").select()

    );

  };


  /* Save ballot */

  $("save").onclick = () => {

    download(

      "ballot-" +
      $("receipt").textContent +
      ".txt",

      $("code").value

    );

  };


  /* =================================================
     ADMIN LOGIN
     ================================================= */


  $("adminForm").onsubmit = async e => {

    e.preventDefault();

    $("adminMsg").textContent = "Checking...";


    try {

      admin = await adminLogin(
        $("adminPass").value
      );

    } catch (err) {

      $("adminMsg").textContent = "Wrong password.";

      return;

    }


    $("adminPass").value = "";

    $("adminMsg").textContent = "";

    $("adminForm").hidden = true;

    $("panel").hidden = false;

  };


  /* =================================================
     BALLOT FILE UPLOAD
     ================================================= */


  $("files").onchange = async () => {

    files = (

      await Promise.all(

        Array.from(
          $("files").files,
          f => f.text()
        )

      )

    ).join("\n");

  };


  /* =================================================
     COUNT BALLOTS
     ================================================= */


  $("count").onclick = async () => {

    $("count").disabled = true;

    $("count").textContent = "Counting...";


    try {

      result = await count(

        admin,

        $("codes").value + "\n" + files,

        $("exclude")
          ? $("exclude").value
          : ""

      );


      $("notes").textContent = "";


      $("notes").append(

        el("p", status(result))

      );


      /* Missing voters */

      const missing = admin.names.filter(
        (n, i) => !result.ballots[i]
      );


      if (missing.length) {

        $("notes").append(

          el(
            "p",
            "Not yet received: " +
            missing.join(", ")
          )

        );

      }


      /* Warnings */

      result.notes.forEach(n => {

        $("notes").append(
          el("p", n, "warn")
        );

      });


      /* Report */

      showReport(

        admin,

        result,

        $("detail").checked

      );


      $("exports").hidden = false;


    } catch (err) {

      $("notes").textContent =
        "Counting failed: " + err.message;

    } finally {

      $("count").disabled = false;

      $("count").textContent = "Count Ballots";

    }

  };


  /* =================================================
     UPDATE CONFIDENTIAL REPORT
     ================================================= */


  $("detail").onchange = () => {

    if (result) {

      showReport(
        admin,
        result,
        $("detail").checked
      );

    }

  };


  /* =================================================
     PDF EXPORT
     ================================================= */


  $("pdf").onclick = () => {

    if (!result) {

      alert("Please count the ballots first.");

      return;

    }

    window.print();

  };


  /* =================================================
     LATEX EXPORT
     ================================================= */


  $("tex").onclick = () => {

    if (!result) {

      alert("Please count the ballots first.");

      return;

    }

    download(

      "election-result.tex",

      makeTex(
        admin,
        result,
        $("detail").checked
      )

    );

  };


  /* =================================================
     ADMIN LOGOUT
     ================================================= */


  $("logout").onclick = () => {

    location.reload();

  };

}


if (
  typeof document !== "undefined" &&
  document.getElementById("voterForm")
) {

  initPage();

}
