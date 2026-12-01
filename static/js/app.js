/** CareLink Telemedicine SPA */

import { I18N } from "./i18n.js";
import { apiFetch, setToken } from "./api.js";
import { endCall, startCallView } from "./webrtc.js";

const $ = (s) => document.querySelector(s);
const E = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );

const SPECS = ["General Medicine", "Cardiology", "Dermatology", "Pediatrics", "Psychiatry", "Gynecology", "Orthopedics", "ENT"];
const QUALS = ["MBBS", "MBBS + MD/MS", "MBBS + DNB", "BDS", "BAMS", "BHMS", "MD (Specialist)", "DM / MCh (Super-specialist)"];
const MEDICAL_COUNCILS = ["Karnataka Medical Council", "Maharashtra Medical Council", "Delhi Medical Council", "Tamil Nadu Medical Council", "NMC"];
const REG_NO_PATTERN = /^[A-Z]{3}[0-9]{5,6}$/;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

let lang = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("carelink_lang") || '"en"');
    return I18N[saved] ? saved : "en";
  } catch {
    return "en";
  }
})();
document.documentElement.lang = lang;

const t = (k, vars = {}) => {
  const dict = I18N[lang] || I18N.en;
  let text = dict[k] ?? I18N.en[k] ?? k;
  for (const [key, val] of Object.entries(vars)) {
    text = text.replaceAll(`{${key}}`, val);
  }
  return text;
};
const tSpec = (s) => (I18N[lang]?.specs && I18N[lang].specs[s]) || (I18N.en.specs && I18N.en.specs[s]) || s;
const tDay = (i) => (I18N[lang]?.days && I18N[lang].days[i]) || DAYS[i];
const tStatus = (s) => (I18N[lang]?.statuses && I18N[lang].statuses[s]) || s;
const tRole = (r) => (I18N[lang]?.roles && I18N[lang].roles[r]) || r;

const toast = (m) => {
  const tEl = $("#toast");
  tEl.textContent = m;
  tEl.classList.add("on");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => tEl.classList.remove("on"), 2600);
};

const doctorRegNo = (d) => d?.regNo || d?.lic || "Not provided";
const doctorCouncil = (d) => d?.council || "Council not recorded";
const doctorIsApproved = (d) => d?.status === "APPROVED";
const doctorIdentityLine = (d) => {
  const raw = d?.doctorName || d?.name || "Doctor";
  const name = /^dr\.?\s/i.test(raw) ? raw : `Dr. ${raw}`;
  return `${name} | Reg No: ${d?.doctorRegNo || doctorRegNo(d)} (${d?.doctorCouncil || doctorCouncil(d)})`;
};

function avatarImg(u, sz = 40) {
  if (u?.photo) {
    return `<img src="${E(u.photo)}" alt="${E(u.name)}" class="avatar" style="width:${sz}px;height:${sz}px;min-width:${sz}px">`;
  }
  const initial = E((u?.name || "U").replace(/^Dr\.?\s*/i, "").trim()[0] || "U");
  return `<span class="avatar-ph" style="width:${sz}px;height:${sz}px;min-width:${sz}px;font-size:${Math.round(sz * 0.42)}px">${initial}</span>`;
}

function compressImageToBlob(file, maxW, maxH) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const cv = document.createElement("canvas");
        let w = img.width;
        let h = img.height;
        if (w > h) {
          if (w > maxW) { h = Math.round((h * maxW) / w); w = maxW; }
        } else {
          if (h > maxH) { w = Math.round((w * maxH) / h); h = maxH; }
        }
        cv.width = w;
        cv.height = h;
        cv.getContext("2d").drawImage(img, 0, 0, w, h);
        cv.toBlob((blob) => {
          if (!blob) return reject(new Error("Could not process image."));
          resolve({ blob, dataUrl: cv.toDataURL("image/jpeg", 0.85) });
        }, "image/jpeg", 0.85);
      };
      img.onerror = () => reject(new Error("Invalid image file."));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error("Could not read file."));
    reader.readAsDataURL(file);
  });
}

let currentUser = null;
let tab = { role: "patient", mode: "login" };
let currentView = { name: "home" };
let filterSpec = "";
let regPhotoBlob = null;
let regPhotoPreview = "";

function setView(name, extra = {}) {
  currentView = { name, ...extra };
}

function nav() {
  const s = $("#langSel");
  if (s) s.value = lang;
  const n = $("#nav");
  if (currentUser) {
    n.innerHTML = `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><button class="btn alt sm" id="hospitalFinderBtn">🏥 Hospitals</button>${avatarImg(currentUser, 28)}<span class="meta">${E(currentUser.name)} · ${tRole(currentUser.role)}</span> <button class="btn alt sm" id="logoutBtn">${t("logout")}</button></div>`;
    $("#hospitalFinderBtn").onclick = () => { window.location.href = "/static/hospital-finder.html"; };
    $("#logoutBtn").onclick = logout;
  } else {
    n.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn alt sm" id="hospitalFinderBtn">🏥 Hospitals</button><button class="btn alt sm" id="navLoginBtn">${t("login")}</button></div>`;
    $("#hospitalFinderBtn").onclick = () => { window.location.href = "/static/hospital-finder.html"; };
    $("#navLoginBtn").onclick = () => go("auth", "login");
  }
}

async function logout() {
  try {
    await apiFetch("/api/auth/logout", { method: "POST" });
  } catch {}
  setToken("");
  currentUser = null;
  go();
  toast(t("toast_logged_out"));
}

function setLang(val) {
  lang = I18N[val] ? val : "en";
  try { localStorage.setItem("carelink_lang", JSON.stringify(lang)); } catch {}
  document.documentElement.lang = lang;
  nav();
  if (currentView.name === "profile") profile(currentView.email);
  else if (currentView.name === "docProfile") docProfile(currentView.email);
  else if (currentView.name === "rxView") rxView(currentView.id);
  else if (currentView.name === "auth") authView();
  else if (currentView.name !== "callView") go();
}

async function go(v, mode, role) {
  endCall();
  if (role) tab.role = role;
  if (mode) tab.mode = mode;
  nav();
  if (currentUser) {
    if (currentUser.role === "admin") { setView("admin"); return adminDash(); }
    if (currentUser.role === "doctor") { setView("doctor"); return docDash(); }
    setView("patient");
    return patDash();
  }
  if (v === "auth") { setView("auth"); return authView(); }
  setView("home");
  return home();
}

