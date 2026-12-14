// api/register.js
// Webinar landing page backend.
// 1. Always finds or creates their lead in LeadSquared (LSQ) and updates it first.
// 2. Then registers the person on the Zoom webinar. If Zoom fails, the person
//    still sees "You are registered" and their details are logged in Vercel
//    under "NOT ON ZOOM" so they can be added to Zoom by hand.
//
// Receives from the page: webinar ("main" or "next"), firstName, lastName, email, phone, programme, source
// Returns to the page:    { ok: true, joinUrl, zoom }
//
// Vercel Environment Variables:
//   ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET
//   ZOOM_EVENT_ID    -> the Webinar ID (numbers only)
//   ZOOM_EVENT_TYPE  -> "webinar"
//   LSQ_ACCESS_KEY   -> LSQ API access key
//   LSQ_SECRET_KEY   -> LSQ API secret key
//   LSQ_API_HOST     -> e.g. api-in21.leadsquared.com
//   WEBINAR_NAME     -> written into LSQ "Webinar Event" for this webinar
//
// Optional, for the "Upcoming webinar" form on the same page:
//   NEXT_ZOOM_EVENT_ID -> the upcoming webinar's Zoom ID (numbers only)
//   NEXT_WEBINAR_NAME  -> written into LSQ "Webinar Event" for that webinar
//   If NEXT_ZOOM_EVENT_ID is empty, the upcoming form still updates LSQ but
//   does not register on Zoom (you would add those people to Zoom yourself).
//
// What happens in LSQ for every registration:
//   Find the lead by phone, then by email. If neither, create a new lead
//   with name, email and phone. Then:
//     - DAW Program Interested In  -> the program chosen (always replaced)
//     - Webinar Event              -> WEBINAR_NAME or NEXT_WEBINAR_NAME (always replaced)
//     - UTM Source                 -> "Webinar Landing Page" (only if empty)
//     - Activity "Registered for Webinar" added to the lead
//
// If the LSQ settings are missing, the LSQ step is skipped and Zoom
// registration works exactly as before. An LSQ problem never stops
// anyone from registering for the webinar.

// Must match the custom question title on the Zoom webinar exactly.
const PROGRAM_QUESTION = "Any SOIL program you are interested in?";

// What the form sends  ->  what LSQ's "DAW Program Interested In" dropdown expects.
const PROGRAM_TO_LSQ = {
  "1 year PGPM": "1 year PGPM",
  "1 year PGPM-HR": "1 year PGPM HR",
  "2 year PGDM": "2 year PGDM",
};

const LSQ_PROGRAM_FIELD = "mx_DAW_Program_Interested_In";
const LSQ_WEBINAR_FIELD = "mx_Webinar_Event";
const LSQ_UTM_FIELD = "mx_UTM_Source";
const LSQ_UTM_VALUE = "Webinar Landing Page";
const LSQ_ACTIVITY_CODE = 108; // "Registered for Webinar"

/* ---------------------------------------------------------------- Zoom -- */

let cachedToken = null;
let tokenExpiry = 0;

async function getZoomToken() {
  if (cachedToken && Date.now() < tokenExpiry) return cachedToken;

  const { ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET } = process.env;
  const auth = Buffer.from(`${ZOOM_CLIENT_ID}:${ZOOM_CLIENT_SECRET}`).toString("base64");

  const res = await fetch(
    `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${ZOOM_ACCOUNT_ID}`,
    { method: "POST", headers: { Authorization: `Basic ${auth}` } }
  );

  if (!res.ok) {
    console.error("Zoom auth failed:", res.status, await res.text());
    throw new Error("zoom-auth");
  }

  const data = await res.json();
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in - 300) * 1000; // refresh 5 min early
  return cachedToken;
}

/* ----------------------------------------------------------------- LSQ -- */

function lsqConfig() {
  const { LSQ_ACCESS_KEY, LSQ_SECRET_KEY, LSQ_API_HOST } = process.env;
  if (!LSQ_ACCESS_KEY || !LSQ_SECRET_KEY || !LSQ_API_HOST) return null;
  const host = String(LSQ_API_HOST).trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return { host, accessKey: LSQ_ACCESS_KEY.trim(), secretKey: LSQ_SECRET_KEY.trim() };
}

