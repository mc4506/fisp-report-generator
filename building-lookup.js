/*
 * Prior filing lookup module — NYC OpenData "DOB NOW: Safety – Facades Compliance Filings" (xubg-57si).
 *
 * Finds a building's previous FISP (TR6) filings by BIN or by house number / street / borough, lets the
 * user pick the prior filing, shows which report fields it would fill, and applies the checked ones.
 *
 * Self-contained: injects its own styles and dialog. The host page calls
 *   BuildingLookup.init({ getCurrentValues(keys), fieldLabel(key), onApply(values, filing) })
 * and then BuildingLookup.open({ bin }) to show the dialog.
 *
 * Endpoints:
 *   - With an app token: SODA3  POST https://data.cityofnewyork.us/api/v3/views/xubg-57si/query.json
 *   - Without a token:   SODA2  GET  https://data.cityofnewyork.us/resource/xubg-57si.json?$query=...
 *     (the v3 endpoint rejects anonymous requests with 403 authentication_required)
 * The app token is stored only in this browser's localStorage and is sent only to data.cityofnewyork.us.
 */
(function () {
  "use strict";

  const DATASET_ID = "xubg-57si";
  const V3_ENDPOINT = `https://data.cityofnewyork.us/api/v3/views/${DATASET_ID}/query.json`;
  const V2_ENDPOINT = `https://data.cityofnewyork.us/resource/${DATASET_ID}.json`;
  const TOKEN_STORAGE_KEY = "fisp-nyc-opendata-app-token";
  const RESULT_LIMIT = 100;
  const BOROUGHS = ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"];

  const STREET_ABBREVIATIONS = {
    ST: "STREET", STR: "STREET", AVE: "AVENUE", AV: "AVENUE", PL: "PLACE", BLVD: "BOULEVARD",
    RD: "ROAD", DR: "DRIVE", PKWY: "PARKWAY", LN: "LANE", CT: "COURT", TER: "TERRACE",
    SQ: "SQUARE", HWY: "HIGHWAY", EXPY: "EXPRESSWAY", TPKE: "TURNPIKE",
    E: "EAST", W: "WEST", N: "NORTH", S: "SOUTH"
  };

  let options = { onApply: () => {}, getCurrentValues: () => ({}), fieldLabel: key => key };
  let dialog;
  let ui = {};
  let lastResults = [];

  // ---------- Query building ----------

  function soqlString(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
  }

  // "W 42nd St" -> "%WEST%42%STREET%" so it matches "WEST 42 STREET" and "WEST 42ND STREET".
  function streetPattern(street) {
    const words = String(street)
      .toUpperCase()
      .replace(/[.,#]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map(word => STREET_ABBREVIATIONS[word] || word)
      .map(word => word.replace(/^(\d+)(ST|ND|RD|TH)$/, "$1"));
    return words.length ? `%${words.join("%")}%` : "";
  }

  function buildQuery(criteria) {
    let where;
    if (criteria.mode === "bin") {
      where = `bin = ${soqlString(criteria.bin)}`;
    } else {
      where = [
        `upper(house_no) = ${soqlString(criteria.houseNumber.toUpperCase().replace(/\s+/g, ""))}`,
        `upper(street_name) like ${soqlString(streetPattern(criteria.streetName))}`,
        `borough = ${soqlString(criteria.borough)}`
      ].join(" AND ");
    }
    return `SELECT * WHERE ${where} ORDER BY filing_date DESC, submitted_on DESC LIMIT ${RESULT_LIMIT}`;
  }

  function extractRows(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.rows)) return payload.rows;
    if (payload && Array.isArray(payload.data)) return payload.data;
    throw new Error("Unexpected response format from NYC OpenData.");
  }

  async function runQuery(query) {
    const token = getToken();
    let response;
    if (token) {
      response = await fetch(V3_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-App-Token": token },
        body: JSON.stringify({ query, page: { pageNumber: 1, pageSize: RESULT_LIMIT }, includeSynthetic: false })
      });
    } else {
      response = await fetch(`${V2_ENDPOINT}?${new URLSearchParams({ $query: query })}`);
    }
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try {
        const body = await response.json();
        if (body && body.message) message = body.message;
      } catch (error) { /* keep the status text */ }
      if (response.status === 401 || response.status === 403) message += " — check the app token.";
      throw new Error(message);
    }
    return { rows: extractRows(await response.json()), api: token ? "v3 (app token)" : "v2 (anonymous)" };
  }

  // ---------- Formatting ----------

  function clean(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  // "MICHAEL  CHEN" -> "Michael Chen"; leaves mixed-case names alone.
  function personName(value) {
    const name = clean(value);
    if (name !== name.toUpperCase()) return name;
    return name.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (match, separator, letter) => separator + letter.toUpperCase());
  }

  function isoDate(value) {
    const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    return match ? `${match[1]}-${match[2]}-${match[3]}` : "";
  }

  function displayDate(value) {
    const iso = isoDate(value);
    if (!iso) return "";
    const [year, month, day] = iso.split("-");
    return `${month}/${day}/${year}`;
  }

  function longDate(value) {
    const iso = isoDate(value);
    if (!iso) return "";
    const [year, month, day] = iso.split("-").map(Number);
    return new Date(year, month - 1, day).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
  }

  // "TR6-918159-9B-I1" -> { cycle: 9, letter: "B" }
  function subCycle(filing) {
    const match = String(filing.tr6_no || "").match(/^TR6-\d+-(\d+)([A-Z])/i);
    if (match) return { cycle: Number(match[1]), letter: match[2].toUpperCase() };
    const cycle = Number(filing.cycle);
    return { cycle: Number.isFinite(cycle) ? cycle : NaN, letter: "" };
  }

  function subCycleLabel(filing) {
    const { cycle, letter } = subCycle(filing);
    return Number.isFinite(cycle) ? `${cycle}${letter}` : clean(filing.cycle);
  }

  // DOB control numbers are the cycle number followed by a base: 913489 (cycle 9) -> 1013489 (cycle 10).
  function nextControlNumber(filing) {
    const control = clean(filing.control_no);
    const { cycle } = subCycle(filing);
    if (!control || !Number.isFinite(cycle) || !control.startsWith(String(cycle))) return "";
    return `${cycle + 1}${control.slice(String(cycle).length)}`;
  }

  // The dataset has two statuses per filing. filing_status is what was filed (e.g. UNSAFE on a Cycle 8A initial
  // report). current_status is what DOB NOW lists today, which changes when a later amended filing corrects the
  // condition (that same 8A report now reads SAFE). Prior-cycle comparisons must use the status as filed.
  function filingStatus(filing) {
    return clean(filing.filing_status || filing.current_status);
  }

  // The status DOB NOW lists today when it differs from the status as filed; otherwise "".
  function statusNow(filing) {
    const filed = filingStatus(filing);
    const now = clean(filing.current_status);
    if (!now || !filed || /no report filed/i.test(filed)) return "";
    return now.toUpperCase() === filed.toUpperCase() ? "" : now;
  }

  const filedOn = row => isoDate(row.filing_date || row.submitted_on);

  // Filings with a filing date first (newest first); auto-generated "No Report Filed" placeholders last.
  function sortFilings(rows) {
    const dated = rows.filter(row => filedOn(row));
    const undated = rows.filter(row => !filedOn(row));
    return [...dated.sort((a, b) => filedOn(b).localeCompare(filedOn(a))), ...undated];
  }

  function formatAddress(filing) {
    return [clean(`${filing.house_no || ""} ${filing.street_name || ""}`), clean(filing.borough), "NY"].filter(Boolean).join(", ");
  }

  function historyLine(filing) {
    const parts = [`Cycle ${subCycleLabel(filing)}`, filing.filing_type && clean(filing.filing_type), filingStatus(filing)].filter(Boolean);
    const filed = displayDate(filing.filing_date || filing.submitted_on);
    const now = statusNow(filing);
    return `${parts.join(" – ")}${filed ? `, filed ${filed}` : ""}${now ? `; DOB NOW now lists ${now}` : ""} (${clean(filing.tr6_no)})`;
  }

  function priorConditionsText(filing, history) {
    const firm = clean(filing.qewi_bus_name);
    const qewi = personName(filing.qewi_name);
    const preparedBy = [firm, qewi && `QEWI ${qewi}`].filter(Boolean).join(", ");
    const filed = longDate(filing.filing_date || filing.submitted_on);
    const status = filingStatus(filing);
    const lines = [
      `The previously filed Cycle ${subCycleLabel(filing)} FISP Report (${clean(filing.tr6_no)})${preparedBy ? `, prepared by ${preparedBy},` : ""}${filed ? ` was filed on ${filed} and` : ""} classified the building as "${status}".`
    ];
    const now = statusNow(filing);
    if (now) lines.push(`DOB NOW currently lists the status of this filing as "${now}" (see the filing history below for the later filing).`);
    // Filings of this building up to the chosen one, plus any later filings in the same cycle (e.g. an amended report).
    const sameBuilding = history.filter(row => row.bin === filing.bin && filedOn(row)
      && (filedOn(row) <= filedOn(filing) || row.control_no === filing.control_no));
    if (sameBuilding.length > 1) {
      sameBuilding.sort((a, b) => filedOn(a).localeCompare(filedOn(b)));
      lines.push("", "Filing history (NYC DOB NOW):", ...sameBuilding.map(row => `- ${historyLine(row)}`));
    }
    return lines.join("\n");
  }

  // Report fields filled from the chosen prior filing, keyed as "<sectionId>.<fieldId>".
  function filingToValues(filing, history = []) {
    const { cycle, letter } = subCycle(filing);
    const hasCycle = Number.isFinite(cycle);
    const wallTypes = [clean(filing.exterior_wall_type_s_), clean(filing.exterior_wall_type_other_description)].filter(Boolean).join("; ");
    const wallMaterials = [clean(filing.exterior_wall_material_s_), clean(filing.exterior_wall_material_other_description)].filter(Boolean).join("; ");
    const ownerEntity = clean(filing.owner_bus_name);
    const ownerPerson = personName(filing.owner_name);
    const ownerCityLine = [clean(filing.owner_city), [clean(filing.owner_state), clean(filing.owner_zip)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const qewiLicense = clean(filing.qewi_nys_lic_no);
    return {
      "identification.controlNumber": nextControlNumber(filing),
      "identification.filingCycle": hasCycle ? String(cycle + 1) : "",
      "identification.filingWindow": hasCycle && letter ? `Sub-cycle ${cycle + 1}${letter}` : "",
      "A.address": formatAddress(filing),
      "A.blockLot": [filing.block && `Block ${clean(filing.block)}`, filing.lot && `Lot ${clean(filing.lot)}`].filter(Boolean).join(", "),
      "A.bin": clean(filing.bin),
      "B.owner": [ownerEntity, ownerPerson].filter(Boolean).join(" — Attn: "),
      "B.ownerAddress": [clean(filing.owner_bus_street_name), ownerCityLine].filter(Boolean).join(", "),
      "C.wallConstruction": [wallTypes && `Exterior wall type: ${wallTypes}.`, wallMaterials && `Exterior wall material: ${wallMaterials}.`].filter(Boolean).join(" "),
      "J.priorTr6": clean(filing.tr6_no),
      "J.priorCycle": subCycleLabel(filing),
      "J.priorStatus": filingStatus(filing),
      "J.priorFilingDate": isoDate(filing.filing_date || filing.submitted_on),
      "J.priorFirm": clean(filing.qewi_bus_name),
      "J.priorQewi": [personName(filing.qewi_name), qewiLicense && `(${qewiLicense})`].filter(Boolean).join(" "),
      "J.priorConditions": priorConditionsText(filing, history)
    };
  }

  // ---------- UI ----------

  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      .bl-dialog { width: min(900px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; border: 1px solid #dce2dd; border-radius: 15px; color: #1d2927; box-shadow: 0 24px 64px rgb(25 42 36 / 22%); }
      .bl-dialog::backdrop { background: rgb(20 35 30 / 45%); }
      .bl-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 20px 24px 14px; border-bottom: 1px solid #dce2dd; }
      .bl-header h2 { margin: 0; font-size: 19px; letter-spacing: -.02em; }
      .bl-header p { margin: 5px 0 0; color: #64716e; font-size: 12px; line-height: 1.5; }
      .bl-body { padding: 18px 24px 22px; overflow-y: auto; max-height: calc(100vh - 170px); }
      .bl-modes { display: inline-flex; gap: 4px; padding: 3px; margin-bottom: 14px; border-radius: 9px; background: #eef2ef; }
      .bl-modes label { padding: 6px 12px; border-radius: 7px; font-size: 12px; font-weight: 650; cursor: pointer; color: #46534f; }
      .bl-modes input { position: absolute; opacity: 0; pointer-events: none; }
      .bl-modes label:has(input:checked) { background: #fff; color: #174536; box-shadow: 0 1px 3px rgb(0 0 0 / 10%); }
      .bl-modes label:has(input:focus-visible) { outline: 3px solid #d5a74e; }
      .bl-form { display: grid; grid-template-columns: 1fr 2fr 1.3fr auto; gap: 10px; align-items: end; }
      .bl-form.bl-bin-mode { grid-template-columns: 1fr auto; }
      .bl-form label { display: grid; gap: 5px; font-size: 12px; font-weight: 700; color: #293632; }
      .bl-form input, .bl-form select, .bl-token input { min-height: 38px; padding: 8px 10px; border: 1px solid #d6ded8; border-radius: 8px; font: inherit; font-size: 13px; background: #fff; }
      .bl-form [hidden], .bl-dialog [hidden] { display: none !important; }
      .bl-status { min-height: 18px; margin: 12px 0 0; font-size: 12px; color: #64716e; }
      .bl-status.bl-error { color: #9a3e28; }
      .bl-results { display: grid; gap: 10px; margin-top: 10px; }
      .bl-card { padding: 13px 14px; border: 1px solid #dce2dd; border-radius: 10px; background: #fbfcfb; }
      .bl-card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
      .bl-card h3 { margin: 0; font-size: 14px; }
      .bl-card-sub { margin: 3px 0 0; color: #64716e; font-size: 12px; }
      .bl-badge { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 99px; font-size: 10.5px; font-weight: 800; letter-spacing: .04em; vertical-align: 1px; background: #e6f0e9; color: #174536; }
      .bl-badge.bl-swarmp { background: #fff1d6; color: #7a4a0c; }
      .bl-badge.bl-unsafe { background: #fbe1dc; color: #8d3c31; }
      .bl-card dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 14px; margin: 10px 0 0; font-size: 12px; }
      .bl-card dt { color: #64716e; font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; }
      .bl-card dd { margin: 1px 0 0; overflow-wrap: anywhere; }
      .bl-review h3 { margin: 0 0 4px; font-size: 15px; }
      .bl-review > p { margin: 0 0 12px; color: #64716e; font-size: 12px; line-height: 1.5; }
      .bl-review-list { display: grid; gap: 6px; }
      .bl-review-item { display: grid; grid-template-columns: 18px 170px minmax(0, 1fr); gap: 10px; align-items: start; padding: 9px 11px; border: 1px solid #dce2dd; border-radius: 8px; font-size: 12px; }
      .bl-review-item input { width: 15px; height: 15px; margin: 1px 0 0; accent-color: #245c4b; }
      .bl-review-item strong { color: #293632; }
      .bl-review-value { white-space: pre-wrap; overflow-wrap: anywhere; }
      .bl-review-current { display: block; margin-top: 4px; color: #9a5c14; font-size: 11px; white-space: pre-wrap; }
      .bl-review-actions { display: flex; justify-content: space-between; gap: 9px; margin-top: 14px; }
      .bl-token { margin-top: 18px; padding-top: 14px; border-top: 1px solid #dce2dd; font-size: 12px; color: #46534f; }
      .bl-token summary { cursor: pointer; font-weight: 700; }
      .bl-token p { margin: 8px 0; line-height: 1.5; color: #64716e; }
      .bl-token-row { display: flex; gap: 8px; }
      .bl-token-row input { flex: 1; }
      @media (max-width: 640px) {
        .bl-form, .bl-form.bl-bin-mode { grid-template-columns: 1fr; }
        .bl-card dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .bl-review-item { grid-template-columns: 18px minmax(0, 1fr); }
        .bl-review-item .bl-review-value { grid-column: 2; }
      }
    `;
    document.head.append(style);
  }

  function element(tag, attributes = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(attributes).forEach(([key, value]) => {
      if (key === "text") node.textContent = value;
      else if (key === "className") node.className = value;
      else node.setAttribute(key, value);
    });
    node.append(...children);
    return node;
  }

  function statusBadge(status) {
    const upper = status.toUpperCase();
    const variant = upper.includes("UNSAFE") ? " bl-unsafe" : upper.includes("SWARMP") ? " bl-swarmp" : "";
    return element("span", { className: `bl-badge${variant}`, text: status });
  }

  function buildDialog() {
    dialog = element("dialog", { className: "bl-dialog", "aria-labelledby": "bl-title" });

    const closeButton = element("button", { className: "button", type: "button", text: "Close" });
    closeButton.addEventListener("click", () => dialog.close());
    const header = element("div", { className: "bl-header" }, [
      element("div", {}, [
        element("h2", { id: "bl-title", text: "Look up prior FISP filings" }),
        element("p", { text: "Searches NYC OpenData — DOB NOW: Safety – Facades Compliance Filings. Choose the prior filing to prefill building, owner, cycle, and previous-cycle fields." })
      ]),
      closeButton
    ]);

    const modeBin = element("input", { type: "radio", name: "bl-mode", value: "bin" });
    const modeAddress = element("input", { type: "radio", name: "bl-mode", value: "address" });
    modeBin.checked = true;
    const modes = element("div", { className: "bl-modes", role: "radiogroup", "aria-label": "Search by" }, [
      element("label", {}, [modeBin, "By BIN"]),
      element("label", {}, [modeAddress, "By address"])
    ]);

    ui.bin = element("input", { type: "text", inputmode: "numeric", placeholder: "e.g. 4596128", maxlength: "7", autocomplete: "off" });
    ui.houseNumber = element("input", { type: "text", placeholder: "e.g. 44-26", autocomplete: "off" });
    ui.streetName = element("input", { type: "text", placeholder: "e.g. Purves Street", autocomplete: "off" });
    ui.borough = element("select", {}, [new Option("Choose borough", ""), ...BOROUGHS.map(b => new Option(b, b))]);
    ui.binLabel = element("label", {}, ["BIN", ui.bin]);
    ui.houseLabel = element("label", {}, ["House number", ui.houseNumber]);
    ui.streetLabel = element("label", {}, ["Street name", ui.streetName]);
    ui.boroughLabel = element("label", {}, ["Borough", ui.borough]);
    ui.searchButton = element("button", { className: "button dark", type: "submit", text: "Search" });
    ui.form = element("form", { className: "bl-form" }, [ui.binLabel, ui.houseLabel, ui.streetLabel, ui.boroughLabel, ui.searchButton]);
    ui.form.addEventListener("submit", event => {
      event.preventDefault();
      search();
    });

    const setMode = () => {
      const isBin = modeBin.checked;
      ui.form.classList.toggle("bl-bin-mode", isBin);
      ui.binLabel.hidden = !isBin;
      [ui.houseLabel, ui.streetLabel, ui.boroughLabel].forEach(label => { label.hidden = isBin; });
      (isBin ? ui.bin : ui.houseNumber).focus();
    };
    modeBin.addEventListener("change", setMode);
    modeAddress.addEventListener("change", setMode);
    ui.modeBin = modeBin;

    ui.status = element("p", { className: "bl-status", "aria-live": "polite" });
    ui.results = element("div", { className: "bl-results" });
    ui.review = element("section", { className: "bl-review", "aria-label": "Fields to fill" });
    ui.review.hidden = true;
    ui.searchArea = element("div", {}, [modes, ui.form, ui.status, ui.results]);

    ui.token = element("input", { type: "password", placeholder: "NYC OpenData app token", autocomplete: "off" });
    const saveToken = element("button", { className: "button", type: "button", text: "Save token" });
    saveToken.addEventListener("click", () => {
      setToken(ui.token.value.trim());
      updateTokenSummary();
      setStatus(getToken() ? "App token saved in this browser. Searches will use the v3 API." : "App token removed. Searches will use the anonymous v2 API.");
    });
    ui.tokenSummary = element("summary");
    const token = element("details", { className: "bl-token" }, [
      ui.tokenSummary,
      element("p", { text: "The v3 query endpoint requires an app token (free from data.cityofnewyork.us → Developer Settings). Without one, searches use the anonymous v2 endpoint, which returns the same data at a lower rate limit. The token is stored only in this browser." }),
      element("div", { className: "bl-token-row" }, [ui.token, saveToken])
    ]);

    const body = element("div", { className: "bl-body" }, [ui.searchArea, ui.review, token]);
    dialog.append(header, body);
    document.body.append(dialog);
    setMode();
    updateTokenSummary();
  }

  function updateTokenSummary() {
    ui.tokenSummary.textContent = getToken() ? "API: v3 with saved app token" : "API: v2 anonymous (add an app token for v3)";
    ui.token.value = getToken();
  }

  function setStatus(message, isError = false) {
    ui.status.textContent = message;
    ui.status.classList.toggle("bl-error", isError);
  }

  function readCriteria() {
    if (ui.modeBin.checked) {
      const bin = ui.bin.value.trim();
      if (!/^\d{7}$/.test(bin)) throw new Error("Enter a 7-digit BIN.");
      return { mode: "bin", bin };
    }
    const houseNumber = ui.houseNumber.value.trim();
    const streetName = ui.streetName.value.trim();
    const borough = ui.borough.value;
    if (!houseNumber || !streetName || !borough) throw new Error("Enter a house number, street name, and borough.");
    return { mode: "address", houseNumber, streetName, borough };
  }

  async function search() {
    let criteria;
    try {
      criteria = readCriteria();
    } catch (error) {
      setStatus(error.message, true);
      return;
    }
    showSearch();
    ui.searchButton.disabled = true;
    ui.results.replaceChildren();
    setStatus("Searching NYC OpenData…");
    try {
      const { rows, api } = await runQuery(buildQuery(criteria));
      lastResults = sortFilings(rows);
      if (rows.length === 0) {
        setStatus("No facade compliance filings found for this building in DOB NOW.");
      } else {
        const buildings = new Set(rows.map(row => row.bin)).size;
        const capped = rows.length >= RESULT_LIMIT ? ` (showing the first ${RESULT_LIMIT})` : "";
        setStatus(`${rows.length} filing${rows.length === 1 ? "" : "s"}${buildings > 1 ? ` across ${buildings} buildings` : ""} found via ${api}${capped}, newest first. Choose the prior filing for this report.`);
      }
      renderResults(lastResults);
    } catch (error) {
      setStatus(`Search failed: ${error.message}`, true);
    } finally {
      ui.searchButton.disabled = false;
    }
  }

  function renderResults(rows) {
    ui.results.replaceChildren(...rows.map((filing, index) => {
      const useButton = element("button", { className: "button primary", type: "button", text: "Use as prior filing" });
      useButton.addEventListener("click", () => showReview(lastResults[index]));
      const penalties = ["late_filing_amt", "failure_to_file_amt", "failure_to_correct_amt"]
        .filter(key => Number(filing[key]) > 0)
        .map(key => `${key.replace(/_amt$/, "").replace(/_/g, " ")} $${Number(filing[key]).toLocaleString("en-US")}`)
        .join("; ");
      const details = [
        ["Address", formatAddress(filing)],
        ["BIN", filing.bin],
        ["Block / Lot", [filing.block, filing.lot].filter(Boolean).join(" / ")],
        ["Filing type", filing.filing_type],
        ["Filed", displayDate(filing.filing_date || filing.submitted_on)],
        ["Field inspection completed", displayDate(filing.field_inspection_completed_date)],
        ["Status as filed", filingStatus(filing)],
        ["Status now in DOB NOW", statusNow(filing)],
        ["Prior status", filing.prior_status],
        ["Prior cycle filed", displayDate(filing.prior_cycle_filing_date)],
        ["QEWI", [personName(filing.qewi_name), clean(filing.qewi_nys_lic_no)].filter(Boolean).join(", ")],
        ["QEWI firm", clean(filing.qewi_bus_name)],
        ["Owner", [clean(filing.owner_bus_name), personName(filing.owner_name)].filter(Boolean).join(" — ")],
        ["Exterior wall type", clean(filing.exterior_wall_type_s_)],
        ["Exterior wall material", clean(filing.exterior_wall_material_s_)],
        ["Penalties", penalties],
        ["Comments", clean(filing.comments)]
      ].filter(([, value]) => value);
      const list = element("dl", {}, details.map(([label, value]) => element("div", {}, [element("dt", { text: label }), element("dd", { text: value })])));
      const status = filingStatus(filing);
      return element("article", { className: "bl-card" }, [
        element("div", { className: "bl-card-head" }, [
          element("div", {}, [
            element("h3", {}, [`Cycle ${subCycleLabel(filing)}`, ...(status ? [statusBadge(status)] : [])]),
            element("p", { className: "bl-card-sub", text: `${clean(filing.tr6_no)}${statusNow(filing) ? ` · status as filed; DOB NOW now lists ${statusNow(filing)}` : ""}` })
          ]),
          useButton
        ]),
        list
      ]);
    }));
  }

  function showSearch() {
    ui.review.hidden = true;
    ui.searchArea.hidden = false;
  }

  function showReview(filing) {
    const values = filingToValues(filing, lastResults);
    const keys = Object.keys(values).filter(key => values[key]);
    const current = options.getCurrentValues(keys) || {};
    const checkboxes = [];

    const items = keys.map(key => {
      const existing = String(current[key] || "");
      const unchanged = existing === values[key];
      const checkbox = element("input", { type: "checkbox" });
      checkbox.checked = !existing.trim();
      checkbox.disabled = unchanged;
      checkbox.dataset.key = key;
      checkboxes.push(checkbox);
      const valueCell = element("span", { className: "bl-review-value", text: values[key] });
      if (unchanged) valueCell.append(element("span", { className: "bl-review-current", text: "Already in the report." }));
      else if (existing.trim()) valueCell.append(element("span", { className: "bl-review-current", text: `Replaces: ${existing}` }));
      return element("label", { className: "bl-review-item" }, [checkbox, element("strong", { text: options.fieldLabel(key) }), valueCell]);
    });

    const backButton = element("button", { className: "button", type: "button", text: "← Back to results" });
    backButton.addEventListener("click", showSearch);
    const applyButton = element("button", { className: "button dark", type: "button", text: "Fill selected fields" });
    applyButton.addEventListener("click", () => {
      const selected = checkboxes.filter(box => box.checked && !box.disabled).map(box => box.dataset.key);
      if (selected.length === 0) {
        backButton.focus();
        return;
      }
      options.onApply(Object.fromEntries(selected.map(key => [key, values[key]])), filing);
      dialog.close();
    });

    ui.review.replaceChildren(
      element("h3", { text: `Prior filing: Cycle ${subCycleLabel(filing)} — ${clean(filing.tr6_no)}` }),
      element("p", { text: "Empty report fields are checked. Fields that already have content are unchecked; check them to replace. The next-cycle control number is derived from the prior one (cycle digits + base) — confirm it against DOB NOW." }),
      element("div", { className: "bl-review-list" }, items),
      element("div", { className: "bl-review-actions" }, [backButton, applyButton])
    );
    ui.searchArea.hidden = true;
    ui.review.hidden = false;
    applyButton.focus();
  }

  // ---------- Token storage ----------

  function getToken() {
    try { return localStorage.getItem(TOKEN_STORAGE_KEY) || ""; } catch (error) { return ""; }
  }

  function setToken(token) {
    try {
      if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
      else localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch (error) { /* storage unavailable */ }
  }

  // ---------- Public API ----------

  window.BuildingLookup = {
    init(config) {
      options = { ...options, ...config };
      injectStyles();
      buildDialog();
    },
    open(prefill = {}) {
      if (!dialog) throw new Error("BuildingLookup.init() must be called first.");
      if (prefill.bin && /^\d{7}$/.test(prefill.bin.trim())) ui.bin.value = prefill.bin.trim();
      showSearch();
      dialog.showModal();
      ui.modeBin.checked ? ui.bin.focus() : ui.houseNumber.focus();
    },
    // Exposed for testing.
    _buildQuery: buildQuery,
    _filingToValues: filingToValues,
    _filingStatus: filingStatus,
    _statusNow: statusNow,
    _sortFilings: sortFilings
  };
})();