/* Home */
async function home() {
  let docs = [];
  try {
    const res = await apiFetch("/api/doctors");
    docs = (res.doctors || []).slice(0, 3);
  } catch {}

  $("#app").innerHTML = `
    <section class="hero">
      <div>
        <h1>${t("hero_title")}</h1>
        <p>${t("hero_desc")}</p>
        <div class="cta">
          <button class="btn" id="heroRegPat">✚ ${t("reg_patient")}</button>
          <button class="btn alt" id="heroRegDoc">＋ ${t("join_doctor")}</button>
          <button class="btn alt sm" id="heroAdmDemo">Admin verification demo</button>
        </div>
        <p class="hint" style="margin-top:16px">${t("already_reg")} <a href="#" id="heroLoginLink" style="color:var(--pri);font-weight:700">${t("login")} →</a></p>
      </div>
      <div class="live">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:13px">
          <span style="font-size:25px">🩺</span>
          <div><h3 style="margin:0">${t("docs_avail_now")}</h3><span class="meta">Care from verified professionals</span></div>
        </div>
        ${docs.length ? docs.map((d) => `
          <div class="row">
            <div style="display:flex;align-items:center;gap:10px;min-width:0">
              ${avatarImg(d, 44)}
              <span><b>${E(d.name)} <span class="verified-badge">✓ Verified</span></b><br><span class="meta">${E(d.degree)} · Reg No: ${E(doctorRegNo(d))}</span></span>
            </div>
            <span class="meta">${tSpec(d.spec)}</span>
          </div>`).join("") : `<div class="empty">Verified doctor profiles will appear here once approved.</div>`}
        <div style="margin-top:14px;padding:12px 14px;background:var(--soft);border-radius:12px;color:var(--pri);font-size:13px">🔒 Your care journey starts with a verified profile.</div>
      </div>
    </section>
    <section class="home-extra" aria-label="CareLink benefits">
      <article class="home-feature"><div class="feature-icon">🛡️</div><h3>Verified medical profiles</h3><p>View doctor qualifications and registration details before booking a consultation.</p></article>
      <article class="home-feature"><div class="feature-icon">📅</div><h3>Simple appointment booking</h3><p>Choose a suitable date and available time slot for your online consultation.</p></article>
      <article class="home-feature"><div class="feature-icon">💻</div><h3>Connect from home</h3><p>Meet your doctor through a video consultation without travelling to a clinic.</p></article>
    </section>
    <section class="home-gallery" aria-label="CareLink healthcare photos">
      <div class="home-gallery-head"><div><h2>Care that brings us closer</h2><p>A more connected way to access healthcare.</p></div></div>
      <div class="gallery-grid">
        <div class="gallery-photo"><img src="https://images.unsplash.com/photo-1559839734-2b71ea197ec2?auto=format&fit=crop&w=1000&q=85" alt="Doctor in a medical coat" loading="lazy"><span>Trusted medical guidance</span></div>
        <div class="gallery-photo"><img src="https://images.unsplash.com/photo-1576091160399-112ba8d25d1d?auto=format&fit=crop&w=800&q=85" alt="Healthcare professional using a digital tablet" loading="lazy"><span>Digital healthcare</span></div>
        <div class="gallery-photo"><img src="https://images.unsplash.com/photo-1584515933487-779824d29309?auto=format&fit=crop&w=800&q=85" alt="Doctor speaking with a patient" loading="lazy"><span>Patient-first support</span></div>
        <div class="gallery-photo"><img src="https://images.unsplash.com/photo-1584982751601-97dcc096659c?auto=format&fit=crop&w=800&q=85" alt="Medical team working together" loading="lazy"><span>Connected care</span></div>
      </div>
    </section>
    <section class="about-section" id="about-us">
      <div class="about-image"><img src="https://images.unsplash.com/photo-1579684385127-1ef15d508118?auto=format&fit=crop&w=1000&q=85" alt="Healthcare professional in a consultation setting" loading="lazy"></div>
      <div class="about-copy">
        <div class="eyebrow">ABOUT CARELINK</div>
        <h2>Healthcare, made more accessible.</h2>
        <p>CareLink is a telemedicine platform designed to make connecting with healthcare professionals simpler. Patients can create an account, explore verified doctor profiles, book an appointment and attend an online consultation.</p>
        <p>Our goal is to make the first steps towards care more convenient, clear and accessible — wherever you are.</p>
        <div class="about-points"><span>✓ Verified profiles</span><span>✓ Easy booking</span><span>✓ Online consultations</span></div>
      </div>
    </section>
    <section class="home-band">
      <div><h2>Healthcare, made more accessible.</h2><p>CareLink brings patients and verified doctors together in one simple online experience — from registration to consultation.</p></div>
      <div class="band-steps"><div class="band-step"><b>01</b><span>Create your account</span></div><div class="band-step"><b>02</b><span>Choose your doctor</span></div><div class="band-step"><b>03</b><span>Meet online</span></div></div>
    </section>
    <div class="home-foot">CareLink · Connected care, closer to you</div>
  `;

  $("#heroRegPat").onclick = () => go("auth", "register", "patient");
  $("#heroRegDoc").onclick = () => go("auth", "register", "doctor");
  $("#heroAdmDemo").onclick = () => go("auth", "login", "admin");
  $("#heroLoginLink").onclick = (e) => { e.preventDefault(); go("auth", "login"); };
}