async function lsqCall(cfg, service, method, path, params, body) {
  const qs = new URLSearchParams({ accessKey: cfg.accessKey, secretKey: cfg.secretKey, ...params });
  const url = `https://${cfg.host}/v2/${service}/${path}?${qs.toString()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

const LEADS = "LeadManagement.svc";
const ACTIVITIES = "ProspectActivity.svc";

// Returns the first matching lead, or null.
async function findLeadByPhone(cfg, phone10) {
  for (const p of [`+91-${phone10}`, phone10]) {
    const r = await lsqCall(cfg, LEADS, "GET", "RetrieveLeadByPhoneNumber", { phone: p });
    if (r.ok && Array.isArray(r.json) && r.json.length) return r.json[0];
  }
  return null;
}

async function findLeadByEmail(cfg, email) {
  const r = await lsqCall(cfg, LEADS, "GET", "Leads.GetByEmailaddress", { emailaddress: email });
  if (r.ok && Array.isArray(r.json) && r.json.length) return r.json[0];
  return null;
}

function toAttributes(obj) {
  return Object.entries(obj).map(([Attribute, Value]) => ({ Attribute, Value }));
}

function isSuccess(r) {
  return r.ok && r.json && r.json.Status === "Success";
}

async function updateLead(cfg, leadId, fields) {
  const r = await lsqCall(cfg, LEADS, "POST", "Lead.Update", { leadId }, toAttributes(fields));
  return isSuccess(r) ? { ok: true } : { ok: false, detail: r.text };
}

async function createLead(cfg, fields) {
  const r = await lsqCall(cfg, LEADS, "POST", "Lead.Create", {}, toAttributes(fields));
  const id = r.json && r.json.Message && r.json.Message.Id;
  return isSuccess(r) ? { ok: true, id } : { ok: false, detail: r.text };
}

// "yyyy-MM-dd HH:mm:ss" in UTC, the format LSQ uses for activity times.
function lsqNowUtc() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

async function addActivity(cfg, leadId, note) {
  const r = await lsqCall(cfg, ACTIVITIES, "POST", "Create", {}, {
    RelatedProspectId: leadId,
    ActivityEvent: LSQ_ACTIVITY_CODE,
    ActivityNote: note,
    ActivityDateTime: lsqNowUtc(),
  });
  if (isSuccess(r)) console.log("LSQ activity added:", leadId);
  else console.error("LSQ activity failed:", leadId, r.text);
}

// UTM Source is filled only when the lead's existing value is empty.
// If LSQ did not return the field at all, it is left alone to be safe.
function utmIsEmpty(lead) {
  if (!lead || !Object.prototype.hasOwnProperty.call(lead, LSQ_UTM_FIELD)) return false;
  return String(lead[LSQ_UTM_FIELD] == null ? "" : lead[LSQ_UTM_FIELD]).trim() === "";
}

async function pushToLsq({ firstName, lastName, email, phone10, programme, webinarName: rawWebinarName }) {
  const cfg = lsqConfig();
  if (!cfg) {
    console.log("LSQ skipped: LSQ settings not added in Vercel yet.");
    return;
  }

  const lsqProgram = PROGRAM_TO_LSQ[programme];
  const webinarName = String(rawWebinarName || "").trim();

  const fields = { [LSQ_PROGRAM_FIELD]: lsqProgram };
  if (webinarName) fields[LSQ_WEBINAR_FIELD] = webinarName;

  const note = webinarName
    ? `${webinarName}. Program: ${lsqProgram}.`
    : `Registered via Webinar Landing Page. Program: ${lsqProgram}.`;

  // 1. Phone first, then email: update the lead found.
  let lead = await findLeadByPhone(cfg, phone10);
  let matchedBy = "phone";
  if (!lead) {
    lead = await findLeadByEmail(cfg, email);
    matchedBy = "email";
  }

  if (lead && lead.ProspectID) {
    const update = { ...fields };
    if (utmIsEmpty(lead)) update[LSQ_UTM_FIELD] = LSQ_UTM_VALUE;

    const r = await updateLead(cfg, lead.ProspectID, update);
    if (!r.ok) {
      return console.error(`LSQ update failed (matched by ${matchedBy}):`, lead.ProspectID, r.detail);
    }
    console.log(`LSQ updated (matched by ${matchedBy}):`, lead.ProspectID);
    return addActivity(cfg, lead.ProspectID, note);
  }

  // 2. Not found: create a new lead with everything.
  const newLead = {
    FirstName: firstName,
    LastName: lastName,
    EmailAddress: email,
    Phone: `+91-${phone10}`,
    ...fields,
    [LSQ_UTM_FIELD]: LSQ_UTM_VALUE,
  };
  let r = await createLead(cfg, newLead);
  if (!r.ok) {
    // Safety net: if LSQ refuses because of the phone number, create without
    // it so the program and webinar still save.
    console.error("LSQ create refused, retrying without phone:", r.detail);
    const { Phone, ...withoutPhone } = newLead;
    r = await createLead(cfg, withoutPhone);
  }
  if (!r.ok) return console.error("LSQ create failed:", r.detail);

  console.log("LSQ lead created:", r.id);
  if (r.id) return addActivity(cfg, r.id, note);
  console.error("LSQ lead created but no ID returned, so no activity added.");
}

/* ------------------------------------------------------------- Handler -- */

// Turns 9775056434 / 09775056434 / 919775056434 / +91 97750 56434 into 9775056434.
function toIndianMobile(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d.length === 10 ? d : null;
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const b = req.body || {};
  const firstName = String(b.firstName || "").trim().slice(0, 60);
  const lastName  = String(b.lastName  || "").trim().slice(0, 60);
  const email     = String(b.email     || "").trim().toLowerCase();
  const phone10   = toIndianMobile(b.phone);
  const programme = String(b.programme || "").trim();
  const source    = String(b.source    || "landing-page").trim().slice(0, 40);
  const which     = String(b.webinar   || "main").trim() === "next" ? "next" : "main";

  const eventId = String(
    (which === "next" ? process.env.NEXT_ZOOM_EVENT_ID : process.env.ZOOM_EVENT_ID) || ""
  ).replace(/\D/g, "");
  const webinarName = which === "next" ? process.env.NEXT_WEBINAR_NAME : process.env.WEBINAR_NAME;

  // Same checks as the page, repeated on the server so the API can't be misused
  if (!firstName || !lastName || !programme) {
    return res.status(400).json({ error: "Please fill in every field." });
  }
  if (!PROGRAM_TO_LSQ[programme]) {
    return res.status(400).json({ error: "Please choose a program." });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address." });
  }
  if (!phone10) {
    return res.status(400).json({ error: "Please enter a valid 10-digit mobile number." });
  }

  const person = { firstName, lastName, email, phone: phone10, programme, webinar: which, source };

  // 1. Always save to LSQ first, whatever happens with Zoom afterwards.
  try {
    await pushToLsq({ firstName, lastName, email, phone10, programme, webinarName });
  } catch (err) {
    console.error("LSQ error:", err && err.message ? err.message : err, person);
  }

  // 2. Then try Zoom. If Zoom fails for any reason, the person still sees
  //    "You are registered" and their details are written to the logs
  //    under "NOT ON ZOOM", so they can be added to Zoom by hand.
  if (!eventId) {
    console.log("No Zoom ID set; saved to LSQ only:", person);
    return res.status(200).json({ ok: true, zoom: false });
  }

  try {
    const token = await getZoomToken();

    const type = (process.env.ZOOM_EVENT_TYPE || "webinar").toLowerCase() === "meeting"
      ? "meetings" : "webinars";

    const zoomRes = await fetch(
      `https://api.zoom.us/v2/${type}/${eventId}/registrants`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          first_name: firstName,
          last_name: lastName,
          email,
          phone: phone10,
          custom_questions: [
            { title: PROGRAM_QUESTION, value: programme },
          ],
        }),
      }
    );

    const data = await zoomRes.json().catch(() => ({}));

    if (!zoomRes.ok) {
      console.error(`NOT ON ZOOM (Zoom said ${zoomRes.status}):`, person, data);
      return res.status(200).json({ ok: true, zoom: false });
    }

    console.log("Registered:", { webinar: which, email, programme, source });
    return res.status(200).json({ ok: true, joinUrl: data.join_url, zoom: true });
  } catch (err) {
    console.error("NOT ON ZOOM (Zoom could not be reached):", person, err && err.message ? err.message : err);
    return res.status(200).json({ ok: true, zoom: false });
  }
};
