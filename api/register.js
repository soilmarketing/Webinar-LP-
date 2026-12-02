// api/register.js
// Webinar landing page backend.
// 1. Registers the person on the Zoom webinar (unchanged from before).
// 2. Then updates or creates their lead in LeadSquared (LSQ), so that
//    "Program Interested In" is filled and counsellor assignment can start.
//
// Receives from the page: firstName, lastName, email, phone, programme, source
// Returns to the page:    { ok: true, joinUrl }
//
// Vercel Environment Variables:
//   ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET
//   ZOOM_EVENT_ID    -> the Webinar ID (numbers only)
//   ZOOM_EVENT_TYPE  -> "webinar"
//   LSQ_ACCESS_KEY   -> LSQ API access key
//   LSQ_SECRET_KEY   -> LSQ API secret key
//   LSQ_API_HOST     -> e.g. api-in21.leadsquared.com
//   WEBINAR_NAME     -> text written into LSQ "Source Content" for this webinar
//
// If the LSQ settings are missing, the LSQ step is skipped and Zoom
// registration works exactly as before. An LSQ problem never stops
// anyone from registering for the webinar.

// Must match the custom question title on the Zoom webinar exactly.
const PROGRAM_QUESTION = "Any SOIL program you are interested in?";

// What the form sends  ->  what LSQ's "Program Interested In" dropdown expects.
const PROGRAM_TO_LSQ = {
  "1 year PGPM": "1 year PGPM",
  "1 year PGPM-HR": "1 year PGPHR",
  "2 year PGDM": "2 year PGDM",
};

const LSQ_SECONDARY_SOURCE = "Webinar Landing Page";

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
  const host = String(LSQ_API_HOST).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return { host, accessKey: LSQ_ACCESS_KEY, secretKey: LSQ_SECRET_KEY };
}

async function lsqCall(cfg, method, path, params, body) {
  const qs = new URLSearchParams({ accessKey: cfg.accessKey, secretKey: cfg.secretKey, ...params });
  const url = `https://${cfg.host}/v2/LeadManagement.svc/${path}?${qs.toString()}`;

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

// Returns the first matching lead, or null.
async function findLeadByPhone(cfg, phone10) {
  for (const p of [`+91-${phone10}`, phone10]) {
    const r = await lsqCall(cfg, "GET", "RetrieveLeadByPhoneNumber", { phone: p });
    if (r.ok && Array.isArray(r.json) && r.json.length) return r.json[0];
  }
  return null;
}

async function findLeadByEmail(cfg, email) {
  const r = await lsqCall(cfg, "GET", "Leads.GetByEmailaddress", { emailaddress: email });
  if (r.ok && Array.isArray(r.json) && r.json.length) return r.json[0];
  return null;
}

function toAttributes(obj) {
  return Object.entries(obj).map(([Attribute, Value]) => ({ Attribute, Value }));
}

async function updateLead(cfg, leadId, fields) {
  const r = await lsqCall(cfg, "POST", "Lead.Update", { leadId }, toAttributes(fields));
  return r.ok && r.json && r.json.Status === "Success" ? { ok: true } : { ok: false, detail: r.text };
}

async function createLead(cfg, fields) {
  const r = await lsqCall(cfg, "POST", "Lead.Create", {}, toAttributes(fields));
  return r.ok && r.json && r.json.Status === "Success" ? { ok: true } : { ok: false, detail: r.text };
}

// Phone first, then email, then create. If LSQ refuses because of the
// phone number, try again without the phone so the program still saves.
async function pushToLsq({ firstName, lastName, email, phone10, programme }) {
  const cfg = lsqConfig();
  if (!cfg) {
    console.log("LSQ skipped: LSQ settings not added in Vercel yet.");
    return;
  }

  const tagFields = {
    mx_Program_Interested_In: PROGRAM_TO_LSQ[programme],
    mx_Secondary_Source: LSQ_SECONDARY_SOURCE,
    SourceContent: process.env.WEBINAR_NAME || "",
  };
  const lsqPhone = `+91-${phone10}`;

  // 1. Find by phone: update that lead. Name, email and phone are left as they are.
  const byPhone = await findLeadByPhone(cfg, phone10);
  if (byPhone && byPhone.ProspectID) {
    const r = await updateLead(cfg, byPhone.ProspectID, tagFields);
    if (r.ok) return console.log("LSQ updated (matched by phone):", byPhone.ProspectID);
    return console.error("LSQ update failed (matched by phone):", byPhone.ProspectID, r.detail);
  }

  // 2. Find by email: update that lead, and add the phone only if it has none.
  const byEmail = await findLeadByEmail(cfg, email);
  if (byEmail && byEmail.ProspectID) {
    const hasPhone = String(byEmail.Phone || "").replace(/\D/g, "").length >= 10;
    const fields = hasPhone ? tagFields : { ...tagFields, Phone: lsqPhone };
    let r = await updateLead(cfg, byEmail.ProspectID, fields);
    if (!r.ok && !hasPhone) {
      console.error("LSQ update with phone refused, retrying without phone:", r.detail);
      r = await updateLead(cfg, byEmail.ProspectID, tagFields);
    }
    if (r.ok) return console.log("LSQ updated (matched by email):", byEmail.ProspectID);
    return console.error("LSQ update failed (matched by email):", byEmail.ProspectID, r.detail);
  }

  // 3. Not found: create a new lead.
  const newLead = {
    FirstName: firstName,
    LastName: lastName,
    EmailAddress: email,
    Phone: lsqPhone,
    ...tagFields,
  };
  let r = await createLead(cfg, newLead);
  if (!r.ok) {
    console.error("LSQ create with phone refused, retrying without phone:", r.detail);
    const { Phone, ...withoutPhone } = newLead;
    r = await createLead(cfg, withoutPhone);
  }
  if (r.ok) return console.log("LSQ lead created");
  return console.error("LSQ create failed:", r.detail);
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

  try {
    const token = await getZoomToken();

    const type = (process.env.ZOOM_EVENT_TYPE || "webinar").toLowerCase() === "meeting"
      ? "meetings" : "webinars";
    const eventId = String(process.env.ZOOM_EVENT_ID || "").replace(/\D/g, "");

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
      console.error("Zoom registration error:", zoomRes.status, data);
      return res.status(502).json({ error: "Registration failed" });
    }

    console.log("Registered:", { email, programme, source });

    // LSQ step. Any error here is logged and never shown to the person.
    try {
      await pushToLsq({ firstName, lastName, email, phone10, programme });
    } catch (err) {
      console.error("LSQ error:", err && err.message ? err.message : err);
    }

    return res.status(200).json({ ok: true, joinUrl: data.join_url });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Registration failed" });
  }
};