/* Hours Helpers */
const hrs = (d) => d?.hours || { days: [1, 2, 3, 4, 5, 6], start: "09:00", end: "17:00" };
const hrsTxt = (d) => {
  const h = hrs(d);
  return h.days.map((i) => tDay(i)).join(", ") + " · " + h.start + "–" + h.end;
};
function slotsFor(d, dt) {
  const h = hrs(d);
  if (!h.days.includes(new Date(dt + "T00:00").getDay())) return [];
  const tr = (x) => +x.slice(0, 2) * 60 + +x.slice(3);
  const out = [];
  for (let m = tr(h.start); m + 30 <= tr(h.end); m += 30) {
    out.push(String((m / 60) | 0).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0"));
  }
  return out;
}
const hoursFields = (h) => `
  <label>${t("working_days")}</label>
  <div class="slots">${DAYS.map((n, i) => `<label><input type="checkbox" name="wd" value="${i}" ${h.days.includes(i) ? "checked" : ""}><span>${tDay(i)}</span></label>`).join("")}</div>
  <div class="two">
    <div><label for="hs">${t("start_time")}</label><input id="hs" type="time" value="${h.start}" required></div>
    <div><label for="he">${t("end_time")}</label><input id="he" type="time" value="${h.end}" required></div>
  </div>
`;
const readHours = () => {
  const days = [...document.querySelectorAll('input[name="wd"]:checked')].map((x) => +x.value);
  const start = $("#hs").value;
  const end = $("#he").value;
  return days.length && start && end && start < end ? { days, start, end } : null;
};

/* Auth */
function authView() {
  const { role, mode } = tab;
  const doc = role === "doctor";
  const adm = role === "admin";
  const reg = mode === "register" && !adm;

  $("#app").innerHTML = `
    <div class="auth card">
      <div class="tabs" role="tablist" aria-label="Account type">
        <button role="tab" aria-selected="${role === "patient"}" data-role="patient">${t("patient")}</button>
        <button role="tab" aria-selected="${doc}" data-role="doctor">${t("doctor")}</button>
        <button role="tab" aria-selected="${adm}" data-role="admin">${t("admin")}</button>
      </div>
      <div class="tabs" role="tablist" aria-label="Action" ${adm ? "hidden" : ""}>
        <button role="tab" aria-selected="${!reg}" data-mode="login">${t("login")}</button>
        <button role="tab" aria-selected="${reg}" data-mode="register">${t("register")}</button>
      </div>
      <h2>${adm ? t("admin_login") : reg ? (doc ? t("reg_doctor_title") : t("create_patient_acc")) : (doc ? t("doc_login_title") : t("pat_login_title"))}</h2>
      <div style="background:var(--soft);border-radius:8px;padding:8px 12px;font-size:13px;margin:10px 0 14px;border:1px solid var(--line)">
        <b>Quick Demo Login:</b><br>
        <span class="meta">${adm ? "admin@carelink.local · pw: admin123" : doc ? "ananya@demo.local · pw: doctor123" : "patient@demo.local · pw: patient123"}</span><br>
        <button type="button" class="btn alt sm" id="fillDemoBtn" style="margin-top:6px;padding:2px 8px;font-size:12px">Auto-fill this demo login</button>
      </div>
      <form id="af" novalidate>
        ${reg ? `
          <div class="photo-box">
            <div class="photo-preview" id="pPrev">${regPhotoPreview ? `<img src="${regPhotoPreview}" alt="Preview">` : `<span class="avatar-empty">👤</span>`}</div>
            <div style="flex:1">
              <label for="photoFile" class="btn alt sm" style="cursor:pointer;display:inline-flex;align-items:center;gap:6px"><span>📷</span> ${t("upload_photo")}</label>
              <input id="photoFile" type="file" accept="image/*" required style="display:none">
              <div class="hint" style="color:var(--pri);font-weight:600;margin-top:4px">${t("photo_mandatory_hint")}</div>
            </div>
          </div>
          <label for="name">${t("full_name")}</label><input id="name" required autocomplete="name">
        ` : ""}
        <label for="email">${t("email")}</label><input id="email" type="email" required autocomplete="email">
        <label for="pw">${t("password")}</label><input id="pw" type="password" required minlength="8" autocomplete="${reg ? "new-password" : "current-password"}">
        ${reg ? `<p class="hint">${t("pw_hint")}</p>` : ""}
        ${reg && !doc ? `<div class="two"><div><label for="phone">${t("phone")}</label><input id="phone" type="tel" required></div><div><label for="age">${t("age")}</label><input id="age" type="number" min="0" max="120" required></div></div>` : ""}
        ${reg && doc ? `
          <div class="two">
            <div><label for="qual">${t("qualification")}</label><select id="qual" required><option value="">${t("select_opt")}</option>${QUALS.map((q) => `<option>${q}</option>`).join("")}</select></div>
            <div><label for="spec">${t("specialty")}</label><select id="spec" required><option value="">${t("select_opt")}</option>${SPECS.map((q) => `<option value="${q}">${tSpec(q)}</option>`).join("")}</select></div>
          </div>
          <label for="degree">Specialization / Degree</label><input id="degree" required placeholder="e.g. MBBS, MD, BDS">
          <label for="council">State Medical Council</label><select id="council" required><option value="">${t("select_opt")}</option>${MEDICAL_COUNCILS.map((c) => `<option value="${E(c)}">${E(c)}</option>`).join("")}</select>
          <div class="two">
            <div><label for="regNo">Medical Registration Number</label><input id="regNo" required maxlength="9" placeholder="e.g. KMC123456" autocapitalize="characters" autocomplete="off"><p class="hint">Format: 3 capital letters followed by 5–6 digits.</p></div>
            <div><label for="exp">${t("exp_yrs")}</label><input id="exp" type="number" min="0" max="60" required></div>
          </div>
          ${hoursFields(hrs({}))}
          <label for="medicalCert">Medical Certificate Upload (.jpg, .png or .pdf)</label>
          <input id="medicalCert" type="file" accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf" required>
          <p class="hint">Upload one certificate (maximum 5 MB). Stored securely on the server.</p>
          <div class="demo-note"><b>Mock auto-verification test records</b><br>Dr. Arjun Rao · Karnataka Medical Council · KMC12345<br>Dr. Priya Sharma · Maharashtra Medical Council · MMC23456<br>Dr. Kavita Iyer · Delhi Medical Council · DMC34567<br>Register with an exact matching name, council and number to trigger demo auto-approval.</div>
        ` : ""}
        <div class="err" id="err" role="alert"></div>
        <button class="btn" style="width:100%;margin-top:6px">${reg ? t("create_acc_btn") : t("login_btn")}</button>
      </form>
    </div>
  `;

  document.querySelectorAll("[data-role]").forEach((b) => {
    b.onclick = () => { tab.role = b.dataset.role; authView(); };
  });
  document.querySelectorAll("[data-mode]").forEach((b) => {
    b.onclick = () => { tab.mode = b.dataset.mode; authView(); };
  });
  $("#fillDemoBtn").onclick = () => {
    tab.mode = "login";
    authView();
    if (role === "admin") { $("#email").value = "admin@carelink.local"; $("#pw").value = "admin123"; }
    else if (role === "doctor") { $("#email").value = "ananya@demo.local"; $("#pw").value = "doctor123"; }
    else { $("#email").value = "patient@demo.local"; $("#pw").value = "patient123"; }
  };

  if (reg) {
    const pf = $("#photoFile");
    if (pf) {
      pf.onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          const { blob, dataUrl } = await compressImageToBlob(file, 220, 220);
          regPhotoBlob = blob;
          regPhotoPreview = dataUrl;
          $("#pPrev").innerHTML = `<img src="${dataUrl}" alt="Preview">`;
        } catch (err) {
          $("#err").textContent = err.message;
        }
      };
    }
    const regInput = $("#regNo");
    if (regInput) {
      regInput.addEventListener("input", () => {
        regInput.value = regInput.value.toUpperCase().replace(/\s+/g, "");
      });
    }
  }

  $("#af").onsubmit = async (e) => {
    e.preventDefault();
    if (reg) await registerUser();
    else await loginUser();
  };
}

async function registerUser() {
  const v = (id) => ($("#" + id)?.value || "").trim();
  const err = (m) => ($("#err").textContent = m);
  const { role } = tab;
  const email = v("email").toLowerCase();
  const pw = $("#pw").value;

  if (!regPhotoBlob) return err(t("err_photo_req"));
  const req = role === "doctor" ? ["name", "email", "qual", "spec", "degree", "council", "regNo", "exp"] : ["name", "email", "phone", "age"];
  if (req.some((k) => !v(k))) return err(role === "doctor" ? "Fill in all doctor details, including council and registration number." : t("err_fill_all"));
  if (!/^\S+@\S+\.\S+$/.test(email)) return err(t("err_email_valid"));
  if (pw.length < 8) return err(t("err_pw_min"));

  const fd = new FormData();
  fd.append("role", role);
  fd.append("name", v("name"));
  fd.append("email", email);
  fd.append("password", pw);
  fd.append("photo", regPhotoBlob, "avatar.jpg");

  if (role === "doctor") {
    const hh = readHours();
    if (!hh) return err(t("err_hours"));
    const regNo = v("regNo").toUpperCase();
    if (!REG_NO_PATTERN.test(regNo)) {
      return err("Invalid Medical Registration Number. Use 3 uppercase letters followed by 5 or 6 digits (example: KMC12345).");
    }
    const certFile = $("#medicalCert")?.files?.[0];
    if (!certFile) return err("Please upload your medical certificate (.jpg, .png or .pdf).");
    fd.append("qual", v("qual"));
    fd.append("spec", v("spec"));
    fd.append("degree", v("degree"));
    fd.append("council", v("council"));
    fd.append("regNo", regNo);
    fd.append("exp", v("exp"));
    fd.append("hours", JSON.stringify(hh));
    fd.append("medicalCert", certFile);
  } else {
    fd.append("phone", v("phone"));
    fd.append("age", v("age"));
  }

  try {
    const res = await apiFetch("/api/auth/register", { method: "POST", body: fd });
    setToken(res.token);
    currentUser = res.user;
    regPhotoBlob = null;
    regPhotoPreview = "";
    if (role === "doctor") {
      toast(res.user.status === "APPROVED" ? "Account created · mock registry matched · Approved" : "Registration submitted · Pending admin verification");
    } else {
      toast(t("toast_acc_created"));
    }
    go();
  } catch (e) {
    err(e.message);
  }
}

