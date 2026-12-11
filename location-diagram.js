/*
 * Location diagram module — draws a to-scale building location diagram (FISP Attachment 1) from NYC data
 * and prints it to PDF.
 *
 * Data sources (all free, no API key):
 *   - NYC OpenData Building Footprints   (5zhs-2jue)  subject building + adjacent buildings
 *   - NYC OpenData Street Centerline     (inkn-q76z)  streets, street widths, names, intersections
 *   - NYC Planning Labs GeoSearch        (geosearch.planninglabs.nyc) address -> BIN / point
 * With a saved NYC OpenData app token (shared with the prior-filing lookup) queries use the SODA3 v3
 * endpoint; without one they use the anonymous SODA2 endpoint.
 *
 * Self-contained: injects its own styles and dialog. The host page calls
 *   LocationDiagram.init({ getContext(), onFillLocation(text) })
 * and LocationDiagram.open() to show the dialog.
 */
(function () {
  "use strict";

  const FOOTPRINTS = "5zhs-2jue";
  const CENTERLINES = "inkn-q76z";
  const TOKEN_STORAGE_KEY = "fisp-nyc-opendata-app-token";
  const GEOSEARCH_URL = "https://geosearch.planninglabs.nyc/v2/search";
  const BOROUGHS = ["Manhattan", "Bronx", "Brooklyn", "Queens", "Staten Island"];

  // Sheet: Letter landscape with 0.4" margins -> 10.2" x 7.7" drawing, in points.
  const PT = 72;
  const SHEET = { w: 10.2 * PT, h: 7.7 * PT };
  const FRAME = { x: 0.5, y: 0.5, w: SHEET.w - 1, h: 6.3 * PT };
  const TITLE = { x: 0.5, y: FRAME.y + FRAME.h + 6, w: SHEET.w - 1, h: SHEET.h - (FRAME.y + FRAME.h + 6) - 0.5 };
  // Engineering scales, feet per inch.
  const SCALES = [10, 16, 20, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000];
  const SCALE_BAR_LENGTHS = [5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000];
  // Centerline roadway types drawn as streets (excludes paths, driveways, ferry routes, etc.).
  const ROADWAY_TYPES = [1, 2, 3, 4, 7, 9, 10, 11];

  const ABBREVIATE = {
    STREET: "ST", AVENUE: "AVE", AV: "AVE", PLACE: "PL", BOULEVARD: "BLVD", ROAD: "RD", DRIVE: "DR",
    PARKWAY: "PKWY", LANE: "LN", COURT: "CT", TERRACE: "TER", SQUARE: "SQ", HIGHWAY: "HWY",
    EXPRESSWAY: "EXPY", TURNPIKE: "TPKE", EAST: "E", WEST: "W", NORTH: "N", SOUTH: "S"
  };
  const EXPAND = {
    ST: "Street", AVE: "Avenue", PL: "Place", BLVD: "Boulevard", RD: "Road", DR: "Drive", PKWY: "Parkway",
    LN: "Lane", CT: "Court", TER: "Terrace", SQ: "Square", HWY: "Highway", EXPY: "Expressway", TPKE: "Turnpike"
  };
  const DIRECTIONS = { E: "East", W: "West", N: "North", S: "South" };
  // Bridge roadways, ramps and approaches are drawn but never labeled or treated as cross streets.
  const SECONDARY_ROADWAY = /\b(BR|BRG|BRIDGE|RDWY|APPR|APPROACH|RAMP|EXIT|ENT|EN|ET|TUNL|TUNNEL|SR|SERVICE)\b/;
  const isSecondaryRoadway = street => SECONDARY_ROADWAY.test(street.name);

  let options = { getContext: () => ({}), onFillLocation: null };
  let dialog;
  let ui = {};
  let model = null;
  let entrance = null;

  // ---------- Data access ----------

  function getToken() {
    try { return localStorage.getItem(TOKEN_STORAGE_KEY) || ""; } catch (error) { return ""; }
  }

  // Anonymous requests are occasionally throttled (429/503); retry a few times with backoff.
  async function soql(dataset, query) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await soqlOnce(dataset, query);
      } catch (error) {
        if (attempt >= 4 || !error.retryable) throw error;
        await new Promise(resolve => window.setTimeout(resolve, 700 * attempt));
      }
    }
  }

  async function soqlOnce(dataset, query) {
    const token = getToken();
    const response = token
      ? await fetch(`https://data.cityofnewyork.us/api/v3/views/${dataset}/query.json`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-App-Token": token },
          body: JSON.stringify({ query, page: { pageNumber: 1, pageSize: 5000 }, includeSynthetic: false })
        })
      : await fetch(`https://data.cityofnewyork.us/resource/${dataset}.json?${new URLSearchParams({ $query: query })}`);
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try { const body = await response.json(); if (body && body.message) message = body.message; } catch (error) { /* keep status */ }
      const error = new Error(message);
      error.retryable = response.status === 429 || response.status >= 500;
      throw error;
    }
    const payload = await response.json();
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.rows)) return payload.rows;
    if (payload && Array.isArray(payload.data)) return payload.data;
    throw new Error("Unexpected response format from NYC OpenData.");
  }

  function wktBox([west, south, east, north]) {
    const f = value => value.toFixed(7);
    return `POLYGON((${f(west)} ${f(south)}, ${f(east)} ${f(south)}, ${f(east)} ${f(north)}, ${f(west)} ${f(north)}, ${f(west)} ${f(south)}))`;
  }

  async function geocode(houseNumber, streetName, borough) {
    const url = `${GEOSEARCH_URL}?${new URLSearchParams({ text: `${houseNumber} ${streetName}, ${borough}`, size: "5" })}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Address search failed (${response.status}).`);
    const features = (await response.json()).features || [];
    const match = features.find(feature => String(feature.properties?.borough || "").toUpperCase() === borough.toUpperCase()) || features[0];
    if (!match) throw new Error("Address not found. Check the house number, street name, and borough.");
    const props = match.properties || {};
    return {
      bin: String(props.addendum?.pad?.bin || ""),
      point: match.geometry?.coordinates,
      street: props.street || streetName,
      label: props.label || `${houseNumber} ${streetName}, ${borough}`,
      bbl: String(props.addendum?.pad?.bbl || "")
    };
  }

  const isPlaceholderBin = bin => !/^\d{7}$/.test(bin) || /^[1-5]0{6}$/.test(bin);

  function polygonsOf(geometry) {
    if (!geometry) return [];
    if (geometry.type === "Polygon") return [geometry.coordinates];
    if (geometry.type === "MultiPolygon") return geometry.coordinates;
    return [];
  }

  function linesOf(geometry) {
    if (!geometry) return [];
    if (geometry.type === "LineString") return [geometry.coordinates];
    if (geometry.type === "MultiLineString") return geometry.coordinates;
    return [];
  }

  function pointInRing([x, y], ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }

  async function findSubject(criteria) {
    let bin = criteria.bin || "";
    let point = null;
    let street = criteria.street || "";
    let label = criteria.label || "";
    if (criteria.mode === "address") {
      const geo = await geocode(criteria.houseNumber, criteria.streetName, criteria.borough);
      bin = geo.bin;
      point = geo.point;
      street = geo.street;
      label = geo.label;
    }
    let rows = [];
    if (!isPlaceholderBin(bin)) {
      rows = await soql(FOOTPRINTS, `SELECT the_geom, bin, height_roof, construction_year, shape_area, base_bbl WHERE bin = ${Number(bin)} LIMIT 20`);
    }
    if (rows.length === 0 && point) {
      const [lon, lat] = point;
      const nearby = await soql(FOOTPRINTS, `SELECT the_geom, bin, height_roof, construction_year, shape_area, base_bbl WHERE intersects(the_geom, '${wktBox([lon - 0.0005, lat - 0.0004, lon + 0.0005, lat + 0.0004])}') LIMIT 200`);
      const containing = nearby.filter(row => polygonsOf(row.the_geom).some(polygon => pointInRing(point, polygon[0])));
      rows = containing.length ? containing : [];
      if (rows.length) bin = String(rows[0].bin);
    }
    if (rows.length === 0) throw new Error(`No building footprint found for ${bin && !isPlaceholderBin(bin) ? `BIN ${bin}` : "this address"}.`);
    return { rows, bin: String(bin), street, label };
  }

  // ---------- Geometry ----------

  function makeProjection(lon0, lat0) {
    const phi = (lat0 * Math.PI) / 180;
    const metersPerDegLat = 111132.92 - 559.82 * Math.cos(2 * phi) + 1.175 * Math.cos(4 * phi);
    const metersPerDegLon = 111412.84 * Math.cos(phi) - 93.5 * Math.cos(3 * phi);
    const feet = 1 / 0.3048;
    return {
      toFeet: ([lon, lat]) => [(lon - lon0) * metersPerDegLon * feet, (lat - lat0) * metersPerDegLat * feet],
      toLonLat: ([x, y]) => [lon0 + x / (metersPerDegLon * feet), lat0 + y / (metersPerDegLat * feet)]
    };
  }

  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function closestOnSegment(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lengthSquared)) : 0;
    return [a[0] + t * dx, a[1] + t * dy];
  }

  function closestOnLines(p, lines) {
    let best = { distance: Infinity, point: null, a: null, b: null };
    lines.forEach(line => {
      for (let i = 1; i < line.length; i += 1) {
        const point = closestOnSegment(p, line[i - 1], line[i]);
        const d = distance(p, point);
        if (d < best.distance) best = { distance: d, point, a: line[i - 1], b: line[i] };
      }
    });
    return best;
  }

  function angleDifference(a, b) {
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return d;
  }

  // Removes near-collinear and tiny edges so dimensions describe real wall faces.
  function simplifyRing(points) {
    const ring = points.slice();
    if (ring.length > 1 && distance(ring[0], ring[ring.length - 1]) < 1e-6) ring.pop();
    let changed = true;
    while (changed && ring.length > 3) {
      changed = false;
      for (let i = 0; i < ring.length && ring.length > 3; i += 1) {
        const a = ring[(i - 1 + ring.length) % ring.length];
        const b = ring[i];
        const c = ring[(i + 1) % ring.length];
        const turn = Math.abs(angleDifference(Math.atan2(b[1] - a[1], b[0] - a[0]), Math.atan2(c[1] - b[1], c[0] - b[0])));
        if (distance(a, b) < 0.75 || turn < (4 * Math.PI) / 180) {
          ring.splice(i, 1);
          changed = true;
          i -= 1;
        }
      }
    }
    return ring;
  }

  function signedArea(ring) {
    let sum = 0;
    for (let i = 0; i < ring.length; i += 1) {
      const [x1, y1] = ring[i];
      const [x2, y2] = ring[(i + 1) % ring.length];
      sum += x1 * y2 - x2 * y1;
    }
    return sum / 2;
  }

  // ---------- Street names ----------

  function normalizeStreet(name) {
    return String(name || "")
      .toUpperCase()
      .replace(/[.,]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map(word => ABBREVIATE[word] || word)
      .map(word => word.replace(/^(\d+)(ST|ND|RD|TH)$/, "$1"))
      .join(" ");
  }

  function ordinal(number) {
    const n = Number(number);
    const mod100 = n % 100;
    if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
    return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] || "th"}`;
  }

  function proseStreet(name) {
    const words = normalizeStreet(name).split(" ");
    return words
      .map((word, index) => {
        if (index === 0 && DIRECTIONS[word] && words.length > 1) return DIRECTIONS[word];
        if (index === words.length - 1 && EXPAND[word]) return EXPAND[word];
        if (/^\d+$/.test(word)) return ordinal(word);
        return word.charAt(0) + word.slice(1).toLowerCase();
      })
      .join(" ");
  }

  function streetFromAddress(address) {
    const firstPart = String(address || "").split(",")[0];
    return firstPart.replace(/^\s*[\d-]+[A-Z]?\s+/i, "").trim();
  }

  // ---------- Model ----------

  async function buildModel(criteria) {
    const subject = await findSubject(criteria);
    const subjectLonLat = subject.rows.flatMap(row => polygonsOf(row.the_geom).map(polygon => polygon[0]));
    const all = subjectLonLat.flat();
    const lons = all.map(p => p[0]);
    const lats = all.map(p => p[1]);
    const lon0 = (Math.min(...lons) + Math.max(...lons)) / 2;
    const lat0 = (Math.min(...lats) + Math.max(...lats)) / 2;
    const projection = makeProjection(lon0, lat0);

    const subjectRings = subjectLonLat.map(ring => ring.map(projection.toFeet));
    const xs = subjectRings.flat().map(p => p[0]);
    const ys = subjectRings.flat().map(p => p[1]);
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    const margin = Math.max(130, 0.6 * Math.max(width, height));
    const needed = Math.max((width + 2 * margin) / (FRAME.w / PT), (height + 2 * margin) / (FRAME.h / PT));
    const scale = SCALES.find(value => value >= needed) || SCALES[SCALES.length - 1];

    const halfWidth = ((FRAME.w / PT) * scale) / 2;
    const halfHeight = ((FRAME.h / PT) * scale) / 2;
    const [west, south] = projection.toLonLat([-halfWidth * 1.15, -halfHeight * 1.15]);
    const [east, north] = projection.toLonLat([halfWidth * 1.15, halfHeight * 1.15]);
    const box = wktBox([west, south, east, north]);

    const [neighborRows, streetRows] = await Promise.all([
      soql(FOOTPRINTS, `SELECT the_geom, bin WHERE intersects(the_geom, '${box}') LIMIT 5000`),
      soql(CENTERLINES, `SELECT the_geom, full_street_name, stname_label, streetwidth, rw_type WHERE intersects(the_geom, '${box}') AND rw_type IN (${ROADWAY_TYPES.join(", ")}) LIMIT 5000`)
    ]);

    const subjectBins = new Set(subject.rows.map(row => String(row.bin)));
    const neighbors = neighborRows
      .filter(row => !subjectBins.has(String(row.bin)))
      .flatMap(row => polygonsOf(row.the_geom).map(polygon => polygon[0].map(projection.toFeet)));

    const streets = new Map();
    streetRows
      .slice()
      .sort((a, b) => String(a.full_street_name || "").localeCompare(String(b.full_street_name || "")))
      .forEach(row => {
      const name = String(row.full_street_name || row.stname_label || "").replace(/\s+/g, " ").trim();
      if (!name) return;
      const key = normalizeStreet(name);
      if (!streets.has(key)) streets.set(key, { key, name: name.toUpperCase(), segments: [] });
      streets.get(key).secondary = isSecondaryRoadway(streets.get(key));
      linesOf(row.the_geom).forEach(line => {
        streets.get(key).segments.push({ points: line.map(projection.toFeet), width: Number(row.streetwidth) || 0, type: Number(row.rw_type) });
      });
    });

    const location = describeLocation(subjectRings, [...streets.values()], subject.street || streetFromAddress(options.getContext().address));
    const info = subject.rows[0] || {};
    const area = subject.rows.reduce((sum, row) => sum + (Number(row.shape_area) || 0), 0);

    return {
      scale,
      subjectRings,
      neighbors,
      streets: [...streets.values()],
      location,
      bin: subject.bin,
      label: subject.label,
      heightRoof: Number(info.height_roof) || null,
      yearBuilt: Number(info.construction_year) || null,
      area: area || Math.abs(subjectRings.reduce((sum, ring) => sum + signedArea(ring), 0))
    };
  }

  function describeLocation(subjectRings, streets, addressStreet) {
    const origin = [0, 0];
    const vertices = subjectRings.flat();
    if (streets.length === 0) return { frontage: null, cross: [], text: "" };

    const allLines = street => street.segments.map(segment => segment.points);
    const halfWidth = street => Math.max(...street.segments.map(segment => segment.width || 0), 30) / 2;
    let frontage = streets.find(street => street.key === normalizeStreet(addressStreet));
    if (!frontage) {
      frontage = streets
        .filter(street => !street.secondary)
        .map(street => ({ street, d: closestOnLines(origin, allLines(street)).distance }))
        .sort((a, b) => a.d - b.d)[0].street;
    }

    const nearestFrontage = closestOnLines(origin, allLines(frontage));
    const foot = nearestFrontage.point;
    // Overall direction of the frontage street (principal axis of its vertices), so "which side of the
    // building" a cross street lies on does not depend on which centerline segment happens to be closest.
    const frontagePoints = allLines(frontage).flat();
    const meanX = frontagePoints.reduce((sum, p) => sum + p[0], 0) / frontagePoints.length;
    const meanY = frontagePoints.reduce((sum, p) => sum + p[1], 0) / frontagePoints.length;
    let sxx = 0;
    let syy = 0;
    let sxy = 0;
    frontagePoints.forEach(([x, y]) => {
      sxx += (x - meanX) ** 2;
      syy += (y - meanY) ** 2;
      sxy += (x - meanX) * (y - meanY);
    });
    const axis = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    const unit = [Math.cos(axis), Math.sin(axis)];

    // Side of the street: compass direction from the frontage centerline to the building.
    const toBuilding = [origin[0] - foot[0], origin[1] - foot[1]];
    const bearing = ((Math.atan2(toBuilding[0], toBuilding[1]) * 180) / Math.PI + 360) % 360;
    const side = ["north", "east", "south", "west"][Math.round(bearing / 90) % 4];

    // Cross streets: other streets that meet the frontage street — at a shared node, or a T-intersection
    // where one street's end touches the other street's line.
    const endsOf = street => street.segments.flatMap(segment => [segment.points[0], segment.points[segment.points.length - 1]]);
    const frontageLines = allLines(frontage);
    const frontageEnds = endsOf(frontage);
    const crossings = [];
    // Centerlines of wide streets often stop short of each other, so allow for half the street width.
    streets.forEach(street => {
      if (street === frontage || street.secondary) return;
      const lines = allLines(street);
      const meetings = [
        ...endsOf(street).filter(end => closestOnLines(end, frontageLines).distance < halfWidth(frontage) + 15),
        ...frontageEnds.filter(end => closestOnLines(end, lines).distance < halfWidth(street) + 15)
      ];
      let best = null;
      meetings.forEach(point => {
        const along = point[0] * unit[0] + point[1] * unit[1];
        const d = distance(point, origin);
        if (!best || d < best.d) best = { street, point, along, d };
      });
      if (best) crossings.push(best);
    });
    crossings.sort((a, b) => a.d - b.d);
    const ahead = crossings.find(crossing => crossing.along > 0);
    const behind = crossings.find(crossing => crossing.along <= 0);
    const cross = [ahead, behind].filter(Boolean).sort((a, b) => a.d - b.d);

    let text = `The building is located on the ${side} side of ${proseStreet(frontage.name)}`;
    if (cross.length === 2) text += ` between ${proseStreet(cross[0].street.name)} and ${proseStreet(cross[1].street.name)}`;
    else if (cross.length === 1) text += ` near ${proseStreet(cross[0].street.name)}`;
    text += ".";
    if (cross.length) {
      const nearest = cross[0].street;
      const toCurb = Math.max(0, Math.min(...vertices.map(vertex => closestOnLines(vertex, allLines(nearest)).distance)) - halfWidth(nearest));
      // Street widths are curb-to-curb, so a corner building still sits a sidewalk width (up to ~25 ft) back.
      text += toCurb <= 25
        ? ` The building is at the corner of ${proseStreet(frontage.name)} and ${proseStreet(nearest.name)}.`
        : ` The building is approximately ${Math.round(toCurb)} ft from the ${proseStreet(nearest.name)} curb line.`;
    }
    return { frontage, cross: cross.map(crossing => crossing.street), text };
  }

  // ---------- SVG rendering ----------

  // Joins a street's centerline segments into continuous paper-space polylines, clipped to the frame,
  // with cumulative lengths for placing labels along them.
  function labelRuns(street, toPaper, rect) {
    const pieces = street.segments.map(segment => segment.points.map(toPaper));
    const chains = [];
    const used = new Set();
    const near = (a, b) => distance(a, b) < 1;
    pieces.forEach((piece, index) => {
      if (used.has(index)) return;
      used.add(index);
      let chain = piece.slice();
      let extended = true;
      while (extended) {
        extended = false;
        pieces.forEach((other, otherIndex) => {
          if (used.has(otherIndex)) return;
          const head = chain[0];
          const tail = chain[chain.length - 1];
          if (near(tail, other[0])) chain = chain.concat(other.slice(1));
          else if (near(tail, other[other.length - 1])) chain = chain.concat(other.slice(0, -1).reverse());
          else if (near(head, other[other.length - 1])) chain = other.slice(0, -1).concat(chain);
          else if (near(head, other[0])) chain = other.slice(1).reverse().concat(chain);
          else return;
          used.add(otherIndex);
          extended = true;
        });
      }
      chains.push(chain);
    });
    const runs = [];
    chains.forEach(chain => {
      let current = [];
      for (let i = 1; i < chain.length; i += 1) {
        const clipped = clipSegment(chain[i - 1], chain[i], rect);
        if (!clipped) {
          if (current.length > 1) runs.push(current);
          current = [];
          continue;
        }
        if (current.length === 0 || !near(current[current.length - 1], clipped[0])) {
          if (current.length > 1) runs.push(current);
          current = [clipped[0]];
        }
        current.push(clipped[1]);
      }
      if (current.length > 1) runs.push(current);
    });
    return runs.map(points => {
      const lengths = [0];
      for (let i = 1; i < points.length; i += 1) lengths.push(lengths[i - 1] + distance(points[i - 1], points[i]));
      return { points, lengths };
    });
  }

  function pointAlong(run, target) {
    const { points, lengths } = run;
    const clamped = Math.max(0, Math.min(target, lengths[lengths.length - 1]));
    let i = 1;
    while (i < lengths.length - 1 && lengths[i] < clamped) i += 1;
    const span = lengths[i] - lengths[i - 1] || 1;
    const t = (clamped - lengths[i - 1]) / span;
    return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t];
  }

  // Liang–Barsky: clips segment a-b to rectangle r, or returns null when it lies outside.
  function clipSegment(a, b, r) {
    let t0 = 0;
    let t1 = 1;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const checks = [[-dx, a[0] - r.x0], [dx, r.x1 - a[0]], [-dy, a[1] - r.y0], [dy, r.y1 - a[1]]];
    for (const [p, q] of checks) {
      if (p === 0) {
        if (q < 0) return null;
        continue;
      }
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
    return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
  }

  const escapeXml = value => String(value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
  const n = value => Number(value).toFixed(2);

  function feetInches(feet) {
    const inches = Math.round(feet * 12);
    return `${Math.floor(inches / 12)}'-${inches % 12}"`;
  }

  function wrapText(text, maxChars) {
    const lines = [];
    let line = "";
    String(text).split(/\s+/).filter(Boolean).forEach(word => {
      if ((line + " " + word).trim().length > maxChars && line) {
        lines.push(line);
        line = word;
      } else {
        line = (line + " " + word).trim();
      }
    });
    if (line) lines.push(line);
    return lines;
  }

  function renderSvg(data, context, marker) {
    const centerX = FRAME.x + FRAME.w / 2;
    const centerY = FRAME.y + FRAME.h / 2;
    const toPaper = ([x, y]) => [centerX + (x / data.scale) * PT, centerY - (y / data.scale) * PT];
    const pathOf = (points, close) => points.map((p, i) => `${i ? "L" : "M"}${n(toPaper(p)[0])},${n(toPaper(p)[1])}`).join("") + (close ? "Z" : "");
    const parts = [];

    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="10.2in" height="7.7in" viewBox="0 0 ${n(SHEET.w)} ${n(SHEET.h)}" font-family="Arial, Helvetica, sans-serif">`);
    parts.push(`<defs>
      <clipPath id="ld-clip"><rect x="${n(FRAME.x)}" y="${n(FRAME.y)}" width="${n(FRAME.w)}" height="${n(FRAME.h)}"/></clipPath>
      <pattern id="ld-hatch" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="4" height="4" fill="#fff"/><line x1="0" y1="0" x2="0" y2="4" stroke="#333" stroke-width="0.9"/></pattern>
    </defs>`);
    parts.push(`<rect width="${n(SHEET.w)}" height="${n(SHEET.h)}" fill="#fff"/>`);

    // Map content, clipped to the frame.
    parts.push(`<g clip-path="url(#ld-clip)">`);
    data.streets.forEach(street => street.segments.forEach(segment => {
      const widthPt = Math.max(((segment.width || 30) / data.scale) * PT, 2);
      parts.push(`<path d="${pathOf(segment.points)}" fill="none" stroke="#ebe8e1" stroke-width="${n(widthPt)}" stroke-linecap="round" stroke-linejoin="round"/>`);
    }));
    data.streets.forEach(street => street.segments.forEach(segment => {
      parts.push(`<path d="${pathOf(segment.points)}" fill="none" stroke="#a9a397" stroke-width="0.6" stroke-dasharray="7 4"/>`);
    }));
    data.neighbors.forEach(ring => {
      parts.push(`<path d="${pathOf(ring, true)}" fill="#f3f3f1" stroke="#9b9b95" stroke-width="0.5"/>`);
    });
    data.subjectRings.forEach(ring => {
      parts.push(`<path d="${pathOf(ring, true)}" fill="url(#ld-hatch)" stroke="#111" stroke-width="1.6" stroke-linejoin="miter"/>`);
    });

    // Footprint dimensions. Text extents are recorded so street labels can avoid them.
    const dimensionTexts = [];
    data.subjectRings.forEach(rawRing => {
      const ring = simplifyRing(rawRing);
      const orientation = Math.sign(signedArea(ring)) || 1;
      const perimeter = ring.reduce((sum, p, i) => sum + distance(p, ring[(i + 1) % ring.length]), 0);
      const minimum = Math.max(6, perimeter * 0.03);
      const edges = ring
        .map((p, i) => ({ a: p, b: ring[(i + 1) % ring.length], length: distance(p, ring[(i + 1) % ring.length]) }))
        .filter(edge => edge.length >= minimum && (edge.length / data.scale) * PT >= 16)
        .sort((x, y) => y.length - x.length)
        .slice(0, 16);
      edges.forEach(edge => {
        const dx = (edge.b[0] - edge.a[0]) / edge.length;
        const dy = (edge.b[1] - edge.a[1]) / edge.length;
        const normal = orientation > 0 ? [dy, -dx] : [-dy, dx];
        const paperNormal = [normal[0], -normal[1]];
        const [ax, ay] = toPaper(edge.a);
        const [bx, by] = toPaper(edge.b);
        const offset = 13;
        const p1 = [ax + paperNormal[0] * offset, ay + paperNormal[1] * offset];
        const p2 = [bx + paperNormal[0] * offset, by + paperNormal[1] * offset];
        let angle = (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
        if (angle > 90) angle -= 180;
        if (angle <= -90) angle += 180;
        const tick = ([x, y]) => {
          const t = 3;
          const ux = (bx - ax) / Math.hypot(bx - ax, by - ay);
          const uy = (by - ay) / Math.hypot(bx - ax, by - ay);
          const vx = (ux + paperNormal[0]) * t;
          const vy = (uy + paperNormal[1]) * t;
          return `<line x1="${n(x - vx)}" y1="${n(y - vy)}" x2="${n(x + vx)}" y2="${n(y + vy)}" stroke="#111" stroke-width="0.9"/>`;
        };
        const textX = (p1[0] + p2[0]) / 2 + paperNormal[0] * 6;
        const textY = (p1[1] + p2[1]) / 2 + paperNormal[1] * 6;
        const edgeUnit = [(bx - ax) / Math.hypot(bx - ax, by - ay), (by - ay) / Math.hypot(bx - ax, by - ay)];
        dimensionTexts.push([[textX - edgeUnit[0] * 18, textY - edgeUnit[1] * 18], [textX + edgeUnit[0] * 18, textY + edgeUnit[1] * 18]]);
        parts.push(
          `<g class="ld-dim">` +
          `<line x1="${n(ax + paperNormal[0] * 3)}" y1="${n(ay + paperNormal[1] * 3)}" x2="${n(p1[0] + paperNormal[0] * 3)}" y2="${n(p1[1] + paperNormal[1] * 3)}" stroke="#333" stroke-width="0.4"/>` +
          `<line x1="${n(bx + paperNormal[0] * 3)}" y1="${n(by + paperNormal[1] * 3)}" x2="${n(p2[0] + paperNormal[0] * 3)}" y2="${n(p2[1] + paperNormal[1] * 3)}" stroke="#333" stroke-width="0.4"/>` +
          `<line x1="${n(p1[0])}" y1="${n(p1[1])}" x2="${n(p2[0])}" y2="${n(p2[1])}" stroke="#111" stroke-width="0.5"/>` +
          tick(p1) + tick(p2) +
          `<text x="${n(textX)}" y="${n(textY)}" transform="rotate(${n(angle)} ${n(textX)} ${n(textY)})" font-size="7.5" text-anchor="middle" dominant-baseline="middle" fill="#111" stroke="#fff" stroke-width="2.4" paint-order="stroke">${escapeXml(feetInches(edge.length))}</text>` +
          `</g>`
        );
      });
    });

    // Street labels: one per street, placed along the street inside the frame, clear of the building,
    // its dimensions, the legend, the north arrow, and the scale bar.
    const crossKeys = new Set(data.location.cross.map(street => street.key));
    const frontageKey = data.location.frontage?.key;
    const subjectEdges = data.subjectRings.flatMap(ring => ring.map(toPaper).map((p, i, all) => [p, all[(i + 1) % all.length]]));
    const nearSubject = point => subjectEdges.some(([a, b]) => distance(point, closestOnSegment(point, a, b)) < 26);
    // Relaxed check for streets that run right along the building: clear the outline and dimension text only.
    const nearSubjectRelaxed = point =>
      subjectEdges.some(([a, b]) => distance(point, closestOnSegment(point, a, b)) < 9) ||
      dimensionTexts.some(([a, b]) => distance(point, closestOnSegment(point, a, b)) < 10);
    const avoid = [
      { x0: FRAME.x, y0: FRAME.y, x1: FRAME.x + 150, y1: FRAME.y + 110 },
      { x0: FRAME.x + FRAME.w - 72, y0: FRAME.y, x1: FRAME.x + FRAME.w, y1: FRAME.y + 80 },
      { x0: FRAME.x, y0: FRAME.y + FRAME.h - 56, x1: FRAME.x + 200, y1: FRAME.y + FRAME.h }
    ];
    const inside = { x0: FRAME.x + 8, y0: FRAME.y + 8, x1: FRAME.x + FRAME.w - 8, y1: FRAME.y + FRAME.h - 8 };
    const inRect = ([x, y], r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
    const subjectCenter = toPaper([0, 0]);
    data.streets.forEach(street => {
      if (street.secondary) return;
      const emphasis = street.key === frontageKey || crossKeys.has(street.key);
      const fontSize = emphasis ? 9.5 : 8;
      const textWidth = street.name.length * (fontSize * 0.66 + 1) + 6;
      const runs = labelRuns(street, toPaper, inside);
      const findPlacement = blocked => {
        let best = null;
        runs.forEach(run => {
          const total = run.lengths[run.lengths.length - 1];
          if (total < textWidth + 6) return;
          for (let along = textWidth / 2 + 3; along <= total - textWidth / 2 - 3; along += 6) {
            const start = pointAlong(run, along - textWidth / 2);
            const end = pointAlong(run, along + textWidth / 2);
            const chord = Math.hypot(end[0] - start[0], end[1] - start[1]);
            if (chord < textWidth * 0.9) continue;
            // The stretch under the label must be nearly straight.
            const bends = [0.25, 0.5, 0.75].map(f => {
              const point = pointAlong(run, along - textWidth / 2 + textWidth * f);
              return distance(point, closestOnSegment(point, start, end));
            });
            if (Math.max(...bends) > 3.5) continue;
            const ux = (end[0] - start[0]) / chord;
            const uy = (end[1] - start[1]) / chord;
            const center = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2];
            const samples = [-0.5, -0.25, 0, 0.25, 0.5].map(f => [center[0] + ux * textWidth * f, center[1] + uy * textWidth * f]);
            if (samples.some(point => blocked(point) || avoid.some(rect => inRect(point, rect)))) continue;
            const middle = Math.abs(along / total - 0.5);
            const score = Math.min(Math.hypot(center[0] - subjectCenter[0], center[1] - subjectCenter[1]), 170) - middle * 20;
            if (!best || score > best.score) best = { center, angle: (Math.atan2(uy, ux) * 180) / Math.PI, score };
          }
        });
        return best;
      };
      const best = findPlacement(nearSubject) || findPlacement(nearSubjectRelaxed);
      if (!best) return;
      let angle = best.angle;
      if (angle > 90) angle -= 180;
      if (angle <= -90) angle += 180;
      const [x, y] = best.center;
      parts.push(`<text x="${n(x)}" y="${n(y)}" transform="rotate(${n(angle)} ${n(x)} ${n(y)})" font-size="${fontSize}" font-weight="${emphasis ? 700 : 400}" letter-spacing="1" text-anchor="middle" dominant-baseline="middle" fill="${emphasis ? "#111" : "#55524b"}" stroke="#ebe8e1" stroke-width="3" paint-order="stroke">${escapeXml(street.name)}</text>`);
    });

    // Main entrance marker (placed by clicking the preview).
    if (marker) {
      const angle = (Math.atan2(centerY - marker.y, centerX - marker.x) * 180) / Math.PI;
      parts.push(`<g transform="translate(${n(marker.x)} ${n(marker.y)})">` +
        `<polygon points="9,0 -5,-6 -5,6" transform="rotate(${n(angle)})" fill="#111"/>` +
        `<text x="0" y="-11" font-size="8" font-weight="700" text-anchor="middle" fill="#111" stroke="#fff" stroke-width="2.6" paint-order="stroke">MAIN ENTRANCE</text></g>`);
    }
    parts.push(`</g>`);
    parts.push(`<rect x="${n(FRAME.x)}" y="${n(FRAME.y)}" width="${n(FRAME.w)}" height="${n(FRAME.h)}" fill="none" stroke="#111" stroke-width="1"/>`);

    // North arrow (diagram is drawn north-up).
    const nx = FRAME.x + FRAME.w - 38;
    const ny = FRAME.y + 48;
    parts.push(`<g transform="translate(${n(nx)} ${n(ny)})">` +
      `<circle r="20" fill="#fff" stroke="#111" stroke-width="0.8"/>` +
      `<polygon points="0,-17 7,12 0,6" fill="#111"/><polygon points="0,-17 -7,12 0,6" fill="#fff" stroke="#111" stroke-width="0.8"/>` +
      `<text y="-24" font-size="11" font-weight="700" text-anchor="middle" fill="#111">N</text></g>`);

    // Legend.
    const legendItems = [
      [`<rect width="16" height="10" fill="url(#ld-hatch)" stroke="#111" stroke-width="1.2"/>`, "Subject building"],
      [`<rect width="16" height="10" fill="#f3f3f1" stroke="#9b9b95" stroke-width="0.5"/>`, "Adjacent buildings"],
      [`<rect y="2" width="16" height="6" fill="#ebe8e1"/><line x1="0" y1="5" x2="16" y2="5" stroke="#a9a397" stroke-width="0.6" stroke-dasharray="4 2"/>`, "Street / centerline"],
      [`<line x1="0" y1="5" x2="16" y2="5" stroke="#111" stroke-width="0.5"/><line x1="0" y1="2" x2="0" y2="8" stroke="#111" stroke-width="0.4"/><line x1="16" y1="2" x2="16" y2="8" stroke="#111" stroke-width="0.4"/>`, "Footprint dimension"]
    ];
    if (marker) legendItems.push([`<polygon points="14,5 2,0 2,10" fill="#111"/>`, "Main entrance"]);
    const legendX = FRAME.x + 10;
    const legendY = FRAME.y + 10;
    parts.push(`<g transform="translate(${n(legendX)} ${n(legendY)})"><rect width="128" height="${n(18 + legendItems.length * 15)}" fill="#fff" stroke="#111" stroke-width="0.6"/>` +
      `<text x="8" y="12" font-size="7.5" font-weight="700" letter-spacing="0.8" fill="#111">LEGEND</text>` +
      legendItems.map(([swatch, label], i) => `<g transform="translate(8 ${18 + i * 15})">${swatch}<text x="24" y="8" font-size="7.5" fill="#111">${escapeXml(label)}</text></g>`).join("") +
      `</g>`);

    // Scale bar.
    const barFeet = [...SCALE_BAR_LENGTHS].reverse().find(value => (value / data.scale) * PT <= 140) || SCALE_BAR_LENGTHS[0];
    const barWidth = (barFeet / data.scale) * PT;
    const sx = FRAME.x + 14;
    const sy = FRAME.y + FRAME.h - 34;
    const quarter = barWidth / 4;
    parts.push(`<g transform="translate(${n(sx)} ${n(sy)})"><rect x="-6" y="-14" width="${n(barWidth + 40)}" height="40" fill="#fff" fill-opacity="0.9"/>` +
      [0, 1, 2, 3].map(i => `<rect x="${n(i * quarter)}" y="0" width="${n(quarter)}" height="5" fill="${i % 2 ? "#fff" : "#111"}" stroke="#111" stroke-width="0.6"/>`).join("") +
      `<text x="0" y="-4" font-size="7" text-anchor="middle" fill="#111">0</text>` +
      `<text x="${n(barWidth / 2)}" y="-4" font-size="7" text-anchor="middle" fill="#111">${barFeet / 2}</text>` +
      `<text x="${n(barWidth)}" y="-4" font-size="7" text-anchor="middle" fill="#111">${barFeet} FT</text>` +
      `<text x="0" y="17" font-size="8" font-weight="700" fill="#111">SCALE: 1" = ${data.scale}'-0"</text></g>`);

    // Title block.
    const col1 = TITLE.x + 10;
    const col2 = TITLE.x + TITLE.w * 0.53;
    const col3 = TITLE.x + TITLE.w * 0.76;
    const address = context.address || data.label || `BIN ${data.bin}`;
    const idLine = [`BIN ${data.bin}`, context.blockLot].filter(Boolean).join("  ·  ");
    const locationLines = wrapText(data.location.text, 96).slice(0, 3);
    const stats = [
      data.heightRoof && `Roof height: approx. ${Math.round(data.heightRoof)} ft`,
      data.yearBuilt && `Year built: ${data.yearBuilt}`,
      data.area && `Footprint area: approx. ${Math.round(data.area).toLocaleString("en-US")} sf`
    ].filter(Boolean);
    const prepared = [context.firm, context.qewiName && `QEWI: ${context.qewiName}`].filter(Boolean);
    const today = new Date().toLocaleDateString("en-US", { year: "numeric", month: "2-digit", day: "2-digit" });
    const text = (x, y, value, size = 8, weight = 400, fill = "#111") => `<text x="${n(x)}" y="${n(y)}" font-size="${size}" font-weight="${weight}" fill="${fill}">${escapeXml(value)}</text>`;
    parts.push(`<rect x="${n(TITLE.x)}" y="${n(TITLE.y)}" width="${n(TITLE.w)}" height="${n(TITLE.h)}" fill="#fff" stroke="#111" stroke-width="1"/>`);
    parts.push(`<line x1="${n(col2 - 10)}" y1="${n(TITLE.y)}" x2="${n(col2 - 10)}" y2="${n(TITLE.y + TITLE.h - 14)}" stroke="#111" stroke-width="0.5"/>`);
    parts.push(`<line x1="${n(col3 - 10)}" y1="${n(TITLE.y)}" x2="${n(col3 - 10)}" y2="${n(TITLE.y + TITLE.h - 14)}" stroke="#111" stroke-width="0.5"/>`);
    parts.push(`<line x1="${n(TITLE.x)}" y1="${n(TITLE.y + TITLE.h - 14)}" x2="${n(TITLE.x + TITLE.w)}" y2="${n(TITLE.y + TITLE.h - 14)}" stroke="#111" stroke-width="0.5"/>`);
    parts.push(text(col1, TITLE.y + 15, "ATTACHMENT 1 — LOCATION DIAGRAM", 11, 700));
    parts.push(text(col1, TITLE.y + 29, address.toUpperCase(), 9, 700));
    parts.push(text(col1, TITLE.y + 41, idLine, 8));
    locationLines.forEach((line, i) => parts.push(text(col1, TITLE.y + 53 + i * 9.5, line, 7.5)));
    parts.push(text(col2, TITLE.y + 15, context.cycle ? `FISP CYCLE ${context.cycle}` : "FISP CRITICAL EXAMINATION", 9, 700));
    stats.forEach((line, i) => parts.push(text(col2, TITLE.y + 29 + i * 11, line, 8)));
    parts.push(text(col3, TITLE.y + 15, "PREPARED BY", 7, 700, "#555"));
    prepared.forEach((line, i) => parts.push(text(col3, TITLE.y + 27 + i * 11, line, 8)));
    parts.push(text(col3, TITLE.y + 27 + Math.max(prepared.length, 1) * 11 + 4, `Date: ${today}`, 8));
    parts.push(text(col3, TITLE.y + 27 + Math.max(prepared.length, 1) * 11 + 15, `Scale: 1" = ${data.scale}'-0"`, 8));
    parts.push(text(col1, TITLE.y + TITLE.h - 4.5, "Sources: NYC OpenData Building Footprints (5zhs-2jue) and Street Centerline (inkn-q76z). Footprint dimensions are approximate — verify in the field. Scale valid when printed at 100% on Letter landscape.", 6.5, 400, "#444"));

    parts.push(`</svg>`);
    return parts.join("");
  }

  // ---------- Output ----------

  function fileTitle() {
    const context = options.getContext();
    return `Location Diagram - ${context.address || model?.label || `BIN ${model?.bin || ""}`}`.replace(/[\\/:*?"<>|]+/g, " ").trim();
  }

  function printPdf() {
    if (!model) return;
    const svg = renderSvg(model, options.getContext(), entrance);
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;";
    document.body.append(frame);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeXml(fileTitle())}</title><style>@page{size:letter landscape;margin:0.4in}html,body{margin:0;padding:0;background:#fff}svg{display:block;width:10.2in;height:7.7in}</style></head><body>${svg}</body></html>`);
    doc.close();
    frame.contentWindow.addEventListener("afterprint", () => window.setTimeout(() => frame.remove(), 500));
    window.setTimeout(() => {
      frame.contentWindow.focus();
      frame.contentWindow.print();
    }, 300);
  }

  function downloadSvg() {
    if (!model) return;
    const blob = new Blob([`<?xml version="1.0" encoding="UTF-8"?>\n${renderSvg(model, options.getContext(), entrance)}`], { type: "image/svg+xml" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${fileTitle()}.svg`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---------- UI ----------

  function injectStyles() {
    const style = document.createElement("style");
    style.textContent = `
      .ld-dialog { width: min(1040px, calc(100vw - 32px)); max-height: calc(100vh - 32px); padding: 0; border: 1px solid #dce2dd; border-radius: 15px; color: #1d2927; box-shadow: 0 24px 64px rgb(25 42 36 / 22%); }
      .ld-dialog::backdrop { background: rgb(20 35 30 / 45%); }
      .ld-dialog [hidden] { display: none !important; }
      .ld-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; padding: 18px 22px 12px; border-bottom: 1px solid #dce2dd; }
      .ld-header h2 { margin: 0; font-size: 19px; letter-spacing: -.02em; }
      .ld-header p { margin: 5px 0 0; color: #64716e; font-size: 12px; line-height: 1.5; }
      .ld-body { padding: 16px 22px 20px; overflow-y: auto; max-height: calc(100vh - 140px); }
      .ld-modes { display: inline-flex; gap: 4px; padding: 3px; margin-bottom: 12px; border-radius: 9px; background: #eef2ef; }
      .ld-modes label { padding: 6px 12px; border-radius: 7px; font-size: 12px; font-weight: 650; cursor: pointer; color: #46534f; }
      .ld-modes input { position: absolute; opacity: 0; pointer-events: none; }
      .ld-modes label:has(input:checked) { background: #fff; color: #174536; box-shadow: 0 1px 3px rgb(0 0 0 / 10%); }
      .ld-modes label:has(input:focus-visible) { outline: 3px solid #d5a74e; }
      .ld-form { display: grid; grid-template-columns: 1fr 2fr 1.3fr auto; gap: 10px; align-items: end; }
      .ld-form.ld-bin-mode { grid-template-columns: 1fr auto; }
      .ld-form label { display: grid; gap: 5px; font-size: 12px; font-weight: 700; color: #293632; }
      .ld-form input, .ld-form select { min-height: 38px; padding: 8px 10px; border: 1px solid #d6ded8; border-radius: 8px; font: inherit; font-size: 13px; background: #fff; }
      .ld-status { min-height: 18px; margin: 10px 0 0; font-size: 12px; color: #64716e; }
      .ld-status.ld-error { color: #9a3e28; }
      .ld-preview { margin-top: 10px; border: 1px solid #dce2dd; border-radius: 8px; background: #fafaf8; overflow: hidden; }
      .ld-preview svg { display: block; width: 100%; height: auto; cursor: crosshair; }
      .ld-hint { margin: 8px 0 0; color: #64716e; font-size: 11.5px; line-height: 1.5; }
      .ld-location { margin: 10px 0 0; padding: 10px 12px; border: 1px solid #dce2dd; border-radius: 8px; font-size: 12px; line-height: 1.5; }
      .ld-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      @media (max-width: 640px) { .ld-form, .ld-form.ld-bin-mode { grid-template-columns: 1fr; } }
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

  function button(label, className, onClick) {
    const node = element("button", { className: `button ${className}`.trim(), type: "button", text: label });
    node.addEventListener("click", onClick);
    return node;
  }

  function buildDialog() {
    dialog = element("dialog", { className: "ld-dialog", "aria-labelledby": "ld-title" });
    const header = element("div", { className: "ld-header" }, [
      element("div", {}, [
        element("h2", { id: "ld-title", text: "Location diagram (Attachment 1)" }),
        element("p", { text: "Draws the building footprint, adjacent buildings, and streets to scale from NYC OpenData, with a north arrow, scale bar, footprint dimensions, and cross streets." })
      ]),
      button("Close", "", () => dialog.close())
    ]);

    const modeBin = element("input", { type: "radio", name: "ld-mode", value: "bin" });
    const modeAddress = element("input", { type: "radio", name: "ld-mode", value: "address" });
    modeBin.checked = true;
    ui.modeBin = modeBin;
    const modes = element("div", { className: "ld-modes", role: "radiogroup", "aria-label": "Locate building by" }, [
      element("label", {}, [modeBin, "By BIN"]),
      element("label", {}, [modeAddress, "By address"])
    ]);

    ui.bin = element("input", { type: "text", inputmode: "numeric", maxlength: "7", placeholder: "e.g. 1087559", autocomplete: "off" });
    ui.houseNumber = element("input", { type: "text", placeholder: "e.g. 40", autocomplete: "off" });
    ui.streetName = element("input", { type: "text", placeholder: "e.g. Mercer Street", autocomplete: "off" });
    ui.borough = element("select", {}, [new Option("Choose borough", ""), ...BOROUGHS.map(b => new Option(b, b))]);
    ui.binLabel = element("label", {}, ["BIN", ui.bin]);
    ui.addressLabels = [
      element("label", {}, ["House number", ui.houseNumber]),
      element("label", {}, ["Street name", ui.streetName]),
      element("label", {}, ["Borough", ui.borough])
    ];
    ui.generate = element("button", { className: "button dark", type: "submit", text: "Generate diagram" });
    ui.form = element("form", { className: "ld-form" }, [ui.binLabel, ...ui.addressLabels, ui.generate]);
    ui.form.addEventListener("submit", event => {
      event.preventDefault();
      generate();
    });
    const setMode = () => {
      const isBin = modeBin.checked;
      ui.form.classList.toggle("ld-bin-mode", isBin);
      ui.binLabel.hidden = !isBin;
      ui.addressLabels.forEach(label => { label.hidden = isBin; });
    };
    modeBin.addEventListener("change", setMode);
    modeAddress.addEventListener("change", setMode);
    setMode();

    ui.status = element("p", { className: "ld-status", "aria-live": "polite" });
    ui.preview = element("div", { className: "ld-preview" });
    ui.preview.addEventListener("click", placeEntrance);
    ui.hint = element("p", { className: "ld-hint", text: "Click the diagram to place the main entrance marker; click again to move it. Close-up inspection locations and dates still need to be added for a complete Attachment 1." });
    ui.location = element("p", { className: "ld-location" });
    ui.fillLocation = button("Use location in Section A", "", () => {
      if (model?.location.text && options.onFillLocation) {
        options.onFillLocation(model.location.text);
        setStatus("Section A “Location from nearest cross street” updated.");
      }
    });
    ui.actions = element("div", { className: "ld-actions" }, [
      button("Save PDF", "dark", printPdf),
      button("Download SVG", "", downloadSvg),
      ui.fillLocation,
      button("Remove entrance marker", "", () => { entrance = null; redraw(); })
    ]);
    ui.output = element("div", {}, [ui.preview, ui.hint, ui.location, ui.actions]);
    ui.output.hidden = true;

    dialog.append(header, element("div", { className: "ld-body" }, [modes, ui.form, ui.status, ui.output]));
    document.body.append(dialog);
  }

  function setStatus(message, isError = false) {
    ui.status.textContent = message;
    ui.status.classList.toggle("ld-error", isError);
  }

  function readCriteria() {
    const context = options.getContext();
    if (ui.modeBin.checked) {
      const bin = ui.bin.value.trim();
      if (!/^\d{7}$/.test(bin)) throw new Error("Enter a 7-digit BIN.");
      return { mode: "bin", bin, street: streetFromAddress(context.address), label: context.address };
    }
    const houseNumber = ui.houseNumber.value.trim();
    const streetName = ui.streetName.value.trim();
    const borough = ui.borough.value;
    if (!houseNumber || !streetName || !borough) throw new Error("Enter a house number, street name, and borough.");
    return { mode: "address", houseNumber, streetName, borough };
  }

  async function generate() {
    let criteria;
    try {
      criteria = readCriteria();
    } catch (error) {
      setStatus(error.message, true);
      return;
    }
    ui.generate.disabled = true;
    setStatus("Loading footprints and streets from NYC OpenData…");
    try {
      model = await buildModel(criteria);
      entrance = null;
      redraw();
      ui.output.hidden = false;
      setStatus(`Diagram generated for BIN ${model.bin} at 1" = ${model.scale}'-0". Review dimensions and labels before saving.`);
    } catch (error) {
      setStatus(`Could not generate the diagram: ${error.message}`, true);
    } finally {
      ui.generate.disabled = false;
    }
  }

  function redraw() {
    if (!model) return;
    ui.preview.innerHTML = renderSvg(model, options.getContext(), entrance);
    ui.location.textContent = model.location.text || "No streets were found near this building.";
    ui.fillLocation.hidden = !model.location.text || !options.onFillLocation;
  }

  function placeEntrance(event) {
    const svg = ui.preview.querySelector("svg");
    if (!svg || !model) return;
    const matrix = svg.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    if (point.x < FRAME.x || point.x > FRAME.x + FRAME.w || point.y < FRAME.y || point.y > FRAME.y + FRAME.h) return;
    entrance = { x: point.x, y: point.y };
    redraw();
  }

  // ---------- Public API ----------

  window.LocationDiagram = {
    init(config) {
      options = { ...options, ...config };
      injectStyles();
      buildDialog();
    },
    open() {
      if (!dialog) throw new Error("LocationDiagram.init() must be called first.");
      const context = options.getContext();
      if (context.bin && /^\d{7}$/.test(String(context.bin).trim())) ui.bin.value = String(context.bin).trim();
      if (model) redraw();
      dialog.showModal();
    },
    // Exposed for testing.
    _buildModel: buildModel,
    _renderSvg: renderSvg,
    _setOptions: config => { options = { ...options, ...config }; }
  };
})();
