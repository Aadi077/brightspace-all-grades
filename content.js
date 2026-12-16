// Gradebook+ – Course Dashboard for Brightspace
// Runs on Brightspace pages while you're logged in. It calls Brightspace's own
// API with your existing session (same origin, read-only GET requests) and
// shows every course and its current grade in one panel.

(() => {
  if (window.__allGradesLoaded) return;
  window.__allGradesLoaded = true;

  const COURSE_OFFERING = 3; // org unit type id for courses
  const HIDDEN_KEY = "allGrades.hidden";
  const SHOW_PAST_KEY = "allGrades.showPast";

  // ---------- small helpers ----------
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const loadJSON = (k, d) => {
    try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; }
  };
  const saveJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  async function api(path) {
    const res = await fetch(path, { credentials: "same-origin", headers: { Accept: "application/json" } });
    if (res.status === 404 || res.status === 403) return null; // not released / no access
    if (res.status === 401) throw new Error("You're logged out. Log in to Brightspace and try again.");
    if (!res.ok) throw new Error(`${res.status} on ${path}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  // Run async jobs with a small concurrency limit so we don't hammer the server.
  async function pool(items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        try { out[idx] = await fn(items[idx]); } catch (e) { out[idx] = { error: e.message }; }
      }
    });
    await Promise.all(workers);
    return out;
  }

  // ---------- API ----------
  let versions = null;
  async function getVersions() {
    if (versions) return versions;
    const list = (await api("/d2l/api/versions/")) || [];
    const pick = (code, fallback) => list.find((p) => p.ProductCode === code)?.LatestVersion || fallback;
    versions = { lp: pick("lp", "1.30"), le: pick("le", "1.50") };
    return versions;
  }

  async function getEnrollments() {
    const { lp } = await getVersions();
    const all = [];
    let bookmark = "";
    for (let page = 0; page < 20; page++) {
      const q = `?orgUnitTypeId=${COURSE_OFFERING}` + (bookmark ? `&bookmark=${encodeURIComponent(bookmark)}` : "");
      const data = await api(`/d2l/api/lp/${lp}/enrollments/myenrollments/${q}`);
      if (!data) break;
      all.push(...(data.Items || []));
      if (!data.PagingInfo?.HasMoreItems) break;
      bookmark = data.PagingInfo.Bookmark;
    }
    return all;
  }

  async function getCourseGrades(orgUnitId) {
    const { le } = await getVersions();
    const [finalGrade, items] = await Promise.all([
      api(`/d2l/api/le/${le}/${orgUnitId}/grades/final/values/myGradeValue`).catch(() => null),
      api(`/d2l/api/le/${le}/${orgUnitId}/grades/values/myGradeValues/`).catch(() => null),
    ]);
    return { finalGrade, items: items || [] };
  }

  // Assignments (dropbox folders) and quizzes for one course, as one flat list.
  async function getCourseWork(orgUnitId) {
    const { le } = await getVersions();
    const [folders, quizzes] = await Promise.all([
      api(`/d2l/api/le/${le}/${orgUnitId}/dropbox/folders/`).catch(() => null),
      getQuizzes(le, orgUnitId).catch(() => []),
    ]);
    const work = [];
    for (const f of folders || []) {
      if (f.IsHidden) continue;
      work.push({
        kind: "Assignment",
        name: f.Name,
        due: f.DueDate || f.Availability?.EndDate || null,
        gradeItemId: f.GradeItemId ?? null,
        url: `/d2l/lms/dropbox/user/folder_submit_files.d2l?ou=${orgUnitId}&db=${f.Id}`,
      });
    }
    for (const q of quizzes) {
      if (q.IsActive === false) continue;
      work.push({
        kind: "Quiz",
        name: q.Name,
        due: q.DueDate || q.EndDate || null,
        gradeItemId: q.GradeItemId ?? null,
        url: `/d2l/lms/quizzing/user/quiz_summary.d2l?ou=${orgUnitId}&qi=${q.QuizId}`,
      });
    }
    return work;
  }

  // The quizzes route is paged: { Objects: [...], Next: "url" | null }.
  async function getQuizzes(le, orgUnitId) {
    const all = [];
    let path = `/d2l/api/le/${le}/${orgUnitId}/quizzes/`;
    for (let page = 0; path && page < 10; page++) {
      const data = await api(path);
      if (!data) break;
      all.push(...(Array.isArray(data) ? data : data.Objects || []));
      const next = Array.isArray(data) ? null : data.Next;
      path = next ? new URL(next, location.origin).pathname + new URL(next, location.origin).search : null;
    }
    return all;
  }

  // ---------- grade math ----------
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);

  function pctOf(n, d) {
    n = num(n); d = num(d);
    return n !== null && d ? (n / d) * 100 : null;
  }

  // Item types: 1 Numeric, 2 PassFail, 3 SelectBox, 4 Text, 5 Calculated,
  // 6 Formula, 7 Final calculated, 8 Final adjusted, 9 Category
  function summarize({ finalGrade, items }) {
    // 1) The real final grade, if the instructor released it.
    if (finalGrade && (finalGrade.DisplayedGrade || num(finalGrade.PointsDenominator))) {
      return {
        source: "Final grade (released by instructor)",
        display: finalGrade.DisplayedGrade?.trim() || null,
        pct: pctOf(finalGrade.PointsNumerator, finalGrade.PointsDenominator) ??
             pctOf(finalGrade.WeightedNumerator, finalGrade.WeightedDenominator),
        estimate: false,
      };
    }
    // 2) A released final-grade item inside the item list.
    const finalItem = items.find((g) => (g.GradeObjectType === 7 || g.GradeObjectType === 8) && g.DisplayedGrade);
    if (finalItem) {
      return {
        source: "Final grade (released by instructor)",
        display: finalItem.DisplayedGrade.trim(),
        pct: pctOf(finalItem.PointsNumerator, finalItem.PointsDenominator),
        estimate: false,
      };
    }
    // 3) Estimate from graded numeric items. Each item's weighted value is its
    //    contribution to the final grade, so this works for both points-based
    //    and weighted gradebooks. Only counts work that has been graded.
    let wn = 0, wd = 0, pn = 0, pd = 0;
    for (const g of items) {
      if (g.GradeObjectType !== 1) continue;
      if (num(g.PointsNumerator) === null) continue; // not graded yet
      if (num(g.WeightedDenominator)) { wn += num(g.WeightedNumerator) || 0; wd += g.WeightedDenominator; }
      if (num(g.PointsDenominator)) { pn += g.PointsNumerator; pd += g.PointsDenominator; }
    }
    const pct = wd ? (wn / wd) * 100 : pd ? (pn / pd) * 100 : null;
    return {
      source: pct === null ? "No graded items yet" : "Estimate from graded items",
      display: null,
      pct,
      estimate: true,
    };
  }

  function isCurrent(e) {
    const a = e.Access || {};
    if (a.CanAccess === false) return false;
    if (a.IsActive === false) return false;
    const now = Date.now();
    const day = 86400000;
    if (a.EndDate && Date.parse(a.EndDate) < now - 14 * day) return false;
    if (a.StartDate && Date.parse(a.StartDate) > now + 14 * day) return false;
    return true;
  }

  // ---------- UI ----------
  const TAB_KEY = "allGrades.tab";
  const SHOW_DONE_KEY = "allGrades.showPastWork";
  let host, root, state = { loading: false, courses: [], error: null, loadedAt: null };
  let tab = loadJSON(TAB_KEY, "grades"); // "grades" | "work"
  let work = { loading: false, items: [], error: null, loadedAt: null };

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .backdrop { position: fixed; inset: 0; background: rgba(15,18,25,.45); z-index: 2147483646; display: flex; justify-content: center; align-items: flex-start; padding: 48px 16px; overflow-y: auto; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .panel { width: 100%; max-width: 880px; background: #fff; color: #1d2330; border-radius: 14px; box-shadow: 0 20px 60px rgba(0,0,0,.25); overflow: hidden; }
    header { display: flex; align-items: center; gap: 12px; padding: 18px 22px; border-bottom: 1px solid #e7e9ee; }
    h1 { font-size: 18px; margin: 0; font-weight: 650; flex: 1; }
    .meta { font-size: 12px; color: #6b7280; }
    button { font: inherit; font-size: 13px; border: 1px solid #d5d9e0; background: #fff; color: #1d2330; border-radius: 8px; padding: 6px 10px; cursor: pointer; }
    button:hover { background: #f4f5f8; }
    .x { border: none; font-size: 20px; line-height: 1; padding: 4px 8px; color: #6b7280; }
    .toolbar { display: flex; gap: 14px; align-items: center; padding: 10px 22px; font-size: 13px; color: #4b5563; border-bottom: 1px solid #f0f1f4; }
    .toolbar label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .avg { margin-left: auto; font-weight: 600; color: #1d2330; }
    .list { padding: 8px 0; }
    .course { border-bottom: 1px solid #f0f1f4; }
    .course:last-child { border-bottom: none; }
    .row { display: flex; align-items: center; gap: 16px; padding: 14px 22px; cursor: pointer; }
    .row:hover { background: #fafbfc; }
    .name { flex: 1; min-width: 0; }
    .name a { color: #1d2330; text-decoration: none; font-weight: 600; font-size: 15px; }
    .name a:hover { text-decoration: underline; }
    .sub { font-size: 12px; color: #6b7280; margin-top: 3px; }
    .grade { text-align: right; min-width: 110px; }
    .big { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .tag { font-size: 11px; color: #6b7280; }
    .bar { height: 4px; background: #eef0f4; border-radius: 2px; margin-top: 6px; overflow: hidden; }
    .bar > i { display: block; height: 100%; border-radius: 2px; }
    .g-a { color: #15803d; } .g-b { color: #2563eb; } .g-c { color: #b45309; } .g-d { color: #dc2626; } .g-none { color: #9ca3af; }
    .bg-a { background: #22c55e; } .bg-b { background: #3b82f6; } .bg-c { background: #f59e0b; } .bg-d { background: #ef4444; }
    .chev { color: #9ca3af; width: 14px; transition: transform .15s; }
    .open .chev { transform: rotate(90deg); }
    .items { display: none; padding: 0 22px 14px 52px; }
    .open .items { display: block; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    td { padding: 6px 4px; border-top: 1px solid #f3f4f6; }
    td.r { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .muted { color: #9ca3af; }
    .hide-btn { font-size: 11px; padding: 3px 7px; color: #6b7280; }
    .msg { padding: 40px 22px; text-align: center; color: #6b7280; font-size: 14px; }
    .err { color: #b91c1c; }
    .spinner { width: 22px; height: 22px; border: 3px solid #e5e7eb; border-top-color: #3b82f6; border-radius: 50%; animation: spin .8s linear infinite; margin: 0 auto 10px; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .fab { position: fixed; right: 20px; bottom: 20px; z-index: 2147483645; border-radius: 999px; padding: 10px 16px; background: #1d2330; color: #fff; border: none; font-size: 13px; font-weight: 600; box-shadow: 0 6px 20px rgba(0,0,0,.25); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .fab:hover { background: #2d3546; }
    footer { padding: 10px 22px 16px; font-size: 11px; color: #9ca3af; }
    .tabs { display: flex; gap: 4px; padding: 0 22px; border-bottom: 1px solid #e7e9ee; }
    .tabs button { border: none; border-bottom: 2px solid transparent; border-radius: 0; padding: 10px 12px; color: #6b7280; font-weight: 600; background: none; }
    .tabs button:hover { color: #1d2330; background: none; }
    .tabs button.on { color: #1d2330; border-bottom-color: #3b82f6; }
    .section { padding: 14px 22px 4px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: #6b7280; }
    .section.overdue { color: #b91c1c; }
    .work { display: flex; align-items: center; gap: 14px; padding: 10px 22px; border-bottom: 1px solid #f3f4f6; font-size: 14px; }
    .work:hover { background: #fafbfc; }
    .when { width: 128px; flex-shrink: 0; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .when b { display: block; font-size: 13px; }
    .when span { font-size: 11px; color: #6b7280; }
    .work .name a { font-size: 14px; }
    .kind { font-size: 11px; color: #6b7280; border: 1px solid #e5e7eb; border-radius: 999px; padding: 1px 7px; white-space: nowrap; }
    .soon { color: #b45309; } .late { color: #b91c1c; }
  `;

  function band(pct) {
    if (pct === null || pct === undefined) return "none";
    if (pct >= 90) return "a";
    if (pct >= 80) return "b";
    if (pct >= 70) return "c";
    return "d";
  }

  function mount() {
    host = document.createElement("div");
    host.id = "all-grades-root";
    root = host.attachShadow({ mode: "open" });
    document.documentElement.appendChild(host);
    renderFab();
  }

  function renderFab() {
    root.innerHTML = `<style>${CSS}</style><button class="fab" title="Open Gradebook+">Gradebook+</button>`;
    root.querySelector(".fab").onclick = open;
  }

  let isOpen = false;
  function open() {
    isOpen = true;
    render();
    if (tab === "work") { if (!work.loadedAt && !work.loading) loadWork(); }
    else if (!state.loadedAt && !state.loading) load();
  }
  function close() {
    isOpen = false;
    renderFab();
    if (location.hash === "#all-grades") history.replaceState(null, "", location.pathname + location.search);
  }
  function toggle() { isOpen ? close() : open(); }

  function setTab(t) {
    tab = t;
    saveJSON(TAB_KEY, t);
    open();
  }

  // One grades load at a time; the assignments tab waits on it for the course list.
  let gradesPromise = null;
  function load() {
    gradesPromise ||= loadGrades().finally(() => { gradesPromise = null; });
    return gradesPromise;
  }

  async function loadGrades() {
    state = { ...state, loading: true, error: null };
    render();
    try {
      const enrollments = await getEnrollments();
      const results = await pool(enrollments, 4, async (e) => {
        const g = await getCourseGrades(e.OrgUnit.Id);
        return { e, g, summary: summarize(g) };
      });
      state.courses = results
        .filter((r) => r && !r.error)
        .sort((a, b) => a.e.OrgUnit.Name.localeCompare(b.e.OrgUnit.Name));
      state.loadedAt = new Date();
    } catch (err) {
      state.error = err.message || String(err);
    }
    state.loading = false;
    render();
  }

  async function loadWork() {
    work = { ...work, loading: true, error: null };
    render();
    try {
      if (!state.loadedAt) await load();
      if (state.error) throw new Error(state.error);
      const hidden = new Set(loadJSON(HIDDEN_KEY, []));
      const courses = state.courses.filter((c) => isCurrent(c.e) && !hidden.has(c.e.OrgUnit.Id));
      const lists = await pool(courses, 4, async (c) => {
        const items = await getCourseWork(c.e.OrgUnit.Id);
        return items.map((w) => ({ ...w, course: c.e.OrgUnit, grade: gradeFor(c.g.items, w.gradeItemId) }));
      });
      work.items = lists.filter(Array.isArray).flat();
      work.loadedAt = new Date();
    } catch (err) {
      work.error = err.message || String(err);
    }
    work.loading = false;
    render();
  }

  // The released grade for a work item, matched through its grade item id.
  function gradeFor(items, gradeItemId) {
    if (gradeItemId === null || gradeItemId === undefined) return null;
    const it = items.find((g) => String(g.GradeObjectIdentifier) === String(gradeItemId));
    if (!it) return null;
    const p = pctOf(it.PointsNumerator, it.PointsDenominator);
    const shown = it.DisplayedGrade?.trim() || (p !== null ? `${p.toFixed(1)}%` : "");
    return shown ? { shown, pct: p } : null;
  }

  function render() {
    if (!isOpen) return;
    const view = tab === "work" ? workView() : gradesView();
    const loadedAt = tab === "work" ? work.loadedAt : state.loadedAt;

    root.innerHTML = `
      <style>${CSS}</style>
      <div class="backdrop">
        <div class="panel" role="dialog" aria-label="Gradebook+">
          <header>
            <h1>Gradebook+</h1>
            <span class="meta">${loadedAt ? "Updated " + loadedAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : ""}</span>
            <button data-act="refresh">Refresh</button>
            <button class="x" data-act="close" aria-label="Close">×</button>
          </header>
          <nav class="tabs" role="tablist">
            <button role="tab" data-tab="grades" class="${tab === "grades" ? "on" : ""}">Grades</button>
            <button role="tab" data-tab="work" class="${tab === "work" ? "on" : ""}">Assignments</button>
          </nav>
          <div class="toolbar">${view.toolbar}</div>
          <div class="list">${view.body}</div>
          <footer>${view.footer}</footer>
        </div>
      </div>`;

    root.querySelector('[data-act="close"]').onclick = close;
    root.querySelector('[data-act="refresh"]').onclick = () => {
      if (tab === "work") { work.loadedAt = null; state.loadedAt = null; loadWork(); }
      else { state.loadedAt = null; work.loadedAt = null; load(); }
    };
    root.querySelectorAll("[data-tab]").forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
    root.querySelector(".backdrop").onclick = (ev) => { if (ev.target.classList.contains("backdrop")) close(); };
    view.wire();
  }

  function gradesView() {
    const hidden = new Set(loadJSON(HIDDEN_KEY, []));
    const showPast = loadJSON(SHOW_PAST_KEY, false);

    const visible = state.courses.filter((c) => (showPast || isCurrent(c.e)) && !hidden.has(c.e.OrgUnit.Id));
    const hiddenCount = state.courses.filter((c) => (showPast || isCurrent(c.e)) && hidden.has(c.e.OrgUnit.Id)).length;
    const withPct = visible.filter((c) => c.summary.pct !== null);
    const avg = withPct.length ? withPct.reduce((s, c) => s + c.summary.pct, 0) / withPct.length : null;

    let body;
    if (state.loading) {
      body = `<div class="msg"><div class="spinner"></div>Loading your courses and grades…</div>`;
    } else if (state.error) {
      body = `<div class="msg err">${esc(state.error)}</div>`;
    } else if (!visible.length) {
      body = `<div class="msg">No courses to show. Try "Show past courses" or "Unhide all".</div>`;
    } else {
      body = visible.map(courseHTML).join("");
    }

    return {
      toolbar: `
        <label><input type="checkbox" data-act="past" ${showPast ? "checked" : ""}> Show past courses</label>
        ${hiddenCount ? `<button data-act="unhide">Unhide all (${hiddenCount})</button>` : ""}
        <span class="avg">${avg !== null ? `Average: ${avg.toFixed(1)}%` : ""}</span>`,
      body,
      footer: `"Estimate" means the instructor hasn't released a final grade, so it's calculated from the items graded so far. Your official grade is on each course's Grades page.`,
      wire() {
        const $ = (sel) => root.querySelectorAll(sel);
        root.querySelector('[data-act="past"]').onchange = (ev) => { saveJSON(SHOW_PAST_KEY, ev.target.checked); render(); };
        const unhide = root.querySelector('[data-act="unhide"]');
        if (unhide) unhide.onclick = () => { saveJSON(HIDDEN_KEY, []); work.loadedAt = null; render(); };
        $(".row").forEach((row) => {
          row.onclick = (ev) => {
            if (ev.target.closest("a, button")) return;
            row.parentElement.classList.toggle("open");
          };
        });
        $(".hide-btn").forEach((b) => {
          b.onclick = () => {
            const set = new Set(loadJSON(HIDDEN_KEY, []));
            set.add(Number(b.dataset.id));
            saveJSON(HIDDEN_KEY, [...set]);
            work.loadedAt = null; // the assignments list follows hidden courses
            render();
          };
        });
      },
    };
  }

  // ---------- assignments tab ----------
  const DAY = 86400000;
  const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

  function relDay(t) {
    const days = Math.round((startOfDay(t) - startOfDay(Date.now())) / DAY);
    if (days === 0) return "Today";
    if (days === 1) return "Tomorrow";
    if (days === -1) return "Yesterday";
    return days > 0 ? `In ${days} days` : `${-days} days ago`;
  }

  function workView() {
    const showPast = loadJSON(SHOW_DONE_KEY, false);
    const now = Date.now();
    const dated = work.items.filter((w) => w.due && !isNaN(Date.parse(w.due)))
      .map((w) => ({ ...w, t: Date.parse(w.due) }))
      .sort((a, b) => a.t - b.t || a.name.localeCompare(b.name));
    const past = dated.filter((w) => w.t < now);
    const upcoming = dated.filter((w) => w.t >= now);
    const undated = work.items.filter((w) => !w.due || isNaN(Date.parse(w.due)))
      .sort((a, b) => a.course.Name.localeCompare(b.course.Name) || a.name.localeCompare(b.name));
    const thisWeek = upcoming.filter((w) => w.t < now + 7 * DAY).length;

    let body;
    if (work.loading) {
      body = `<div class="msg"><div class="spinner"></div>Loading assignments and quizzes from your courses…</div>`;
    } else if (work.error) {
      body = `<div class="msg err">${esc(work.error)}</div>`;
    } else if (!work.items.length) {
      body = `<div class="msg">No assignments or quizzes found in your current courses.</div>`;
    } else {
      const section = (title, list, cls = "") =>
        list.length ? `<div class="section ${cls}">${esc(title)} (${list.length})</div>${list.map(workHTML).join("")}` : "";
      body = (showPast ? section("Past due", past) : "")
        + section("Upcoming", upcoming)
        + section("No due date", undated);
      if (!body) body = `<div class="msg">Nothing upcoming. Tick "Show past due" to see older work.</div>`;
    }

    return {
      toolbar: `
        <label><input type="checkbox" data-act="past-work" ${showPast ? "checked" : ""}> Show past due${past.length ? ` (${past.length})` : ""}</label>
        <span class="avg">${work.loadedAt ? `${thisWeek} due in the next 7 days` : ""}</span>`,
      body,
      footer: `Assignments and quizzes from your current, unhidden courses, sorted by due date. Brightspace doesn't share submission status here, so check each item to see whether you've turned it in.`,
      wire() {
        root.querySelector('[data-act="past-work"]').onchange = (ev) => { saveJSON(SHOW_DONE_KEY, ev.target.checked); render(); };
      },
    };
  }

  function workHTML(w) {
    let when = `<b class="muted">—</b>`;
    if (w.t) {
      const d = new Date(w.t);
      const late = w.t < Date.now();
      const soon = !late && w.t < Date.now() + 2 * DAY;
      when = `<b class="${late && !w.grade ? "late" : soon ? "soon" : ""}">${esc(d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }))}</b>
        <span>${esc(d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))} · ${esc(relDay(w.t))}</span>`;
    }
    const grade = w.grade
      ? `<span class="${w.grade.pct !== null ? "g-" + band(w.grade.pct) : ""}" style="font-weight:600;font-variant-numeric:tabular-nums">${esc(w.grade.shown)}</span>`
      : "";
    return `
      <div class="work">
        <div class="when">${when}</div>
        <div class="name">
          <a href="${esc(w.url)}">${esc(w.name)}</a>
          <div class="sub">${esc(w.course.Code || w.course.Name)}</div>
        </div>
        ${grade}
        <span class="kind">${esc(w.kind)}</span>
      </div>`;
  }

  function courseHTML({ e, g, summary }) {
    const ou = e.OrgUnit;
    const b = band(summary.pct);
    const big = summary.display && summary.pct === null
      ? esc(summary.display)
      : summary.pct !== null ? `${summary.pct.toFixed(1)}%` : "—";
    const letter = summary.display && summary.pct !== null && !/%/.test(summary.display) ? ` · ${esc(summary.display)}` : "";
    const gradesUrl = `/d2l/lms/grades/my_grades/main.d2l?ou=${ou.Id}`;

    const rows = g.items
      .filter((it) => it.GradeObjectType !== 9 && it.GradeObjectType !== 7 && it.GradeObjectType !== 8)
      .map((it) => {
        const p = pctOf(it.PointsNumerator, it.PointsDenominator);
        const pts = num(it.PointsNumerator) !== null && num(it.PointsDenominator)
          ? `${+it.PointsNumerator.toFixed(2)} / ${+it.PointsDenominator.toFixed(2)}` : "";
        const shown = it.DisplayedGrade?.trim() || (p !== null ? `${p.toFixed(1)}%` : "");
        return `<tr>
          <td>${esc(it.GradeObjectName)}</td>
          <td class="r muted">${esc(pts)}</td>
          <td class="r ${p !== null ? "g-" + band(p) : "muted"}">${esc(shown) || "—"}</td>
        </tr>`;
      }).join("");

    return `
      <div class="course">
        <div class="row">
          <span class="chev">▶</span>
          <div class="name">
            <a href="${gradesUrl}">${esc(ou.Name)}</a>
            <div class="sub">${esc(ou.Code || "")}${ou.Code ? " · " : ""}${g.items.length} grade item${g.items.length === 1 ? "" : "s"}
              <button class="hide-btn" data-id="${ou.Id}" title="Hide this course">Hide</button></div>
          </div>
          <div class="grade">
            <div class="big g-${b}">${big}</div>
            <div class="tag">${summary.estimate ? esc(summary.source) : "Final" + letter}</div>
            ${summary.pct !== null ? `<div class="bar"><i class="bg-${b}" style="width:${Math.max(0, Math.min(100, summary.pct))}%"></i></div>` : ""}
          </div>
        </div>
        <div class="items">
          ${rows ? `<table>${rows}</table>` : `<div class="muted" style="font-size:13px">No released grade items.</div>`}
        </div>
      </div>`;
  }

  // ---------- wire up ----------
  // Skip the login page and other pages where you're not signed in.
  if (/\/d2l\/login/.test(location.pathname)) return;

  mount();
  chrome.runtime?.onMessage?.addListener((msg) => { if (msg?.type === "toggle-grades") toggle(); });
  if (location.hash === "#all-grades") open();
  document.addEventListener("keydown", (ev) => { if (ev.key === "Escape" && isOpen) close(); });
})();