async function loginUser() {
  const email = $("#email").value.trim().toLowerCase();
  const password = $("#pw").value;
  try {
    const res = await apiFetch("/api/auth/login", {
      method: "POST",
      body: { role: tab.role, email, password },
    });
    setToken(res.token);
    currentUser = res.user;
    toast(tab.role === "admin" ? t("toast_welcome_admin") : t("toast_welcome_user", { name: res.user.name }));
    go();
  } catch (e) {
    $("#err").textContent = e.message;
  }
}

/* Patient Dashboard */
async function patDash() {
  const [{ doctors }, { appointments }] = await Promise.all([
    apiFetch(`/api/doctors${filterSpec ? `?spec=${encodeURIComponent(filterSpec)}` : ""}`),
    apiFetch("/api/appointments"),
  ]);

  $("#app").innerHTML = `
    <div class="top">
      <div style="display:flex;align-items:center;gap:14px">
        ${avatarImg(currentUser, 54)}
        <div>
          <h1 style="font-size:32px">${t("hello_user", { name: E(currentUser.name.split(" ")[0]) })}</h1>
          <p class="meta" style="margin:4px 0 0">${t("choose_doc_desc")}</p>
        </div>
      </div>
      <div style="min-width:200px">
        <button class="btn sm" style="margin-bottom:10px" id="myProfileBtn">${t("my_health_profile")}</button><br>
        <label for="f" style="margin:0 0 4px">${t("specialty")}</label>
        <select id="f">
          <option value="">${t("all_specs")}</option>
          ${SPECS.map((s) => `<option value="${s}" ${s === filterSpec ? "selected" : ""}>${tSpec(s)}</option>`).join("")}
        </select>
      </div>
    </div>
    <div class="grid">
      ${doctors.map((d) => `
        <div class="card doc">
          <div class="doc-header">${avatarImg(d, 52)}<div><h3>${E(d.name)} <span class="verified-badge">✓ Verified Doctor</span></h3><div class="deg">${E(d.degree)}</div></div></div>
          <div class="meta">${tSpec(d.spec)} · ${d.exp} ${t("yrs_exp")}</div>
          <div class="meta">Reg No: ${E(doctorRegNo(d))} (${E(doctorCouncil(d))}) · ${E(d.qual)}</div>
          <div class="meta">${t("hours_label")}: ${hrsTxt(d)}</div>
          <button class="btn sm bookBtn" style="margin-top:14px" data-e="${E(d.email)}">${t("book_appt")}</button>
          <button class="btn alt sm docProfBtn" style="margin-top:14px" data-e="${E(d.email)}">${t("view_profile")}</button>
        </div>`).join("") || `<p class="empty">${t("no_docs_spec")}</p>`}
    </div>
    <h2 class="sec">${t("my_appts")}</h2>
    <div class="card">
      ${appointments.map((a) => `
        <div class="appt">
          <div style="display:flex;align-items:center;gap:12px">
            ${avatarImg({ name: a.doctorName, photo: a.doctorPhoto }, 42)}
            <div><b>${E(a.doctorName)}</b><br><span class="meta">${E(a.date)} ${t("at")} ${E(a.time)} · ${E(a.reason)}</span></div>
          </div>
          <div>
            <span class="pill ${a.status}">${tStatus(a.status)}</span>
            ${a.status === "confirmed" && a.doctorStatus === "APPROVED" ? `<button class="btn sm joinCallBtn" data-id="${E(a.id)}">${t("join_call")}</button> ` : ""}
            ${["pending", "confirmed"].includes(a.status) ? `<button class="btn bad sm cancelApptBtn" data-id="${E(a.id)}">${t("cancel")}</button>` : ""}
          </div>
        </div>`).join("") || `<p class="empty">${t("no_appts_yet")}</p>`}
    </div>
  `;

  $("#myProfileBtn").onclick = () => profile(currentUser.email);
  $("#f").onchange = (e) => { filterSpec = e.target.value; patDash(); };
  document.querySelectorAll(".bookBtn").forEach((b) => {
    const doc = doctors.find((d) => d.email === b.dataset.e);
    b.onclick = () => bookDlg(doc);
  });
  document.querySelectorAll(".docProfBtn").forEach((b) => {
    b.onclick = () => docProfile(b.dataset.e);
  });
  document.querySelectorAll(".joinCallBtn").forEach((b) => {
    b.onclick = () => launchCall(b.dataset.id);
  });
  document.querySelectorAll(".cancelApptBtn").forEach((b) => {
    b.onclick = () => updateApptStatus(b.dataset.id, "cancelled");
  });
}

function bookDlg(d) {
  if (!doctorIsApproved(d)) return toast("This doctor is not currently verified for bookings.");
  const today = new Date().toISOString().slice(0, 10);
  const dlg = $("#dlg");
  dlg.innerHTML = `
    <h2 style="font-size:24px">${t("book_with", { name: E(d.name) })}</h2>
    <p class="meta" style="margin:4px 0 0">${E(d.degree)} · ${tSpec(d.spec)}</p>
    <p class="meta" style="margin:2px 0 0">${t("working_hours")}: ${hrsTxt(d)}</p>
    <form id="bf" method="dialog">
      <label for="date">${t("date")}</label><input id="date" type="date" min="${today}" value="${today}" required>
      <label>${t("time_slot")}</label><div class="slots" id="slots"></div>
      <label for="reason">${t("reason_visit")}</label><textarea id="reason" rows="3" required></textarea>
      <div class="err" id="berr" role="alert"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:8px">
        <button type="button" class="btn alt" id="cancelBookBtn">${t("cancel")}</button>
        <button class="btn">${t("confirm_booking")}</button>
      </div>
    </form>
  `;
  $("#cancelBookBtn").onclick = () => dlg.close();

  const draw = async () => {
    const dt = $("#date").value;
    let taken = [];
    try {
      const res = await apiFetch(`/api/appointments/slots?doctor=${encodeURIComponent(d.email)}&date=${encodeURIComponent(dt)}`);
      taken = res.taken || [];
    } catch {}
    const past = (tVal) => dt === today && tVal <= new Date().toTimeString().slice(0, 5);
    $("#slots").innerHTML =
      slotsFor(d, dt)
        .map((tVal) => `<label><input type="radio" name="t" value="${tVal}" ${taken.includes(tVal) || past(tVal) ? "disabled" : ""}><span>${tVal}</span></label>`)
        .join("") || `<p class="hint">${t("doc_not_avail_day")}</p>`;
  };

  draw();
  $("#date").onchange = draw;
  $("#bf").onsubmit = async (e) => {
    e.preventDefault();
    const tVal = document.querySelector('input[name="t"]:checked');
    const r = $("#reason").value.trim();
    if (!tVal || !r || !$("#date").value) return ($("#berr").textContent = t("err_book_fields"));
    try {
      await apiFetch("/api/appointments", {
        method: "POST",
        body: { doctor: d.email, date: $("#date").value, time: tVal.value, reason: r },
      });
      dlg.close();
      toast(t("toast_appt_requested"));
      patDash();
    } catch (err) {
      $("#berr").textContent = err.message;
    }
  };
  dlg.showModal();
}

async function updateApptStatus(id, status) {
  try {
    await apiFetch(`/api/appointments/${encodeURIComponent(id)}/status`, {
      method: "PATCH",
      body: { status },
    });
    toast(t("toast_appt_status", { status: tStatus(status) }));
    go();
  } catch (err) {
    toast(err.message);
  }
}

