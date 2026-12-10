/*
 * Building lookup module — NYC OpenData "DOB NOW: Certificate of Occupancy" (pkdm-hqz6).
 *
 * Self-contained: injects its own styles and dialog. The host page calls
 *   BuildingLookup.init({ onApply(values, record), getCurrentValues() })
 * and then BuildingLookup.open() to show the dialog.
 *
 * Endpoints:
 *   - With an app token: SODA3  POST https://data.cityofnewyork.us/api/v3/views/pkdm-hqz6/query.json
 *   - Without a token:   SODA2  GET  https://data.cityofnewyork.us/resource/pkdm-hqz6.json?$query=...
 *     (the v3 endpoint rejects anonymous requests with 403 authentication_required)
 * The app token is stored only in this browser's localStorage and is sent only to data.cityofnewyork.us.
 */
(function () {
  "use strict";

  const DATASET_ID = "pkdm-hqz6";
  const V3_ENDPOINT = `https://data.cityofnewyork.us/api/v3/views/${DATASET_ID}/query.json`;
  const V2_ENDPOINT = `https://data.cityofnewyork.us/resource/${DATASET_ID}.json`;
  const TOKEN_STORAGE_KEY = "fisp-nyc-opendata-app-token";
  const RESULT_LIMIT = 50;
  const BOROUGHS = ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"];

  const STREET_ABBREVIATIONS = {
    ST: "STREET", STR: "STREET", AVE: "AVENUE", AV: "AVENUE", PL: "PLACE", BLVD: "BOULEVARD",
    RD: "ROAD", DR: "DRIVE", PKWY: "PARKWAY", LN: "LANE", CT: "COURT", TER: "TERRACE",
    SQ: "SQUARE", HWY: "HIGHWAY", EXPY: "EXPRESSWAY", TPKE: "TURNPIKE",
    E: "EAST", W: "WEST", N: "NORTH", S: "SOUTH"
  };

  let options = { onApply: () => {}, getCurrentValues: () => ({}) };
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
    return `SELECT * WHERE ${where} ORDER BY submitted_date DESC LIMIT ${RESULT_LIMIT}`;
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

  function titleCaseBorough(value) {
    return BOROUGHS.find(borough => borough.toUpperCase() === String(value || "").toUpperCase()) || value || "";
  }

  function formatIssuanceDate(value) {
    // Source format: "07/15/22  8:46:03 AM"
    const match = String(value || "").match(/^(\d{2})\/(\d{2})\/(\d{2})/);
    if (!match) return value || "";
    return `${match[1]}/${match[2]}/20${match[3]}`;
  }

  function recordToValues(record) {
    const addressParts = [`${record.house_no || ""} ${record.street_name || ""}`.trim(), titleCaseBorough(record.borough)];
    const stateZip = ["NY", record.zip_code].filter(Boolean).join(" ");
    return {
      "A.address": [...addressParts.filter(Boolean), stateZip].join(", "),
      "A.blockLot": [record.block && `Block ${record.block}`, record.lot && `Lot ${record.lot}`].filter(Boolean).join(", "),
      "A.bin": record.bin || "",
      "C.certificateOfOccupancy": [
        record.c_of_o_number,
        record.c_of_o_issuance_date && `(issued ${formatIssuanceDate(record.c_of_o_issuance_date)})`
      ].filter(Boolean).join(" ")
    };
  }

  const APPLY_LABELS = {
    "A.address": "Address",
    "A.blockLot": "Block and lot",
    "A.bin": "BIN",
    "C.certificateOfOccupancy": "Certificate of occupancy"
  };

  // ---------- UI ----------

  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      .bl-dialog { width: min(860px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; border: 1px solid #dce2dd; border-radius: 15px; color: #1d2927; box-shadow: 0 24px 64px rgb(25 42 36 / 22%); }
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
      .bl-form [hidden] { display: none; }
      .bl-status { min-height: 18px; margin: 12px 0 0; font-size: 12px; color: #64716e; }
      .bl-status.bl-error { color: #9a3e28; }
      .bl-results { display: grid; gap: 10px; margin-top: 10px; }
      .bl-card { padding: 13px 14px; border: 1px solid #dce2dd; border-radius: 10px; background: #fbfcfb; }
      .bl-card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
      .bl-card h3 { margin: 0; font-size: 14px; }
      .bl-card dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px 14px; margin: 10px 0 0; font-size: 12px; }
      .bl-card dt { color: #64716e; font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; }
      .bl-card dd { margin: 1px 0 0; overflow-wrap: anywhere; }
      .bl-token { margin-top: 18px; padding-top: 14px; border-top: 1px solid #dce2dd; font-size: 12px; color: #46534f; }
      .bl-token summary { cursor: pointer; font-weight: 700; }
      .bl-token p { margin: 8px 0; line-height: 1.5; color: #64716e; }
      .bl-token-row { display: flex; gap: 8px; }
      .bl-token-row input { flex: 1; }
      @media (max-width: 640px) {
        .bl-form, .bl-form.bl-bin-mode { grid-template-columns: 1fr; }
        .bl-card dl { grid-template-columns: repeat(2, minmax(0, 1fr)); }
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

  function buildDialog() {
    dialog = element("dialog", { className: "bl-dialog", "aria-labelledby": "bl-title" });

    const closeButton = element("button", { className: "button", type: "button", text: "Close" });
    closeButton.addEventListener("click", () => dialog.close());
    const header = element("div", { className: "bl-header" }, [
      element("div", {}, [
        element("h2", { id: "bl-title", text: "Look up building information" }),
        element("p", { text: "Searches NYC OpenData — DOB NOW: Certificate of Occupancy (COs issued through DOB NOW since March 2021)." })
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

    const body = element("div", { className: "bl-body" }, [modes, ui.form, ui.status, ui.results, token]);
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
    ui.searchButton.disabled = true;
    ui.results.replaceChildren();
    setStatus("Searching NYC OpenData…");
    try {
      const { rows, api } = await runQuery(buildQuery(criteria));
      lastResults = rows;
      if (rows.length === 0) {
        setStatus("No DOB NOW certificates of occupancy found. This dataset only covers COs issued through DOB NOW since March 2021; buildings with older COs will not appear.");
      } else {
        const capped = rows.length >= RESULT_LIMIT ? ` (showing the first ${RESULT_LIMIT})` : "";
        setStatus(`${rows.length} record${rows.length === 1 ? "" : "s"} found via ${api}${capped}, newest first.`);
      }
      renderResults(rows);
    } catch (error) {
      setStatus(`Search failed: ${error.message}`, true);
    } finally {
      ui.searchButton.disabled = false;
    }
  }

  function renderResults(rows) {
    ui.results.replaceChildren(...rows.map((record, index) => {
      const useButton = element("button", { className: "button primary", type: "button", text: "Use in report" });
      useButton.addEventListener("click", () => apply(lastResults[index]));
      const details = [
        ["BIN", record.bin],
        ["Block / Lot", [record.block, record.lot].filter(Boolean).join(" / ")],
        ["BBL", record.bbl],
        ["C of O number", record.c_of_o_number],
        ["Issued", formatIssuanceDate(record.c_of_o_issuance_date)],
        ["Status", record.c_of_o_status],
        ["Filing type", record.c_of_o_filing_type],
        ["Job type", record.job_type],
        ["Job #", record.job_filing_name],
        ["Dwelling units", record.number_of_dwelling_units],
        ["Community board", record.community_board],
        ["Neighborhood", record.ntaname]
      ].filter(([, value]) => value);
      const list = element("dl", {}, details.flatMap(([label, value]) => [element("div", {}, [element("dt", { text: label }), element("dd", { text: value })])]));
      return element("article", { className: "bl-card" }, [
        element("div", { className: "bl-card-head" }, [
          element("h3", { text: recordToValues(record)["A.address"] }),
          useButton
        ]),
        list
      ]);
    }));
  }

  function apply(record) {
    const values = recordToValues(record);
    const current = options.getCurrentValues(Object.keys(values)) || {};
    const changes = Object.entries(values).filter(([key, value]) => value && value !== (current[key] || ""));
    const overwrites = changes.filter(([key]) => (current[key] || "").trim());
    if (changes.length === 0) {
      setStatus("The report already contains this building's information.");
      return;
    }
    if (overwrites.length) {
      const lines = overwrites.map(([key, value]) => `• ${APPLY_LABELS[key]}: "${current[key]}" → "${value}"`);
      if (!window.confirm(`Replace these existing report values?\n\n${lines.join("\n")}`)) return;
    }
    options.onApply(Object.fromEntries(changes), record);
    setStatus(`Filled ${changes.map(([key]) => APPLY_LABELS[key]).join(", ")}.`);
    dialog.close();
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
      dialog.showModal();
      ui.modeBin.checked ? ui.bin.focus() : ui.houseNumber.focus();
    },
    // Exposed for testing.
    _buildQuery: buildQuery,
    _recordToValues: recordToValues
  };
})();
