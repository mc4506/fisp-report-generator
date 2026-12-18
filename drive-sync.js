/*
 * Google Drive sync module — stores reports (and their photos) in the signed-in user's own Google Drive.
 *
 * Layout in Drive (created by this app, visible to the user):
 *   FISP Reports/                     (root folder, appProperties.fispType = "root")
 *     <report title>/                 (one folder per report, fispType = "report")
 *       report.json                   (all report fields, lists, causes and photo metadata; fispType = "report-json")
 *       <photoKey>.jpg ...            (one file per photo; fispType = "photo", appProperties.photoKey)
 *
 * Permission: only the narrow "drive.file" scope, so the app can see just the files it created — never
 * the rest of the user's Drive. The access token lives in memory only (about an hour); a flag in
 * localStorage remembers that the user connected so a silent re-authorization is attempted on reload.
 *
 * The host page (index.html) supplies callbacks; see DriveSync.init().
 */
(function () {
  "use strict";

  const SCOPE = "https://www.googleapis.com/auth/drive.file";
  const API = "https://www.googleapis.com/drive/v3";
  const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
  const ROOT_NAME = "FISP Reports";
  const FOLDER_MIME = "application/vnd.google-apps.folder";
  const REPORT_FORMAT = "fisp-report-builder-drive-report";
  const CONNECTED_FLAG = "fisp-drive-connected";
  const SYNC_DELAY_MS = 3000;
  const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;

  let host = null;
  let token = null; // { value, expiresAt }
  let tokenClient = null;
  let tokenPromise = null;
  let gisPromise = null;
  let allowPrompt = false;
  let rootId = null;
  let syncing = false;
  let rerun = false;
  let timer = null;
  let retryDelay = SYNC_DELAY_MS * 2;
  let dirty = false;
  let paused = false;
  let changeSeq = 0;
  let account = null;
  let lastSyncedAt = null;
  let reports = null;
  let state = { kind: "idle", message: "" };
  const lastBody = new Map(); // report.json file id -> content key last uploaded/downloaded

  // ---------- Small helpers ----------

  const escapeQuery = value => String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");

  function userError(message, extra = {}) {
    return Object.assign(new Error(message), extra);
  }

  async function pool(limit, items, worker) {
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        await worker(items[index], index);
      }
    });
    await Promise.all(runners);
  }

  function photoSignature(photos) {
    return photos.map(photo => photo.key).sort().join(",");
  }

  function reportPayload(draft) {
    return {
      format: REPORT_FORMAT,
      version: 1,
      draft: {
        currentSection: draft.currentSection,
        fields: draft.fields,
        lists: draft.lists,
        photos: draft.photos,
        causes: draft.causes,
        completed: draft.completed
      }
    };
  }

  // Used to decide whether anything worth uploading changed; ignores which section is open.
  function contentKey(draft) {
    return JSON.stringify({ ...reportPayload(draft).draft, currentSection: 0 });
  }

  function shortTitle(title) {
    return Array.from(String(title)).slice(0, 80).join("");
  }

  function extensionFor(type) {
    return { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" }[type] || "img";
  }

  function multipartBody(metadata, blob, mime) {
    const boundary = `fisp${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--`
    ]);
    return { body, contentType: `multipart/related; boundary=${boundary}` };
  }

  // ---------- Status ----------

  function setState(kind, message = "") {
    state = { kind, message };
    renderStatus();
    renderDialog();
  }

  function timeLabel(timestamp) {
    return new Date(timestamp).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }

  function statusText() {
    const linked = Boolean(host?.getDraft().drive?.folderId);
    switch (state.kind) {
      case "syncing": return state.message || "Google Drive: syncing…";
      case "error": return `Google Drive: ${state.message}`;
      case "needs-auth": return "Google Drive: sign-in expired — open Google Drive to reconnect. Changes are kept on this device.";
      case "conflict": return "Google Drive: sync paused — the Drive copy changed elsewhere. Open Google Drive to resolve.";
      default:
        if (!linked) return token ? "Google Drive: connected. This report is not saved to Drive yet." : "";
        if (dirty) return "Google Drive: changes waiting to sync…";
        return lastSyncedAt ? `Google Drive: synced at ${timeLabel(lastSyncedAt)}.` : "Google Drive: linked.";
    }
  }

  function renderStatus() {
    const element = host?.statusElement;
    if (!element) return;
    const text = statusText();
    element.textContent = text;
    element.hidden = !text;
    element.style.color = state.kind === "error" || state.kind === "needs-auth" || state.kind === "conflict" ? "#9a3e28" : "";
  }

  // ---------- Authorization (Google Identity Services, token model) ----------

  function loadGis() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (!gisPromise) {
      gisPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.onload = resolve;
        script.onerror = () => {
          gisPromise = null;
          reject(userError("Could not load Google sign-in. Check your connection."));
        };
        document.head.append(script);
      });
    }
    return gisPromise;
  }

  function requestToken(prompt) {
    if (tokenPromise) return tokenPromise;
    tokenPromise = loadGis().then(() => new Promise((resolve, reject) => {
      if (!tokenClient) {
        tokenClient = window.google.accounts.oauth2.initTokenClient({ client_id: host.clientId, scope: SCOPE, callback: () => {}, error_callback: () => {} });
      }
      tokenClient.callback = response => {
        if (response.error) {
          reject(userError(response.error_description || response.error, { authCode: response.error }));
          return;
        }
        token = { value: response.access_token, expiresAt: Date.now() + (Number(response.expires_in || 3600) - 90) * 1000 };
        try { localStorage.setItem(CONNECTED_FLAG, "1"); } catch (error) { /* storage unavailable */ }
        resolve(token.value);
      };
      tokenClient.error_callback = error => {
        const messages = {
          popup_closed: "Google sign-in was cancelled.",
          popup_failed_to_open: "The Google sign-in popup was blocked. Allow popups for this site and try again."
        };
        reject(userError(messages[error.type] || error.message || "Google sign-in failed.", { authCode: error.type }));
      };
      tokenClient.requestAccessToken({ prompt });
    })).finally(() => { tokenPromise = null; });
    return tokenPromise;
  }

  async function ensureToken() {
    if (token && token.expiresAt > Date.now()) return token.value;
    try {
      return await requestToken(allowPrompt ? "" : "none");
    } catch (error) {
      if (allowPrompt) throw error;
      token = null;
      throw userError("Google sign-in expired. Open Google Drive and reconnect.", { needsAuth: true });
    }
  }

  async function userAction(action) {
    allowPrompt = true;
    try {
      return await action();
    } finally {
      allowPrompt = false;
    }
  }

  // ---------- Drive REST ----------

  async function driveFetch(url, init = {}) {
    for (let attempt = 1; ; attempt += 1) {
      const accessToken = await ensureToken();
      let response;
      try {
        response = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${accessToken}` } });
      } catch (error) {
        throw userError("Could not reach Google Drive. Check your connection — changes are kept on this device.", { network: true });
      }
      if (response.status === 401 && attempt < 3) {
        token = null;
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 4) {
        await new Promise(resolve => setTimeout(resolve, 700 * attempt));
        continue;
      }
      if (!response.ok) {
        let message = `${response.status} ${response.statusText}`;
        try {
          const body = await response.json();
          if (body?.error?.message) message = body.error.message;
        } catch (error) { /* keep the status text */ }
        throw userError(`Google Drive error: ${message}`, { status: response.status });
      }
      return response;
    }
  }

  async function listFiles(query, fields, orderBy) {
    const files = [];
    let pageToken;
    do {
      const params = new URLSearchParams({ q: query, fields: `nextPageToken,${fields}`, pageSize: "100", spaces: "drive" });
      if (orderBy) params.set("orderBy", orderBy);
      if (pageToken) params.set("pageToken", pageToken);
      const data = await (await driveFetch(`${API}/files?${params}`)).json();
      files.push(...(data.files || []));
      pageToken = data.nextPageToken;
    } while (pageToken);
    return files;
  }

  async function getMeta(id, fields) {
    return (await driveFetch(`${API}/files/${id}?${new URLSearchParams({ fields })}`)).json();
  }

  async function patchFile(id, body) {
    return (await driveFetch(`${API}/files/${id}?fields=id,modifiedTime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })).json();
  }

  async function createFolder(name, parentId, appProperties) {
    const body = { name, mimeType: FOLDER_MIME, appProperties };
    if (parentId) body.parents = [parentId];
    return (await driveFetch(`${API}/files?fields=id,name`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })).json();
  }

  async function uploadFile({ id, metadata, blob, mime }) {
    const { body, contentType } = multipartBody(metadata, blob, mime);
    const url = `${UPLOAD}/files${id ? `/${id}` : ""}?uploadType=multipart&fields=id,modifiedTime`;
    return (await driveFetch(url, { method: id ? "PATCH" : "POST", headers: { "Content-Type": contentType }, body })).json();
  }

  async function ensureRoot() {
    if (rootId) return rootId;
    const found = await listFiles(`mimeType='${FOLDER_MIME}' and trashed=false and appProperties has { key='fispType' and value='root' }`, "files(id)");
    if (found.length) {
      rootId = found[0].id;
      return rootId;
    }
    rootId = (await createFolder(ROOT_NAME, null, { fispType: "root" })).id;
    return rootId;
  }

  async function loadAccount() {
    try {
      const about = await (await driveFetch(`${API}/about?fields=user(emailAddress,displayName)`)).json();
      account = about.user || null;
    } catch (error) {
      account = null;
    }
  }

  // ---------- Sync ----------

  function notifyChanged() {
    if (!host || !host.getDraft().drive?.folderId) return;
    dirty = true;
    changeSeq += 1;
    clearTimeout(timer);
    if (paused) return;
    timer = setTimeout(() => syncNow(), SYNC_DELAY_MS);
    if (state.kind !== "syncing") setState("idle");
  }

  function hasPendingChanges() {
    return Boolean(host?.getDraft().drive?.folderId) && (dirty || syncing);
  }

  async function syncPhotos(draft, link) {
    const signature = photoSignature(draft.photos);
    if (signature === link.photoSig) return;
    const remote = await listFiles(`'${escapeQuery(link.folderId)}' in parents and trashed=false and appProperties has { key='fispType' and value='photo' }`, "files(id,appProperties)");
    const remoteByKey = new Map(remote.map(file => [file.appProperties?.photoKey, file.id]));
    const missingRemotely = draft.photos.filter(photo => !remoteByKey.has(photo.key));
    let complete = true;
    let done = 0;
    for (const photo of missingRemotely) {
      done += 1;
      setState("syncing", `Google Drive: uploading photo ${done} of ${missingRemotely.length}…`);
      const blob = await host.readPhoto(photo.key);
      if (!blob) {
        complete = false;
        continue;
      }
      const type = blob.type || photo.type || "image/jpeg";
      await uploadFile({
        metadata: { name: `${photo.key}.${extensionFor(type)}`, parents: [link.folderId], appProperties: { fispType: "photo", photoKey: photo.key } },
        blob,
        mime: type
      });
    }
    const currentKeys = new Set(draft.photos.map(photo => photo.key));
    for (const [key, id] of remoteByKey) {
      if (!currentKeys.has(key)) await patchFile(id, { trashed: true });
    }
    link.photoSig = complete ? signature : null;
  }

  async function runSync(draft, link) {
    if (link.jsonId && link.remoteModified) {
      const meta = await getMeta(link.jsonId, "modifiedTime,trashed");
      if (meta.trashed) throw userError("the Drive copy of this report was moved to trash. Use “Stop syncing”, then save it to Drive again.");
      if (meta.modifiedTime !== link.remoteModified) {
        const choice = await resolveConflict();
        if (choice === "remote") {
          await openReport(link.folderId, { skipConfirm: true });
          return "replaced";
        }
        if (choice === "later") return "paused";
      }
    }

    await syncPhotos(draft, link);

    const title = host.reportTitle();
    const key = contentKey(draft);
    if (!link.jsonId || lastBody.get(link.jsonId) !== key) {
      setState("syncing", "Google Drive: saving report…");
      const metadata = { name: "report.json", appProperties: { fispType: "report-json", title: shortTitle(title) } };
      if (!link.jsonId) metadata.parents = [link.folderId];
      const uploaded = await uploadFile({
        id: link.jsonId,
        metadata,
        blob: new Blob([JSON.stringify(reportPayload(draft))], { type: "application/json" }),
        mime: "application/json"
      });
      link.jsonId = uploaded.id;
      link.remoteModified = uploaded.modifiedTime;
      lastBody.set(uploaded.id, key);
    }
    if (link.name !== title) {
      await patchFile(link.folderId, { name: title });
      link.name = title;
    }
    return "synced";
  }

  async function syncNow() {
    if (!host) return;
    const draft = host.getDraft();
    const link = draft.drive;
    if (!link?.folderId) return;
    if (syncing) {
      rerun = true;
      return;
    }
    syncing = true;
    paused = false;
    clearTimeout(timer);
    const seqAtStart = changeSeq;
    setState("syncing", "Google Drive: syncing…");
    let outcome = "error";
    try {
      outcome = await runSync(draft, link);
      if (outcome === "synced") {
        if (host.getDraft() === draft) host.saveLocal();
        if (changeSeq === seqAtStart) dirty = false;
        lastSyncedAt = Date.now();
        retryDelay = SYNC_DELAY_MS * 2;
        setState("idle");
      } else if (outcome === "paused") {
        paused = true;
        setState("conflict");
      }
    } catch (error) {
      if (error.needsAuth) setState("needs-auth");
      else {
        setState("error", error.message);
        if (!error.status || error.status >= 500 || error.status === 429) {
          timer = setTimeout(() => syncNow(), retryDelay);
          retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS);
        }
      }
    } finally {
      syncing = false;
      if (rerun) {
        rerun = false;
        if (outcome !== "paused") timer = setTimeout(() => syncNow(), SYNC_DELAY_MS);
      } else if (dirty && outcome === "synced") {
        timer = setTimeout(() => syncNow(), SYNC_DELAY_MS);
      }
    }
  }

  async function saveToDrive() {
    const draft = host.getDraft();
    if (draft.drive?.folderId) {
      await syncNow();
      return;
    }
    setState("syncing", "Google Drive: creating the report folder…");
    const root = await ensureRoot();
    const title = host.reportTitle();
    const folder = await createFolder(title, root, { fispType: "report" });
    draft.drive = { folderId: folder.id, jsonId: null, remoteModified: null, photoSig: null, name: title };
    dirty = true;
    changeSeq += 1;
    host.saveLocal();
    await syncNow();
    reports = null;
  }

  async function openReport(folderId, { skipConfirm = false } = {}) {
    const current = host.getDraft();
    const unsyncedWork = host.hasContent() && !(current.drive?.folderId && !dirty);
    if (!skipConfirm && unsyncedWork && !window.confirm("Opening this report replaces the report currently in this browser, which is not saved to Google Drive (or has unsynced changes). Continue?")) {
      return;
    }
    setState("syncing", "Google Drive: opening report…");
    const children = await listFiles(`'${escapeQuery(folderId)}' in parents and trashed=false`, "files(id,name,appProperties)");
    const jsonFile = children.find(file => file.appProperties?.fispType === "report-json");
    if (!jsonFile) throw userError("this Drive folder does not contain a report.json file.");
    const payload = await (await driveFetch(`${API}/files/${jsonFile.id}?alt=media`)).json();
    if (!payload || payload.format !== REPORT_FORMAT || !payload.draft || !Array.isArray(payload.draft.photos)) {
      throw userError("this report file is not in a supported format.");
    }
    const meta = await getMeta(jsonFile.id, "modifiedTime");
    const folderMeta = await getMeta(folderId, "name");
    const photoFiles = new Map(children.filter(file => file.appProperties?.fispType === "photo").map(file => [file.appProperties.photoKey, file]));
    const wanted = payload.draft.photos.filter(photo => photo && typeof photo.key === "string");
    const blobs = [];
    const missing = [];
    let done = 0;
    await pool(4, wanted, async photo => {
      const cached = await host.readPhoto(photo.key).catch(() => null);
      if (!cached) {
        const file = photoFiles.get(photo.key);
        if (!file) {
          missing.push(photo.name || photo.key);
        } else {
          const response = await driveFetch(`${API}/files/${file.id}?alt=media`);
          blobs.push({ key: photo.key, blob: new Blob([await response.arrayBuffer()], { type: photo.type || "image/jpeg" }) });
        }
      }
      done += 1;
      setState("syncing", `Google Drive: downloading photos (${done} of ${wanted.length})…`);
    });

    const link = {
      folderId,
      jsonId: jsonFile.id,
      remoteModified: meta.modifiedTime,
      photoSig: missing.length ? null : photoSignature(wanted),
      name: folderMeta.name
    };
    clearTimeout(timer);
    dirty = false;
    paused = false;
    const status = await host.replaceDraft(payload.draft, blobs, link);
    lastBody.set(jsonFile.id, contentKey(host.getDraft()));
    lastSyncedAt = Date.now();
    reports = null;
    setState("idle");
    return missing.length ? `${status} ${missing.length} photo(s) were not found in Drive: ${missing.join(", ")}.` : status;
  }

  function unlink() {
    const draft = host.getDraft();
    draft.drive = null;
    dirty = false;
    paused = false;
    clearTimeout(timer);
    host.saveLocal();
    setState("idle");
  }

  async function loadReports() {
    const root = await ensureRoot();
    const files = await listFiles(
      `trashed=false and appProperties has { key='fispType' and value='report-json' }`,
      "files(id,modifiedTime,parents,appProperties)",
      "modifiedTime desc"
    );
    const folders = await listFiles(`'${escapeQuery(root)}' in parents and trashed=false and mimeType='${FOLDER_MIME}'`, "files(id,name)");
    const names = new Map(folders.map(folder => [folder.id, folder.name]));
    reports = files
      .filter(file => file.parents && names.has(file.parents[0]))
      .map(file => ({ folderId: file.parents[0], title: names.get(file.parents[0]), modifiedTime: file.modifiedTime }));
    return reports;
  }

  async function trashReport(entry) {
    if (!window.confirm(`Move “${entry.title}” and its photos to the Google Drive trash? You can restore it from the Drive trash for 30 days.`)) return;
    await patchFile(entry.folderId, { trashed: true });
    const draft = host.getDraft();
    if (draft.drive?.folderId === entry.folderId) unlink();
    reports = reports ? reports.filter(report => report.folderId !== entry.folderId) : null;
  }

  async function disconnect() {
    const revoked = token?.value;
    token = null;
    account = null;
    reports = null;
    rootId = null;
    try { localStorage.removeItem(CONNECTED_FLAG); } catch (error) { /* storage unavailable */ }
    if (revoked && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(revoked, () => {});
    setState("idle");
  }

  // ---------- Conflict prompt ----------

  let conflictDialog = null;

  function resolveConflict() {
    if (host.chooseConflict) return host.chooseConflict();
    ensureDialogs();
    return new Promise(resolve => {
      conflictDialog.returnValue = "";
      conflictDialog.onclose = () => resolve(conflictDialog.returnValue || "later");
      conflictDialog.showModal();
    });
  }

  // ---------- Dialog UI ----------

  let dialog = null;
  let dialogBody = null;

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

  function actionButton(label, className, handler) {
    const node = element("button", { type: "button", className: `button ${className}`.trim(), text: label });
    node.addEventListener("click", async () => {
      node.disabled = true;
      try {
        await userAction(handler);
      } catch (error) {
        setState("error", error.message);
      } finally {
        node.disabled = false;
      }
    });
    return node;
  }

  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      .fd-dialog { width: min(720px, calc(100vw - 32px)); max-height: calc(100vh - 48px); padding: 0; border: 1px solid #dce2dd; border-radius: 15px; color: #1d2927; box-shadow: 0 24px 64px rgb(25 42 36 / 22%); }
      .fd-dialog::backdrop { background: rgb(20 35 30 / 45%); }
      .fd-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 18px 22px 12px; border-bottom: 1px solid #dce2dd; }
      .fd-header h2 { margin: 0; font-size: 19px; letter-spacing: -.02em; }
      .fd-header p { margin: 5px 0 0; color: #64716e; font-size: 12px; line-height: 1.5; }
      .fd-body { padding: 14px 22px 20px; overflow-y: auto; max-height: calc(100vh - 150px); }
      .fd-block { padding: 14px 0; border-bottom: 1px solid #eef1ee; }
      .fd-block:last-child { border-bottom: 0; }
      .fd-block h3 { margin: 0 0 6px; font-size: 13px; }
      .fd-block p { margin: 0 0 10px; color: #46534f; font-size: 12px; line-height: 1.55; }
      .fd-actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .fd-status { margin: 12px 0 0; font-size: 12px; color: #64716e; min-height: 16px; }
      .fd-status.fd-error { color: #9a3e28; }
      .fd-list { display: grid; gap: 8px; margin-top: 8px; }
      .fd-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid #dce2dd; border-radius: 9px; background: #fbfcfb; }
      .fd-item-title { font-size: 13px; font-weight: 700; overflow-wrap: anywhere; }
      .fd-item-meta { margin-top: 2px; color: #64716e; font-size: 11px; }
      .fd-item .button { padding: 6px 10px; font-size: 12px; }
      .fd-danger { color: #8d3c31; border-color: #ead8d4; }
      .fd-conflict { width: min(520px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid #dce2dd; border-radius: 15px; color: #1d2927; }
      .fd-conflict::backdrop { background: rgb(20 35 30 / 45%); }
      .fd-conflict h2 { margin: 0 0 8px; font-size: 17px; }
      .fd-conflict p { margin: 0 0 14px; font-size: 13px; line-height: 1.55; color: #46534f; }
      .fd-conflict form { display: grid; gap: 8px; margin: 0; }
      .fd-conflict .button { text-align: left; }
    `;
    document.head.append(style);
  }

  function ensureDialogs() {
    if (dialog) return;
    injectStyles();

    const closeButton = element("button", { type: "button", className: "button", text: "Close" });
    closeButton.addEventListener("click", () => dialog.close());
    dialogBody = element("div", { className: "fd-body" });
    dialog = element("dialog", { className: "fd-dialog", "aria-labelledby": "fd-title" }, [
      element("div", { className: "fd-header" }, [
        element("div", {}, [
          element("h2", { id: "fd-title", text: "Google Drive" }),
          element("p", { text: "Save reports and photos to your own Google Drive and open them on any device. The app can only see the files it creates in a “FISP Reports” folder — nothing else in your Drive." })
        ]),
        closeButton
      ]),
      dialogBody
    ]);
    document.body.append(dialog);

    const choose = value => element("button", { type: "submit", value, className: "button", text: "" });
    const keepLocal = choose("local");
    keepLocal.textContent = "Keep this device’s version — overwrite the Drive copy";
    const useRemote = choose("remote");
    useRemote.textContent = "Load the Drive version — discard this device’s unsynced changes";
    const later = choose("later");
    later.textContent = "Decide later — pause syncing";
    conflictDialog = element("dialog", { className: "fd-conflict", "aria-labelledby": "fd-conflict-title" }, [
      element("h2", { id: "fd-conflict-title", text: "This report changed in Google Drive" }),
      element("p", { text: "The Drive copy was updated since this device last synced — most likely from another device. Choose which version to keep." }),
      element("form", { method: "dialog" }, [keepLocal, useRemote, later])
    ]);
    document.body.append(conflictDialog);
  }

  function renderDialog() {
    if (!dialog || !dialog.open) return;
    const draft = host.getDraft();
    const link = draft.drive;
    const connected = Boolean(token && token.expiresAt > Date.now());
    const blocks = [];

    // Account
    const accountActions = element("div", { className: "fd-actions" });
    if (connected || account) {
      accountActions.append(actionButton("Disconnect", "", async () => { await disconnect(); }));
    } else {
      accountActions.append(actionButton("Connect Google Drive", "dark", async () => {
        await ensureToken();
        await loadAccount();
        await loadReports();
        setState("idle");
      }));
    }
    blocks.push(element("div", { className: "fd-block" }, [
      element("h3", { text: "Account" }),
      element("p", { text: connected || account ? `Connected${account?.emailAddress ? ` as ${account.emailAddress}` : ""}.` : "Not connected. Sign-in is renewed about hourly; if a sync pauses, reconnect here." }),
      accountActions
    ]));

    // This report
    const reportActions = element("div", { className: "fd-actions" });
    let reportText;
    if (link?.folderId) {
      reportText = `Linked to Drive folder “${link.name || "report"}”. ${statusText() || ""}`.trim();
      reportActions.append(
        actionButton("Sync now", "dark", async () => { await syncNow(); }),
        element("a", { className: "button", href: `https://drive.google.com/drive/folders/${link.folderId}`, target: "_blank", rel: "noopener", text: "Open in Drive" }),
        actionButton("Stop syncing", "", async () => { unlink(); })
      );
      if (state.kind === "conflict") reportActions.prepend(actionButton("Resolve conflict", "primary", async () => { await syncNow(); }));
    } else {
      reportText = "This report is only stored in this browser. Save it to Drive to back it up and open it on other devices; later edits sync automatically.";
      reportActions.append(actionButton("Save this report to Google Drive", "dark", saveToDrive));
    }
    blocks.push(element("div", { className: "fd-block" }, [element("h3", { text: "This report" }), element("p", { text: reportText }), reportActions]));

    // Reports in Drive
    const listBlock = element("div", { className: "fd-block" }, [element("h3", { text: "Reports in Google Drive" })]);
    const listActions = element("div", { className: "fd-actions" }, [
      actionButton(reports ? "Refresh list" : "Load my reports", "", async () => { await loadReports(); setState("idle"); }),
      actionButton("New blank report", "", async () => {
        const draftNow = host.getDraft();
        if (host.hasContent() && !(draftNow.drive?.folderId && !dirty) && !window.confirm("Start a new blank report? The report in this browser is not saved to Google Drive and will be cleared.")) return;
        await host.newReport();
        dirty = false;
        setState("idle");
      })
    ]);
    if (reports && reports.length === 0) listBlock.append(element("p", { text: "No reports in your Drive yet." }));
    if (reports && reports.length) {
      const list = element("div", { className: "fd-list" });
      reports.forEach(entry => {
        const isCurrent = link?.folderId === entry.folderId;
        const modified = entry.modifiedTime ? new Date(entry.modifiedTime).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "";
        list.append(element("div", { className: "fd-item" }, [
          element("div", {}, [element("div", { className: "fd-item-title", text: entry.title }), element("div", { className: "fd-item-meta", text: `${isCurrent ? "Open in this browser · " : ""}Modified ${modified}` })]),
          element("div", { className: "fd-actions" }, [
            actionButton(isCurrent ? "Reload" : "Open", "primary", async () => {
              const message = await openReport(entry.folderId);
              if (message) dialogStatus(message);
            }),
            actionButton("Trash", "fd-danger", async () => { await trashReport(entry); setState("idle"); })
          ])
        ]));
      });
      listBlock.append(list);
    }
    listBlock.append(listActions);
    blocks.push(listBlock);

    const status = element("p", { className: `fd-status${state.kind === "error" ? " fd-error" : ""}`, "aria-live": "polite", text: state.kind === "error" ? state.message : state.kind === "syncing" ? state.message : dialogMessage });
    dialogBody.replaceChildren(...blocks, status);
  }

  let dialogMessage = "";
  function dialogStatus(message) {
    dialogMessage = message;
    renderDialog();
  }

  // ---------- Public API ----------

  window.DriveSync = {
    /*
     * config: {
     *   clientId, statusElement,
     *   getDraft()                       -> live draft object ({ fields, lists, photos, causes, completed, drive })
     *   reportTitle()                    -> folder name for this report
     *   hasContent()                     -> true when the local draft has anything worth protecting
     *   saveLocal()                      -> persist the draft locally without triggering a Drive sync
     *   readPhoto(key)                   -> Promise<Blob|undefined> from local photo storage
     *   replaceDraft(draftJson, photoBlobs, link) -> Promise<string> install a downloaded report as the local draft
     *   newReport()                      -> Promise clear the local draft
     * }
     */
    init(config) {
      host = config;
      renderStatus();
      window.addEventListener("online", () => { if (hasPendingChanges() && !syncing) syncNow(); });
      let wasConnected = false;
      try { wasConnected = localStorage.getItem(CONNECTED_FLAG) === "1"; } catch (error) { /* storage unavailable */ }
      if (wasConnected) {
        // Try to renew the token silently; if Google needs interaction the user reconnects from the dialog.
        window.setTimeout(async () => {
          try {
            await ensureToken();
            await loadAccount();
            renderStatus();
            if (hasPendingChanges()) syncNow();
          } catch (error) {
            if (host.getDraft().drive?.folderId) setState("needs-auth");
          }
        }, 1200);
      }
    },
    async open() {
      ensureDialogs();
      dialogMessage = "";
      renderDialog();
      dialog.showModal();
      renderDialog();
      if (token && token.expiresAt > Date.now() && !reports) {
        try {
          if (!account) await loadAccount();
          await loadReports();
        } catch (error) {
          setState("error", error.message);
          return;
        }
        renderDialog();
      }
    },
    notifyChanged,
    hasPendingChanges,
    // Exposed for testing.
    _syncNow: () => userAction(syncNow),
    _saveToDrive: () => userAction(saveToDrive),
    _openReport: (folderId, options) => userAction(() => openReport(folderId, options)),
    _loadReports: () => userAction(loadReports),
    _ensureToken: () => userAction(ensureToken),
    _contentKey: contentKey,
    _state: () => ({ state, dirty, paused })
  };
})();