/* Doctor Dashboard */
async function docDash() {
  const me = currentUser;
  const verified = doctorIsApproved(me);
  const banner = verified
    ? ""
    : `<div class="verification-alert ${me.status === "REJECTED" ? "rejected" : ""}" role="alert"><strong>Your medical credentials are under Admin verification.</strong><span>Current status: <b>${E(me.status || "PENDING")}</b>. Consultation, video-call and prescription features remain locked until an administrator approves this account.</span></div>`;

  const profileCard = `
    <div class="card" style="margin-top:14px;display:flex;gap:18px;align-items:flex-start;flex-wrap:wrap">
      <div style="text-align:center">
        ${avatarImg(me, 80)}
        <div><label class="btn alt sm" style="cursor:pointer;margin-top:8px;font-size:12px;padding:3px 8px;display:inline-block">📷 ${t("change_photo")}<input type="file" id="docPhotoInput" accept="image/*" style="display:none"></label></div>
      </div>
      <div style="flex:1;min-width:240px">
        <h1 style="font-size:30px">${E(me.name)} ${verified ? `<span class="verified-badge">✓ Verified Doctor</span>` : ""}</h1>
        <div class="deg">${E(me.degree)}</div>
        <div class="meta">${E(me.qual)} · ${tSpec(me.spec)} · ${me.exp} ${t("yrs_exp")}</div>
        <div class="meta">Reg No: ${E(doctorRegNo(me))} (${E(doctorCouncil(me))})</div>
        <div class="meta">${t("certificate")}: ${E(me.certificateName || "Not uploaded")}</div>
        ${verified ? `<div class="meta">${t("working_hours")}: ${hrsTxt(me)}</div><button class="btn alt sm" id="chgHoursBtn" style="margin-top:12px">${t("change_hours")}</button>` : ""}
      </div>
    </div>
  `;

  if (!verified) {
    $("#app").innerHTML = profileCard + banner + `<div class="card"><h3>Account access restricted</h3><p class="meta" style="margin-bottom:0">You can sign in and review your submitted details, but you cannot accept appointments, join consultations or create prescriptions until the Admin changes your status to APPROVED.</p></div>`;
    bindPhotoUpload("#docPhotoInput", "/api/doctors/photo", () => docDash());
    return;
  }

  const { appointments } = await apiFetch("/api/appointments");
  $("#app").innerHTML = profileCard + `
    <h2 class="sec">${t("appt_requests")}</h2>
    <div class="card">
      ${appointments.map((a) => `
        <div class="appt">
          <div style="display:flex;align-items:center;gap:12px">
            ${avatarImg({ name: a.patientName, photo: a.patientPhoto }, 42)}
            <div><b>${E(a.patientName || t("patient"))}</b>${a.patientAge ? ` <span class="meta">(${a.patientAge})</span>` : ""}<br><span class="meta">${E(a.date)} ${t("at")} ${E(a.time)} · ${E(a.reason)}</span></div>
          </div>
          <div>
            <span class="pill ${a.status}">${tStatus(a.status)}</span>
            ${a.status === "pending" ? `<button class="btn sm confBtn" data-id="${E(a.id)}">${t("confirm")}</button> <button class="btn bad sm decBtn" data-id="${E(a.id)}">${t("decline")}</button>` : ""}
            ${a.status === "confirmed" ? `<button class="btn sm joinCallBtn" data-id="${E(a.id)}">${t("join_call")}</button> ` : ""}
            ${["confirmed", "completed"].includes(a.status) ? `<button class="btn sm rxBtn" data-id="${E(a.id)}">${a.status === "completed" ? t("edit_rx") : t("write_rx")}</button> <button class="btn alt sm patProfBtn" data-e="${E(a.patient)}">${t("patient_profile")}</button>` : ""}
          </div>
        </div>`).join("") || `<p class="empty">${t("no_requests_yet")}</p>`}
    </div>
  `;

  bindPhotoUpload("#docPhotoInput", "/api/doctors/photo", () => docDash());
  $("#chgHoursBtn").onclick = hoursDlg;
  document.querySelectorAll(".confBtn").forEach((b) => (b.onclick = () => updateApptStatus(b.dataset.id, "confirmed")));
  document.querySelectorAll(".decBtn").forEach((b) => (b.onclick = () => updateApptStatus(b.dataset.id, "declined")));
  document.querySelectorAll(".joinCallBtn").forEach((b) => (b.onclick = () => launchCall(b.dataset.id)));
  document.querySelectorAll(".rxBtn").forEach((b) => (b.onclick = () => rxView(b.dataset.id)));
  document.querySelectorAll(".patProfBtn").forEach((b) => (b.onclick = () => profile(b.dataset.e)));
}

function bindPhotoUpload(selector, endpoint, onDone) {
  const input = $(selector);
  if (!input) return;
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const { blob } = await compressImageToBlob(file, 200, 200);
      const fd = new FormData();
      fd.append("photo", blob, "avatar.jpg");
      const res = await apiFetch(endpoint, { method: "POST", body: fd });
      currentUser.photo = res.photo;
      nav();
      toast(t("toast_photo_updated"));
      onDone();
    } catch (err) {
      toast(err.message);
    }
  };
}

function hoursDlg() {
  const dlg = $("#dlg");
  dlg.innerHTML = `<h2 style="font-size:22px">${t("working_hours")}</h2><form id="hf" method="dialog">${hoursFields(hrs(currentUser))}<div class="err" id="herr" role="alert"></div><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:12px"><button type="button" class="btn alt" id="cancelHoursBtn">${t("cancel")}</button><button class="btn">${t("save_hours")}</button></div></form>`;
  $("#cancelHoursBtn").onclick = () => dlg.close();
  $("#hf").onsubmit = async (e) => {
    e.preventDefault();
    const h = readHours();
    if (!h) return ($("#herr").textContent = t("err_hours"));
    try {
      await apiFetch("/api/doctors/hours", { method: "PUT", body: h });
      currentUser.hours = h;
      dlg.close();
      toast(t("toast_hours_saved"));
      go();
    } catch (err) {
      $("#herr").textContent = err.message;
    }
  };
  dlg.showModal();
}

/* Patient Profile */
async function profile(pe) {
  let data;
  try {
    data = await apiFetch(`/api/patients/${encodeURIComponent(pe)}`);
  } catch (err) {
    return toast(err.message || t("no_access"));
  }

  setView("profile", { email: pe });
  const p = data.patient;
  const rs = data.prescriptions || [];
  const cons = data.consultations || [];
  const own = currentUser.role === "patient";
  const ed = own || currentUser.role === "doctor";
  const dis = [...new Set(rs.map((r) => r.disease))];

  $("#app").innerHTML = `
    <button class="btn alt sm" id="profBackBtn">${t("back")}</button>
    <div style="display:flex;align-items:center;gap:18px;margin-top:14px;flex-wrap:wrap">
      <div style="text-align:center">
        ${avatarImg(p, 80)}
        ${own ? `<div><label class="btn alt sm" style="cursor:pointer;margin-top:8px;font-size:12px;padding:3px 8px;display:inline-block">📷 ${t("change_photo")}<input type="file" id="patPhotoInput" accept="image/*" style="display:none"></label></div>` : ""}
      </div>
      <div>
        <h1 style="font-size:32px">${E(p.name)}</h1>
        <p class="meta">${E(p.age)} ${t("yrs")} · ${E(p.phone)} · ${E(p.email)}</p>
      </div>
    </div>
    ${currentUser.role === "admin" ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin:14px 0"><button class="btn alt sm" id="admEditPatBtn">${t("edit_patient")}</button><button class="btn bad sm" id="admClearHistBtn">${t("delete_history")}</button><button class="btn bad sm" id="admDelPatBtn">${t("delete_profile")}</button></div>` : ""}
    <div class="card">
      <h3>${t("medical_history")}</h3>
      ${ed
        ? `<textarea id="hist" rows="4" style="margin-top:10px" placeholder="${t("history_ph")}">${E(p.history)}</textarea><button class="btn sm" style="margin-top:10px" id="saveHistBtn">${t("save_history")}</button>`
        : `<p style="white-space:pre-wrap">${E(p.history) || `<span class="empty">${t("no_history_added")}</span>`}</p>`}
      <h3 style="margin-top:18px">${t("diagnosed_conditions")}</h3>
      <p>${dis.length ? dis.map(E).join(", ") : `<span class="empty">${t("none_recorded")}</span>`}</p>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
      <h2 class="sec">${t("prescriptions")}</h2>
      ${rs.length ? `<button class="btn alt sm" id="printRxBtn">🖨️ Print / Save PDF</button>` : ""}
    </div>
    <div class="card">
      ${rs.map((r) => `
        <div class="rx">
          <b>${E(r.disease)}</b> <span class="meta">· ${E(r.date)} ${t("at")} ${E(r.time)}</span>
          <div class="prescriber-line">${E(doctorIdentityLine(r))}</div>
          ${r.notes ? `<p style="margin:6px 0 0"><span class="meta">${t("findings")}</span> ${E(r.notes)}</p>` : ""}
          <p style="white-space:pre-wrap;margin:6px 0 0"><span class="meta">${t("medicines")}</span><br>${E(r.meds)}</p>
          ${r.advice ? `<p style="margin:6px 0 0"><span class="meta">${t("advice")}</span> ${E(r.advice)}</p>` : ""}
          ${currentUser.role === "doctor" && r.doctor === currentUser.email ? `<button class="btn sm editRxBtn" style="margin-top:8px" data-id="${E(r.appt)}">${t("edit_rx")}</button>` : ""}
          ${currentUser.role === "admin" ? `<button class="btn bad sm delRxBtn" style="margin-top:8px" data-id="${E(r.id)}">${t("delete")}</button>` : ""}
        </div>`).join("") || `<p class="empty">${t("no_rx_yet")}</p>`}
    </div>
    <h2 class="sec">${t("consultations")}</h2>
    <div class="card">
      ${cons.map((a) => `
        <div class="appt">
          <div style="display:flex;align-items:center;gap:12px">
            ${avatarImg({ name: a.doctorName, photo: a.doctorPhoto }, 40)}
            <div><b>${E(a.date)} ${t("at")} ${E(a.time)}</b><br><span class="meta">${E(a.doctorName)} · ${E(a.reason)}</span></div>
          </div>
          <span class="pill ${a.status}">${tStatus(a.status)}</span>
        </div>`).join("") || `<p class="empty">${t("no_cons_booked")}</p>`}
    </div>
  `;

  $("#profBackBtn").onclick = () => go();
  if (own) bindPhotoUpload("#patPhotoInput", "/api/patients/photo", () => profile(pe));
  if ($("#saveHistBtn")) {
    $("#saveHistBtn").onclick = async () => {
      await apiFetch(`/api/patients/${encodeURIComponent(pe)}/history`, {
        method: "PUT",
        body: { history: $("#hist").value.trim() },
      });
      toast(t("toast_hist_saved"));
    };
  }
  if ($("#printRxBtn")) $("#printRxBtn").onclick = () => window.print();
  document.querySelectorAll(".editRxBtn").forEach((b) => (b.onclick = () => rxView(b.dataset.id)));
  document.querySelectorAll(".delRxBtn").forEach((b) => {
    b.onclick = () => ask(t("confirm_del_rx"), async () => {
      await apiFetch(`/api/admin/prescriptions/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
      toast(t("toast_rx_deleted"));
      profile(pe);
    });
  });
  if (currentUser.role === "admin") {
    $("#admEditPatBtn").onclick = () => editDlg(p, "patient");
    $("#admClearHistBtn").onclick = () => ask(t("confirm_clear_hist"), async () => {
      await apiFetch(`/api/admin/patients/${encodeURIComponent(pe)}/history`, { method: "DELETE" });
      toast(t("toast_hist_deleted"));
      profile(pe);
    });
    $("#admDelPatBtn").onclick = () => ask(t("confirm_del_patient"), async () => {
      await apiFetch(`/api/admin/users/patient/${encodeURIComponent(pe)}`, { method: "DELETE" });
      toast(t("toast_patient_deleted"));
      go();
    });
  }
}

/* Prescription View (fixes missing `me` bug from original HTML) */
async function rxView(apptId) {
  let data;
  try {
    data = await apiFetch(`/api/appointments/${encodeURIComponent(apptId)}/rx`);
  } catch (err) {
    return toast(err.message);
  }
  setView("rxView", { id: apptId });
  const a = data.appointment;
  const p = data.patient;
  const doc = data.doctor;
  const ex = data.prescription;

  $("#app").innerHTML = `
    <button class="btn alt sm" id="rxBackBtn">${t("back")}</button>
    <div class="card" style="max-width:640px;margin:14px auto 0">
      <h2>${t("rx_for", { name: E(p.name) })}</h2>
      <div class="prescriber-line">${E(doctorIdentityLine(doc))}</div>
      <p class="meta">${t("consultation_label")} ${E(a.date)} ${t("at")} ${E(a.time)} · ${t("reason_visit")}: ${E(a.reason)}</p>
      <form id="rf" novalidate>
        <label for="dis">${t("disease_diag")}</label><input id="dis" required value="${E(ex?.disease)}">
        <label for="nt">${t("findings_history")}</label><textarea id="nt" rows="3">${E(ex?.notes)}</textarea>
        <label for="md">${t("medicines")}</label><textarea id="md" rows="5" required placeholder="${t("meds_ph")}">${E(ex?.meds)}</textarea>
        <label for="adv">${t("advice_followup")}</label><textarea id="adv" rows="3">${E(ex?.advice)}</textarea>
        <div class="err" id="rerr" role="alert"></div>
        <button class="btn">${t("save_rx")}</button>
      </form>
    </div>
  `;

  $("#rxBackBtn").onclick = () => go();
  $("#rf").onsubmit = async (e) => {
    e.preventDefault();
    const v = (k) => $("#" + k).value.trim();
    if (!v("dis") || !v("md")) return ($("#rerr").textContent = t("err_rx_fields"));
    try {
      await apiFetch(`/api/appointments/${encodeURIComponent(apptId)}/rx`, {
        method: "POST",
        body: { disease: v("dis"), notes: v("nt"), meds: v("md"), advice: v("adv") },
      });
      toast(t("toast_rx_saved"));
      go();
    } catch (err) {
      $("#rerr").textContent = err.message;
    }
  };
}

/* Doctor Profile */
async function docProfile(email) {
  let res;
  try {
    res = await apiFetch(`/api/doctors/${encodeURIComponent(email)}`);
  } catch (err) {
    return toast(err.message);
  }
  const d = res.doctor;
  setView("docProfile", { email });
  const ad = currentUser.role === "admin";
  const pt = currentUser.role === "patient";

  $("#app").innerHTML = `
    <button class="btn alt sm" id="docProfBackBtn">${t("back")}</button>
    <div style="display:flex;align-items:center;gap:16px;margin-top:14px">
      ${avatarImg(d, 80)}
      <div>
        <h1 style="font-size:32px">${E(d.name)} ${doctorIsApproved(d) ? `<span class="verified-badge">✓ Verified Doctor</span>` : ""}</h1>
        <div class="deg">${E(d.degree)}</div>
      </div>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="row"><span>${t("specialty")}</span><b>${tSpec(d.spec)}</b></div>
      <div class="row"><span>${t("qualification")}</span><b>${E(d.qual)}</b></div>
      <div class="row"><span>${t("exp_yrs")}</span><b>${E(d.exp)} ${t("years")}</b></div>
      <div class="row"><span>Medical Registration</span><b>${E(doctorRegNo(d))}</b></div>
      <div class="row"><span>State Medical Council</span><b>${E(doctorCouncil(d))}</b></div>
      <div class="row"><span>${t("working_hours")}</span><b>${hrsTxt(d)}</b></div>
      ${ad ? `<div class="row"><span>${t("email")}</span><b>${E(d.email)}</b></div><div class="row"><span>${t("certificate")}</span><b>${E(d.certificateName || "Not uploaded")}</b></div><div class="row"><span>Status</span><b>${E(d.status || "PENDING")}</b></div>` : ""}
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:14px">
        ${pt ? `<button class="btn" id="dpBookBtn">${t("book_appt")}</button>` : ""}
        ${ad ? `<button class="btn alt" id="dpEditBtn">${t("edit_doctor")}</button><button class="btn bad" id="dpDelBtn">${t("delete_doctor")}</button>` : ""}
      </div>
    </div>
  `;
  $("#docProfBackBtn").onclick = () => go();
  if (pt) $("#dpBookBtn").onclick = () => bookDlg(d);
  if (ad) {
    $("#dpEditBtn").onclick = () => editDlg(d, "doctor");
    $("#dpDelBtn").onclick = () => ask(t("confirm_del_doctor"), async () => {
      await apiFetch(`/api/admin/users/doctor/${encodeURIComponent(d.email)}`, { method: "DELETE" });
      toast(t("toast_doc_deleted"));
      go();
    });
  }
}

/* Video Call */
async function launchCall(apptId) {
  setView("callView", { id: apptId });
  await startCallView({
    apptId,
    session: currentUser,
    t,
    E,
    avatarImg,
    toast,
    onLeave: () => go(),
  });
}

/* Admin Helpers */
function ask(msg, fn) {
  const d = $("#dlg");
  d.innerHTML = `<h2 style="font-size:22px">${msg}</h2><p class="meta">${t("cannot_be_undone")}</p><div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px"><button class="btn alt" id="kn">${t("keep")}</button><button class="btn bad" id="ky">${t("delete")}</button></div>`;
  $("#kn").onclick = () => d.close();
  $("#ky").onclick = async () => { d.close(); await fn(); };
  d.showModal();
}

function editDlg(u, role) {
  const d = $("#dlg");
  const doc = role === "doctor";
  const opt = (a, v) => a.map((q) => `<option ${q === v ? "selected" : ""}>${q}</option>`).join("");
  d.innerHTML = `
    <h2 style="font-size:22px">${doc ? t("edit_doctor") : t("edit_patient")}</h2>
    <form id="ef" method="dialog">
      <label for="en">${t("full_name")}</label><input id="en" required value="${E(u.name)}">
      ${doc ? `
        <label for="eq">${t("qualification")}</label><select id="eq">${opt(QUALS, u.qual)}</select>
        <label for="es">${t("specialty")}</label><select id="es">${SPECS.map((s) => `<option value="${s}" ${s === u.spec ? "selected" : ""}>${tSpec(s)}</option>`).join("")}</select>
        <label for="ed">Specialization / Degree</label><input id="ed" value="${E(u.degree)}">
        <label for="ecouncil">State Medical Council</label><select id="ecouncil">${MEDICAL_COUNCILS.map((c) => `<option value="${E(c)}" ${c === u.council ? "selected" : ""}>${E(c)}</option>`).join("")}</select>
        <div class="two"><div><label for="eregNo">Medical Registration Number</label><input id="eregNo" maxlength="9" value="${E(doctorRegNo(u))}"></div><div><label for="ex">${t("exp_yrs")}</label><input id="ex" type="number" min="0" value="${E(u.exp)}"></div></div>
        ${hoursFields(hrs(u))}
      ` : `
        <div class="two"><div><label for="ep">${t("phone")}</label><input id="ep" value="${E(u.phone)}"></div><div><label for="ea">${t("age")}</label><input id="ea" type="number" min="0" value="${E(u.age)}"></div></div>
        <label for="eh">${t("medical_history")}</label><textarea id="eh" rows="4">${E(u.history)}</textarea>
      `}
      <div class="err" id="eerr" role="alert"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:12px"><button type="button" class="btn alt" id="cancelEditBtn">${t("cancel")}</button><button class="btn">${t("save_changes")}</button></div>
    </form>
  `;
  $("#cancelEditBtn").onclick = () => d.close();
  $("#ef").onsubmit = async (e) => {
    e.preventDefault();
    const v = (k) => $("#" + k).value.trim();
    if (!v("en")) return ($("#eerr").textContent = t("err_name_req"));
    const body = { name: v("en") };
    if (doc) {
      const h = readHours();
      if (!h) return ($("#eerr").textContent = t("err_hours"));
      Object.assign(body, {
        qual: v("eq"),
        spec: v("es"),
        degree: v("ed"),
        council: v("ecouncil"),
        regNo: v("eregNo").toUpperCase(),
        exp: +v("ex"),
        hours: h,
      });
    } else {
      Object.assign(body, { phone: v("ep"), age: +v("ea"), history: v("eh") });
    }
    try {
      await apiFetch(`/api/admin/users/${role}/${encodeURIComponent(u.email)}`, { method: "PUT", body });
      d.close();
      toast(t("toast_changes_saved"));
      go();
    } catch (err) {
      $("#eerr").textContent = err.message;
    }
  };
  d.showModal();
}

function editApptDlg(a) {
  const d = $("#dlg");
  d.innerHTML = `
    <h2 style="font-size:22px">${t("edit_consultation")}</h2>
    <form id="xf" method="dialog">
      <div class="two"><div><label for="xd">${t("date")}</label><input id="xd" type="date" value="${E(a.date)}" required></div><div><label for="xt">${t("time_slot")}</label><input id="xt" type="time" value="${E(a.time)}" required></div></div>
      <label for="xs">Status</label><select id="xs">${["pending", "confirmed", "completed", "declined", "cancelled"].map((q) => `<option value="${q}" ${q === a.status ? "selected" : ""}>${tStatus(q)}</option>`).join("")}</select>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:12px"><button type="button" class="btn alt" id="cancelApptEditBtn">${t("cancel")}</button><button class="btn">${t("save_changes")}</button></div>
    </form>
  `;
  $("#cancelApptEditBtn").onclick = () => d.close();
  $("#xf").onsubmit = async (e) => {
    e.preventDefault();
    await apiFetch(`/api/admin/appointments/${encodeURIComponent(a.id)}`, {
      method: "PUT",
      body: { date: $("#xd").value, time: $("#xt").value, status: $("#xs").value },
    });
    d.close();
    toast(t("toast_cons_updated"));
    go();
  };
  d.showModal();
}

async function certificateViewer(doctor) {
  const d = $("#dlg");
  let preview = `<p class="empty">No medical certificate file was uploaded for this record.</p>`;
  if (doctor.hasCertificate) {
    try {
      const res = await fetch(`/api/admin/doctors/${encodeURIComponent(doctor.email)}/certificate`, {
        credentials: "same-origin",
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        if (doctor.certificateMimeType === "application/pdf") {
          preview = `<iframe class="certificate-frame" src="${url}" title="${E(doctor.certificateName)}"></iframe>`;
        } else {
          preview = `<img class="certificate-image" src="${url}" alt="Uploaded medical certificate">`;
        }
      }
    } catch {}
  }
  d.innerHTML = `<h2 style="font-size:22px">Medical certificate · ${E(doctor.name)}</h2><p class="meta">${E(doctor.certificateName || "No filename recorded")}</p>${preview}<div style="display:flex;justify-content:flex-end;margin-top:14px"><button type="button" class="btn alt" id="closeCertBtn">Close</button></div>`;
  $("#closeCertBtn").onclick = () => d.close();
  d.showModal();
}

async function adminDash() {
  const { doctors, patients, appointments } = await apiFetch("/api/admin/overview");
  const stateTag = (status) => `<span class="status-tag ${String(status || "PENDING").toLowerCase()}">${E(status || "PENDING")}</span>`;

  $("#app").innerHTML = `
    <h1 style="font-size:32px">${t("admin")}</h1>
    <h2 class="sec">Doctor Credential Verification (${doctors.length})</h2>
    <div class="table-wrap">
      <table class="verify-table">
        <thead><tr><th>Name / Email</th><th>State Medical Council</th><th>Registration Number</th><th>Status</th><th>Certificate</th><th>Admin Actions</th></tr></thead>
        <tbody>
          ${doctors.map((d) => `
            <tr>
              <td><b>${E(d.name)}</b><br><span class="meta">${E(d.email)}</span></td>
              <td>${E(doctorCouncil(d))}</td>
              <td><b>${E(doctorRegNo(d))}</b></td>
              <td>${stateTag(d.status)}</td>
              <td><button class="btn alt sm certBtn" data-e="${E(d.email)}">View Certificate</button></td>
              <td><div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn sm appBtn" data-e="${E(d.email)}" ${doctorIsApproved(d) ? "disabled" : ""}>Approve</button><button class="btn bad sm rejBtn" data-e="${E(d.email)}" ${d.status === "REJECTED" ? "disabled" : ""}>Reject</button></div></td>
            </tr>`).join("") || `<tr><td colspan="6" class="empty">${t("no_docs_yet")}</td></tr>`}
        </tbody>
      </table>
    </div>
    <h2 class="sec">${t("doctors_count", { n: doctors.length })}</h2>
    <div class="card">
      ${doctors.map((d) => `
        <div class="appt">
          <div style="display:flex;align-items:center;gap:12px">${avatarImg(d, 42)}<div><b>${E(d.name)}</b> ${stateTag(d.status)}<br><span class="meta">${E(d.degree)} · ${tSpec(d.spec)} · ${E(d.qual)}</span><br><span class="meta">Reg No: ${E(doctorRegNo(d))} (${E(doctorCouncil(d))}) · ${E(d.exp)} ${t("years")}</span></div></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn sm admViewDoc" data-e="${E(d.email)}">${t("view_profile")}</button><button class="btn alt sm admEditDoc" data-e="${E(d.email)}">${t("edit")}</button><button class="btn bad sm admDelDoc" data-e="${E(d.email)}">${t("delete")}</button></div>
        </div>`).join("") || `<p class="empty">${t("no_docs_yet")}</p>`}
    </div>
    <h2 class="sec">${t("patients_count", { n: patients.length })}</h2>
    <div class="card">
      ${patients.map((p) => `
        <div class="appt">
          <div style="display:flex;align-items:center;gap:12px">${avatarImg(p, 42)}<div><b>${E(p.name)}</b><br><span class="meta">${E(p.email)} · ${E(p.age)} ${t("yrs")} · ${E(p.phone)}</span></div></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn sm admViewPat" data-e="${E(p.email)}">${t("view_profile")}</button><button class="btn alt sm admEditPat" data-e="${E(p.email)}">${t("edit")}</button><button class="btn bad sm admDelPat" data-e="${E(p.email)}">${t("delete")}</button></div>
        </div>`).join("") || `<p class="empty">${t("no_pts_yet")}</p>`}
    </div>
    <h2 class="sec">${t("all_consultations")}</h2>
    <div class="card">
      ${appointments.map((a) => `
        <div class="appt">
          <div><b>${E(a.patientName)}</b> with ${E(a.doctorName)}<br><span class="meta">${E(a.date)} ${t("at")} ${E(a.time)} · ${E(a.reason)}</span></div>
          <div style="display:flex;gap:6px;flex-wrap:wrap"><span class="pill ${a.status}">${tStatus(a.status)}</span><button class="btn alt sm admEditAppt" data-id="${E(a.id)}">${t("edit")}</button><button class="btn bad sm admDelAppt" data-id="${E(a.id)}">${t("delete")}</button></div>
        </div>`).join("") || `<p class="empty">${t("no_cons_yet")}</p>`}
    </div>
  `;

  document.querySelectorAll(".certBtn").forEach((b) => (b.onclick = () => certificateViewer(doctors.find((d) => d.email === b.dataset.e))));
  document.querySelectorAll(".appBtn").forEach((b) => (b.onclick = () => verifyDoc(b.dataset.e, "APPROVED")));
  document.querySelectorAll(".rejBtn").forEach((b) => (b.onclick = () => verifyDoc(b.dataset.e, "REJECTED")));
  document.querySelectorAll(".admViewDoc").forEach((b) => (b.onclick = () => docProfile(b.dataset.e)));
  document.querySelectorAll(".admEditDoc").forEach((b) => (b.onclick = () => editDlg(doctors.find((d) => d.email === b.dataset.e), "doctor")));
  document.querySelectorAll(".admDelDoc").forEach((b) => (b.onclick = () => ask(t("confirm_del_doctor"), async () => {
    await apiFetch(`/api/admin/users/doctor/${encodeURIComponent(b.dataset.e)}`, { method: "DELETE" });
    toast(t("toast_doc_deleted"));
    adminDash();
  })));
  document.querySelectorAll(".admViewPat").forEach((b) => (b.onclick = () => profile(b.dataset.e)));
  document.querySelectorAll(".admEditPat").forEach((b) => (b.onclick = () => editDlg(patients.find((p) => p.email === b.dataset.e), "patient")));
  document.querySelectorAll(".admDelPat").forEach((b) => (b.onclick = () => ask(t("confirm_del_patient"), async () => {
    await apiFetch(`/api/admin/users/patient/${encodeURIComponent(b.dataset.e)}`, { method: "DELETE" });
    toast(t("toast_patient_deleted"));
    adminDash();
  })));
  document.querySelectorAll(".admEditAppt").forEach((b) => (b.onclick = () => editApptDlg(appointments.find((a) => a.id === b.dataset.id))));
  document.querySelectorAll(".admDelAppt").forEach((b) => (b.onclick = () => ask(t("confirm_del_appt"), async () => {
    await apiFetch(`/api/admin/appointments/${encodeURIComponent(b.dataset.id)}`, { method: "DELETE" });
    toast(t("toast_cons_deleted"));
    adminDash();
  })));
}

async function verifyDoc(email, status) {
  await apiFetch(`/api/admin/doctors/${encodeURIComponent(email)}/verify`, {
    method: "PATCH",
    body: { status },
  });
  toast(`${email}: ${status}`);
  adminDash();
}

/* Boot */
$("#logoBtn").onclick = () => go();
$("#langSel").onchange = (e) => setLang(e.target.value);

(async function init() {
  try {
    const res = await apiFetch("/api/auth/me");
    currentUser = res.user || null;
  } catch {
    currentUser = null;
  }
  go();
})();
