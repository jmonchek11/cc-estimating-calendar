/**
 * v2/db.js — v2 data layer (reads the estimating_v2_test database)
 *
 * First slice: project list + full project hierarchy
 * (Project → Bids → Job → Change Orders, per DATA_MODEL_SPEC.md)
 *
 * Joins are done in JS over .lean() queries — fine for the test dataset;
 * swap to aggregations if/when production volume needs it.
 */
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { getModels, RELEASE_NOTE_CATEGORIES, PERMIT_STATUSES } = require('./models');
const events = require('./events');
const ics = require('./ics');

const BID_ACTIVE_STAGES = ['lead', 'opportunity', 'active_bid', 'submitted'];
const CO_ACTIVE_STAGES  = ['co_request', 'active_co', 'submitted_co'];

// Company "type" — who they ARE on a job, distinct from vendor category
// (which is what THEY sell). Fixed list per the estimating team's request.
const COMPANY_TYPE_OPTIONS = ['Owner', 'General Contractor', 'Mechanical Contractor', 'Other'];

// Vendor directory categories (2026-07) — fixed list so the Vendors page can
// offer a consistent filter dropdown; `brands` (on Contact) stays free-text
// since manufacturer lines vary too much to enumerate.
const VENDOR_CATEGORIES = [
  'Low Voltage', 'Excavation', 'Fire Alarm', 'Gear Reps', 'Gear Vendors', 'VFDs',
  'Generators/ATS', 'Heat Trace', 'Lighting Reps', 'Lighting Vendors', 'Commodities',
  'Nurse Call', 'Rigging', 'Crane Rentals', 'Utility', 'Vaults', 'Storage',
];

async function nextId(name) {
  const { Counter } = getModels();
  const doc = await Counter.findByIdAndUpdate(name, { $inc: { seq: 1 } }, { new: true, upsert: true });
  return doc.seq;
}

// Reserves `count` sequential ids in ONE atomic increment, for bulk-insert
// call sites that would otherwise need `count` separate round-trip calls to
// nextId() — see createGateTaskPack, which needs 44 of these per call and
// was the whole app's slowdown before this existed (each nextId() call is
// its own network round-trip to Atlas; 44 of them serialized, twice over
// for tasks+events, added several real seconds to every opportunity/lead
// creation).
async function nextIdBlock(name, count) {
  const { Counter } = getModels();
  const doc = await Counter.findByIdAndUpdate(name, { $inc: { seq: count } }, { new: true, upsert: true });
  const first = doc.seq - count + 1;
  return Array.from({ length: count }, (_, i) => first + i);
}

// ═══════════════════════════════════════════════════════════════════════════
// AUDIT TRAIL — who did what, when. Logging must never break the action it's
// logging, so every call site wraps it in try/catch and swallows failures.
// Only a small, explicitly-safe set of action types carry an `undo` payload
// (see UNDOABLE_ACTIONS below) — most actions here (stage transitions,
// merges, deletes) aren't safely reversible in general, so their log rows
// just record what happened rather than offering a one-click undo.
// ═══════════════════════════════════════════════════════════════════════════
// Human-readable label for a bid/CO — "B26-0218 FRB - Additional PM" instead
// of a raw id, so History reads the way an estimator actually thinks about
// a bid rather than an internal database key.
async function bidLabel(id) {
  const M = getModels();
  const b = await M.Bid.findById(Number(id)).lean();
  if (!b) return `bid #${id}`;
  return [b.bid_number, b.project_name].filter(Boolean).join(' ') || `bid #${id}`;
}
async function projectLabel(id) {
  const M = getModels();
  const p = await M.Project.findById(Number(id)).lean();
  return p?.name || `project #${id}`;
}
async function coLabel(id) {
  const M = getModels();
  const c = await M.ChangeOrder.findById(Number(id)).lean();
  if (!c) return `CO #${id}`;
  return [c.co_number, c.name].filter(Boolean).join(' — ') || `CO #${id}`;
}
async function logActivity({ actor_id, actor_name, action, summary, entity_type, entity_id, undo }) {
  try {
    const M = getModels();
    await M.ActivityLog.create({
      _id: await nextId('activity_log'), actor_id: actor_id || null, actor_name: actor_name || 'Unknown',
      action, summary, entity_type: entity_type || null, entity_id: entity_id || null, undo: undo || null,
    });
  } catch (e) { console.error('logActivity failed (non-fatal):', e.message); }
}

async function getActivityLog({ limit } = {}) {
  const M = getModels();
  const rows = await M.ActivityLog.find().sort({ _id: -1 }).limit(Math.min(Number(limit) || 200, 500)).lean();
  return rows.map(r => ({
    id: r._id, ts: r.ts, actor_name: r.actor_name, action: r.action, summary: r.summary,
    entity_type: r.entity_type, entity_id: r.entity_id, undone: !!r.undone,
    undoable: !r.undone && !!r.undo && !!UNDOABLE_ACTIONS[r.action],
  }));
}

// Whitelist of action tags that are safe to auto-reverse, and how to do it.
// Each handler receives the log row's `undo` payload and performs the
// inverse operation.
const UNDOABLE_ACTIONS = {
  'bid.due_date_change': async (u) => updateBidDueDate(u.bid_id, u.due_date_before),
  'co.due_date_change': async (u) => updateCoDueDate(u.co_id, u.due_date_before),
  'bid.sub_estimator_add': async (u) => removeSubEstimator(u.bid_id, u.estimator_id, u.scope),
  'bid.sub_estimator_remove': async (u) => addSubEstimator(u.bid_id, { estimator_id: u.estimator_id, scope: u.scope }),
  'reminder.dismiss': async (u) => { const M = getModels(); await M.Reminder.updateOne({ _id: u.reminder_id }, { $set: { dismissed: 0 } }); },
  'bid.approved_to_bid': async (u) => unapproveToBid(u.bid_id, null),
};

async function undoActivity(logId) {
  const M = getModels();
  const row = await M.ActivityLog.findById(Number(logId)).lean();
  if (!row) throw new Error('Log entry not found');
  if (row.undone) throw new Error('Already undone');
  const handler = row.undo ? UNDOABLE_ACTIONS[row.action] : null;
  if (!handler) throw new Error("This action can't be auto-undone — reverse it manually if needed.");
  await handler(row.undo);
  await M.ActivityLog.updateOne({ _id: row._id }, { $set: { undone: 1 } });
  return { ok: true };
}

// Salespeople are assigned per customer submission now (BidSubmission.
// salesperson_id), not only per bid — so "is this bid mine as a salesperson"
// has to look at the bid's own salesperson AND every current submission's.
// Without this a salesperson assigned only on a customer's submission (e.g.
// Brian on Cartias) never saw that bid on their dashboard, lists, or digest.
// salesIndex() builds bid_id -> Set(salesperson ids) once from a submissions
// array; salesIds()/hasSales() read it.
function salesIndex(subs) {
  const idx = {};
  (subs || []).forEach(s => {
    if (!s.is_current || !s.salesperson_id) return;
    (idx[s.bid_id] = idx[s.bid_id] || new Set()).add(s.salesperson_id);
  });
  return idx;
}
function salesIds(b, idx) {
  const out = new Set(idx[b._id] || []);
  if (b.salesperson_id) out.add(b.salesperson_id);
  return out;
}
const hasSales = (b, id, idx) => b.salesperson_id === id || !!idx[b._id]?.has(id);

function teamMap(members) {
  const m = {};
  members.forEach(t => { m[t._id] = { id: t._id, name: t.name, initials: t.initials, role: t.role }; });
  return m;
}

// ── Projects list with hierarchy rollups ──────────────────────────────────────
// Flat job list for the New Change Order picker — a CO always attaches to an
// existing job, and the coordinator entering it usually only has whatever
// name/job # the PM used in their request, not the exact Project name shown
// in the app. Returning every job (project + job # together) lets the
// frontend fuzzy-match on either field in one search box instead of forcing
// a "pick the exact project first" step.
async function getJobsPicker() {
  const M = getModels();
  const [jobs, projects] = await Promise.all([M.Job.find().lean(), M.Project.find().lean()]);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  return jobs.map(j => ({ id: j._id, project_id: j.project_id, project_name: pName[j.project_id] || '?', job_number: j.job_number || null }))
    .sort((a, b) => a.project_name.localeCompare(b.project_name));
}

async function getProjects() {
  const M = getModels();
  const [projects, bids, jobs, cos, bidCustomers, companies] = await Promise.all([
    M.Project.find().lean(),
    M.Bid.find().lean(),
    M.Job.find().lean(),
    M.ChangeOrder.find().lean(),
    M.BidCustomer.find().lean(),
    M.Company.find().lean(),
  ]);

  const companyById = {}; companies.forEach(c => { companyById[c._id] = c.name; });
  const customersByBid = {};
  bidCustomers.forEach(bc => {
    (customersByBid[bc.bid_id] = customersByBid[bc.bid_id] || []).push(companyById[bc.company_id]);
  });
  const cosByJob = {};
  cos.forEach(co => { (cosByJob[co.job_id] = cosByJob[co.job_id] || []).push(co); });

  return projects.map(p => {
    const pBids = bids.filter(b => b.project_id === p._id);
    const pJobs = jobs.filter(j => j.project_id === p._id);
    const pCos  = pJobs.flatMap(j => cosByJob[j._id] || []);
    const activeBids = pBids.filter(b => BID_ACTIVE_STAGES.includes(b.stage) && !b.superseded);
    const activeCos  = pCos.filter(c => CO_ACTIVE_STAGES.includes(c.stage) && !c.superseded);
    const awarded    = pBids.find(b => b.stage === 'awarded');

    return {
      id: p._id,
      name: p.name,
      on_hold: !!p.on_hold,
      bid_count: pBids.length,
      job_count: pJobs.length,
      co_count: pCos.length,
      active_count: activeBids.length + activeCos.length,
      has_awarded: !!awarded || pJobs.length > 0,
      is_legacy: pJobs.some(j => !j.winning_bid_id),
      job_numbers: pJobs.map(j => j.job_number).filter(Boolean),
      job_number_pending: pJobs.some(j => !j.job_number),
      pipeline_value: activeBids.reduce((s, b) => s + (b.estimate_amount || 0), 0)
                    + activeCos.reduce((s, c) => s + (c.estimate_amount || 0), 0),
      won_value: pBids.filter(b => b.stage === 'awarded').reduce((s, b) => s + (b.estimate_amount || 0), 0)
               + pCos.filter(c => c.stage === 'approved').reduce((s, c) => s + (c.estimate_amount || 0), 0),
      // .filter(Boolean) guards against a BidCustomer whose company_id no
      // longer resolves (company deleted without checking for references) —
      // an undefined slipping through here used to crash the frontend's
      // client-side project search with no visible error.
      customers: [...new Set(pBids.flatMap(b => customersByBid[b._id] || []))].filter(Boolean),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

// ── Full hierarchy for one project ────────────────────────────────────────────
async function getProjectDetail(projectId) {
  const M = getModels();
  const pid = Number(projectId);
  const project = await M.Project.findById(pid).lean();
  if (!project) return null;

  let [bids, jobs, members, companies] = await Promise.all([
    M.Bid.find({ project_id: pid }).lean(),
    M.Job.find({ project_id: pid }).lean(),
    M.TeamMember.find().lean(),
    M.Company.find().lean(),
  ]);
  const bidIds = bids.map(b => b._id);
  const jobIds = jobs.map(j => j._id);
  let [cos, bidCustomers, submissions, jobPermits] = await Promise.all([
    M.ChangeOrder.find({ job_id: { $in: jobIds } }).lean(),
    M.BidCustomer.find({ bid_id: { $in: bidIds } }).lean(),
    M.BidSubmission.find({ bid_id: { $in: bidIds } }).sort({ date_submitted: 1, _id: 1 }).lean(),
    // Permit records for this project's jobs — the job card shows these (the
    // Permits board is the source of truth), not hand-typed job-level dates.
    M.Permit.find({ job_id: { $in: jobIds } }).lean(),
  ]);
  // Self-healing: a 'submitted' bid whose every current submission is
  // already decided (all not_awarded, none pending, none awarded) should
  // have flipped to 'not_awarded' the moment the last one was decided —
  // reconcileBidOutcome() normally does that inline, but an unlucky
  // ordering of near-simultaneous decisions can leave it stuck. Checking
  // with the data already loaded above is free; only bids that actually
  // look stuck trigger reconcileBidOutcome()'s real (rare) DB write.
  const stuckCandidates = bids.filter(b => {
    if (b.stage !== 'submitted') return false;
    const bidSubs = submissions.filter(s => s.bid_id === b._id && s.is_current);
    if (!bidSubs.length || bidSubs.some(s => s.outcome === 'awarded')) return false;
    const subCompanyIds = new Set(bidSubs.map(s => s.company_id));
    const decidedCompanyIds = new Set(bidSubs.filter(s => s.outcome !== 'pending').map(s => s.company_id));
    const custCompanyIds = bidCustomers.filter(bc => bc.bid_id === b._id).map(bc => bc.company_id);
    return custCompanyIds.length > 0 && custCompanyIds.every(cid => decidedCompanyIds.has(cid)) && subCompanyIds.size === custCompanyIds.length;
  });
  // Mirror image of the above, one stage earlier: an active_bid where every
  // current customer already has a current submission should have already
  // flipped to 'submitted' (see submitBid/addSubmission's own allSubmitted
  // check) — but that check re-queries at call time, so near-simultaneous
  // addSubmission calls (e.g. submitting several customers in a tight burst)
  // can each see an incomplete picture and neither one flips it (confirmed
  // on B26-0267: 3 submissions created within the same second, bid stuck on
  // active_bid ever since). Same self-heal pattern as stuckCandidates above.
  const stuckSubmitCandidates = bids.filter(b => {
    if (b.stage !== 'active_bid') return false;
    const bidSubs = submissions.filter(s => s.bid_id === b._id && s.is_current);
    const subCompanyIds = new Set(bidSubs.map(s => s.company_id));
    const custCompanyIds = bidCustomers.filter(bc => bc.bid_id === b._id).map(bc => bc.company_id);
    return custCompanyIds.length > 0 && custCompanyIds.every(cid => subCompanyIds.has(cid));
  });
  if (stuckCandidates.length) await Promise.all(stuckCandidates.map(b => reconcileBidOutcome(b._id)));
  if (stuckSubmitCandidates.length) await Promise.all(stuckSubmitCandidates.map(b => reconcileBidSubmitted(b._id)));
  if (stuckCandidates.length || stuckSubmitCandidates.length) {
    [bids, bidCustomers, submissions] = await Promise.all([
      M.Bid.find({ project_id: pid }).lean(),
      M.BidCustomer.find({ bid_id: { $in: bidIds } }).lean(),
      M.BidSubmission.find({ bid_id: { $in: bidIds } }).sort({ date_submitted: 1, _id: 1 }).lean(),
    ]);
  }
  // Walk-through site contacts are pulled in here too, even though they're
  // often for a company that isn't one of the bid's actual customers (e.g. a
  // GC's on-site super rather than the GC's office contact).
  const allContactIds = [...new Set([...bidCustomers.flatMap(bc => bc.contact_ids || []), ...bids.flatMap(b => (b.walkthroughs || []).map(w => w.contact_id)).filter(Boolean)])];
  const contacts = allContactIds.length ? await M.Contact.find({ _id: { $in: allContactIds } }).lean() : [];
  const contactById = {}; contacts.forEach(c => { contactById[c._id] = fmtContactBrief(c); });
  const allReminders = await M.Reminder.find({
    $or: [{ parent_type: 'bid', parent_id: { $in: bidIds } }, { parent_type: 'change_order', parent_id: { $in: cos.map(c => c._id) } }, { parent_type: 'project', parent_id: pid }],
  }).sort({ remind_on: 1 }).lean();
  const remindersFor = (type, id) => allReminders.filter(r => r.parent_type === type && r.parent_id === id);
  const allNotes = await M.Note.find({
    $or: [{ parent_type: 'bid', parent_id: { $in: bidIds } }, { parent_type: 'change_order', parent_id: { $in: cos.map(c => c._id) } }],
  }).sort({ created_at: -1 }).lean();
  const notesFor = (type, id) => allNotes.filter(n => n.parent_type === type && n.parent_id === id)
    .map(n => ({ id: n._id, text: n.text, created_at: n.created_at, edited_at: n.edited_at || null, author: tm[n.created_by] || null }));
  const allFollowups = await M.Followup.find({
    $or: [
      { parent_type: 'bid', parent_id: { $in: bidIds } },
      { parent_type: 'bid_submission', parent_id: { $in: submissions.map(s => s._id) } },
      { parent_type: 'change_order', parent_id: { $in: cos.map(c => c._id) } },
    ],
  }).lean();
  const bidFollowups = allFollowups.filter(f => f.parent_type === 'bid');
  const subFollowups = allFollowups.filter(f => f.parent_type === 'bid_submission');
  const coFollowups  = allFollowups.filter(f => f.parent_type === 'change_order');
  // A follow-up's contact isn't necessarily one of the bid's tagged POCs
  // (the picker offers every contact at the company, not just those) — pull
  // in whichever ones the contactById map above doesn't already have, so
  // fmtFollowup can resolve a real name instead of falling back to "?".
  const followupContactIds = [...new Set(allFollowups.map(f => f.contact_id).filter(id => id && !contactById[id]))];
  if (followupContactIds.length) {
    (await M.Contact.find({ _id: { $in: followupContactIds } }).lean()).forEach(c => { contactById[c._id] = fmtContactBrief(c); });
  }

  const tm = teamMap(members);
  const companyById = {}; companies.forEach(c => { companyById[c._id] = { id: c._id, name: c.name }; });
  // Open action items on this project's bids (shown as a small chip on the bid / job card).
  const openActionItems = await M.ActionItem.find({ bid_id: { $in: bidIds }, status: 'open' }).sort({ due_date: 1, _id: 1 }).lean();
  const fmtAI = (i) => ({ id: i._id, bid_id: i.bid_id, title: i.title, due_date: i.due_date || null, assignee: tm[i.assigned_to] || null, recurring: !!i.recur, recur: i.recur || null, general: false });

  const fmtBid = (b) => ({
    id: b._id,
    fa_quote: fmtFaq(faQuotes.filter(q => q.bid_id === b._id).sort((a, c) => c._id - a._id)[0]),
    action_items: openActionItems.filter(i => i.bid_id === b._id).map(fmtAI),
    bid_number: b.bid_number,
    stage: b.stage,
    project_on_hold: !!project.on_hold,
    superseded: !!b.superseded,
    drawing_stage: b.drawing_stage,
    estimator: tm[b.estimator_id] || null,
    salesperson: tm[b.salesperson_id] || null,
    // Bid default + every current customer submission's salesperson.
    salespeople: [...salesIds(b, salesIndex(submissions.filter(s => s.bid_id === b._id)))].map(id => tm[id]).filter(Boolean),
    apm: tm[b.apm_id] || null,
    // Early PM assignment (set at Approve to Bid) — the Job's own pm_id
    // (set/changeable at award) takes over as authoritative once a Job
    // exists; jobNode() shows that one instead once the bid is awarded.
    pm: tm[b.pm_id] || null,
    owner: tm[b.owner_id] || null,
    source: b.source,
    who_will_bid: b.who_will_bid || null, is_budget: !!b.is_budget,
    sub_estimators: (b.sub_estimators || []).map(s => ({ ...(tm[s.estimator_id] || {}), scope: s.scope })),
    customers: bidCustomers.filter(bc => bc.bid_id === b._id).map(bc => {
      const co = companyById[bc.company_id]; if (!co) return null;
      return { ...co, bid_customer_id: bc._id, contacts: (bc.contact_ids || []).map(id => contactById[id]).filter(Boolean), portal_url: bc.portal_url || null };
    }).filter(Boolean),
    start_date: b.start_date,
    date_received: b.date_received,
    date_invited: b.date_invited || null,
    due_date: b.due_date,
    due_time: b.due_time,
    rfi_due_date: b.rfi_due_date,
    rfi_due_time: b.rfi_due_time,
    folder_url: b.folder_url,
    cm_portal_url: b.cm_portal_url,
    follow_up_interval_days: b.follow_up_interval_days,
    // Three-state — leave null (TBD) as null, don't collapse it to false,
    // or the edit form and badges can't tell "not yet known" from "No".
    certified_payroll: b.certified_payroll == null ? null : !!b.certified_payroll,
    tax_exempt: b.tax_exempt == null ? null : !!b.tax_exempt,
    prevailing_wage: b.prevailing_wage == null ? null : !!b.prevailing_wage,
    approved_to_bid: !!b.approved_to_bid, approved_to_bid_at: b.approved_to_bid_at,
    walkthroughs: (b.walkthroughs || []).map(w => ({
      id: w._id, date: w.date, time: w.time, notes: w.notes || null,
      company: companyById[w.company_id] || null,
      contact: contactById[w.contact_id] || null,
      // rsvp_token deliberately excluded — it's the auth for that person's
      // public RSVP link, so it never goes to the frontend as plain data.
      assignees: (w.assignees || []).map(a => ({ ...(tm[a.member_id] || { id: a.member_id }), rsvp: a.rsvp })),
    })).sort((x, y) => (x.date || '9999').localeCompare(y.date || '9999') || (x.time || '99:99').localeCompare(y.time || '99:99')),
    estimate_amount: b.estimate_amount,
    jurisdiction: b.jurisdiction,
    date_submitted: b.date_submitted,
    approved_by: b.approved_by,
    submissions: submissions
      .filter(sub => sub.bid_id === b._id)
      .map(sub => ({
        id: sub._id,
        company: companyById[sub.company_id] || null,
        amount: sub.amount,
        date_submitted: sub.date_submitted,
        approved_by: sub.approved_by,
        submission_type: sub.submission_type,
        notes: sub.notes,
        is_current: !!sub.is_current,
        // Falls back to the bid's own salesperson for older submissions that
        // predate per-submission assignment.
        salesperson: tm[sub.salesperson_id || b.salesperson_id] || null,
        outcome: sub.outcome || 'pending',
        award_date: sub.award_date,
        award_amount: sub.award_amount,
        date_not_awarded: sub.date_not_awarded,
        not_awarded_notes: sub.not_awarded_notes,
        gc_awarded: sub.gc_awarded == null ? null : !!sub.gc_awarded,
        awaiting_po: !!sub.awaiting_po, awaiting_po_date: sub.awaiting_po_date, awaiting_po_notes: sub.awaiting_po_notes,
        next_followup_date: sub.next_followup_date,
        followups: subFollowups
          .filter(f => f.parent_id === sub._id)
          .sort((a, c) => (c.followup_date || '').localeCompare(a.followup_date || ''))
          .map(f => fmtFollowup(f, tm, contactById)),
      })),
    award_date: b.award_date,
    awarded_company: b.awarded_company_id ? companyById[b.awarded_company_id] : null,
    date_not_awarded: b.date_not_awarded,
    not_awarded_notes: b.not_awarded_notes,
    closed_date: b.closed_date,
    closed_approved_by: b.closed_approved_by,
    close_reason: b.close_reason,
    next_followup_date: b.next_followup_date,
    notes: b.notes,
    // Bid-level follow-ups (parent_type 'bid') — the only kind possible
    // pre-submission, e.g. an opportunity that hasn't been bid yet. Once a
    // bid is submitted, follow-ups move to the per-submission timeline
    // (submissions[].followups) instead.
    followups: bidFollowups.filter(f => f.parent_id === b._id)
      .sort((a, c) => (c.followup_date || '').localeCompare(a.followup_date || ''))
      .map(f => fmtFollowup(f, tm, contactById)),
    reminders: remindersFor('bid', b._id),
    notes_log: notesFor('bid', b._id),
  });

  const srcPdf = await sourcePdfMap(cos);
  const faQuotes = await M.FaQuote.find({ bid_id: { $in: bidIds }, status: { $ne: 'cancelled' } }).lean();
  const fmtFaq = (q) => q ? ({ id: q._id, status: q.status, assignee: tm[q.assigned_to] || null, requested_by: tm[q.requested_by] || null, due_date: q.due_date, total: q.total }) : null;
  const fmtCo = (co) => ({
    id: co._id,
    source_pdf: co.source_pdf_id ? (srcPdf[co.source_pdf_id] || null) : null,
    attachments: (co.attachment_ids || []).map(id => srcPdf[id]).filter(Boolean),
    co_number: co.co_number,
    name: co.name,
    stage: co.stage,
    project_on_hold: !!project.on_hold,
    approved_to_co: !!co.approved_to_co,
    approved_to_co_at: co.approved_to_co_at,
    superseded: !!co.superseded,
    estimator: tm[co.estimator_id] || null,
    due_date: co.due_date,
    start_date: co.start_date,
    estimate_amount: co.estimate_amount,
    date_submitted: co.date_submitted,
    approved_by: co.approved_by,
    approval_date: co.approval_date,
    notes: co.notes,
    void_reason: co.void_reason,
    not_approved_notes: co.not_approved_notes,
    next_followup_date: co.next_followup_date,
    followups: coFollowups
      .filter(f => f.parent_id === co._id)
      .sort((a, c) => (c.followup_date || '').localeCompare(a.followup_date || ''))
      .map(f => fmtFollowup(f, tm, contactById)),
    reminders: remindersFor('change_order', co._id),
    notes_log: notesFor('change_order', co._id),
  });

  return {
    id: project._id,
    name: project.name,
    description: project.description,
    location: project.location,
    size_bucket: project.size_bucket,
    type_of_work: project.type_of_work,
    // Estimator picks these at Submit Bid; older projects only have the single legacy job_type.
    job_types: (project.job_types && project.job_types.length) ? project.job_types : (project.job_type ? [project.job_type] : []),
    square_footage: project.square_footage == null ? null : project.square_footage,
    square_footage_na: !!project.square_footage_na,
    // Structured job-site address — from the JIS title sheet (see
    // v2/jis.js), distinct from `location` (freeform, captured at
    // opportunity intake before a JIS exists). Both can be present.
    street: project.street, city: project.city, state: project.state, zip: project.zip,
    on_hold: !!project.on_hold,
    on_hold_reminders: remindersFor('project', project._id),
    bids: bids
      .map(fmtBid)
      .sort((a, b) => stageRank(a.stage) - stageRank(b.stage)),
    jobs: jobs.map(j => ({
      id: j._id,
      job_number: j.job_number,                       // null = "pending"
      winning_bid_id: j.winning_bid_id,               // null = legacy job
      action_items: j.winning_bid_id ? openActionItems.filter(i => i.bid_id === j.winning_bid_id).map(fmtAI) : [],
      awarded_company: j.awarded_company_id ? companyById[j.awarded_company_id] : null,
      pm: tm[j.pm_id] || null,
      apm: tm[j.apm_id] || null,
      award_date: j.award_date,
      est_turnover: j.est_turnover == null ? null : !!j.est_turnover,
      est_turnover_date: j.est_turnover_date || null,
      // Job's own folder_url, snapshotted from the winning bid's at award
      // (same real folder, just renamed) — falls back to the bid's current
      // value only for older jobs awarded before Job had its own field.
      folder_url: j.folder_url || (j.winning_bid_id ? (bids.find(b => b._id === j.winning_bid_id)?.folder_url || null) : null),
      needs_permit: j.needs_permit == null ? null : !!j.needs_permit,
      needs_rough_in_permit: j.needs_rough_in_permit == null ? null : !!j.needs_rough_in_permit,
      needs_accelerated_permit: j.needs_accelerated_permit == null ? null : !!j.needs_accelerated_permit,
      permits: jobPermits.filter(p => p.job_id === j._id).map(p => fmtPermit(p, { [j._id]: j }, { [project._id]: project.name }))
        .sort((a, b) => (b.date_filed || '').localeCompare(a.date_filed || '')),
      needs_fire_alarm_drawings: j.needs_fire_alarm_drawings == null ? null : !!j.needs_fire_alarm_drawings,
      ez_permit_eligible: j.ez_permit_eligible == null ? null : !!j.ez_permit_eligible,
      permit_date_applied: j.permit_date_applied || null,
      permit_date_approved: j.permit_date_approved || null,
      permit_date_coa_received: j.permit_date_coa_received || null,
      change_orders: cos
        .filter(c => c.job_id === j._id)
        .map(fmtCo)
        .sort((a, b) => (a.co_number || '').localeCompare(b.co_number || '', undefined, { numeric: true })),
    })),
  };
}

function fmtFollowup(f, tm, contactById) {
  // contact_name resolves the real Contact (contact_id) when the follow-up
  // has one — customer_contact is the legacy free-text fallback for entries
  // logged before contact_id existed. Compact "at a glance" views should
  // prefer contact_name; it used to be missing here entirely, so they fell
  // straight to customer_contact (often null for new entries) and showed "?".
  return {
    id: f._id,
    followup_date: f.followup_date,
    contacted_by: tm[f.contacted_by] || null,
    contact_method: f.contact_method,
    contact_name: f.contact_id ? (contactById?.[f.contact_id]?.full_name || null) : null,
    customer_contact: f.customer_contact,
    notes: f.notes,
    outcome: f.outcome,
    price_feedback: f.price_feedback || null,
    next_followup_date: f.next_followup_date,
  };
}

function stageRank(stage) {
  return { awarded: 0, submitted: 1, active_bid: 2, opportunity: 3, not_awarded: 4, closed: 5 }[stage] ?? 9;
}

// ═══════════════════════════════════════════════════════════════════════════
// STATE MACHINE — all transitions per DATA_MODEL_SPEC.md §2
// Every transition validates the current stage and collects exactly the
// required fields for that transition. Illegal transitions throw.
// ═══════════════════════════════════════════════════════════════════════════

const ts = () => new Date().toISOString().replace('T', ' ').substring(0, 19);
const today = () => new Date().toISOString().split('T')[0];

function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + Number(days));
  return d.toISOString().split('T')[0];
}

// ── Holidays + working-day math ────────────────────────────────────────────
// All computed in UTC (Date.UTC / getUTCDay / setUTCDate throughout) so the
// result never depends on the server's local timezone — a Date built from
// plain Y/M/D and formatted straight back to Y/M/D via toISOString() only
// round-trips safely if every step stays in UTC.
function _nthWeekdayOfMonth(year, month, weekday, n) { // month 0-indexed, weekday 0=Sun
  const d = new Date(Date.UTC(year, month, 1));
  let count = 0;
  while (true) {
    if (d.getUTCDay() === weekday) { count++; if (count === n) return d; }
    d.setUTCDate(d.getUTCDate() + 1);
  }
}
function _lastWeekdayOfMonth(year, month, weekday) {
  const d = new Date(Date.UTC(year, month + 1, 0));
  while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() - 1);
  return d;
}
function _observedWeekend(d) { // federal rule: Sat -> observed Fri, Sun -> observed Mon
  const day = d.getUTCDay();
  if (day === 6) { const r = new Date(d); r.setUTCDate(r.getUTCDate() - 1); return r; }
  if (day === 0) { const r = new Date(d); r.setUTCDate(r.getUTCDate() + 1); return r; }
  return d;
}
const _isoUTC = d => d.toISOString().split('T')[0];

// US federal holidays (weekend-observed) plus the Friday after Thanksgiving
// and Christmas Eve, which most construction/trades shops also close for.
// Used both to grey out the calendar and to skip in addWorkingDays() below.
function getHolidays(year) {
  const dates = [];
  const fixed = (m, day) => dates.push(_isoUTC(_observedWeekend(new Date(Date.UTC(year, m, day)))));
  fixed(0, 1);                                            // New Year's Day
  dates.push(_isoUTC(_nthWeekdayOfMonth(year, 0, 1, 3)));  // MLK Day — 3rd Mon of Jan
  dates.push(_isoUTC(_nthWeekdayOfMonth(year, 1, 1, 3)));  // Presidents Day — 3rd Mon of Feb
  dates.push(_isoUTC(_lastWeekdayOfMonth(year, 4, 1)));    // Memorial Day — last Mon of May
  fixed(5, 19);                                            // Juneteenth
  fixed(6, 4);                                             // Independence Day
  dates.push(_isoUTC(_nthWeekdayOfMonth(year, 8, 1, 1)));  // Labor Day — 1st Mon of Sep
  const thanksgiving = _nthWeekdayOfMonth(year, 10, 4, 4); // 4th Thu of Nov
  dates.push(_isoUTC(thanksgiving));
  const dayAfter = new Date(thanksgiving); dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
  dates.push(_isoUTC(dayAfter));                           // Day after Thanksgiving — always a Friday
  // Christmas Eve is a bonus closure day, not a federal holiday with a legal
  // "observed" substitution rule — use the literal date. If it lands on a
  // weekend it's already covered by the separate weekend check, so it never
  // needs to steal a weekday from Christmas Day's own observed shift (that
  // collision is what caused Dec 24 to show as both "Eve" and "Day" for 2027).
  dates.push(_isoUTC(new Date(Date.UTC(year, 11, 24))));   // Christmas Eve
  fixed(11, 25);                                            // Christmas Day
  return [...new Set(dates)].sort();
}
// Small range is plenty — the calendar view only ever browses a few years out.
function getHolidaysAround(centerYear) {
  return [centerYear - 1, centerYear, centerYear + 1, centerYear + 2].flatMap(getHolidays);
}
// Same dates as getHolidays(), labeled — for the calendar's grey-out tooltip.
function getHolidayNames(year) {
  const map = {};
  const fixed = (m, day, name) => { map[_isoUTC(_observedWeekend(new Date(Date.UTC(year, m, day))))] = name; };
  fixed(0, 1, "New Year's Day");
  map[_isoUTC(_nthWeekdayOfMonth(year, 0, 1, 3))] = 'MLK Day';
  map[_isoUTC(_nthWeekdayOfMonth(year, 1, 1, 3))] = "Presidents Day";
  map[_isoUTC(_lastWeekdayOfMonth(year, 4, 1))] = 'Memorial Day';
  fixed(5, 19, 'Juneteenth');
  fixed(6, 4, 'Independence Day');
  map[_isoUTC(_nthWeekdayOfMonth(year, 8, 1, 1))] = 'Labor Day';
  const thanksgiving = _nthWeekdayOfMonth(year, 10, 4, 4);
  map[_isoUTC(thanksgiving)] = 'Thanksgiving';
  const dayAfter = new Date(thanksgiving); dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);
  map[_isoUTC(dayAfter)] = 'Day after Thanksgiving';
  map[_isoUTC(new Date(Date.UTC(year, 11, 24)))] = 'Christmas Eve';
  fixed(11, 25, 'Christmas Day');
  return map;
}
function getHolidayNamesAround(centerYear) {
  return Object.assign({}, ...[centerYear - 1, centerYear, centerYear + 1, centerYear + 2].map(getHolidayNames));
}
function isWeekendOrHoliday(dateStr) {
  const day = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  if (day === 0 || day === 6) return true;
  return getHolidays(Number(dateStr.slice(0, 4))).includes(dateStr);
}
// Steps N *working* days (skipping weekends + holidays) forward from dateStr —
// used for follow-up next-date scheduling so a timer never lands on a day
// nobody's in the office.
function addWorkingDays(dateStr, days) {
  const step = Number(days) >= 0 ? 1 : -1;
  let remaining = Math.abs(Number(days));
  let d = new Date(dateStr + 'T00:00:00Z');
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + step);
    if (!isWeekendOrHoliday(_isoUTC(d))) remaining--;
  }
  return _isoUTC(d);
}

// Everything else date-related in this app is a naive date-only string —
// server-local vs. Eastern never matters because there's no time-of-day
// involved. Walk-through TIME breaks that: "24 hours before 2pm" only lands
// in the right hour if 2pm is actually understood as 2pm Eastern (where the
// team is), not 2pm UTC (where Render's server clock is). No timezone
// library needed — Intl's shortOffset gives the ET UTC-offset for a given
// date (handles the EDT/EST switch automatically), then it's just arithmetic.
function etOffsetMinutes(dateStr) {
  const noonUTC = new Date(dateStr + 'T12:00:00Z');
  const part = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' }).formatToParts(noonUTC).find(p => p.type === 'timeZoneName')?.value || 'GMT-5';
  const m = part.match(/GMT([+-]\d+)/);
  return m ? Number(m[1]) * 60 : -300;
}
function etWallClockToUTCms(dateStr, timeStr) {
  const naiveUTCms = new Date(`${dateStr}T${timeStr}:00Z`).getTime();
  return naiveUTCms - etOffsetMinutes(dateStr) * 60000;
}

async function getSettings() {
  const { Settings } = getModels();
  return (await Settings.findById('company').lean()) || { fu_initial_days: 3, fu_recurring_days: 7, queue_notify_email: null, new_opportunity_notify_email: null, co_queue_notify_email: null };
}

function require_(data, fields) {
  const missing = fields.filter(f => data[f] === undefined || data[f] === null || data[f] === '');
  if (missing.length) throw new Error(`Missing required: ${missing.join(', ')}`);
}

// Bid/CO amounts may be negative (a change-order credit) but never exactly
// zero — a $0 submission is almost always a data-entry mistake, not a real
// value.
function requireNonZeroAmount(amount) {
  if (Number(amount) === 0) throw new Error('Amount cannot be $0 — enter a positive or negative value');
}

// Project name is capped at 30 chars to match Foundation's own limit — the
// frontend already enforces this via maxlength on the input, but it's
// re-checked here too since Foundation is the real constraint, not this app.
function requireMaxLength(label, value, max) {
  if (value && value.length > max) throw new Error(`${label} must be ${max} characters or fewer (Foundation limit) — currently ${value.length}`);
}

async function loadBid(id) {
  const { Bid } = getModels();
  const bid = await Bid.findById(Number(id)).lean();
  if (!bid) throw new Error('Bid not found');
  return bid;
}

async function loadCO(id) {
  const { ChangeOrder } = getModels();
  const co = await ChangeOrder.findById(Number(id)).lean();
  if (!co) throw new Error('Change order not found');
  return co;
}

// Lists for form dropdowns
async function getMeta() {
  const M = getModels();
  const [companies, team] = await Promise.all([
    M.Company.find().sort({ name: 1 }).lean(),
    M.TeamMember.find({ active: 1 }).sort({ name: 1 }).lean(),
  ]);
  return {
    companies: companies.map(c => ({ id: c._id, name: c.name, type: c.type, street: c.street || null, city: c.city || null, state: c.state || null, zip: c.zip || null, phone: c.phone || null, salesperson_ids: c.salesperson_ids || [] })),
    team: team.map(t => ({ id: t._id, name: t.name, initials: t.initials, role: t.role, is_apm: !!t.is_apm, fa_quoter: !!t.fa_quoter })),
    holidays: getHolidayNamesAround(new Date().getUTCFullYear()),
    vendorCategories: VENDOR_CATEGORIES,
  };
}

// ── Team (v2's OWN roster — see the id-space note in v2/notify.js. Editing
// here affects v2's estimator/salesperson dropdowns, filters, and "mine
// only"; it does NOT create a login — that still goes through v1's system,
// keyed by name-match, until the two rosters are unified.) ───────────────────
async function getTeamV2() {
  const M = getModels();
  const team = await M.TeamMember.find().sort({ name: 1 }).lean();
  return team.map(t => ({ id: t._id, name: t.name, initials: t.initials, role: t.role, email: t.email, active: !!t.active, is_admin: !!t.is_admin, is_apm: !!t.is_apm, permit_manager: !!t.permit_manager, fa_quoter: !!t.fa_quoter, has_password: !!t.password_hash }));
}
async function createTeamMemberV2({ name, initials, role, email, temp_password }) {
  require_({ name, initials, role }, ['name', 'initials', 'role']);
  const M = getModels();
  // TeamMember ids were hand-assigned historically, not via the Counter
  // collection — an uninitialized nextId('team_members') would start at 1
  // and collide. Compute the next id from what's actually there.
  const existing = await M.TeamMember.find().select('_id').lean();
  const id = Math.max(0, ...existing.map(t => t._id)) + 1;
  const doc = { _id: id, name: name.trim(), initials: initials.toUpperCase(), role, email: email ? email.toLowerCase().trim() : null, active: 1 };
  if (temp_password) { doc.password_hash = await bcrypt.hash(temp_password, 12); doc.must_change_password = true; }
  await M.TeamMember.create(doc);
  return { id };
}
async function updateTeamMemberV2(id, data) {
  const M = getModels();
  const upd = {};
  if ('name' in data) upd.name = data.name;
  if ('initials' in data) upd.initials = String(data.initials).toUpperCase();
  if ('role' in data) upd.role = data.role;
  if ('email' in data) upd.email = data.email ? String(data.email).toLowerCase().trim() : null;
  if ('active' in data) upd.active = Number(data.active);
  if ('is_admin' in data) upd.is_admin = !!Number(data.is_admin);
  if ('is_apm' in data) upd.is_apm = !!Number(data.is_apm);
  if ('permit_manager' in data) upd.permit_manager = !!Number(data.permit_manager);
  if ('fa_quoter' in data) upd.fa_quoter = !!Number(data.fa_quoter);
  const r = await M.TeamMember.updateOne({ _id: Number(id) }, { $set: upd });
  if (!r.matchedCount) throw new Error('Team member not found');
  return { ok: true };
}
// Self-service only — no admin gate, since the whole point is each person
// controls their own inbox. req.session.userId is passed straight through
// as the id, never taken from the request body, so there's no way to edit
// someone else's prefs through this endpoint.
const NOTIFICATION_PREF_KEYS = ['assigned', 'followup', 'awarded', 'submitted', 'permit', 'reminder', 'walkthrough', 'digest', 'ideas', 'co_decided'];
async function updateMyNotificationPrefs(userId, prefs) {
  const M = getModels();
  const upd = {};
  for (const k of NOTIFICATION_PREF_KEYS) {
    if (k in prefs) upd[`notification_prefs.${k}`] = !!prefs[k];
  }
  if (Object.keys(upd).length) await M.TeamMember.updateOne({ _id: Number(userId) }, { $set: upd });
  return { ok: true };
}

// ── "What's New" release notes ────────────────────────────────────────────────
async function getReleaseNotes() {
  const M = getModels();
  const notes = await M.ReleaseNote.find().sort({ _id: -1 }).lean();
  return notes.map(n => ({
    id: n._id, title: n.title, description: n.description, category: n.category,
    date: n.date, credited_name: n.credited_name, idea_id: n.idea_id, created_at: n.created_at,
  }));
}

// idea_id is optional — when given, credited_name is a SNAPSHOT of the
// idea's submitter's name taken right now (see ReleaseNoteSchema in
// v2/models.js for why it's a snapshot, not a live join).
async function createReleaseNote({ title, description, category, idea_id, date }, actorId) {
  const M = getModels();
  require_({ title }, ['title']);
  let credited_name = null;
  if (idea_id) {
    const idea = await M.Idea.findById(Number(idea_id)).lean();
    if (idea?.submitted_by) {
      const submitter = await M.TeamMember.findById(idea.submitted_by).lean();
      credited_name = submitter?.name || null;
    }
  }
  const id = await nextId('release_notes');
  await M.ReleaseNote.create({
    _id: id, title: title.trim(), description: description || null,
    category: RELEASE_NOTE_CATEGORIES.includes(category) ? category : 'feature',
    idea_id: idea_id ? Number(idea_id) : null, credited_name,
    created_by: actorId || null, date: date || today(),
  });
  return { id };
}

async function deleteReleaseNote(id) {
  const M = getModels();
  await M.ReleaseNote.deleteOne({ _id: Number(id) });
  return { ok: true };
}

// Drives the sidebar's unread red-dot — counts notes posted after this
// person's last check-in. Never having checked (null) counts as "everything
// is unseen" rather than caught up, so existing users see the badge the
// first time this feature ships too, same as a brand-new user would.
async function getUnseenReleaseCount(userId) {
  const M = getModels();
  const member = await M.TeamMember.findById(Number(userId)).lean();
  const since = member?.last_seen_release_at || '1970-01-01 00:00:00';
  return M.ReleaseNote.countDocuments({ created_at: { $gt: since } });
}

async function markReleasesSeen(userId) {
  const M = getModels();
  await M.TeamMember.updateOne({ _id: Number(userId) }, { $set: { last_seen_release_at: ts() } });
  return { ok: true };
}

async function updateSettingsV2(data) {
  const M = getModels();
  const upd = {};
  if ('fu_initial_days' in data) upd.fu_initial_days = Number(data.fu_initial_days);
  if ('fu_recurring_days' in data) upd.fu_recurring_days = Number(data.fu_recurring_days);
  if ('queue_notify_email' in data) upd.queue_notify_email = data.queue_notify_email ? String(data.queue_notify_email).trim() : null;
  if ('new_opportunity_notify_email' in data) upd.new_opportunity_notify_email = data.new_opportunity_notify_email ? String(data.new_opportunity_notify_email).trim() : null;
  if ('co_queue_notify_email' in data) upd.co_queue_notify_email = data.co_queue_notify_email ? String(data.co_queue_notify_email).trim() : null;
  await M.Settings.findByIdAndUpdate('company', { $set: upd }, { upsert: true });
  return getSettings();
}

// ── Opportunity / Lead creation ───────────────────────────────────────────────
// Creates a Project (or attaches to an existing one) + a Bid in either the
// 'lead' stage (early interest — nothing concrete yet) or 'opportunity'
// stage (real substance — a contact, plans, worth reviewing daily). Same
// creation path for both since the fields captured are identical; only the
// starting stage differs.
async function createOpportunity({ project_id, project_name, notes, description, location, size_bucket, type_of_work, date_invited, due_date, due_time, rfi_due_date, rfi_due_time, owner_id, source, cm_portal_url, who_will_bid, is_budget, company_ids, new_companies, contact_ids_by_company, new_contacts_by_company, created_by, stage, skip_intake }) {
  const M = getModels();
  const startStage = stage === 'lead' ? 'lead' : 'opportunity';
  // Required for a real opportunity (per Connor — bids were getting
  // assigned to the wrong people because this only ever lived as an
  // easily-missed note); a bare lead is still fine without it, same as
  // location/type_of_work/description below.
  if (startStage !== 'lead' && !skip_intake) require_({ who_will_bid, date_invited }, ['who_will_bid', 'date_invited']);
  let pid = project_id ? Number(project_id) : null;
  let isNewProject = false;
  if (!pid) {
    require_({ project_name }, ['project_name']);
    requireMaxLength('Project Title', project_name.trim(), 30);
    pid = await nextId('projects');
    await M.Project.create({ _id: pid, name: project_name.trim(), description: description || null, location: location || null, size_bucket: size_bucket || null, type_of_work: type_of_work || null, created_by: created_by || null });
    isNewProject = true;
  } else {
    // Attaching to an existing project: the form still requires
    // description/location/type_of_work (real info the user just typed),
    // but an existing project may already have its own — never overwrite
    // real data, only fill in whatever's still blank so what the user
    // entered isn't silently thrown away.
    const existing = await M.Project.findById(pid).lean();
    const fill = {};
    if (existing && !existing.description && description) fill.description = description;
    if (existing && !existing.location && location) fill.location = location;
    if (existing && !existing.size_bucket && size_bucket) fill.size_bucket = size_bucket;
    if (existing && !existing.type_of_work && type_of_work) fill.type_of_work = type_of_work;
    if (Object.keys(fill).length) await M.Project.updateOne({ _id: pid }, { $set: fill });
  }
  const bidId = await nextId('bids');
  const ownerId = owner_id ? Number(owner_id) : (created_by ? Number(created_by) : null);
  await M.Bid.create({ _id: bidId, project_id: pid, stage: startStage, notes: notes || null, due_date: due_date || null, due_time: due_time || null, rfi_due_date: rfi_due_date || null, rfi_due_time: rfi_due_time || null, date_invited: date_invited || null, owner_id: ownerId, source: source || null, cm_portal_url: cm_portal_url || null, who_will_bid: who_will_bid || null, is_budget: Number(is_budget) === 1 });

  const { newContacts } = await attachCustomersAndContacts(bidId, { company_ids, new_companies, contact_ids_by_company, new_contacts_by_company });
  // Optional bid portal link entered up front: it is each customer's portal until set differently per customer.
  if (cm_portal_url && String(cm_portal_url).trim()) await M.BidCustomer.updateMany({ bid_id: bidId, portal_url: null }, { $set: { portal_url: String(cm_portal_url).trim() } });

  const actorId = created_by ? Number(created_by) : null;
  const proj = await M.Project.findById(pid).lean();
  if (isNewProject) {
    await events.safeEmit('project.created', { project_id: pid, actor_id: actorId, payload: { name: proj.name } });
  }
  await events.safeEmit('bid.created', {
    project_id: pid, bid_id: bidId, actor_id: actorId,
    payload: { project_name: proj.name, stage: startStage, estimator_id: null, salesperson_id: null, due_date: due_date || null },
  });
  // Gate 1-4 pilot: every brand-new Bid gets the full task pack — covers
  // both lead/opportunity creation here AND direct active_bid creation,
  // since createDirectBid delegates through this same function.
  await createGateTaskPack(bidId, pid, actorId);
  return { project_id: pid, bid_id: bidId, new_contacts: newContacts };
}

// ── lead → opportunity ("Promote to Opportunity") ─────────────────────────────
// A lead becomes a real opportunity once there's something concrete to
// review daily (a contact, plans, actual funding) — see DATA_MODEL_SPEC.md.
// A lead is deliberately created with only a handful of fields (see
// createOpportunity's stage:'lead' path) — promoting it now requires
// filling in everything a directly-created opportunity would have needed,
// so the same required-field set applies here.
async function promoteLead(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  if (bid.stage !== 'lead') throw new Error(`Cannot promote from stage '${bid.stage}' — only leads can be promoted to an opportunity`);
  require_(data, ['location', 'type_of_work', 'date_invited', 'description', 'due_date', 'notes', 'source', 'owner_id', 'who_will_bid']);

  await M.Project.updateOne({ _id: bid.project_id }, { $set: {
    description: data.description, location: data.location,
    size_bucket: data.size_bucket || null, type_of_work: data.type_of_work,
  } });
  await M.Bid.updateOne({ _id: bid._id }, { $set: {
    stage: 'opportunity', updated_at: ts(),
    notes: data.notes, due_date: data.due_date, due_time: data.due_time || null, date_invited: data.date_invited,
    rfi_due_date: data.rfi_due_date || null, rfi_due_time: data.rfi_due_time || null,
    owner_id: Number(data.owner_id), source: data.source, who_will_bid: data.who_will_bid,
  } });

  const { newContacts } = await attachCustomersAndContacts(bid._id, data);
  if (data.cm_portal_url && String(data.cm_portal_url).trim()) {
    await M.Bid.updateOne({ _id: bid._id }, { $set: { cm_portal_url: String(data.cm_portal_url).trim() } });
    await M.BidCustomer.updateMany({ bid_id: bid._id, portal_url: null }, { $set: { portal_url: String(data.cm_portal_url).trim() } });
  }

  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: 'lead', to: 'opportunity', project_name: proj?.name || null },
  });
  return { bid_id: bid._id, stage: 'opportunity', new_contacts: newContacts };
}

// ── opportunity → lead ("Move to Lead") ────────────────────────────────────────
// The reverse — for an opportunity that turns out to have been premature
// (customer says it's on hold, no funding yet, etc). Blocked once it's been
// approved into the Queue, since that represents real forward momentum.
async function demoteToLead(id, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  if (bid.stage !== 'opportunity') throw new Error(`Cannot move to Lead from stage '${bid.stage}'`);
  if (bid.approved_to_bid) throw new Error('Cannot move to Lead — this opportunity has already been approved to bid. Unapprove it first.');
  await M.Bid.updateOne({ _id: bid._id }, { $set: { stage: 'lead', updated_at: ts() } });
  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: 'opportunity', to: 'lead', project_name: proj?.name || null },
  });
  return { bid_id: bid._id, stage: 'lead' };
}

// ── opportunity → active_bid ("Start Bid") ────────────────────────────────────
// An opportunity arrives here already carrying real info — due date,
// customers/contacts (New Opportunity or Promote Lead), estimator/PM
// (Approve to Bid) — so this only re-requires what's genuinely new at this
// stage (bid #, date received) and otherwise treats the opportunity's
// existing values as the default: the frontend prefills the Start Bid form
// from them, and a customer already on the bid's roster is left alone
// rather than re-required or re-created as a duplicate row.
async function startBid(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  if (bid.stage !== 'opportunity') throw new Error(`Cannot start bid from stage '${bid.stage}'`);
  require_(data, ['bid_number', 'date_received', 'due_date']);
  const existingCustomerCount = await M.BidCustomer.countDocuments({ bid_id: bid._id });
  if (!existingCustomerCount && !(data.company_ids?.length || data.new_companies?.length)) {
    throw new Error('At least one customer company is required');
  }

  // Bid # is entered manually for now (generated outside this system).
  // Future: auto-generate the B-year-sequence here.
  const bid_number = String(data.bid_number).trim();

  await M.Bid.updateOne({ _id: bid._id }, { $set: {
    stage: 'active_bid',
    bid_number,
    // Estimator/salesperson can be left TBD and assigned later — but an
    // estimator/PM assigned earlier at Approve to Bid is prefilled into this
    // form rather than defaulting to blank, so leaving it alone here doesn't
    // silently clear that assignment.
    estimator_id: data.estimator_id ? Number(data.estimator_id) : null,
    salesperson_id: data.salesperson_id ? Number(data.salesperson_id) : null,
    apm_id: data.apm_id ? Number(data.apm_id) : null,
    // sub_estimators is deliberately NOT touched here — it's managed
    // through its own add/remove endpoints (addSubEstimator/
    // removeSubEstimator), not collected on this form. This used to
    // unconditionally overwrite it with `data.sub_estimators || []`, which
    // is always [] since Start Bid never sends that field — silently
    // wiping out any sub-estimator assigned earlier at Approve to Bid the
    // moment someone started the bid (confirmed happening in prod).
    date_received: data.date_received,
    due_date: data.due_date,
    due_time: data.due_time || null,
    start_date: data.start_date || null,
    drawing_stage: data.drawing_stage || null,
    folder_url: data.folder_url || null,
    // Left TBD (null) if not answered here — this select's own '' option —
    // submitBid() requires a real answer before the bid can be submitted.
    certified_payroll: data.certified_payroll === '' || data.certified_payroll == null ? null : (Number(data.certified_payroll) === 1),
    tax_exempt: data.tax_exempt === '' || data.tax_exempt == null ? null : (Number(data.tax_exempt) === 1),
    prevailing_wage: data.prevailing_wage === '' || data.prevailing_wage == null ? null : (Number(data.prevailing_wage) === 1),
    updated_at: ts(),
  }});
  // ensureBidCustomer (inside here) no-ops for a company already on the
  // roster — safe to call even though the frontend now normally skips
  // asking for customers that are already attached.
  await attachCustomersAndContacts(bid._id, data);
  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: 'opportunity', to: 'active_bid', project_name: proj?.name || null },
  });
  await recordGateAutomaticEvidence(bid._id, 'g2.calendar_updated_no_conflicts', `Bid setup recorded — #${bid_number}, due ${data.due_date}, estimator/salesperson assigned as of Start Bid`, actorId);
  return { bid_id: bid._id, bid_number };
}

// ── Create a bid directly at active_bid (bypasses the opportunity stage) ──────
// Used by the "+ New Bid" button and "+ Add Bid to Project" (e.g. a new drawing
// stage — 50% budget, then 70%, etc., each its own B26 # under the same project).
// Attaches to an existing project (project_id) or creates a new one
// (project_name), then runs the same validated Start Bid logic.
const _directBidLocks = new Map();   // bid # -> in-flight promise (see createDirectBid)
async function createDirectBid(data) {
  // A slow/failed response made people retry the same form, and each retry made another
  // bid (B26-0423 on UPenn Jaffe HVAC got four, and they superseded each other — leaving
  // none live). Retries of the same bid # are now serialized, and a repeat within a few
  // minutes returns the bid that was already created instead of making a copy.
  const key = String(data.bid_number || '').trim().toLowerCase();
  if (!key) return _createDirectBid(data);
  const prev = _directBidLocks.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const M = getModels();
    const recent = await M.Bid.findOne({
      bid_number: String(data.bid_number).trim(), superseded: { $ne: 1 },
      created_at: { $gte: new Date(Date.now() - 10 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19) },
    }).lean();
    if (recent) return { project_id: recent.project_id, bid_id: recent._id, bid_number: recent.bid_number, duplicate: true };
    return _createDirectBid(data);
  });
  _directBidLocks.set(key, run);
  try { return await run; } finally { if (_directBidLocks.get(key) === run) _directBidLocks.delete(key); }
}
async function _createDirectBid(data) {
  const { project_id, bid_id } = await createOpportunity({
    project_id: data.project_id,
    project_name: data.project_name,
    created_by: data.created_by,
    skip_intake: true,   // goes straight to an active bid — the opportunity intake fields don't apply
  });
  const started = await startBid(bid_id, data, data.created_by);
  // Adding a new bid supersedes the project's prior non-terminal bids (e.g. a
  // later drawing stage replaces the earlier one). Terminal bids
  // (awarded/not_awarded/closed) are historical and left untouched.
  const M = getModels();
  await M.Bid.updateMany(
    // Only OLDER bids (lower _id) — if two creations overlap, the newest survives instead of
    // each one superseding the other and leaving the project with no live bid.
    { project_id, _id: { $lt: bid_id }, superseded: { $ne: 1 }, stage: { $in: ['opportunity', 'active_bid', 'submitted'] } },
    { $set: { superseded: 1, updated_at: ts() } }
  );
  return { project_id, bid_id, bid_number: started.bid_number };
}

// Resync the bid's denormalized headline (estimate_amount / date_submitted /
// approved_by) from its submissions. Awarded bids show the winning company's
// submission; otherwise the most-recent current submission (by date sent).
async function recomputeBidHeadline(bidId) {
  const M = getModels();
  const bid = await M.Bid.findById(bidId).lean();
  if (!bid) return;
  let chosen = null;
  if (bid.stage === 'awarded' && bid.awarded_company_id) {
    chosen = (await M.BidSubmission.find({ bid_id: bidId, company_id: bid.awarded_company_id })
      .sort({ is_current: -1, date_submitted: -1, _id: -1 }).limit(1).lean())[0];
  }
  if (!chosen) {
    chosen = (await M.BidSubmission.find({ bid_id: bidId, is_current: 1 })
      .sort({ date_submitted: -1, _id: -1 }).limit(1).lean())[0];
  }
  await M.Bid.updateOne({ _id: bidId }, { $set: {
    // Once awarded, the negotiated award_amount (if set) is the real number —
    // amount stays the historical record of what was originally bid.
    estimate_amount: chosen ? (chosen.award_amount ?? chosen.amount) : null,
    date_submitted:  chosen ? chosen.date_submitted : null,
    approved_by:     chosen ? chosen.approved_by : null,
    updated_at: ts(),
  }});
}

// Add a company to a bid's customer roster if it isn't already on it
// (idempotent). Two near-simultaneous calls (e.g. a double form-submit) can
// each see the row as not existing yet and both try to insert — a plain
// find-then-create, or even findOneAndUpdate+upsert, does NOT prevent this
// on its own; only the unique (bid_id, company_id) index on BidCustomer
// (models.js) actually closes the race, by rejecting the loser's insert.
// Confirmed happening on 5 bids in prod (B26-0288/Gilbane among them), each
// showing the same customer twice with the same submission underneath —
// cleaned up 2026-09-17. The loser's duplicate-key error (code 11000) just
// means the winner already created it, so it's a no-op, not a real failure.
async function ensureBidCustomer(bidId, companyId) {
  const M = getModels();
  const exists = await M.BidCustomer.findOne({ bid_id: bidId, company_id: companyId }).lean();
  if (exists) return;
  try {
    await M.BidCustomer.create({ _id: await nextId('bid_customers'), bid_id: bidId, company_id: companyId, contact_ids: [] });
  } catch (e) {
    if (e.code !== 11000) throw e;
  }
}

// Find a company by case/punctuation-insensitive name, creating it if new. Lets
// the UI add a customer that doesn't exist in the system yet (typed in the picker).
// A brand-new company must come with its home-office address (street, city,
// state, zip) — pass { name, street, city, state, zip }. A plain string still
// finds an existing company; with opts.requireAddress (customer pickers) it
// throws if it would have to create one without an address. Imports stay lenient.
async function resolveCompanyByName(nameOrObj, opts) {
  const M = getModels();
  const o = (nameOrObj && typeof nameOrObj === 'object') ? nameOrObj : { name: nameOrObj };
  const clean = String(o.name || '').trim();
  if (!clean) throw new Error('Company name required');
  const norm = _norm(clean);
  const hit = (await M.Company.find().lean()).find(c => _norm(c.name) === norm);
  if (hit) return hit._id;
  const addr = {};
  for (const k of ['street', 'city', 'state', 'zip']) addr[k] = String(o[k] || '').trim();
  if (opts && opts.requireAddress && (!addr.street || !addr.city || !addr.state || !addr.zip))
    throw new Error('"' + clean + '" is not in Contacts yet — enter its name and home office address (street, city, state, zip) to add it');
  const id = await nextId('companies');
  await M.Company.create({ _id: id, name: clean, ...addr });
  return id;
}

// Normalize a company picker's payload (existing ids + typed-in new names) to ids.
async function resolveCompanyIds(company_ids, new_companies) {
  const ids = [];
  for (const cid of (company_ids || [])) { const n = Number(cid); if (n) ids.push(n); }
  for (const nm of (new_companies || [])) ids.push(await resolveCompanyByName(nm, { requireAddress: true }));
  return [...new Set(ids)];
}

// Attach a bid's customer roster + their POCs from the New Opportunity /
// Promote to Opportunity picker payload — shared by both since the fields
// captured are identical. Each customer only gets the contacts picked
// specifically for THEM (the frontend only offers a company's own contacts
// once it's selected); new companies typed in fresh have no contacts yet,
// nothing to attach.
async function attachCustomersAndContacts(bidId, { company_ids, new_companies, contact_ids_by_company, new_contacts_by_company }) {
  const M = getModels();
  const companyIds = await resolveCompanyIds(company_ids, new_companies);
  for (const companyId of companyIds) await ensureBidCustomer(bidId, companyId);
  if (contact_ids_by_company) {
    for (const [companyIdStr, contactIds] of Object.entries(contact_ids_by_company)) {
      const companyId = Number(companyIdStr);
      if (!companyIds.includes(companyId) || !contactIds?.length) continue;
      const bc = await M.BidCustomer.findOne({ bid_id: bidId, company_id: companyId }).lean();
      if (bc) await M.BidCustomer.updateOne({ _id: bc._id }, { $addToSet: { contact_ids: { $each: contactIds.map(Number) } } });
    }
  }
  // Contacts typed in fresh via the picker's "add new" option — create the
  // Contact record first, then attach it same as an existing pick. Only a
  // name comes from that picker (no email/phone/position field there), so
  // every one created this way is collected into newContacts and handed
  // back to the caller — the frontend follows up with a prompt to fill in
  // the rest right after the opportunity is created, since otherwise that
  // info tends to just never get added.
  const newContacts = [];
  if (new_contacts_by_company) {
    for (const [companyIdStr, names] of Object.entries(new_contacts_by_company)) {
      const companyId = Number(companyIdStr);
      if (!companyIds.includes(companyId) || !names?.length) continue;
      const bc = await M.BidCustomer.findOne({ bid_id: bidId, company_id: companyId }).lean();
      if (!bc) continue;
      for (const raw of names) {
        // A bare name, or { name, title, phone, email } from the new-contact popup.
        const o = (raw && typeof raw === 'object') ? raw : { name: raw };
        const name = String(o.name || '').trim();
        if (!name) continue;
        const clean = v => (v == null || String(v).trim() === '') ? null : String(v).trim().slice(0, 200);
        const [first, ...rest] = name.split(/\s+/);
        const contactId = await nextId('contacts');
        await M.Contact.create({ _id: contactId, company_id: companyId, first_name: first || null, last_name: rest.join(' ') || null,
          title: clean(o.title), phone: clean(o.phone), email: clean(o.email), active: 1 });
        await M.BidCustomer.updateOne({ _id: bc._id }, { $addToSet: { contact_ids: contactId } });
        newContacts.push({ id: contactId, name, company_id: companyId, complete: !!(clean(o.title) && (clean(o.phone) || clean(o.email))) });
      }
    }
  }
  return { companyIds, newContacts };
}

// ── Contacts ───────────────────────────────────────────────────────────────
// Contact.company_id is a real FK (no free-text company, unlike v1). Soft
// delete via `active` — the field v2's schema already has for exactly this.
function fmtContactBrief(c) {
  return { id: c._id, first_name: c.first_name, last_name: c.last_name, full_name: [c.first_name, c.last_name].filter(Boolean).join(' ') || '(no name)', phone: c.phone, email: c.email, title: c.title, vendor_categories: c.vendor_categories || [], brands: c.brands || [] };
}
async function fmtContact(c, companyById) {
  return { ...fmtContactBrief(c), company_id: c.company_id, company: companyById[c.company_id] || null, notes: c.notes, active: !!c.active };
}
async function getContacts({ search, company_id, no_company } = {}) {
  const M = getModels();
  const [contacts, companies] = await Promise.all([M.Contact.find({ active: 1 }).lean(), M.Company.find().lean()]);
  const companyById = {}; companies.forEach(c => companyById[c._id] = { id: c._id, name: c.name, type: c.type });
  let out = await Promise.all(contacts.map(c => fmtContact(c, companyById)));
  if (company_id) out = out.filter(c => c.company_id === Number(company_id));
  if (no_company === 'true' || no_company === true) out = out.filter(c => !c.company_id);
  if (search) {
    const needle = search.toLowerCase();
    out = out.filter(c => [c.full_name, c.email, c.phone, c.company?.name].some(f => f && String(f).toLowerCase().includes(needle)));
  }
  return out.sort((a, b) => (a.last_name || '').localeCompare(b.last_name || '') || (a.first_name || '').localeCompare(b.first_name || ''));
}
async function getContactDetail(id) {
  const M = getModels();
  const [c, companies] = await Promise.all([M.Contact.findById(Number(id)).lean(), M.Company.find().lean()]);
  if (!c) return null;
  const companyById = {}; companies.forEach(co => companyById[co._id] = { id: co._id, name: co.name });
  return fmtContact(c, companyById);
}
async function createContact(data) {
  const M = getModels();
  const companyId = data.company_id ? Number(data.company_id) : (data.new_company ? await resolveCompanyByName(data.new_company) : null);
  if (!companyId) throw new Error('Company is required');
  const id = await nextId('contacts');
  await M.Contact.create({
    _id: id, company_id: companyId,
    first_name: data.first_name || null, last_name: data.last_name || null,
    phone: data.phone || null, email: data.email ? String(data.email).toLowerCase().trim() : null,
    title: data.title || null, notes: data.notes || null, active: 1,
    vendor_categories: data.vendor_categories || [], brands: data.brands || [],
  });
  return getContactDetail(id);
}
async function updateContact(id, data) {
  const M = getModels();
  const upd = { updated_at: ts() };
  if ('first_name' in data) upd.first_name = data.first_name || null;
  if ('last_name' in data) upd.last_name = data.last_name || null;
  if ('phone' in data) upd.phone = data.phone || null;
  if ('email' in data) upd.email = data.email ? String(data.email).toLowerCase().trim() : null;
  if ('title' in data) upd.title = data.title || null;
  if ('notes' in data) upd.notes = data.notes || null;
  if ('vendor_categories' in data) upd.vendor_categories = data.vendor_categories || [];
  if ('brands' in data) upd.brands = data.brands || [];
  if (data.company_id) upd.company_id = Number(data.company_id);
  else if (data.new_company) upd.company_id = await resolveCompanyByName(data.new_company);
  const r = await M.Contact.updateOne({ _id: Number(id) }, { $set: upd });
  if (!r.matchedCount) throw new Error('Contact not found');
  return getContactDetail(id);
}

// ── Vendor directory — Contacts tagged with vendor_categories/brands ───────
// Lives on Contact (see models.js note) rather than a separate collection so
// it shares companies, merge tooling, and the edit form with regular contacts.
async function getVendors({ category, brand, search } = {}) {
  const M = getModels();
  const [contacts, companies] = await Promise.all([
    M.Contact.find({ active: 1, vendor_categories: { $exists: true, $ne: [] } }).lean(),
    M.Company.find().lean(),
  ]);
  const companyById = {}; companies.forEach(c => companyById[c._id] = { id: c._id, name: c.name });
  let out = await Promise.all(contacts.map(c => fmtContact(c, companyById)));
  // The in-house Potter quote provider listed as a vendor: selecting them for an RFQ is tracked as a Potter quote request.
  const quoters = await M.TeamMember.find({ fa_quoter: true, active: 1 }).lean();
  const quoterEmails = new Set(quoters.map(q => (q.email || '').toLowerCase()).filter(Boolean));
  out.forEach(c => { c.is_fa_quoter = !!(c.email && quoterEmails.has(String(c.email).toLowerCase())); });
  if (category) out = out.filter(c => c.vendor_categories.includes(category));
  if (brand) { const needle = brand.toLowerCase(); out = out.filter(c => c.brands.some(b => b.toLowerCase().includes(needle))); }
  if (search) {
    const needle = search.toLowerCase();
    out = out.filter(c => [c.full_name, c.email, c.phone, c.company?.name, ...c.brands].some(f => f && String(f).toLowerCase().includes(needle)));
  }
  return out.sort((a, b) => (a.company?.name || '').localeCompare(b.company?.name || '') || a.full_name.localeCompare(b.full_name));
}
async function deleteContact(id) {
  const M = getModels();
  await M.Contact.updateOne({ _id: Number(id) }, { $set: { active: 0, updated_at: ts() } });
  await M.BidCustomer.updateMany({ contact_ids: Number(id) }, { $pull: { contact_ids: Number(id) } });
}

// Same win/loss/pipeline stats v1 showed on contact & company profile modals.
function calcBidStats(bids) {
  const ACTIVE = ['opportunity', 'active_bid', 'submitted'];
  const won = bids.filter(b => b.stage === 'awarded');
  const lost = bids.filter(b => b.stage === 'not_awarded');
  const active = bids.filter(b => ACTIVE.includes(b.stage) && !b.superseded);
  const submittedBids = bids.filter(b => b.date_submitted);   // win rate = Awarded / Submitted
  return {
    total: bids.length, active: active.length, wins: won.length, losses: lost.length,
    winRate: submittedBids.length > 0 ? Math.round(won.length / submittedBids.length * 100) : null,
    wonValue: won.reduce((s, b) => s + (b.estimate_amount || 0), 0),
    totalValue: bids.reduce((s, b) => s + (b.estimate_amount || 0), 0),
  };
}
async function bidSummaries(bidIds) {
  const M = getModels();
  const bids = await M.Bid.find({ _id: { $in: bidIds } }).sort({ created_at: -1 }).lean();
  const projects = await M.Project.find().lean();
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  return bids.map(b => ({
    id: b._id, project_id: b.project_id, project: pName[b.project_id] || '—',
    bid_number: b.bid_number, stage: b.stage, superseded: !!b.superseded,
    estimate_amount: b.estimate_amount, due_date: b.due_date, award_date: b.award_date,
  }));
}
async function getContactBids(contactId) {
  const M = getModels();
  const bcRows = await M.BidCustomer.find({ contact_ids: Number(contactId) }).lean();
  const bids = await bidSummaries([...new Set(bcRows.map(bc => bc.bid_id))]);
  return { bids, stats: calcBidStats(bids) };
}
// Whether this GC actually wins the jobs we bid to them, and — separately —
// whether they pick us when they do. A submission's own outcome only ever
// tells you our result; gc_awarded is the independent fact of whether the
// GC won the job at all. Winning our own submission implies the GC won too
// (we can't be awarded a subcontract on a job the GC never got), so that
// case counts as a GC win without needing gc_awarded set.
function calcGcStats(subs) {
  const decided = subs.filter(s => s.outcome !== 'pending');
  const gcWon = decided.filter(s => s.outcome === 'awarded' || s.gc_awarded === true);
  const gcWonPickedSomeoneElse = decided.filter(s => s.outcome === 'not_awarded' && s.gc_awarded === true);
  const gcNeverWon = decided.filter(s => s.outcome === 'not_awarded' && s.gc_awarded === false);
  const unknown = decided.filter(s => s.outcome === 'not_awarded' && s.gc_awarded == null);
  return {
    submissionsToGc: subs.length,
    decided: decided.length,
    weWon: decided.filter(s => s.outcome === 'awarded').length,
    gcWon: gcWon.length,
    gcWonPickedSomeoneElse: gcWonPickedSomeoneElse.length,
    gcNeverWon: gcNeverWon.length,
    unknown: unknown.length,
  };
}
async function getCompanyBids(companyId) {
  const M = getModels();
  const cid = Number(companyId);
  const [bcRows, subs] = await Promise.all([
    M.BidCustomer.find({ company_id: cid }).lean(),
    M.BidSubmission.find({ company_id: cid, is_current: 1 }).lean(),
  ]);
  const bids = await bidSummaries([...new Set(bcRows.map(bc => bc.bid_id))]);
  return { bids, stats: calcBidStats(bids), gcStats: calcGcStats(subs) };
}

// Add/remove a contact from a specific bid-customer row (bid flyout's per-customer contact list).
async function addBidCustomerContact(bidCustomerId, contactId) {
  const M = getModels();
  const r = await M.BidCustomer.updateOne({ _id: Number(bidCustomerId) }, { $addToSet: { contact_ids: Number(contactId) } });
  if (!r.matchedCount) throw new Error('Bid customer row not found');
  return { ok: true };
}
async function removeBidCustomerContact(bidCustomerId, contactId) {
  const M = getModels();
  await M.BidCustomer.updateOne({ _id: Number(bidCustomerId) }, { $pull: { contact_ids: Number(contactId) } });
  return { ok: true };
}
// Per-customer CM/GC bid portal link (2026-09-30) — see BidCustomerSchema's
// portal_url for why this replaced the old single bid-level field.
async function setBidCustomerPortalUrl(bidCustomerId, url) {
  const M = getModels();
  const r = await M.BidCustomer.updateOne({ _id: Number(bidCustomerId) }, { $set: { portal_url: (url || '').trim() || null } });
  if (!r.matchedCount) throw new Error('Bid customer row not found');
  return { ok: true };
}

// Add one or more customers to a bid's roster — independent of any submission.
// Accepts existing company_ids and/or new_companies (names to find-or-create).
async function addBidCustomers(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  const ids = await resolveCompanyIds(data.company_ids, data.new_companies);
  if (!ids.length) throw new Error('Pick or name at least one customer');
  let added = 0;
  for (const companyId of ids) {
    const exists = await M.BidCustomer.findOne({ bid_id: bid._id, company_id: companyId }).lean();
    if (exists) continue;
    await ensureBidCustomer(bid._id, companyId);
    added++;
  }
  // A bid only reaches 'submitted' once every one of its customers has a
  // current submission (see submitBid) — adding a brand-new customer after
  // that point makes that no longer true, but nothing else moves the bid
  // back to 'active_bid'. Without this, submitBid() rejects the new
  // customer outright ("Cannot submit from stage 'submitted'") since it
  // only ever accepts active_bid, leaving the new customer stuck with no
  // way to actually get submitted to.
  if (added && bid.stage === 'submitted') {
    await M.Bid.updateOne({ _id: bid._id }, { $set: { stage: 'active_bid', updated_at: ts() } });
    await recomputeBidFollowup(bid._id);
    const proj = await M.Project.findById(bid.project_id).lean();
    await events.safeEmit('bid.stage_changed', {
      project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
      payload: { from: 'submitted', to: 'active_bid', project_name: proj?.name || null, reason: 'new customer added after full submission' },
    });
  }
  return { bid_id: bid._id, added };
}

// Let any user (not just admins) set a due date / estimator / salesperson on
// an opportunity directly, without going through "Start Bid" — an
// opportunity is often being tracked/discussed with a customer well before
// anyone commits to estimating it, and those details (when's the decision
// due, who's talking to the customer) are useful to capture right away.
// Deliberately opportunity-only: once a bid has started, these fields are
// edited via the normal admin edit / Start Bid flow instead.
async function updateOpportunity(id, data) {
  const M = getModels();
  const bid = await loadBid(id);
  if (!['opportunity', 'lead'].includes(bid.stage)) throw new Error("This is only for leads/opportunities — once a bid has started, edit it from the bid's own Edit button.");
  const upd = { updated_at: ts() };
  if ('due_date' in data) upd.due_date = data.due_date || null;
  if ('due_time' in data) upd.due_time = data.due_time || null;
  if ('date_invited' in data) upd.date_invited = data.date_invited || null;
  if ('owner_id' in data) upd.owner_id = data.owner_id ? Number(data.owner_id) : null;
  if ('source' in data) upd.source = data.source || null;
  if ('estimator_id' in data) upd.estimator_id = data.estimator_id ? Number(data.estimator_id) : null;
  if ('salesperson_id' in data) upd.salesperson_id = data.salesperson_id ? Number(data.salesperson_id) : null;
  if ('apm_id' in data) upd.apm_id = data.apm_id ? Number(data.apm_id) : null;
  if ('pm_id' in data) upd.pm_id = data.pm_id ? Number(data.pm_id) : null;
  if ('who_will_bid' in data) upd.who_will_bid = data.who_will_bid || null;
  if ('is_budget' in data) upd.is_budget = Number(data.is_budget) === 1;
  await M.Bid.updateOne({ _id: bid._id }, { $set: upd });
  return { bid_id: bid._id };
}

// Change just the due date — used by the calendar's drag-and-drop (drag a
// chip to a different day). Deliberately a single-field, non-admin action
// (like adding a customer or logging a follow-up) rather than the full
// admin edit form, since correcting a due date is routine day-to-day work.
// `actor` (from the logged-in session) is only used for the audit log —
// every call site passes it in but treats a missing one as "Unknown" rather
// than failing, since logging must never block the actual action.
async function updateBidDueDate(id, due_date, actor) {
  const M = getModels();
  const bid = await loadBid(id);
  const before = bid.due_date;
  await M.Bid.updateOne({ _id: bid._id }, { $set: { due_date: due_date || null, updated_at: ts() } });
  await logActivity({ actor_id: actor?.id, actor_name: actor?.name, action: 'bid.due_date_change',
    summary: `Changed due date on bid #${bid._id}${bid.bid_number ? ' (' + bid.bid_number + ')' : ''} from ${before || 'none'} to ${due_date || 'none'}`,
    entity_type: 'bid', entity_id: bid._id, undo: { bid_id: bid._id, due_date_before: before } });
  return { bid_id: bid._id, due_date: due_date || null, due_date_before: before };
}
async function updateCoDueDate(id, due_date, actor) {
  const M = getModels();
  const co = await loadCO(id);
  const before = co.due_date;
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: { due_date: due_date || null, updated_at: ts() } });
  await logActivity({ actor_id: actor?.id, actor_name: actor?.name, action: 'co.due_date_change',
    summary: `Changed due date on CO #${co._id} (${co.co_number}) from ${before || 'none'} to ${due_date || 'none'}`,
    entity_type: 'change_order', entity_id: co._id, undo: { co_id: co._id, due_date_before: before } });
  return { co_id: co._id, due_date: due_date || null, due_date_before: before };
}

// Sub-estimators — breaking a large bid into systems (Fire Alarm, Lighting
// Controls, Distribution, Data, Nurse Call, Security, etc.) taken off by a
// different estimator than the bid's primary one. Open to any user, not
// admin-gated, same trust level as adding a customer.
async function addSubEstimator(bidId, { estimator_id, scope }, actor) {
  const M = getModels();
  const bid = await loadBid(bidId);
  const eid = Number(estimator_id);
  const sys = String(scope || '').trim();
  if (!eid || !sys) throw new Error('Estimator and system/scope are both required');
  if ((bid.sub_estimators || []).some(s => s.estimator_id === eid && s.scope === sys)) throw new Error('That estimator is already assigned to this system');
  await M.Bid.updateOne({ _id: bid._id }, { $push: { sub_estimators: { estimator_id: eid, scope: sys } }, $set: { updated_at: ts() } });
  // Give the sub-estimator an action item to complete their scope (completing it notifies the bid's estimator).
  const autoKey = `sub:${eid}:${sys}`;
  if (!(await M.ActionItem.exists({ bid_id: bid._id, auto_key: autoKey, status: 'open' }))) {
    await M.ActionItem.create({ _id: await nextId('action_items'), bid_id: bid._id, title: `Complete your scope: ${sys}`, assigned_to: eid, created_by: actor?.id || null, due_date: bid.due_date || null, auto_key: autoKey });
  }
  await logActivity({ actor_id: actor?.id, actor_name: actor?.name, action: 'bid.sub_estimator_add',
    summary: `Added sub-estimator (${sys}) to bid #${bid._id}${bid.bid_number ? ' (' + bid.bid_number + ')' : ''}`,
    entity_type: 'bid', entity_id: bid._id, undo: { bid_id: bid._id, estimator_id: eid, scope: sys } });
  return { ok: true };
}
async function removeSubEstimator(bidId, estimatorId, scope, actor) {
  const M = getModels();
  await M.Bid.updateOne({ _id: Number(bidId) }, { $pull: { sub_estimators: { estimator_id: Number(estimatorId), scope } }, $set: { updated_at: ts() } });
  await M.ActionItem.deleteMany({ bid_id: Number(bidId), auto_key: `sub:${Number(estimatorId)}:${scope}`, status: 'open' });   // the auto-created to-do goes away with the assignment
  await logActivity({ actor_id: actor?.id, actor_name: actor?.name, action: 'bid.sub_estimator_remove',
    summary: `Removed sub-estimator (${scope}) from bid #${bidId}`,
    entity_type: 'bid', entity_id: Number(bidId), undo: { bid_id: Number(bidId), estimator_id: Number(estimatorId), scope } });
  return { ok: true };
}

// Remove a customer mistakenly added to a bid. Blocked if a submission
// already exists for that company on this bid, or if they're the awarded
// company — those represent real activity, not a roster mistake, and
// deleting the row would silently orphan that history.
async function removeBidCustomer(bidCustomerId) {
  const M = getModels();
  const bc = await M.BidCustomer.findById(Number(bidCustomerId)).lean();
  if (!bc) throw new Error('Customer not found on this bid');
  const hasSubmission = await M.BidSubmission.exists({ bid_id: bc.bid_id, company_id: bc.company_id });
  if (hasSubmission) throw new Error('Can’t remove — this customer already has a submission on this bid.');
  const bid = await M.Bid.findById(bc.bid_id).lean();
  if (bid?.awarded_company_id === bc.company_id) throw new Error('Can’t remove the awarded company.');
  await M.BidCustomer.deleteOne({ _id: bc._id });
  return { ok: true, bid_id: bc.bid_id };
}

// Standalone company creation (Contacts page "+ New Company") — same fields
// the JIS importer captures, for when there's no bid/contact context yet.
// Every company with a sales rep, plus its bid activity — the "My Customers" page.
async function getCustomerAssignments() {
  const M = getModels();
  const companies = await M.Company.find({ 'salesperson_ids.0': { $exists: true } }).lean();
  const ids = companies.map(c => c._id);
  const bcs = await M.BidCustomer.find({ company_id: { $in: ids } }).lean();
  const bids = await M.Bid.find({ _id: { $in: [...new Set(bcs.map(b => b.bid_id))] }, superseded: { $ne: 1 } }).lean();
  const bidBy = {}; bids.forEach(b => bidBy[b._id] = b);
  const OPEN = ['lead', 'opportunity', 'active_bid', 'submitted'];
  const stats = {};
  for (const bc of bcs) {
    const b = bidBy[bc.bid_id]; if (!b) continue;
    const st = stats[bc.company_id] = stats[bc.company_id] || { total: 0, open: 0, won: 0, last_date: null };
    st.total++;
    if (OPEN.includes(b.stage)) st.open++;
    if (b.stage === 'awarded' && b.awarded_company_id === bc.company_id) st.won++;
    const d = b.date_invited || b.due_date || (b.created_at || '').slice(0, 10) || null;
    if (d && (!st.last_date || d > st.last_date)) st.last_date = d;
  }
  return companies.map(c => ({
    id: c._id, name: c.name, type: c.type || null, city: c.city || null, state: c.state || null,
    salesperson_ids: c.salesperson_ids || [],
    ...(stats[c._id] || { total: 0, open: 0, won: 0, last_date: null }),
  })).sort((a, b) => a.name.localeCompare(b.name));
}

// Our sales rep(s) for a company — shown on Contacts and used to pre-fill Salesperson on bids.
async function setCompanySalespeople(id, ids) {
  const M = getModels();
  const co = await M.Company.findById(Number(id)).lean();
  if (!co) throw new Error('Company not found');
  const clean = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (clean.length) {
    const found = await M.TeamMember.find({ _id: { $in: clean }, role: 'sales' }).lean();
    if (found.length !== clean.length) throw new Error('Pick salespeople only');
  }
  await M.Company.updateOne({ _id: co._id }, { $set: { salesperson_ids: clean } });
  return { id: co._id, salesperson_ids: clean };
}

async function createCompanyV2(data) {
  const M = getModels();
  require_(data, ['name']);
  const id = await nextId('companies');
  await M.Company.create({
    _id: id, name: data.name.trim(), type: data.type || null,
    street: data.street || null, city: data.city || null, state: data.state || null, zip: data.zip || null,
    phone: data.phone || null, domain: data.domain || null,
  });
  return { id };
}

// The bid's follow-up date is a rollup: the earliest next_followup_date among
// its still-pending submissions (for dashboard/digest "overdue" queries).
async function recomputeBidFollowup(bidId) {
  const M = getModels();
  const next = (await M.BidSubmission.find({ bid_id: bidId, is_current: 1, outcome: 'pending', next_followup_date: { $ne: null } })
    .sort({ next_followup_date: 1 }).limit(1).lean())[0];
  await M.Bid.updateOne({ _id: bidId }, { $set: { next_followup_date: next ? next.next_followup_date : null, updated_at: ts() } });
}

// ── active_bid → submitted ("Submit Bid") — batch: submit to one or more
// customers at once with the same amount/date/approver. GUARDRAIL: the bid
// only advances to 'submitted' once every customer currently on its roster
// has a current submission — if some customers were left unchecked (or get
// added to the roster later), the bid stays 'active_bid' so "Submit Bid"
// can be called again for whoever's left, without losing what's already
// been submitted. This mirrors what a real bid team needs: nothing counts
// as "out the door" until every applicable customer actually has a number.
// Square footage is required at Submit Bid: a positive number, or "N/A" when it
// doesn't apply. A blank is accepted only if the project already has an answer.
async function applySquareFootage(projectId, raw) {
  const M = getModels();
  const txt = String(raw == null ? '' : raw).trim();
  if (!txt) {
    const p = await M.Project.findById(projectId).lean();
    if (p && (p.square_footage_na || p.square_footage)) return;
    throw new Error('Square footage is required (enter the number, or N/A if it does not apply)');
  }
  if (/^n\/?a$/i.test(txt)) { await M.Project.updateOne({ _id: projectId }, { $set: { square_footage: null, square_footage_na: true, updated_at: ts() } }); return; }
  const n = Number(txt.replace(/[,\s]/g, ''));
  if (!Number.isFinite(n) || n <= 0) throw new Error('Square footage must be a number greater than 0, or N/A');
  await M.Project.updateOne({ _id: projectId }, { $set: { square_footage: n, square_footage_na: false, updated_at: ts() } });
}

// Job Type is a checklist the estimator fills in at Submit Bid (at least one). A blank is
// accepted only if the project already has an answer.
async function applyJobTypes(projectId, raw) {
  const M = getModels();
  const picked = [...new Set((Array.isArray(raw) ? raw : []).map(s => String(s).trim()).filter(Boolean))];
  if (!picked.length) {
    const p = await M.Project.findById(projectId).lean();
    if (p && ((p.job_types && p.job_types.length) || p.job_type)) return;
    throw new Error('Pick at least one Job Type');
  }
  await M.Project.updateOne({ _id: projectId }, { $set: { job_types: picked, updated_at: ts() } });
}

async function submitBid(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  // Also reachable from 'submitted' — a customer added to the roster after
  // the bid already reached 'submitted' (whether via addBidCustomers' own
  // demote-to-active_bid, which doesn't fire for a customer that already
  // existed on the roster before ever having a submission — e.g. bulk-
  // imported historical data) still needs its own first submission, per
  // bidNeedsFirstSubmission()'s logic in the frontend.
  if (!['active_bid', 'submitted'].includes(bid.stage)) throw new Error(`Cannot submit from stage '${bid.stage}'`);
  // certified_payroll/tax_exempt/prevailing_wage are no longer forced here —
  // they only actually matter once a bid wins, so the forced answer now
  // happens at Award instead (see awardSubmission). Still settable early via
  // Start Bid/Edit Bid if already known; left alone (not cleared) otherwise.
  require_(data, ['amount', 'jurisdiction', 'date_submitted', 'approved_by']);
  requireNonZeroAmount(data.amount);
  const companyIds = await resolveCompanyIds(data.company_ids, data.new_companies);
  if (!companyIds.length) throw new Error('Pick at least one customer to submit to');
  await applySquareFootage(bid.project_id, data.square_footage);
  await applyJobTypes(bid.project_id, data.job_types);

  const s = await getSettings();
  const newSubmissionIds = [];
  const subSalesperson = data.salesperson_id ? Number(data.salesperson_id) : (bid.salesperson_id || null);
  for (const companyId of companyIds) {
    await ensureBidCustomer(bid._id, companyId);
    try {
      const subId = await nextId('bid_submissions');
      await M.BidSubmission.create({
        _id: subId,
        bid_id: bid._id, company_id: companyId,
        amount: Number(data.amount), date_submitted: data.date_submitted, approved_by: data.approved_by,
        submission_type: 'initial', notes: data.notes || null, is_current: 1, salesperson_id: subSalesperson,
        outcome: 'pending', next_followup_date: addWorkingDays(data.date_submitted, s.fu_initial_days),
      });
      newSubmissionIds.push(subId);
    } catch (e) {
      // Same double form-submit race as addSubmission — a duplicate-key hit
      // here just means this customer already got submitted (by the other
      // half of the double-click), not a real failure; skip it and move on
      // to the rest of the batch rather than aborting the whole submit.
      if (e.code !== 11000) throw e;
    }
  }

  const upd = { jurisdiction: String(data.jurisdiction), updated_at: ts() };
  // Only touch these if this particular call actually sent them (e.g. an
  // older/admin path that still includes them) — omitted entirely is the
  // normal case now, and must NOT be read as "no", or every submit would
  // silently clear whatever Start Bid already set.
  if ('certified_payroll' in data) upd.certified_payroll = Number(data.certified_payroll) === 1;
  if ('tax_exempt' in data) upd.tax_exempt = Number(data.tax_exempt) === 1;
  if ('prevailing_wage' in data) upd.prevailing_wage = Number(data.prevailing_wage) === 1;
  const [allCustomers, currentSubs] = await Promise.all([
    M.BidCustomer.find({ bid_id: bid._id }).lean(),
    M.BidSubmission.find({ bid_id: bid._id, is_current: 1 }).lean(),
  ]);
  const submittedCompanyIds = new Set(currentSubs.map(s => s.company_id));
  const allSubmitted = allCustomers.length > 0 && allCustomers.every(bc => submittedCompanyIds.has(bc.company_id));
  const isNewTransition = allSubmitted && bid.stage !== 'submitted';
  if (allSubmitted) upd.stage = 'submitted';
  await M.Bid.updateOne({ _id: bid._id }, { $set: upd });
  await recomputeBidHeadline(bid._id);
  await recomputeBidFollowup(bid._id);
  if (isNewTransition) {
    const proj = await M.Project.findById(bid.project_id).lean();
    await events.safeEmit('bid.stage_changed', {
      project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
      payload: { from: 'active_bid', to: 'submitted', project_name: proj?.name || null },
    });
  }
  await recordGateAutomaticEvidence(bid._id, 'g3.submission_logged', `Submission recorded on Estimating Calendar — ${data.date_submitted}, $${data.amount}`, actorId);
  return { bid_id: bid._id, stage: allSubmitted ? 'submitted' : bid.stage, remaining: allCustomers.length - submittedCompanyIds.size, submission_ids: newSubmissionIds };
}

// ── Add another submission to a submitted bid ─────────────────────────────────
// Another customer, or a best-and-final / scope change to a customer we already
// submitted to (no new drawings). The new submission gets its own follow-up clock.
async function addSubmission(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  // Also reachable from 'active_bid' — a reactivated bid (reactivateBid()
  // deliberately leaves old submissions as history rather than clearing
  // them) lands back here with some/all customers already carrying a
  // current submission from before, and this is how you log the revision.
  if (!['active_bid', 'submitted'].includes(bid.stage)) throw new Error(`Can only add submissions to an active or submitted bid (stage is '${bid.stage}')`);
  require_(data, ['amount', 'date_submitted', 'approved_by', 'submission_type']);
  requireNonZeroAmount(data.amount);
  const companyId = data.company_id ? Number(data.company_id) : (data.new_company ? await resolveCompanyByName(data.new_company) : null);
  if (!companyId) throw new Error('Customer is required');
  await ensureBidCustomer(bid._id, companyId);

  // The prior current submission to this same customer is no longer current —
  // clear its follow-up timer so superseded versions don't keep nagging.
  await M.BidSubmission.updateMany(
    { bid_id: bid._id, company_id: companyId, is_current: 1 },
    { $set: { is_current: 0, next_followup_date: null, updated_at: ts() } }
  );
  const s = await getSettings();
  // Carry the prior round's salesperson forward unless this one names a
  // different one — a revision to the same customer is the same relationship.
  const priorSub = await M.BidSubmission.findOne({ bid_id: bid._id, company_id: companyId }).sort({ _id: -1 }).lean();
  const subSalesperson = data.salesperson_id ? Number(data.salesperson_id) : (priorSub?.salesperson_id || bid.salesperson_id || null);
  const newSubId = await nextId('bid_submissions');
  try {
    await M.BidSubmission.create({
      _id: newSubId,
      bid_id: bid._id, company_id: companyId,
      amount: Number(data.amount), date_submitted: data.date_submitted, approved_by: data.approved_by,
      submission_type: data.submission_type, notes: data.notes || null, is_current: 1, salesperson_id: subSalesperson,
      outcome: 'pending', next_followup_date: addWorkingDays(data.date_submitted, s.fu_initial_days),
    });
  } catch (e) {
    // The unique (bid_id, company_id) partial index (models.js) means a
    // near-simultaneous double form-submit now fails loudly instead of
    // silently creating two "current" rows for the same customer — unlike
    // ensureBidCustomer's identical-either-way rows, two submissions here
    // could carry different amounts/dates, so silently dropping the loser
    // isn't safe; surface it and let them check what's actually there.
    if (e.code === 11000) throw new Error('This customer already has a current submission — someone else may have just added one. Refresh and check before retrying.');
    throw e;
  }
  await recomputeBidHeadline(bid._id);
  await recomputeBidFollowup(bid._id);

  // Mirrors submitBid()'s own "flip to Submitted once every customer is
  // covered" check — only relevant when called from 'active_bid'; a bid
  // already in 'submitted' just stays there.
  let stage = bid.stage;
  if (bid.stage === 'active_bid') {
    const [allCustomers, currentSubs] = await Promise.all([
      M.BidCustomer.find({ bid_id: bid._id }).lean(),
      M.BidSubmission.find({ bid_id: bid._id, is_current: 1 }).lean(),
    ]);
    const submittedCompanyIds = new Set(currentSubs.map(s => s.company_id));
    const allSubmitted = allCustomers.length > 0 && allCustomers.every(bc => submittedCompanyIds.has(bc.company_id));
    if (allSubmitted) {
      stage = 'submitted';
      await M.Bid.updateOne({ _id: bid._id }, { $set: { stage, updated_at: ts() } });
      const proj = await M.Project.findById(bid.project_id).lean();
      await events.safeEmit('bid.stage_changed', {
        project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
        payload: { from: 'active_bid', to: 'submitted', project_name: proj?.name || null },
      });
    }
  }
  await recordGateAutomaticEvidence(bid._id, 'g3.submission_logged', `Submission recorded on Estimating Calendar — ${data.date_submitted}, $${data.amount} (${data.submission_type})`, actorId);
  return { bid_id: bid._id, stage, submission_ids: [newSubId] };
}

// ── (submitted | closed) → active_bid/opportunity ("Reactivate") ──────────────
// From 'submitted': a revision or best-and-final round needs its own due date
// and needs to show back up on the calendar/estimator dashboard, which only
// happens for active_bid-stage bids. Doesn't touch existing BidSubmission
// rows — those stay as history; add a fresh submission (addSubmission,
// above) once the revised numbers are ready.
// From 'closed': the customer came back after all. A closed bid can have
// been closed while still just an opportunity (no bid_number yet) or after
// it was already started — reactivate back to whichever of those it came
// from rather than forcing it through "Start Bid" again. Always clears the
// closed_date/closed_approved_by/close_reason bookkeeping.
async function reactivateBid(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  if (!['submitted', 'closed', 'not_awarded'].includes(bid.stage)) throw new Error(`Cannot reactivate a bid from stage '${bid.stage}'`);
  const fromStage = bid.stage;
  const target = fromStage === 'closed' && !bid.bid_number ? 'opportunity' : 'active_bid';
  const upd = { stage: target, next_followup_date: null, updated_at: ts() };
  if (fromStage === 'closed') Object.assign(upd, { closed_date: null, closed_approved_by: null, close_reason: null });
  if (fromStage === 'not_awarded') Object.assign(upd, { date_not_awarded: null, not_awarded_notes: null });
  if (target === 'active_bid') {
    require_(data, ['due_date']);
    upd.due_date = data.due_date;
    upd.due_time = data.due_time || null;
  } else if (data.due_date) {
    upd.due_date = data.due_date;
    upd.due_time = data.due_time || null;
  }
  await M.Bid.updateOne({ _id: bid._id }, { $set: upd });
  // The prior round's submission(s) stay in the DB as real history — never
  // deleted — but must stop counting as "current" the moment the bid is
  // back in active_bid, the same way addSubmission already clears the old
  // current flag the instant a genuinely new submission comes in. Without
  // this, reconcileBidSubmitted's self-heal (getProjectDetail) reads the
  // untouched old submission as "every customer already has a current
  // submission" and silently snaps the bid straight back to 'submitted' —
  // confirmed happening on B25-0321 and B26-0304 (9/3/26), undoing the
  // reactivation before a real new submission could ever be logged.
  if (target === 'active_bid') {
    await M.BidSubmission.updateMany({ bid_id: bid._id, is_current: 1 }, { $set: { is_current: 0, next_followup_date: null, updated_at: ts() } });
  }
  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: fromStage, to: target, project_name: proj?.name || null },
  });
  return { bid_id: bid._id, stage: target };
}

// ── Admin: edit any field on any entity (admin view only) ─────────────────────
// Per spec §3.x — admins can correct fields on Projects, Bids (opportunity /
// active / submitted), Jobs, and Change Orders (active / submitted). The route
// enforces admin; this whitelists editable fields per entity and never changes
// `stage` (transitions stay in the state machine).
// Bid submission fields (estimate $, date sent, approved by) are edited on the
// bid_submission entity, not the bid — the bid's headline is derived from them.
const ADMIN_EDITABLE = {
  project:        ['name', 'description', 'location', 'size_bucket', 'type_of_work', 'street', 'city', 'state', 'zip'],
  company:        ['name', 'street', 'city', 'state', 'zip', 'phone', 'type'],
  // Walk-throughs are NOT here — they go through the dedicated add/update/
  // remove walk-through endpoints, which need find-or-create logic for the
  // site company/contact (and array-entry targeting) this generic whitelist
  // path can't do.
  bid:            ['bid_number', 'estimator_id', 'salesperson_id', 'apm_id', 'pm_id', 'date_received', 'date_invited', 'due_date', 'due_time', 'start_date',
                   'drawing_stage', 'notes', 'jurisdiction', 'superseded', 'owner_id', 'source', 'rfi_due_date', 'rfi_due_time', 'folder_url', 'cm_portal_url', 'is_budget',
                   'certified_payroll', 'tax_exempt', 'prevailing_wage', 'follow_up_interval_days'],
  job:            ['job_number', 'pm_id', 'apm_id', 'awarded_company_id', 'award_date', 'folder_url'],
  change_order:   ['co_number', 'name', 'due_date', 'start_date', 'estimator_id', 'notes',
                   'estimate_amount', 'date_submitted', 'approved_by', 'approval_date'],
  bid_submission: ['company_id', 'amount', 'award_amount', 'award_date', 'date_submitted', 'approved_by', 'submission_type', 'notes', 'is_current', 'not_awarded_notes', 'gc_awarded', 'salesperson_id'],
};
const NUMERIC_FK = new Set(['estimator_id', 'salesperson_id', 'apm_id', 'pm_id', 'awarded_company_id', 'company_id', 'owner_id']);

async function adminUpdate(entity, id, data) {
  const M = getModels();
  const Model = { project: M.Project, company: M.Company, bid: M.Bid, job: M.Job, change_order: M.ChangeOrder, bid_submission: M.BidSubmission }[entity];
  if (!Model) throw new Error('Unknown entity: ' + entity);
  // capture the pre-edit doc for project/company so renames can be recorded for replay
  const before = (entity === 'project' || entity === 'company') ? await Model.findById(Number(id)).lean() : null;
  if (entity === 'project' && 'name' in data) requireMaxLength('Project Title', String(data.name || '').trim(), 30);
  if (entity === 'company' && 'name' in data) {
    const clean = String(data.name || '').trim();
    if (!clean) throw new Error('Company name is required');
    data = { ...data, name: clean };
    const clash = (await M.Company.find({ _id: { $ne: Number(id) } }).lean()).find(c => _norm(c.name) === _norm(clean));
    if (clash) throw new Error(`"${clash.name}" already exists as a separate company — merge the two on Data Health instead of renaming`);
  }
  if (entity === 'bid_submission' && ('award_amount' in data || 'award_date' in data)) {
    const cur = await M.BidSubmission.findById(Number(id)).lean();
    if (cur && cur.outcome !== 'awarded') throw new Error('Only an awarded submission has an award amount or date');
  }
  const allowed = ADMIN_EDITABLE[entity];
  const upd = { updated_at: ts() };
  for (const f of allowed) {
    if (!(f in data)) continue;
    let v = data[f] === '' ? null : data[f];
    if (NUMERIC_FK.has(f)) v = v ? Number(v) : null;
    else if (f === 'amount' || f === 'estimate_amount' || f === 'award_amount') {
      v = (v == null) ? null : Number(v);
      if (v != null) requireNonZeroAmount(v);
    }
    // These arrive from a <select> as the STRING "0"/"1" — `v ? 1 : 0` is a
    // trap here since the non-empty string "0" is truthy in JS, silently
    // forcing every submitted-bid edit to 1 regardless of which option was
    // actually chosen. Numeric comparison first, then coerce to 1/0.
    else if (f === 'superseded' || f === 'is_current') v = Number(v) === 1 ? 1 : 0;
    else if (f === 'is_budget') v = Number(v) === 1;
    // Three-state — '' (TBD) already became null above and stays null;
    // anything else is a real Yes/No answer.
    else if (f === 'certified_payroll' || f === 'tax_exempt' || f === 'prevailing_wage' || f === 'gc_awarded') v = (v == null) ? null : (Number(v) === 1 || v === true);
    else if (f === 'follow_up_interval_days') v = (v == null || v === '') ? null : Number(v);
    upd[f] = v;
  }
  const r = await Model.updateOne({ _id: Number(id) }, { $set: upd });
  if (!r.matchedCount) throw new Error(entity + ' not found');
  // Editing a submission can change the bid's derived headline.
  if (entity === 'bid_submission') {
    const sub = await M.BidSubmission.findById(Number(id)).lean();
    if (sub) await recomputeBidHeadline(sub.bid_id);
    if (sub && sub.outcome === 'awarded' && 'award_date' in upd && upd.award_date) {
      await M.Bid.updateOne({ _id: sub.bid_id }, { $set: { award_date: upd.award_date, updated_at: ts() } });
      await M.Job.updateMany({ winning_bid_id: sub.bid_id }, { $set: { award_date: upd.award_date, updated_at: ts() } });
    }
  }
  // Record renames as overrides so they survive a re-import.
  if (before && 'name' in upd && upd.name && upd.name !== before.name) {
    if (entity === 'project') await _recordOverride({ type: 'project_name', key: before.source_key || ('name:' + _norm(before.name)), name: upd.name });
    else if (entity === 'company') await _recordOverride({ type: 'company_alias', from: _norm(before.name), to: upd.name });
  }
  return { entity, id: Number(id) };
}

async function loadSubmission(id) {
  const { BidSubmission } = getModels();
  const sub = await BidSubmission.findById(Number(id)).lean();
  if (!sub) throw new Error('Submission not found');
  return sub;
}

// ── Submission awarded — that customer gave us the job; creates the Job ───────
// Per-submission win. The first awarded submission wins the bid; siblings are
// LEFT pending (resolved individually). One winner per bid.
async function awardSubmission(submissionId, data, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  const bid = await loadBid(sub.bid_id);
  if (bid.stage !== 'submitted') throw new Error(`Bid must be 'submitted' to award (stage is '${bid.stage}')`);
  if (sub.outcome !== 'pending') throw new Error(`This submission is already '${sub.outcome}'`);
  // Certified Payroll/Tax Exempt/Prevailing Wage are no longer asked here —
  // per the estimating dept head (2026-09-16), the team doesn't need them
  // forced at award anymore. Still settable any time via Start Bid/Edit Bid;
  // award just leaves whatever's already on the bid untouched.
  require_(data, ['award_date', 'award_amount']);
  requireNonZeroAmount(data.award_amount);

  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: {
    outcome: 'awarded', award_date: data.award_date, award_amount: Number(data.award_amount), next_followup_date: null, updated_at: ts(),
  }});
  await M.Bid.updateOne({ _id: bid._id }, { $set: {
    stage: 'awarded', award_date: data.award_date, awarded_company_id: sub.company_id,
    updated_at: ts(),
  }});
  await recomputeBidHeadline(bid._id);   // headline now reflects the winning submission
  await recomputeBidFollowup(bid._id);   // siblings stay pending; bid f/u rolls up from them
  const jobId = await nextId('jobs');
  // Fall back to whoever was assigned as PM back at Approve to Bid, if the
  // award form doesn't explicitly override it.
  const pmId = data.pm_id ? Number(data.pm_id) : (bid.pm_id || null);
  await M.Job.create({
    _id: jobId, project_id: bid.project_id, winning_bid_id: bid._id,
    job_number: null,                                  // accounting assigns later
    awarded_company_id: sub.company_id,
    pm_id: pmId,
    award_date: data.award_date,
    folder_url: bid.folder_url || null,
  });

  const [proj, company, pm] = await Promise.all([
    M.Project.findById(bid.project_id).lean(),
    M.Company.findById(sub.company_id).lean(),
    pmId ? M.TeamMember.findById(pmId).lean() : null,
  ]);
  await events.safeEmit('bid.awarded', {
    project_id: bid.project_id, bid_id: bid._id, job_id: jobId, submission_id: sub._id, actor_id: actorId || null,
    payload: {
      project_name: proj?.name || null, company_id: sub.company_id, company_name: company?.name || null,
      amount: sub.amount, award_date: data.award_date, pm_id: pmId, pm_name: pm?.name || null,
    },
  });
  await events.safeEmit('job.created', {
    project_id: bid.project_id, bid_id: bid._id, job_id: jobId, actor_id: actorId || null,
    payload: { project_name: proj?.name || null, company_name: company?.name || null, award_date: data.award_date, pm_id: pmId, from_bid: true },
  });
  await recordGateAutomaticEvidence(bid._id, 'g4.all_systems_awarded', `Calendar-side award recorded — awarded to ${company?.name || 'company #' + sub.company_id} on ${data.award_date}, Job #${jobId} created`, actorId);
  return { submission_id: sub._id, bid_id: bid._id, job_id: jobId };
}

// ── Submission not awarded — this customer went elsewhere ─────────────────────
// When ALL of a bid's submissions are not_awarded (none awarded), the bid
// becomes not_awarded. Otherwise it stays submitted (others still pending).
// Flips a 'submitted' bid to 'not_awarded' once every customer on it has
// been decided (none pending, none awarded — an award flips the bid
// immediately on its own, see awardSubmission, so there's nothing to
// reconcile once one exists). "Everyone decided" is checked against
// BidCustomer (every company actually on the bid), not just "no pending
// row exists in BidSubmission" — a customer added to the bid but never
// submitted to yet has NO BidSubmission row at all, so it would silently
// vanish from a submissions-only check and get treated as already-decided.
// The update's own `stage: 'submitted'` filter makes this safe to call
// redundantly/concurrently — if two calls race, only the one that still
// finds the bid in 'submitted' actually flips it (modifiedCount:0 for the
// other), and safe to call defensively wherever a bid is loaded for
// display so a bid that somehow missed this transition (e.g. an unlucky
// ordering of near-simultaneous decisions) self-heals the next time
// anyone views it instead of staying stuck indefinitely.
async function reconcileBidOutcome(bidId, actorId) {
  const M = getModels();
  const [customers, currentSubs] = await Promise.all([
    M.BidCustomer.find({ bid_id: bidId }).lean(),
    M.BidSubmission.find({ bid_id: bidId, is_current: 1 }).lean(),
  ]);
  if (!customers.length || currentSubs.some(s => s.outcome === 'awarded')) return;
  // is_current should be unique per (bid, company) — a double-submit race in
  // Add Submission has produced duplicates in practice (confirmed on
  // B25-0375: two "current" rows for one customer, one decided and one still
  // pending). Group ALL current rows per company rather than keeping just
  // one, so a lingering duplicate pending row can't silently make this
  // function think nothing's been decided yet.
  const subsByCompany = {};
  currentSubs.forEach(s => (subsByCompany[s.company_id] = subsByCompany[s.company_id] || []).push(s));
  const everyoneDecided = customers.every(c => {
    const subs = subsByCompany[c.company_id];
    return subs?.length && subs.every(s => s.outcome !== 'pending');
  });
  if (!everyoneDecided) return;
  const latestNotAwarded = currentSubs.filter(s => s.outcome === 'not_awarded')
    .sort((a, b) => (b.date_not_awarded || '').localeCompare(a.date_not_awarded || ''))[0];
  const result = await M.Bid.updateOne({ _id: bidId, stage: 'submitted' }, { $set: {
    stage: 'not_awarded', date_not_awarded: latestNotAwarded?.date_not_awarded || today(),
    not_awarded_notes: 'All customers declined.', next_followup_date: null, updated_at: ts(),
  }});
  if (result.modifiedCount) {
    const bid = await M.Bid.findById(bidId).lean();
    const proj = await M.Project.findById(bid.project_id).lean();
    await events.safeEmit('bid.stage_changed', {
      project_id: bid.project_id, bid_id: bidId, actor_id: actorId || null,
      payload: { from: 'submitted', to: 'not_awarded', project_name: proj?.name || null },
    });
  }
}

// Self-heal counterpart to reconcileBidOutcome, one stage earlier: an
// active_bid where every current customer already has a current submission
// should already be 'submitted' (submitBid/addSubmission's own allSubmitted
// check normally does this inline), but that check re-queries current state
// at call time, so near-simultaneous addSubmission calls can each see an
// incomplete picture and neither flips it. Checked from getProjectDetail's
// self-heal step alongside reconcileBidOutcome.
async function reconcileBidSubmitted(bidId, actorId) {
  const M = getModels();
  const [customers, currentSubs] = await Promise.all([
    M.BidCustomer.find({ bid_id: bidId }).lean(),
    M.BidSubmission.find({ bid_id: bidId, is_current: 1 }).lean(),
  ]);
  if (!customers.length) return;
  const submittedCompanyIds = new Set(currentSubs.map(s => s.company_id));
  const allSubmitted = customers.every(c => submittedCompanyIds.has(c.company_id));
  if (!allSubmitted) return;
  const result = await M.Bid.updateOne({ _id: bidId, stage: 'active_bid' }, { $set: { stage: 'submitted', updated_at: ts() } });
  if (result.modifiedCount) {
    await recomputeBidHeadline(bidId);
    await recomputeBidFollowup(bidId);
    const bid = await M.Bid.findById(bidId).lean();
    const proj = await M.Project.findById(bid.project_id).lean();
    await events.safeEmit('bid.stage_changed', {
      project_id: bid.project_id, bid_id: bidId, actor_id: actorId || null,
      payload: { from: 'active_bid', to: 'submitted', project_name: proj?.name || null },
    });
  }
}

async function notAwardSubmission(submissionId, data, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  const bid = await loadBid(sub.bid_id);
  if (sub.outcome !== 'pending') throw new Error(`This submission is already '${sub.outcome}'`);
  require_(data, ['date_not_awarded']);
  // gc_awarded is a real tri-state (Yes/No/Don't know yet) — '' is itself a
  // legitimate, deliberate answer here, not a missing field, so it's never
  // passed through require_.

  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: {
    outcome: 'not_awarded', date_not_awarded: data.date_not_awarded,
    not_awarded_notes: data.not_awarded_notes || null,
    // '' means "don't know yet" — stays null, not a real answer either way.
    gc_awarded: data.gc_awarded === '' ? null : Number(data.gc_awarded) === 1,
    next_followup_date: null, updated_at: ts(),
  }});
  await recomputeBidFollowup(bid._id);
  await reconcileBidOutcome(bid._id, actorId);
  return { submission_id: sub._id, bid_id: bid._id };
}

// ── Admin corrections: undo an Awarded/Not Awarded decision on one
// submission ──────────────────────────────────────────────────────────────
// Per Joe (2026-09-17): mistakes happen (marked awarded/not-awarded when it
// shouldn't have been), and the "we're getting it, waiting on paperwork"
// situation (see awaiting_po) sometimes only becomes clear AFTER someone
// already jumped straight to Awarded. Admin-only, not the general
// reactivateBid() flow — this reverses a single submission's outcome, not
// the whole bid's stage.
async function revertAward(submissionId, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  const bid = await loadBid(sub.bid_id);
  if (sub.outcome !== 'awarded') throw new Error(`This submission isn't Awarded (it's '${sub.outcome}')`);
  // The Job created at award time only gets deleted if nothing real has
  // happened to it yet — a Job # from accounting or a real change order
  // means someone downstream is already relying on it existing, so refuse
  // rather than silently destroy that work; the admin has to sort it out
  // manually in that case.
  const job = await M.Job.findOne({ winning_bid_id: bid._id }).lean();
  if (job) {
    if (job.job_number) throw new Error(`Can't revert — this job already has Job # ${job.job_number} from accounting. Clear the Job # first if this really was a mistake.`);
    const coCount = await M.ChangeOrder.countDocuments({ job_id: job._id });
    if (coCount) throw new Error("Can't revert — this job already has change order(s) on it. This needs to be sorted out manually.");
  }
  const s = await getSettings();
  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: {
    outcome: 'pending', award_date: null, award_amount: null,
    next_followup_date: addWorkingDays(sub.date_submitted || today(), s.fu_initial_days),
    updated_at: ts(),
  }});
  await M.Bid.updateOne({ _id: bid._id }, { $set: {
    stage: 'submitted', award_date: null, awarded_company_id: null, updated_at: ts(),
  }});
  if (job) await M.Job.deleteOne({ _id: job._id });
  await recomputeBidHeadline(bid._id);
  await recomputeBidFollowup(bid._id);
  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: 'awarded', to: 'submitted', project_name: proj?.name || null, reason: 'award reverted (admin correction)' },
  });
  return { submission_id: sub._id, bid_id: bid._id, job_deleted: !!job };
}

async function revertNotAwarded(submissionId, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  const bid = await loadBid(sub.bid_id);
  if (sub.outcome !== 'not_awarded') throw new Error(`This submission isn't Not Awarded (it's '${sub.outcome}')`);
  const s = await getSettings();
  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: {
    outcome: 'pending', date_not_awarded: null, not_awarded_notes: null, gc_awarded: null,
    next_followup_date: addWorkingDays(sub.date_submitted || today(), s.fu_initial_days),
    updated_at: ts(),
  }});
  // If every customer on the bid had already been decided, reconcileBidOutcome
  // had already flipped the bid itself to 'not_awarded' — reopening one
  // submission means that's no longer true, so move the bid back.
  if (bid.stage === 'not_awarded') {
    await M.Bid.updateOne({ _id: bid._id }, { $set: {
      stage: 'submitted', date_not_awarded: null, not_awarded_notes: null, updated_at: ts(),
    }});
    const proj = await M.Project.findById(bid.project_id).lean();
    await events.safeEmit('bid.stage_changed', {
      project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
      payload: { from: 'not_awarded', to: 'submitted', project_name: proj?.name || null, reason: 'not-awarded reverted (admin correction)' },
    });
  }
  await recomputeBidFollowup(bid._id);
  return { submission_id: sub._id, bid_id: bid._id };
}

// ── lead / opportunity / active_bid → closed ──────────────────────────────────
async function closeBid(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  if (!['lead', 'opportunity', 'active_bid'].includes(bid.stage)) throw new Error(`Cannot close from stage '${bid.stage}'`);
  require_(data, ['closed_date', 'closed_approved_by', 'close_reason']);
  const fromStage = bid.stage;
  await M.Bid.updateOne({ _id: bid._id }, { $set: {
    stage: 'closed', closed_date: data.closed_date,
    closed_approved_by: data.closed_approved_by, close_reason: data.close_reason,
    updated_at: ts(),
  }});
  const proj = await M.Project.findById(bid.project_id).lean();
  await events.safeEmit('bid.stage_changed', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actorId || null,
    payload: { from: fromStage, to: 'closed', project_name: proj?.name || null },
  });
  return { bid_id: bid._id, from_stage: fromStage };
}

// ── Sales/LE approval to move forward, ahead of full bid setup ───────────────
// assignment: optional { estimator_id, pm_id } — captured at approval time
// (prompted before moving to Queue) so both are known well before award,
// rather than only PM at award and estimator whenever Start Bid happens.
// Leaving either blank is fine — the assignment stays editable afterward
// (updateOpportunity) since it's often not known yet at this point either.
async function approveToBid(id, actor, assignment) {
  const M = getModels();
  const bid = await loadBid(id);
  if (bid.stage !== 'opportunity') throw new Error(`Cannot approve to bid from stage '${bid.stage}'`);
  if (bid.approved_to_bid) throw new Error('Already approved to bid');
  const upd = { approved_to_bid: true, approved_to_bid_at: today(), updated_at: ts() };
  if (assignment?.estimator_id) upd.estimator_id = Number(assignment.estimator_id);
  if (assignment?.salesperson_id) upd.salesperson_id = Number(assignment.salesperson_id);
  if (assignment?.pm_id) upd.pm_id = Number(assignment.pm_id);
  await M.Bid.updateOne({ _id: bid._id }, { $set: upd });
  const proj = await M.Project.findById(bid.project_id).lean();
  await logActivity({
    actor_id: actor?.id, actor_name: actor?.name, action: 'bid.approved_to_bid', entity_type: 'bid', entity_id: bid._id,
    summary: `Approved "${proj?.name || 'project'}" to bid — moved to Queue`,
    undo: { bid_id: bid._id },
  });
  await events.safeEmit('bid.approved_to_bid', {
    project_id: bid.project_id, bid_id: bid._id, actor_id: actor?.id || null,
    payload: { project_name: proj?.name || null },
  });
  await recordGateAutomaticEvidence(bid._id, 'g1.decision_recorded', 'Approved to bid — recorded on Estimating Calendar', actor?.id);
  return { bid_id: bid._id };
}
async function unapproveToBid(id, actor) {
  const M = getModels();
  const bid = await loadBid(id);
  if (!bid.approved_to_bid) throw new Error('Not currently approved to bid');
  await M.Bid.updateOne({ _id: bid._id }, { $set: { approved_to_bid: false, approved_to_bid_at: null, updated_at: ts() } });
  const proj = await M.Project.findById(bid.project_id).lean();
  await logActivity({
    actor_id: actor?.id, actor_name: actor?.name, action: 'bid.unapproved_to_bid', entity_type: 'bid', entity_id: bid._id,
    summary: `Moved "${proj?.name || 'project'}" back to Opportunities`,
  });
  return { bid_id: bid._id };
}

// ── Follow-up logging (bid, change_order, bid_submission, or a standalone
// company check-in; no_decision restarts the timer on the project-tied
// types) ────────────────────────────────────────────────────────────────────
// "Who did you speak to" resolves to a real Contact wherever possible — either
// an existing one (data.contact_id) or one typed fresh (data.new_contact_name,
// created here). data.company_id names which company a freshly-typed contact
// belongs to; for a standalone company check-in that's just the parent itself.
// customer_contact (free text) is kept only as a legacy fallback for callers
// that don't resolve a contact at all — new entries should always resolve one.
async function logFollowupV2(data) {
  const M = getModels();
  require_(data, ['parent_type', 'parent_id', 'contact_method', 'notes']);
  if (!data.contact_id && !data.new_contact_name && !data.customer_contact) {
    throw new Error('Who did you speak to is required');
  }
  let contactId = data.contact_id ? Number(data.contact_id) : null;
  let customerContactText = data.customer_contact || null;
  if (!contactId && data.new_contact_name) {
    const companyId = data.company_id ? Number(data.company_id) : (data.parent_type === 'company' ? Number(data.parent_id) : null);
    if (companyId) {
      const [first, ...rest] = String(data.new_contact_name).trim().split(/\s+/);
      const created = await M.Contact.create({ _id: await nextId('contacts'), company_id: companyId, first_name: first || null, last_name: rest.join(' ') || null, active: 1 });
      contactId = created._id;
    } else {
      // No company context to attach a new contact to (e.g. logged from a
      // cross-project quick search that never loaded one) — degrade to a
      // plain text note rather than blocking the follow-up entirely.
      customerContactText = data.new_contact_name;
    }
  }

  const s = await getSettings();
  const outcome = data.outcome || 'no_decision';
  // A standalone company check-in has no bid/CO/submission to carry a
  // follow-up timer — only the project-tied types get a next_followup_date.
  const tracksTimer = data.parent_type !== 'company';
  // A specific bid can override the company-wide cadence (Settings.fu_recurring_days)
  // — some jobs genuinely need more/less time between calls than the default.
  let recurringDays = s.fu_recurring_days;
  if (tracksTimer && outcome === 'no_decision') {
    let bidForInterval = null;
    if (data.parent_type === 'bid') bidForInterval = await M.Bid.findById(Number(data.parent_id)).lean();
    else if (data.parent_type === 'bid_submission') {
      const sub = await M.BidSubmission.findById(Number(data.parent_id)).lean();
      if (sub) bidForInterval = await M.Bid.findById(sub.bid_id).lean();
    }
    if (bidForInterval?.follow_up_interval_days) recurringDays = bidForInterval.follow_up_interval_days;
  }
  // Count from the follow-up's own date, not save time — a backfilled entry
  // must not inflate the gap to the next follow-up.
  const next = (tracksTimer && outcome === 'no_decision') ? addWorkingDays(data.followup_date || today(), recurringDays) : null;

  if (data.price_feedback && !['high', 'competitive', 'low'].includes(data.price_feedback)) {
    throw new Error('Invalid price feedback value');
  }
  const fu = await M.Followup.create({
    _id: await nextId('followups'),
    parent_type: data.parent_type, parent_id: Number(data.parent_id),
    followup_date: data.followup_date || today(),
    contacted_by: data.contacted_by ? Number(data.contacted_by) : null,
    contact_method: data.contact_method,
    contact_id: contactId,
    customer_contact: customerContactText,
    notes: data.notes, outcome, price_feedback: data.price_feedback || null, next_followup_date: next,
  });

  if (tracksTimer && outcome === 'no_decision') {
    if (data.parent_type === 'bid_submission') {
      await M.BidSubmission.updateOne({ _id: Number(data.parent_id) }, { $set: { next_followup_date: next, updated_at: ts() } });
      const sub = await M.BidSubmission.findById(Number(data.parent_id)).lean();
      if (sub) await recomputeBidFollowup(sub.bid_id);   // roll the bid's f/u date up from its submissions
    } else {
      const Model = data.parent_type === 'bid' ? M.Bid : M.ChangeOrder;
      await Model.updateOne({ _id: Number(data.parent_id) }, { $set: { next_followup_date: next, updated_at: ts() } });
    }
  }
  return { followup_id: fu._id, next_followup_date: next };
}

const FOLLOWUP_EDITABLE = ['followup_date', 'contact_method', 'contact_id', 'customer_contact', 'notes', 'outcome', 'price_feedback', 'next_followup_date'];

// Fixing a mis-logged follow-up (wrong contact, typo in notes, wrong outcome)
// after the fact — not exposed until now since there was no correction path
// at all, just logFollowupV2 above. If this happens to be the MOST RECENT
// follow-up for its parent, its (possibly just-edited) next_followup_date is
// rolled back up to the parent exactly like logFollowupV2 does at creation —
// otherwise a corrected outcome/date wouldn't show up on the dashboard/
// calendar, which still reflects whatever the mistaken original said.
async function updateFollowup(id, data, actorId) {
  const M = getModels();
  const fu = await M.Followup.findById(Number(id)).lean();
  if (!fu) throw new Error('Follow-up not found');

  if (actorId) {
    const actor = await M.TeamMember.findById(Number(actorId)).lean();
    if (!actor?.is_admin && actor?._id !== fu.contacted_by) {
      throw new Error('Only an admin or whoever logged this follow-up can edit it');
    }
  }

  const upd = { updated_at: ts() };
  for (const f of FOLLOWUP_EDITABLE) {
    if (!(f in data)) continue;
    upd[f] = data[f] === '' ? null : data[f];
    if (f === 'contact_id' && upd[f] != null) upd[f] = Number(upd[f]);
  }
  await M.Followup.updateOne({ _id: fu._id }, { $set: upd });

  const siblings = await M.Followup.find({ parent_type: fu.parent_type, parent_id: fu.parent_id }).sort({ followup_date: -1, _id: -1 }).lean();
  if (fu.parent_type !== 'company' && siblings[0]?._id === fu._id) {
    const nextDate = 'next_followup_date' in upd ? upd.next_followup_date : fu.next_followup_date;
    if (fu.parent_type === 'bid_submission') {
      await M.BidSubmission.updateOne({ _id: fu.parent_id }, { $set: { next_followup_date: nextDate, updated_at: ts() } });
      const sub = await M.BidSubmission.findById(fu.parent_id).lean();
      if (sub) await recomputeBidFollowup(sub.bid_id);
    } else {
      const Model = fu.parent_type === 'bid' ? M.Bid : M.ChangeOrder;
      await Model.updateOne({ _id: fu.parent_id }, { $set: { next_followup_date: nextDate, updated_at: ts() } });
    }
  }
  return { id: fu._id };
}

// ── Communications timeline (company/contact profile) ─────────────────────────
// Shapes one Followup row (whichever parent_type it's attached to) into a
// display-ready entry: who called, when, how, who they spoke to, and what
// project/bid/CO it was about (null "context" = a standalone check-in).
function shapeCommunication(f, { tm, contactById, bidById, subById, coById, jobById, pName }) {
  let context = null;
  if (f.parent_type === 'bid') {
    const b = bidById[f.parent_id];
    if (b) context = { kind: 'bid', bid_id: b._id, project_id: b.project_id, label: b.bid_number ? `Bid ${b.bid_number}` : 'Bid', project_name: pName[b.project_id] || null };
  } else if (f.parent_type === 'bid_submission') {
    const s = subById[f.parent_id];
    const b = s ? bidById[s.bid_id] : null;
    if (b) context = { kind: 'bid', bid_id: b._id, project_id: b.project_id, label: b.bid_number ? `Bid ${b.bid_number}` : 'Bid', project_name: pName[b.project_id] || null };
  } else if (f.parent_type === 'change_order') {
    const c = coById[f.parent_id];
    const j = c ? jobById[c.job_id] : null;
    if (c) context = { kind: 'co', co_id: c._id, project_id: j ? j.project_id : null, label: `CO ${c.co_number}`, project_name: j ? (pName[j.project_id] || null) : null };
  }
  const contact = f.contact_id ? contactById[f.contact_id] : null;
  const contactName = contact ? ([contact.first_name, contact.last_name].filter(Boolean).join(' ') || '(no name)') : (f.customer_contact || null);
  return {
    id: f._id,
    date: f.followup_date,
    created_at: f.created_at,
    method: f.contact_method,
    contacted_by: tm[f.contacted_by] || null,
    contact_id: f.contact_id || null,
    contact_name: contactName,
    notes: f.notes,
    outcome: f.outcome,
    price_feedback: f.price_feedback || null,
    context,
    sort_key: `${f.followup_date || ''} ${f.created_at || ''}`,
  };
}

// Every communication touching a company: standalone check-ins logged
// directly against it, plus every follow-up logged on any bid/submission/CO
// where this company is a customer or the awarded company — newest first.
async function getCompanyCommunications(companyId) {
  const M = getModels();
  const cid = Number(companyId);
  const [bidCustomers, standalone, members, contacts, jobs] = await Promise.all([
    M.BidCustomer.find({ company_id: cid }).lean(),
    M.Followup.find({ parent_type: 'company', parent_id: cid }).lean(),
    M.TeamMember.find().lean(),
    M.Contact.find().lean(),
    M.Job.find({ awarded_company_id: cid }).lean(),
  ]);
  const bidIds = [...new Set(bidCustomers.map(bc => bc.bid_id))];
  const jobIds = jobs.map(j => j._id);
  const [bids, subs, cos] = await Promise.all([
    bidIds.length ? M.Bid.find({ _id: { $in: bidIds } }).lean() : [],
    bidIds.length ? M.BidSubmission.find({ bid_id: { $in: bidIds }, company_id: cid }).lean() : [],
    jobIds.length ? M.ChangeOrder.find({ job_id: { $in: jobIds } }).lean() : [],
  ]);
  const subIds = subs.map(s => s._id);
  const coIds = cos.map(c => c._id);

  const orClauses = [];
  if (bidIds.length) orClauses.push({ parent_type: 'bid', parent_id: { $in: bidIds } });
  if (subIds.length) orClauses.push({ parent_type: 'bid_submission', parent_id: { $in: subIds } });
  if (coIds.length) orClauses.push({ parent_type: 'change_order', parent_id: { $in: coIds } });
  const tied = orClauses.length ? await M.Followup.find({ $or: orClauses }).lean() : [];

  const projectIds = [...new Set([...bids.map(b => b.project_id), ...jobs.map(j => j.project_id)])];
  const projects = projectIds.length ? await M.Project.find({ _id: { $in: projectIds } }).lean() : [];
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const subById = {}; subs.forEach(s => subById[s._id] = s);
  const coById = {}; cos.forEach(c => coById[c._id] = c);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const tm = teamMap(members);
  const contactById = {}; contacts.forEach(c => contactById[c._id] = c);

  const ctx = { tm, contactById, bidById, subById, coById, jobById, pName };
  return [...standalone, ...tied]
    .map(f => shapeCommunication(f, ctx))
    .sort((a, b) => b.sort_key.localeCompare(a.sort_key));
}

// Every communication logged specifically with one contact, across every
// company/bid/CO it happened on — newest first. Only follow-ups with a real
// contact_id show up here (legacy free-text-only entries have no FK to
// resolve, so they appear on the company timeline but not this one).
async function getContactCommunications(contactId) {
  const M = getModels();
  const cid = Number(contactId);
  const [followups, members, contacts] = await Promise.all([
    M.Followup.find({ contact_id: cid }).lean(),
    M.TeamMember.find().lean(),
    M.Contact.find().lean(),
  ]);
  const bidIds = followups.filter(f => f.parent_type === 'bid').map(f => f.parent_id);
  const subIds = followups.filter(f => f.parent_type === 'bid_submission').map(f => f.parent_id);
  const coIds = followups.filter(f => f.parent_type === 'change_order').map(f => f.parent_id);
  const [directBids, subs, cos] = await Promise.all([
    bidIds.length ? M.Bid.find({ _id: { $in: bidIds } }).lean() : [],
    subIds.length ? M.BidSubmission.find({ _id: { $in: subIds } }).lean() : [],
    coIds.length ? M.ChangeOrder.find({ _id: { $in: coIds } }).lean() : [],
  ]);
  const subBidIds = [...new Set(subs.map(s => s.bid_id))];
  const jobIds = [...new Set(cos.map(c => c.job_id))];
  const [subBids, jobs] = await Promise.all([
    subBidIds.length ? M.Bid.find({ _id: { $in: subBidIds } }).lean() : [],
    jobIds.length ? M.Job.find({ _id: { $in: jobIds } }).lean() : [],
  ]);
  const allBids = [...directBids, ...subBids];
  const projectIds = [...new Set([...allBids.map(b => b.project_id), ...jobs.map(j => j.project_id)])];
  const projects = projectIds.length ? await M.Project.find({ _id: { $in: projectIds } }).lean() : [];
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const bidById = {}; allBids.forEach(b => bidById[b._id] = b);
  const subById = {}; subs.forEach(s => subById[s._id] = s);
  const coById = {}; cos.forEach(c => coById[c._id] = c);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const tm = teamMap(members);
  const contactById = {}; contacts.forEach(c => contactById[c._id] = c);

  const ctx = { tm, contactById, bidById, subById, coById, jobById, pName };
  return followups
    .map(f => shapeCommunication(f, ctx))
    .sort((a, b) => b.sort_key.localeCompare(a.sort_key));
}

// Every communication in the system, across every company — the Data section's
// "Communications" page (mirrors History's "everything, newest first" feel,
// but for follow-ups/check-ins instead of the audit trail). Each row also
// carries which company it was with, since that's not implicit here the way
// it is on a single company's own timeline.
async function getAllCommunications({ limit } = {}) {
  const M = getModels();
  const [followups, bids, subs, cos, jobs, bidCustomers, companies, members, contacts] = await Promise.all([
    M.Followup.find({}).lean(),
    M.Bid.find({}).lean(),
    M.BidSubmission.find({}).lean(),
    M.ChangeOrder.find({}).lean(),
    M.Job.find({}).lean(),
    M.BidCustomer.find({}).lean(),
    M.Company.find({}).lean(),
    M.TeamMember.find({}).lean(),
    M.Contact.find({}).lean(),
  ]);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const subById = {}; subs.forEach(s => subById[s._id] = s);
  const coById = {}; cos.forEach(c => coById[c._id] = c);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const companyById = {}; companies.forEach(c => companyById[c._id] = c);
  const custByBid = {}; bidCustomers.forEach(bc => (custByBid[bc.bid_id] = custByBid[bc.bid_id] || []).push(bc.company_id));
  const projectIds = [...new Set([...bids.map(b => b.project_id), ...jobs.map(j => j.project_id)])];
  const projects = projectIds.length ? await M.Project.find({ _id: { $in: projectIds } }).lean() : [];
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const tm = teamMap(members);
  const contactById = {}; contacts.forEach(c => contactById[c._id] = c);

  const companyFor = (f) => {
    if (f.parent_type === 'company') return f.parent_id;
    if (f.parent_type === 'bid') return (custByBid[f.parent_id] || [])[0] || null;
    if (f.parent_type === 'bid_submission') return subById[f.parent_id]?.company_id || null;
    if (f.parent_type === 'change_order') {
      const c = coById[f.parent_id]; const j = c ? jobById[c.job_id] : null;
      return j?.awarded_company_id || null;
    }
    return null;
  };

  const ctx = { tm, contactById, bidById, subById, coById, jobById, pName };
  return followups
    .map(f => {
      const cid = companyFor(f);
      return { ...shapeCommunication(f, ctx), company: cid ? { id: cid, name: companyById[cid]?.name || '?' } : null };
    })
    .sort((a, b) => b.sort_key.localeCompare(a.sort_key))
    .slice(0, Math.min(Number(limit) || 200, 5000));   // no deletion anywhere — this is only how many rows one request returns
}

// ── Reminders (polymorphic — bid or change_order) ─────────────────────────────
async function addReminder(parentType, parentId, { note, remind_on }) {
  if (!remind_on) throw new Error('remind_on required');
  const M = getModels();
  const id = await nextId('reminders');
  await M.Reminder.create({ _id: id, parent_type: parentType, parent_id: Number(parentId), note: note || null, remind_on, dismissed: 0, emailed: 0 });
  return { id };
}
async function dismissReminder(id) {
  const M = getModels();
  const reminder = await M.Reminder.findById(Number(id)).lean();
  const r = await M.Reminder.updateOne({ _id: Number(id) }, { $set: { dismissed: 1 } });
  if (!r.matchedCount) throw new Error('Reminder not found');
  // On-Hold's 60-day check-in is recurring for as long as the project stays
  // held — dismissing one queues the next, so nobody has to remember to.
  if (reminder?.parent_type === 'project') {
    const proj = await M.Project.findById(reminder.parent_id).lean();
    if (proj?.on_hold) {
      await M.Reminder.create({
        _id: await nextId('reminders'), parent_type: 'project', parent_id: proj._id,
        note: 'On-Hold check-in', remind_on: addDays(today(), 60), dismissed: 0, emailed: 0,
      });
    }
  }
  return { ok: true };
}
async function deleteReminder(id) {
  const M = getModels();
  await M.Reminder.deleteOne({ _id: Number(id) });
  return { ok: true };
}
// On-Hold — a project-level pause distinct from a Lead just waiting on
// info: it holds every bid stage and job under the project at once, badged
// wherever any of those already show up, rather than the previous
// workaround of demoting a held opportunity back to 'lead'. Turning it on
// schedules the first 60-day check-in Reminder; turning it off clears any
// pending one so it doesn't keep pinging after the hold is lifted.
// untilDate: when to check back in — defaults to 60 days out (the original
// behavior) if not given, but per Kevin, a specific known resume date
// (funding decision expected, customer said "check back in Q2," etc.)
// should be usable directly instead of always falling back to a generic
// 60-day nudge.
async function setProjectOnHold(projectId, onHold, actorId, untilDate) {
  const M = getModels();
  const pid = Number(projectId);
  const proj = await M.Project.findById(pid).lean();
  if (!proj) throw new Error('Project not found');
  const on = !!onHold;
  await M.Project.updateOne({ _id: pid }, { $set: { on_hold: on ? 1 : 0, updated_at: ts() } });
  if (on) {
    await M.Reminder.create({
      _id: await nextId('reminders'), parent_type: 'project', parent_id: pid,
      note: 'On-Hold check-in', remind_on: untilDate || addDays(today(), 60), dismissed: 0, emailed: 0, created_by: actorId || null,
    });
  } else {
    await M.Reminder.updateMany({ parent_type: 'project', parent_id: pid, dismissed: { $ne: 1 } }, { $set: { dismissed: 1 } });
  }
  return { project_id: pid, on_hold: on };
}
async function getRemindersFor(parentType, parentId) {
  const M = getModels();
  return M.Reminder.find({ parent_type: parentType, parent_id: Number(parentId) }).sort({ remind_on: 1 }).lean();
}
// For the daily reminder-email cron — due, not dismissed, not yet emailed.
// Returns each reminder alongside the estimator/salesperson (bid) or
// estimator (change_order) ids who should be notified.
async function getDueReminders() {
  const M = getModels();
  const todayStr = today();
  const due = await M.Reminder.find({ remind_on: { $lte: todayStr }, dismissed: { $ne: 1 }, emailed: { $ne: 1 } }).lean();
  const out = [];
  for (const r of due) {
    let recipientIds = [];
    if (r.parent_type === 'bid') {
      const bid = await M.Bid.findById(r.parent_id).lean();
      if (bid) recipientIds = [bid.estimator_id, bid.salesperson_id].filter(Boolean);
    } else if (r.parent_type === 'change_order') {
      const co = await M.ChangeOrder.findById(r.parent_id).lean();
      if (co) recipientIds = [co.estimator_id].filter(Boolean);
    } else if (r.parent_type === 'project') {
      const proj = await M.Project.findById(r.parent_id).lean();
      if (proj) recipientIds = [proj.created_by].filter(Boolean);
    }
    out.push({ reminder: r, recipientIds: [...new Set(recipientIds)] });
  }
  return out;
}
async function markReminderEmailed(id) {
  const M = getModels();
  await M.Reminder.updateOne({ _id: Number(id) }, { $set: { emailed: 1 } });
}

// Site contact is a real Company + Contact, found-or-created exactly like any
// other company/contact picker in this app (resolveCompanyByName; a bare
// name+phone becomes a new Contact under that company) — not free text,
// so it's a real record other features (Contacts list, company profile)
// can also see, not something only this one bid knows about.
// A bid can have several walk-throughs (different companies/dates/times) —
// each is its own array entry with its own id, rather than a single set of
// fields on the bid, so scheduling one doesn't overwrite another.
async function resolveWalkthroughCompanyContact(data) {
  const M = getModels();
  let companyId = data.company_id ? Number(data.company_id) : null;
  if (!companyId && data.new_company) companyId = await resolveCompanyByName(data.new_company);

  let contactId = data.contact_id ? Number(data.contact_id) : null;
  if (!contactId && companyId && data.new_contact_name) {
    const [first, ...rest] = String(data.new_contact_name).trim().split(/\s+/);
    contactId = await nextId('contacts');
    await M.Contact.create({
      _id: contactId, company_id: companyId,
      first_name: first || null, last_name: rest.join(' ') || null,
      phone: data.new_contact_phone || null, email: null, active: 1,
    });
  }
  return { companyId, contactId };
}

// Diffs the wanted member-id list against whatever assignees already exist
// on the walkthrough — anyone still wanted keeps their existing entry
// (token, rsvp status, responded_at all preserved, since re-saving the
// same person shouldn't reset an RSVP they already gave); anyone new gets
// a fresh token and starts at 'pending'; anyone dropped just disappears.
function buildAssigneesList(existingAssignees, memberIds) {
  const existingMap = new Map((existingAssignees || []).map(a => [a.member_id, a]));
  const wantedIds = [...new Set((memberIds || []).map(Number))];
  const assignees = [];
  const newlyAdded = [];
  for (const id of wantedIds) {
    if (existingMap.has(id)) { assignees.push(existingMap.get(id)); continue; }
    assignees.push({ member_id: id, rsvp: 'pending', rsvp_token: crypto.randomBytes(20).toString('hex'), responded_at: null });
    newlyAdded.push(id);
  }
  return { assignees, newlyAdded };
}

async function addWalkthrough(id, data, actorId) {
  const M = getModels();
  const bid = await loadBid(id);
  const { companyId, contactId } = await resolveWalkthroughCompanyContact(data);
  const wid = await nextId('walkthroughs');
  const { assignees, newlyAdded } = buildAssigneesList([], data.assignee_ids);
  const entry = {
    _id: wid, date: data.date || null, time: data.time || null,
    company_id: companyId, contact_id: contactId, notes: data.notes || null, reminder_sent: false, assignees,
  };
  await M.Bid.updateOne({ _id: bid._id }, { $push: { walkthroughs: entry }, $set: { updated_at: ts() } });
  return { bid_id: bid._id, walkthrough_id: wid, new_assignee_ids: newlyAdded };
}

async function updateWalkthrough(bidId, walkthroughId, data, actorId) {
  const M = getModels();
  const bid = await loadBid(bidId);
  const wid = Number(walkthroughId);
  const existing = (bid.walkthroughs || []).find(w => w._id === wid);
  if (!existing) throw new Error('Walk-through not found');
  const { companyId, contactId } = await resolveWalkthroughCompanyContact(data);
  const newDate = data.date || null, newTime = data.time || null;
  // A rescheduled walk-through needs its own fresh 24h-before reminder —
  // otherwise the old date's "already sent" flag would silently suppress
  // the reminder for the new date/time.
  const reminderSent = (newDate !== existing.date || newTime !== existing.time) ? false : existing.reminder_sent;
  // assignee_ids not sent at all (vs. an explicit []) means "leave as-is" —
  // callers that don't touch assignment shouldn't silently wipe it.
  const memberIds = data.assignee_ids !== undefined ? data.assignee_ids : (existing.assignees || []).map(a => a.member_id);
  const { assignees, newlyAdded } = buildAssigneesList(existing.assignees, memberIds);
  await M.Bid.updateOne(
    { _id: bid._id, 'walkthroughs._id': wid },
    { $set: {
      'walkthroughs.$.date': newDate, 'walkthroughs.$.time': newTime,
      'walkthroughs.$.company_id': companyId, 'walkthroughs.$.contact_id': contactId,
      'walkthroughs.$.notes': data.notes !== undefined ? (data.notes || null) : existing.notes,
      'walkthroughs.$.reminder_sent': reminderSent, 'walkthroughs.$.assignees': assignees, updated_at: ts(),
    }}
  );
  return { bid_id: bid._id, walkthrough_id: wid, new_assignee_ids: newlyAdded };
}

// Public RSVP click — token identifies exactly one (walkthrough, person)
// pair, so this never needs a session. Returns enough info to render a
// friendly confirmation page, or null if the token doesn't match anything
// (already-used links stay valid — re-clicking just re-confirms/changes
// the same answer, which is friendlier than a dead link).
async function setWalkthroughRsvp(token, status) {
  if (!['attending', 'not_attending'].includes(status)) throw new Error('Invalid RSVP status');
  const M = getModels();
  const bid = await M.Bid.findOne({ 'walkthroughs.assignees.rsvp_token': token }).lean();
  if (!bid) return null;
  const walkthrough = bid.walkthroughs.find(w => (w.assignees || []).some(a => a.rsvp_token === token));
  const assignee = walkthrough.assignees.find(a => a.rsvp_token === token);
  await M.Bid.updateOne(
    { _id: bid._id },
    { $set: { 'walkthroughs.$[w].assignees.$[a].rsvp': status, 'walkthroughs.$[w].assignees.$[a].responded_at': ts() } },
    { arrayFilters: [{ 'w._id': walkthrough._id }, { 'a.rsvp_token': token }] }
  );
  const [project, member] = await Promise.all([
    M.Project.findById(bid.project_id).lean(),
    M.TeamMember.findById(assignee.member_id).lean(),
  ]);
  return {
    project_name: project?.name || null, bid_number: bid.bid_number,
    date: walkthrough.date, time: walkthrough.time,
    member_name: member?.name || null, status,
  };
}

async function removeWalkthrough(bidId, walkthroughId) {
  const M = getModels();
  const bid = await loadBid(bidId);
  const wid = Number(walkthroughId);
  await M.Bid.updateOne({ _id: bid._id }, { $pull: { walkthroughs: { _id: wid } }, $set: { updated_at: ts() } });
  return { bid_id: bid._id };
}

// For the hourly walk-through-reminder cron — walk-through entries whose
// date/time fall in the 24-to-25-hours-from-now window (a 1-hour bucket,
// matching the cron's own cadence, so nothing gets checked twice or skipped
// between runs). Needs both date AND time set: a walk-through with no time
// has nothing to be "24 hours before" of, so it's excluded rather than
// guessed at. Returns one {bid, walkthrough} pair per due entry — a bid with
// two walk-throughs due at different times gets reminded about each separately.
async function getBidsNeedingWalkthroughReminder() {
  const M = getModels();
  const candidates = await M.Bid.find({
    walkthroughs: { $elemMatch: { date: { $ne: null }, time: { $ne: null }, reminder_sent: { $ne: true } } },
    superseded: { $ne: 1 },
  }).lean();
  const now = Date.now();
  const out = [];
  for (const bid of candidates) {
    for (const w of (bid.walkthroughs || [])) {
      if (!w.date || !w.time || w.reminder_sent) continue;
      const hoursUntil = (etWallClockToUTCms(w.date, w.time) - now) / 3600000;
      if (hoursUntil <= 24 && hoursUntil > 23) out.push({ bid, walkthrough: w });
    }
  }
  return out;
}
async function markWalkthroughReminderSent(bidId, walkthroughId) {
  const M = getModels();
  await M.Bid.updateOne(
    { _id: Number(bidId), 'walkthroughs._id': Number(walkthroughId) },
    { $set: { 'walkthroughs.$.reminder_sent': true, updated_at: ts() } }
  );
}

// Notes — dateless, freeform, append-only log on a bid/opportunity or change
// order. Distinct from Reminder (a dated tickler) and from the entity's own
// single `notes` description field.
async function addNote(parentType, parentId, { text }, actorId) {
  if (!text || !text.trim()) throw new Error('Note text is required');
  const M = getModels();
  const id = await nextId('notes');
  await M.Note.create({ _id: id, parent_type: parentType, parent_id: Number(parentId), text: text.trim(), created_by: actorId || null });
  return { id };
}
async function updateNote(id, text) {
  if (!text || !text.trim()) throw new Error('Note text is required');
  const M = getModels();
  await M.Note.updateOne({ _id: Number(id) }, { $set: { text: text.trim(), edited_at: ts() } });
  return { ok: true };
}
async function deleteNote(id) {
  const M = getModels();
  await M.Note.deleteOne({ _id: Number(id) });
  return { ok: true };
}
async function getNotesFor(parentType, parentId) {
  const M = getModels();
  return M.Note.find({ parent_type: parentType, parent_id: Number(parentId) }).sort({ created_at: -1 }).lean();
}

// Out of Office — "I'll be out but still working" check-in, per the
// estimating team's Teams discussion (2026-09-25): a fillable reason (too
// varied to enum — walkthroughs, meetings, personal), all-day or a single
// time, logged by anyone for anyone (not locked to "self" only) so a future
// shared kiosk (an iPad at Carrie's desk was floated) needs no schema
// change to work the same way. Shown on the TV board's "Out of the Office
// Today" section (getTvData) and manageable from the same modal that logs
// it (see actLogOutOfOffice in v2.html).
async function logOutOfOffice(data, actorId) {
  const M = getModels();
  const teamMemberId = Number(data.team_member_id);
  if (!teamMemberId) throw new Error('Who is out is required');
  const member = await M.TeamMember.findById(teamMemberId).lean();
  if (!member) throw new Error('Team member not found');
  const reason = (data.reason || '').trim();
  if (!reason) throw new Error('Reason is required');
  const date = data.date || today();
  const allDay = data.all_day !== false;
  let parentType = null, parentId = null;
  if (data.parent_type) {
    if (!['bid', 'job', 'change_order'].includes(data.parent_type)) throw new Error('Invalid related-to type');
    parentId = Number(data.parent_id);
    if (!parentId) throw new Error('Related-to id is required when a type is given');
    const M2 = data.parent_type === 'bid' ? M.Bid : data.parent_type === 'job' ? M.Job : M.ChangeOrder;
    if (!(await M2.exists({ _id: parentId }))) throw new Error('Related bid/job/change order not found');
    parentType = data.parent_type;
  }
  const id = await nextId('out_of_office');
  await M.OutOfOffice.create({
    _id: id, team_member_id: teamMemberId, date, all_day: allDay,
    time: allDay ? null : (data.time || null), reason,
    parent_type: parentType, parent_id: parentId, created_by: actorId || null,
  });
  return { id };
}
// Resolves each { parent_type, parent_id } to a short display label + the
// project it's under, batched (not one query per row) since a busy day
// could have several entries linked to bids/COs at once.
async function resolveOooParents(M, rows) {
  const bidIds = [...new Set(rows.filter(r => r.parent_type === 'bid').map(r => r.parent_id))];
  const jobIds0 = [...new Set(rows.filter(r => r.parent_type === 'job').map(r => r.parent_id))];
  const coIds = [...new Set(rows.filter(r => r.parent_type === 'change_order').map(r => r.parent_id))];
  const [bids, jobs0, cos] = await Promise.all([
    bidIds.length ? M.Bid.find({ _id: { $in: bidIds } }).lean() : [],
    jobIds0.length ? M.Job.find({ _id: { $in: jobIds0 } }).lean() : [],
    coIds.length ? M.ChangeOrder.find({ _id: { $in: coIds } }).lean() : [],
  ]);
  const coJobIds = [...new Set(cos.map(c => c.job_id))];
  const coJobs = coJobIds.length ? await M.Job.find({ _id: { $in: coJobIds } }).lean() : [];
  const jobs = [...jobs0, ...coJobs];
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const projectIds = [...new Set([...bids.map(b => b.project_id), ...jobs.map(j => j.project_id)])];
  const projects = projectIds.length ? await M.Project.find({ _id: { $in: projectIds } }).lean() : [];
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const coById = {}; cos.forEach(c => coById[c._id] = c);
  return (parentType, parentId) => {
    if (parentType === 'bid') {
      const b = bidById[parentId]; if (!b) return null;
      return { label: b.bid_number || 'Bid (no #)', project_name: pName[b.project_id] || null };
    }
    if (parentType === 'job') {
      const j = jobById[parentId]; if (!j) return null;
      return { label: j.job_number || 'Job (no #)', project_name: pName[j.project_id] || null };
    }
    if (parentType === 'change_order') {
      const c = coById[parentId]; if (!c) return null;
      const job = jobById[c.job_id];
      return { label: c.co_number, project_name: job ? (pName[job.project_id] || null) : null };
    }
    return null;
  };
}
function fmtOooRow(o, tm, resolveParent) {
  return {
    id: o._id, team_member_id: o.team_member_id,
    name: tm[o.team_member_id]?.name || 'Unknown', initials: tm[o.team_member_id]?.initials || '?',
    date: o.date, all_day: o.all_day, time: o.time, reason: o.reason, created_by: o.created_by,
    checked_in_at: o.checked_in_at || null,
    parent: o.parent_type ? resolveParent(o.parent_type, o.parent_id) : null,
  };
}
// Upcoming = today onward, not just today — logging a few days ahead (e.g.
// a dentist appointment next Tuesday) is a real use case, same as bid
// walk-throughs already support future dates. Checked-in entries are
// excluded — this list is "who's still out," not a history (see
// getOutOfOfficeHistory for that, on the dedicated Out of Office page).
async function getOutOfOfficeUpcoming() {
  const M = getModels();
  const [rows, members] = await Promise.all([
    M.OutOfOffice.find({ date: { $gte: today() }, checked_in_at: null }).sort({ date: 1, time: 1 }).lean(),
    M.TeamMember.find().lean(),
  ]);
  const tm = {}; members.forEach(m => tm[m._id] = m);
  const resolveParent = await resolveOooParents(M, rows);
  return rows.map(o => fmtOooRow(o, tm, resolveParent));
}
// Full history for the dedicated Out of Office page (2026-09-30) — everyone
// currently out (any date, not checked in) plus the last 60 days of
// checked-in/past entries, newest first. Not paged — this is a low-volume
// log (one team's worth of entries), not something that needs it.
async function getOutOfOfficeHistory() {
  const M = getModels();
  const since = new Date(); since.setDate(since.getDate() - 60);
  const sinceStr = since.toISOString().slice(0, 10);
  const [rows, members] = await Promise.all([
    M.OutOfOffice.find({ $or: [{ checked_in_at: null }, { date: { $gte: sinceStr } }] }).sort({ date: -1, _id: -1 }).lean(),
    M.TeamMember.find().lean(),
  ]);
  const tm = {}; members.forEach(m => tm[m._id] = m);
  const resolveParent = await resolveOooParents(M, rows);
  return rows.map(o => fmtOooRow(o, tm, resolveParent));
}
async function deleteOutOfOffice(id, actorId, isAdmin) {
  const M = getModels();
  const row = await M.OutOfOffice.findById(Number(id)).lean();
  if (!row) throw new Error('Not found');
  // Anyone can delete an entry they logged (about themselves or someone
  // else) or one logged about them; admins can delete anything — same
  // "your own work or admin" boundary as e.g. Note editing elsewhere.
  if (!isAdmin && row.created_by !== actorId && row.team_member_id !== actorId) {
    throw new Error('You can only remove an entry you logged or that is about you');
  }
  await M.OutOfOffice.deleteOne({ _id: Number(id) });
  return { ok: true };
}
// Check back in — "I'm back," a real completion kept for history, distinct
// from delete ("this entry shouldn't have existed"). Same permission
// boundary as delete.
async function checkInOutOfOffice(id, actorId, isAdmin) {
  const M = getModels();
  const row = await M.OutOfOffice.findById(Number(id)).lean();
  if (!row) throw new Error('Not found');
  if (!isAdmin && row.created_by !== actorId && row.team_member_id !== actorId) {
    throw new Error('You can only check in an entry you logged or that is about you');
  }
  if (row.checked_in_at) return { ok: true };
  await M.OutOfOffice.updateOne({ _id: Number(id) }, { $set: { checked_in_at: new Date().toISOString() } });
  return { ok: true };
}

// Job # is free-form (2026-10, per Carrie): the old digits-only 5-6 char rule
// blocked real numbers like 9717 and service jobs that start with "S". Only
// uniqueness (and a sane length) is enforced now. Clearing to null is always
// allowed.
async function validateJobNumber(M, jobNumber, excludeJobId) {
  if (jobNumber == null) return;
  if (!String(jobNumber).trim()) throw new Error('Job # cannot be blank.');
  if (String(jobNumber).length > 20) throw new Error('Job # is too long (20 characters max).');
  const query = { job_number: jobNumber };
  if (excludeJobId != null) query._id = { $ne: excludeJobId };
  const conflict = await M.Job.findOne(query).lean();
  if (conflict) {
    const proj = await M.Project.findById(conflict.project_id).lean();
    throw new Error(`Job number ${jobNumber} is already in use on "${proj ? proj.name : 'another project'}".`);
  }
}

// ── Job: manual creation (legacy) + accounting/PM updates ─────────────────────
async function createLegacyJob(data) {
  const M = getModels();
  let pid = data.project_id ? Number(data.project_id) : null;
  let isNewProject = false;
  if (!pid) {
    require_(data, ['project_name']);
    pid = await nextId('projects');
    await M.Project.create({ _id: pid, name: data.project_name.trim(), created_by: data.created_by || null });
    isNewProject = true;
  }
  const jobNumber = (data.job_number || '').trim() || null;
  await validateJobNumber(M, jobNumber, null);
  const jobId = await nextId('jobs');
  const awardedCompanyId = data.awarded_company_id ? Number(data.awarded_company_id)
    : (data.new_company ? await resolveCompanyByName(data.new_company) : null);
  const pmId = data.pm_id ? Number(data.pm_id) : null;
  await M.Job.create({
    _id: jobId, project_id: pid, winning_bid_id: null,   // legacy — no bid in system
    job_number: jobNumber,
    awarded_company_id: awardedCompanyId,
    pm_id: pmId,
    award_date: data.award_date || null,
    folder_url: data.folder_url || null,
  });

  const actorId = data.created_by ? Number(data.created_by) : null;
  const [proj, company] = await Promise.all([
    M.Project.findById(pid).lean(),
    awardedCompanyId ? M.Company.findById(awardedCompanyId).lean() : null,
  ]);
  if (isNewProject) {
    await events.safeEmit('project.created', { project_id: pid, actor_id: actorId, payload: { name: proj.name } });
  }
  await events.safeEmit('job.created', {
    project_id: pid, job_id: jobId, actor_id: actorId,
    payload: { project_name: proj?.name || null, company_name: company?.name || null, award_date: data.award_date || null, pm_id: pmId, from_bid: false },
  });
  if (jobNumber) {
    await events.safeEmit('job.number_assigned', {
      project_id: pid, job_id: jobId, job_number: jobNumber, actor_id: actorId,
      payload: { project_name: proj?.name || null, job_number: jobNumber },
    });
  }
  return { project_id: pid, job_id: jobId };
}

async function updateJob(id, data, actorId) {
  const M = getModels();
  const jobId = Number(id);
  const before = await M.Job.findById(jobId).lean();
  if (!before) throw new Error('Job not found');

  const upd = { updated_at: ts() };
  if ('job_number' in data) {
    const jobNumber = (data.job_number || '').trim() || null;
    if (jobNumber !== before.job_number) await validateJobNumber(M, jobNumber, jobId);
    upd.job_number = jobNumber;
  }
  if ('pm_id' in data) upd.pm_id = data.pm_id ? Number(data.pm_id) : null;
  const r = await M.Job.updateOne({ _id: jobId }, { $set: upd });
  if (!r.matchedCount) throw new Error('Job not found');

  const proj = await M.Project.findById(before.project_id).lean();
  // A job just got its number: link any permit records whose log job # (e.g.
  // "552-147-I0") was waiting for it — the permit import ran before some jobs
  // had numbers, which is how 552147 ended up unlinked.
  if ('job_number' in upd && upd.job_number && upd.job_number !== before.job_number) {
    const waiting = await M.Permit.find({ job_id: null }).lean();
    const ids = waiting.filter(p => permitJobNumber(p.job_number_raw) === upd.job_number).map(p => p._id);
    if (ids.length) {
      await M.Permit.updateMany({ _id: { $in: ids } }, { $set: { job_id: jobId, updated_at: ts() } });
      await M.Job.updateOne({ _id: jobId, needs_permit: null }, { $set: { needs_permit: true } });
    }
  }
  if ('job_number' in upd && upd.job_number !== before.job_number) {
    if (!before.job_number && upd.job_number) {
      await events.safeEmit('job.number_assigned', {
        project_id: before.project_id, job_id: jobId, job_number: upd.job_number, actor_id: actorId || null,
        payload: { project_name: proj?.name || null, job_number: upd.job_number },
      });
    } else if (before.job_number && upd.job_number) {
      await events.safeEmit('job.number_changed', {
        project_id: before.project_id, job_id: jobId, job_number: upd.job_number, actor_id: actorId || null,
        payload: { previous: before.job_number, job_number: upd.job_number, project_name: proj?.name || null },
      });
    }
  }
  if ('pm_id' in upd && upd.pm_id !== before.pm_id) {
    const pm = upd.pm_id ? await M.TeamMember.findById(upd.pm_id).lean() : null;
    await events.safeEmit('job.pm_assigned', {
      project_id: before.project_id, job_id: jobId, actor_id: actorId || null,
      payload: { pm_id: upd.pm_id, pm_name: pm?.name || null, project_name: proj?.name || null, job_number: upd.job_number ?? before.job_number },
    });
  }
  return { job_id: jobId };
}

// Permit tracking (Pat McCreesh's process) — one endpoint for both phases
// (requirements + dates) since it's soft-locked, not hard-enforced: whatever
// fields are present in `data` get set, so the same "Edit" action can touch
// the Yes/No requirements again later just as easily as it fills in a date.
// Three-state on needs_permit (null = not yet answered), same pattern as
// Bid.certified_payroll/tax_exempt/prevailing_wage.
// Estimating Turnover: Yes = a >150hr job that needs a turnover from estimating.
async function setJobTurnover(id, value, meetingDate, foreman) {
  const M = getModels();
  const job = await M.Job.findById(Number(id)).lean();
  if (!job) throw new Error('Job not found');
  const v = (value === '' || value == null) ? null : (Number(value) === 1 || value === true);
  const upd = { updated_at: ts() };
  if (value !== undefined) upd.est_turnover = v;
  if (meetingDate !== undefined) upd.est_turnover_date = meetingDate || null;
  if (foreman !== undefined) upd.foreman = String(foreman || '').trim() || null;
  await M.Job.updateOne({ _id: job._id }, { $set: upd });
  return { job_id: job._id, est_turnover: value !== undefined ? v : (job.est_turnover == null ? null : !!job.est_turnover), est_turnover_date: meetingDate !== undefined ? (meetingDate || null) : (job.est_turnover_date || null) };
}

async function updateJobPermits(id, data) {
  const M = getModels();
  const jobId = Number(id);
  const job = await M.Job.findById(jobId).lean();
  if (!job) throw new Error('Job not found');
  const b3 = (v) => (v === '' || v == null) ? null : (Number(v) === 1);
  const upd = { updated_at: ts() };
  if ('needs_permit' in data) {
    upd.needs_permit = b3(data.needs_permit);
    // The sub-questions only mean anything once a permit is actually
    // needed — clear them rather than leave a stale Yes/No sitting under a
    // "No permit needed" answer.
    if (upd.needs_permit !== true) { upd.needs_rough_in_permit = null; upd.needs_accelerated_permit = null; upd.needs_fire_alarm_drawings = null; upd.ez_permit_eligible = null; }
  }
  if ('needs_rough_in_permit' in data) upd.needs_rough_in_permit = b3(data.needs_rough_in_permit);
  if ('needs_accelerated_permit' in data) upd.needs_accelerated_permit = b3(data.needs_accelerated_permit);
  if ('needs_fire_alarm_drawings' in data) upd.needs_fire_alarm_drawings = b3(data.needs_fire_alarm_drawings);
  if ('ez_permit_eligible' in data) upd.ez_permit_eligible = b3(data.ez_permit_eligible);
  for (const f of ['permit_date_applied', 'permit_date_approved', 'permit_date_coa_received']) {
    if (f in data) upd[f] = data[f] || null;
  }
  await M.Job.updateOne({ _id: jobId }, { $set: upd });
  return { job_id: jobId };
}

// ── Permits (2026-10) ─────────────────────────────────────────────────────────
// Permit-level records modeled on Pat McCreesh's Electrical Permit Status
// Log (see PermitSchema). The Permits page is Pat's working tool and the
// source for the Wednesday permit update. A permit "needs filing" when a job
// is flagged needs_permit but has no permit record yet.
//
// The log writes job numbers in Foundation's customer-job-type form
// ("181-001-I0", "018-595-I0"); the app stores them as the digits
// ("181001", "18595"). S-numbers ("S001541") are kept as-is.
function permitJobNumber(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{3})-(\d{3})-/);
  if (m) return String(Number(m[1] + m[2]));
  return s || null;
}
const PERMIT_ACTIVE = ['not_filed', 'filed', 'corrections', 'approved', 'picked_up'];
const PERMIT_EDITABLE = ['job_id', 'job_number_raw', 'job_name', 'permit_number', 'status', 'date_filed', 'rough_in_required', 'expedited',
  'fa_required', 'fa_submitted', 'approved_for_pickup', 'date_picked_up', 'posted_filed', 'underwriter_po', 'uw_rough_in', 'uw_final', 'notes'];
const PERMIT_BOOL = new Set(['rough_in_required', 'expedited', 'fa_required', 'fa_submitted', 'approved_for_pickup', 'posted_filed']);

function fmtPermit(p, jobById, pName) {
  const job = p.job_id ? jobById[p.job_id] : null;
  const last = (p.updates || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0] || null;
  const days = p.date_filed && ['filed', 'corrections', 'approved'].includes(p.status)
    ? Math.max(0, Math.round((Date.now() - new Date(p.date_filed + 'T12:00:00').getTime()) / 86400000)) : null;
  return {
    id: p._id, job_id: p.job_id || null, project_id: job?.project_id || null,
    job_number: job?.job_number || p.job_number_raw || null, job_number_raw: p.job_number_raw,
    job_name: p.job_name || (job ? pName[job.project_id] : null) || null,
    permit_number: p.permit_number, status: p.status, date_filed: p.date_filed, days_open: days,
    rough_in_required: p.rough_in_required, expedited: p.expedited, fa_required: p.fa_required, fa_submitted: p.fa_submitted,
    approved_for_pickup: p.approved_for_pickup, date_picked_up: p.date_picked_up, posted_filed: p.posted_filed,
    underwriter_po: p.underwriter_po, uw_rough_in: p.uw_rough_in, uw_final: p.uw_final,
    notes: p.notes, updates: (p.updates || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || '')),
    last_update: last, source: p.source,
  };
}

async function getPermitsOverview() {
  const M = getModels();
  const [permits, jobs, projects, companies] = await Promise.all([
    M.Permit.find().lean(), M.Job.find().lean(), M.Project.find().lean(), M.Company.find().lean(),
  ]);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const rows = permits.map(p => fmtPermit(p, jobById, pName))
    .sort((a, b) => (b.date_filed || '').localeCompare(a.date_filed || '') || b.id - a.id);
  // Jobs flagged as needing a permit with nothing filed/recorded yet — the
  // "needs filing" queue (fills itself as jobs are awarded and flagged).
  const withPermit = new Set(permits.filter(p => p.job_id).map(p => p.job_id));
  const needsFiling = jobs.filter(j => j.needs_permit === true && !withPermit.has(j._id)).map(j => ({
    job_id: j._id, job_number: j.job_number, project_id: j.project_id, project_name: pName[j.project_id] || '—',
    awarded_company: j.awarded_company_id ? (coName[j.awarded_company_id] || null) : null, award_date: j.award_date,
    needs_rough_in_permit: j.needs_rough_in_permit, needs_accelerated_permit: j.needs_accelerated_permit,
    needs_fire_alarm_drawings: j.needs_fire_alarm_drawings, ez_permit_eligible: j.ez_permit_eligible,
  })).sort((a, b) => (b.award_date || '').localeCompare(a.award_date || ''));
  const counts = { needs_filing: needsFiling.length, active: 0 };
  PERMIT_STATUSES.forEach(s => counts[s] = 0);
  rows.forEach(r => { counts[r.status]++; if (PERMIT_ACTIVE.includes(r.status)) counts.active++; });
  return { permits: rows, needsFiling, counts };
}

async function loadJob(id) {
  const j = await getModels().Job.findById(Number(id)).lean();
  if (!j) throw new Error('Job not found');
  return j;
}
async function loadPermit(id) {
  const p = await getModels().Permit.findById(Number(id)).lean();
  if (!p) throw new Error('Permit not found');
  return p;
}
function permitFields(data, existing) {
  const upd = {};
  for (const f of PERMIT_EDITABLE) {
    if (!(f in data)) continue;
    let v = data[f] === '' ? null : data[f];
    if (f === 'job_id') v = v ? Number(v) : null;
    else if (PERMIT_BOOL.has(f)) v = v == null ? null : (Number(v) === 1 || v === true);
    else if (f === 'status' && v && !PERMIT_STATUSES.includes(v)) throw new Error('Invalid permit status');
    else if (typeof v === 'string') v = v.trim() || null;
    upd[f] = v;
  }
  // Advance-only auto status: logging a pickup date means it is picked up, a
  // filed date means at least filed — unless the caller set status explicitly.
  if (!('status' in data)) {
    const cur = existing?.status || 'not_filed';
    if (upd.date_picked_up && ['not_filed', 'filed', 'corrections', 'approved'].includes(cur)) upd.status = 'picked_up';
    else if (upd.date_filed && cur === 'not_filed') upd.status = 'filed';
  }
  return upd;
}
// ── Potter fire alarm quotes ───────────────────────────────────────────────────
const FAQ_COST_FIELDS = ['tech_cost', 'engineering_cost', 'equipment_cost'];
async function getFaQuoter() {
  const M = getModels();
  return M.TeamMember.findOne({ fa_quoter: true, active: 1 }).sort({ _id: 1 }).lean();
}
async function loadFaQuote(id) {
  const q = await getModels().FaQuote.findById(Number(id)).lean();
  if (!q) throw new Error('Quote request not found');
  return q;
}
// An estimator asks the in-house FA quoter for a Potter quote on a bid. One live request per bid.
async function requestFaQuote(bidId, data, actorId) {
  const M = getModels();
  const bid = await loadBid(bidId);
  if (!['opportunity', 'active_bid', 'submitted'].includes(bid.stage)) throw new Error('A Potter quote can only be requested on an open bid');
  const open = await M.FaQuote.findOne({ bid_id: bid._id, status: { $in: ['requested', 'quoted'] } }).lean();
  if (open) return { id: open._id, existing: true, status: open.status };
  const quoter = await getFaQuoter();
  if (!quoter) throw new Error('No one is set up to provide Potter quotes yet — an admin can tick "Potter quote provider" on their profile in Settings → Team.');
  const id = await nextId('fa_quotes');
  const due = data.due_date || (bid.due_date ? addWorkingDays(bid.due_date, -1) : null);
  await M.FaQuote.create({ _id: id, bid_id: bid._id, requested_by: actorId || null, assigned_to: quoter._id, due_date: due, request_notes: data.notes ? String(data.notes).slice(0, 1000) : null });
  // It also shows on the quoter's My Action Items; it is completed by entering the quote, not by ticking it.
  await M.ActionItem.create({ _id: await nextId('action_items'), bid_id: bid._id, fa_quote_id: id, title: 'Provide Potter fire alarm quote', assigned_to: quoter._id, created_by: actorId || null, due_date: due, auto_key: `faq:${id}` });
  return { id, assigned_to: quoter._id, existing: false };
}
async function getFaQuoteDetail(id, viewerId) {
  const M = getModels();
  const q = await loadFaQuote(id);
  const [bid, members, viewer] = await Promise.all([M.Bid.findById(q.bid_id).lean(), M.TeamMember.find().lean(), viewerId ? M.TeamMember.findById(Number(viewerId)).lean() : null]);
  const proj = bid ? await M.Project.findById(bid.project_id).lean() : null;
  const tm = teamMap(members);
  return {
    id: q._id, bid_id: q.bid_id, project_id: bid?.project_id || null, project: proj?.name || '—', bid_number: bid?.bid_number || null,
    status: q.status, requested_by: tm[q.requested_by] || null, requested_at: q.requested_at, assignee: tm[q.assigned_to] || null,
    due_date: q.due_date, request_notes: q.request_notes,
    quoted_at: q.quoted_at, quoted_by: tm[q.quoted_by] || null,
    tech_hours: q.tech_hours, tech_cost: q.tech_cost, engineering_cost: q.engineering_cost, equipment_cost: q.equipment_cost, total: q.total,
    quote_number: q.quote_number, valid_until: q.valid_until, notes: q.notes,
    history: (q.history || []).map(h => ({ ...h, quoted_by: tm[h.quoted_by] || null })),
    can_quote: !!(viewer && (viewer.is_admin || viewer.fa_quoter || q.assigned_to === viewer._id)),
    can_cancel: !!(viewer && (viewer.is_admin || viewer._id === q.requested_by || viewer._id === q.assigned_to)),
  };
}
// The quoter enters the costs. This is the record that the quote was provided; re-entering revises it
// and keeps the earlier version in history.
async function enterFaQuote(id, data, actorId) {
  const M = getModels();
  const q = await loadFaQuote(id);
  if (q.status === 'cancelled') throw new Error('This request was cancelled');
  const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
  if (!(actor?.is_admin || actor?.fa_quoter || q.assigned_to === Number(actorId))) throw new Error('Only the Potter quote provider (or an admin) can enter this quote');
  const num = (v) => (v === '' || v == null) ? null : Number(v);
  const vals = { tech_hours: num(data.tech_hours), tech_cost: num(data.tech_cost), engineering_cost: num(data.engineering_cost), equipment_cost: num(data.equipment_cost) };
  for (const [k, v] of Object.entries(vals)) if (v != null && (!Number.isFinite(v) || v < 0)) throw new Error('Costs and hours must be numbers, zero or more');
  const total = FAQ_COST_FIELDS.reduce((s, k) => s + (vals[k] || 0), 0);
  if (!(total > 0)) throw new Error('Enter at least one cost (equipment, engineering or tech time)');
  const upd = { ...vals, total, quote_number: data.quote_number ? String(data.quote_number).trim().slice(0, 60) : null, valid_until: data.valid_until || null,
    notes: data.notes ? String(data.notes).slice(0, 2000) : null, status: 'quoted', quoted_at: ts(), quoted_by: actorId || null, updated_at: ts() };
  const set = { $set: upd };
  if (q.status === 'quoted') set.$push = { history: { quoted_at: q.quoted_at, quoted_by: q.quoted_by, tech_hours: q.tech_hours, tech_cost: q.tech_cost, engineering_cost: q.engineering_cost, equipment_cost: q.equipment_cost, total: q.total, quote_number: q.quote_number, notes: q.notes } };
  await M.FaQuote.updateOne({ _id: q._id }, set);
  await M.ActionItem.updateMany({ fa_quote_id: q._id, status: 'open' }, { $set: { status: 'done', completed_at: ts(), completed_by: actorId || null, updated_at: ts() } });
  return { id: q._id, total, revised: q.status === 'quoted' };
}
async function cancelFaQuote(id, actorId) {
  const M = getModels();
  const q = await loadFaQuote(id);
  const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
  if (!(actor?.is_admin || q.requested_by === Number(actorId) || q.assigned_to === Number(actorId))) throw new Error('Only the requester, the quote provider, or an admin can cancel this');
  await M.FaQuote.updateOne({ _id: q._id }, { $set: { status: 'cancelled', updated_at: ts() } });
  await M.ActionItem.deleteMany({ fa_quote_id: q._id, status: 'open' });
  return { id: q._id };
}

// ── Action Items ──────────────────────────────────────────────────────────────
// Simple per-bid to-dos. Anyone can see them; the assignee (or the creator, the bid's
// estimator, or an admin) can mark one done, which emails the bid's estimator.
async function fmtActionItems(items) {
  const M = getModels();
  if (!items.length) return [];
  const [bids, members] = await Promise.all([
    M.Bid.find({ _id: { $in: [...new Set(items.map(i => i.bid_id).filter(Boolean))] } }).lean(),
    M.TeamMember.find().lean(),
  ]);
  const projects = await M.Project.find({ _id: { $in: [...new Set(bids.map(b => b.project_id))] } }).lean();
  const bidBy = {}; bids.forEach(b => bidBy[b._id] = b);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const tm = teamMap(members);
  return items.map(i => {
    const b = bidBy[i.bid_id] || {};
    return {
      id: i._id, bid_id: i.bid_id || null, fa_quote_id: i.fa_quote_id || null, general: !i.bid_id, bid_number: b.bid_number || null, project_id: b.project_id || null, project: i.bid_id ? (pName[b.project_id] || '—') : 'General',
      bid_stage: b.stage || null, estimator: tm[b.estimator_id] || null,
      title: i.title, due_date: i.due_date || null, status: i.status, recur: i.recur || null, occurrence: i.occurrence || 1,
      assignee: tm[i.assigned_to] || null, created_by: tm[i.created_by] || null,
      completed_by: tm[i.completed_by] || null, completed_at: i.completed_at || null, created_at: i.created_at,
      comments: (i.comments || []).map(c => ({ author: tm[c.author_id] || null, text: c.text, at: c.at })),
    };
  });
}

// Estimating Turnover tracker: every job awarded in the last 12 months (plus any marked Yes), one row per job.
async function getTurnovers() {
  const M = getModels();
  const since = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  const [jobs, members] = await Promise.all([
    M.Job.find({ winning_bid_id: { $ne: null }, $or: [{ award_date: { $gte: since } }, { est_turnover: true }] }).lean(),
    M.TeamMember.find().lean(),
  ]);
  const bids = await M.Bid.find({ _id: { $in: jobs.map(j => j.winning_bid_id) } }).lean();
  const projects = await M.Project.find({ _id: { $in: jobs.map(j => j.project_id) } }).lean();
  const bidBy = {}; bids.forEach(b => bidBy[b._id] = b);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const tm = teamMap(members);
  return {
    rows: jobs.map(j => ({
      job_id: j._id, project_id: j.project_id, project: pName[j.project_id] || '—', bid_id: j.winning_bid_id,
      bid_number: bidBy[j.winning_bid_id]?.bid_number || null, job_number: j.job_number || null, award_date: j.award_date || null,
      est_turnover: j.est_turnover == null ? null : !!j.est_turnover, est_turnover_date: j.est_turnover_date || null,
      pm: tm[j.pm_id] || null, foreman: j.foreman || null, estimator: tm[bidBy[j.winning_bid_id]?.estimator_id] || null,
    })).sort((a, b) => (b.award_date || '').localeCompare(a.award_date || '')),
    foremen: members.filter(m => m.role === 'foreman' && m.active).map(m => m.name),
  };
}

async function getActionItems() {
  const M = getModels();
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const items = await M.ActionItem.find({ $or: [{ status: 'open' }, { status: 'done', completed_at: { $gte: since } }] }).lean();
  const [out, bids] = await Promise.all([
    fmtActionItems(items),
    M.Bid.find({ superseded: { $ne: 1 }, stage: { $in: ['opportunity', 'active_bid', 'submitted'] } }).lean(),
  ]);
  const projects = await M.Project.find({ _id: { $in: [...new Set(bids.map(b => b.project_id))] } }).lean();
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  return {
    items: out,
    bids: bids.map(b => ({ id: b._id, bid_number: b.bid_number || null, project: pName[b.project_id] || '—', stage: b.stage, estimator_id: b.estimator_id || null,
      sub_estimator_ids: (b.sub_estimators || []).map(s => s.estimator_id) }))
      .sort((a, b) => (b.bid_number || '').localeCompare(a.bid_number || '') || a.project.localeCompare(b.project)),
  };
}

// ── Recurrence (Outlook-style) ────────────────────────────────────────────────
const _D = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const _S = (dt) => dt.toISOString().slice(0, 10);
const _addDays = (dt, n) => new Date(dt.getTime() + n * 86400000);
const _daysInMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
function _nthWeekdayOfMonth(y, m, weekday, nth) {   // nth: 1..4, or -1 = last
  if (nth === -1) { const last = new Date(Date.UTC(y, m, _daysInMonth(y, m))); return _addDays(last, -((last.getUTCDay() - weekday + 7) % 7)); }
  const first = new Date(Date.UTC(y, m, 1));
  return _addDays(first, ((weekday - first.getUTCDay() + 7) % 7) + (nth - 1) * 7);
}
function normalizeRecur(r, dueDate) {
  if (!r || !r.freq || r.freq === 'none') return null;
  if (!['daily', 'weekly', 'monthly', 'yearly'].includes(r.freq)) throw new Error('Unknown repeat option');
  const base = _D(dueDate);
  const out = { freq: r.freq, interval: Math.max(1, Math.min(99, parseInt(r.interval, 10) || 1)), end: ['count', 'date'].includes(r.end) ? r.end : 'never' };
  if (out.freq === 'weekly') {
    const wd = [...new Set((r.weekdays || []).map(Number).filter(n => n >= 0 && n <= 6))].sort();
    out.weekdays = wd.length ? wd : [base.getUTCDay()];
  }
  if (out.freq === 'monthly') {
    out.month_mode = r.month_mode === 'nth_weekday' ? 'nth_weekday' : 'day';
    out.day = base.getUTCDate();
    out.weekday = base.getUTCDay();
    const nth = Math.ceil(base.getUTCDate() / 7);
    out.nth = (base.getUTCDate() + 7 > _daysInMonth(base.getUTCFullYear(), base.getUTCMonth()) && r.last_weekday) ? -1 : nth;
  }
  if (out.end === 'count') { out.count = Math.max(1, Math.min(500, parseInt(r.count, 10) || 1)); }
  if (out.end === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(r.until || '')) throw new Error('Pick an end date for the repeat'); out.until = r.until; }
  return out;
}
// The occurrence after `fromDate`; never lands in the past (a long-overdue item rolls forward to its next future slot).
function nextOccurrence(recur, fromDate, todayStr) {
  const step = (dateStr) => {
    const d = _D(dateStr);
    if (recur.freq === 'daily') return _S(_addDays(d, recur.interval));
    if (recur.freq === 'weekly') {
      const weekStart = (x) => _addDays(x, -x.getUTCDay()).getTime();
      for (let i = 1; i <= 7 * recur.interval + 7; i++) {
        const c = _addDays(d, i);
        const weeks = Math.round((weekStart(c) - weekStart(d)) / (7 * 86400000));
        if (recur.weekdays.includes(c.getUTCDay()) && weeks % recur.interval === 0) return _S(c);
      }
    }
    if (recur.freq === 'monthly') {
      const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + recur.interval;
      const y = Math.floor(total / 12), m = total % 12;
      if (recur.month_mode === 'nth_weekday') return _S(_nthWeekdayOfMonth(y, m, recur.weekday, recur.nth));
      return _S(new Date(Date.UTC(y, m, Math.min(recur.day, _daysInMonth(y, m)))));
    }
    if (recur.freq === 'yearly') {
      const y = d.getUTCFullYear() + recur.interval, m = d.getUTCMonth();
      return _S(new Date(Date.UTC(y, m, Math.min(d.getUTCDate(), _daysInMonth(y, m)))));
    }
    return null;
  };
  let next = step(fromDate);
  for (let i = 0; next && next < todayStr && i < 800; i++) next = step(next);
  return next;
}

async function createActionItem(data, actorId) {
  const M = getModels();
  const title = String(data.title || '').trim();
  if (!title) throw new Error('Describe the action item');
  if (title.length > 200) throw new Error('Keep the action item under 200 characters');
  // bid_id empty = a General action item (not tied to a bid).
  const bid = data.bid_id ? await M.Bid.findById(Number(data.bid_id)).lean() : null;
  if (data.bid_id && !bid) throw new Error('Pick a bid');
  const assigned = data.assigned_to ? Number(data.assigned_to) : (bid?.estimator_id || actorId || null);
  const id = await nextId('action_items');
  const recur = normalizeRecur(data.recur, data.due_date || ts().slice(0, 10));
  await M.ActionItem.create({ _id: id, bid_id: bid ? bid._id : null, title, assigned_to: assigned, created_by: actorId || null, due_date: data.due_date || (recur ? ts().slice(0, 10) : null), recur, series_id: recur ? id : null });
  return { id, bid_id: bid ? bid._id : null, assigned_to: assigned };
}

async function canTouchActionItem(item, actorId) {
  const M = getModels();
  const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
  const bid = await M.Bid.findById(item.bid_id).lean();
  return !!(actor?.is_admin || [item.assigned_to, item.created_by, bid?.estimator_id].includes(Number(actorId))
    || (bid?.sub_estimators || []).some(s => s.estimator_id === Number(actorId)));
}

// Edit title / due date / assignee / bid / repeat. Changes to the repeat apply to this item and the ones it creates next.
async function updateActionItem(id, data, actorId) {
  const M = getModels();
  const item = await M.ActionItem.findById(Number(id)).lean();
  if (!item) throw new Error('Action item not found');
  if (!(await canTouchActionItem(item, actorId))) throw new Error('Only the assignee, the creator, or the bid\'s estimator can edit this');
  if (item.fa_quote_id && ('bid_id' in data || 'assigned_to' in data)) throw new Error('This is a Potter quote request — change who it is assigned to from the quote request itself.');
  const upd = { updated_at: ts() };
  if ('title' in data) {
    const title = String(data.title || '').trim();
    if (!title) throw new Error('Describe the action item');
    if (title.length > 200) throw new Error('Keep the action item under 200 characters');
    upd.title = title;
  }
  if ('due_date' in data) upd.due_date = data.due_date || null;
  if ('assigned_to' in data) upd.assigned_to = data.assigned_to ? Number(data.assigned_to) : null;
  if ('bid_id' in data) {
    if (!data.bid_id) upd.bid_id = null;   // switched to General
    else {
      const bid = await M.Bid.findById(Number(data.bid_id)).lean();
      if (!bid) throw new Error('Pick a bid');
      upd.bid_id = bid._id;
    }
  }
  if ('recur' in data) {
    const recur = normalizeRecur(data.recur, (upd.due_date !== undefined ? upd.due_date : item.due_date) || ts().slice(0, 10));
    upd.recur = recur;
    upd.series_id = recur ? (item.series_id || item._id) : null;
  }
  await M.ActionItem.updateOne({ _id: item._id }, { $set: upd });
  return { id: item._id, assigned_changed: upd.assigned_to !== undefined && upd.assigned_to !== item.assigned_to ? upd.assigned_to : null };
}

async function setActionItemDone(id, done, actorId) {
  const M = getModels();
  const item = await M.ActionItem.findById(Number(id)).lean();
  if (!item) throw new Error('Action item not found');
  const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
  const bid = await M.Bid.findById(item.bid_id).lean();
  const allowed = actor?.is_admin || [item.assigned_to, item.created_by, bid?.estimator_id].includes(Number(actorId))
    || (bid?.sub_estimators || []).some(s => s.estimator_id === Number(actorId));
  if (!allowed) throw new Error('Only the assignee, the creator, or the bid\'s estimator can complete this');
  await M.ActionItem.updateOne({ _id: item._id }, { $set: done
    ? { status: 'done', completed_at: ts(), completed_by: actorId || null, updated_at: ts() }
    : { status: 'open', completed_at: null, completed_by: null, updated_at: ts() } });
  if (done && item.fa_quote_id) {
    const q = await M.FaQuote.findById(item.fa_quote_id).lean();
    if (q && q.status === 'requested') throw new Error('Enter the quote costs to complete this request.');
  }
  let next_id = null;
  if (done && item.status === 'open' && item.recur) {
    const r = item.recur, today = ts().slice(0, 10);
    const nextDue = nextOccurrence(r, item.due_date || today, today);
    const occ = (item.occurrence || 1) + 1;
    const ended = !nextDue || (r.end === 'count' && occ > r.count) || (r.end === 'date' && nextDue > r.until);
    const existing = item.next_id ? await M.ActionItem.findById(item.next_id).lean() : null;   // already spawned once (even if since completed) — don't spawn again
    if (!ended && !existing) {
      next_id = await nextId('action_items');
      await M.ActionItem.create({ _id: next_id, bid_id: item.bid_id, title: item.title, assigned_to: item.assigned_to, created_by: item.created_by, due_date: nextDue, recur: r, series_id: item.series_id || item._id, occurrence: occ });
      await M.ActionItem.updateOne({ _id: item._id }, { $set: { next_id } });
    }
  }
  return { id: item._id, status: done ? 'done' : 'open', was_open: item.status === 'open', next_id };
}

// Anyone on the team can comment on an action item (everyone can already read them).
async function addActionItemComment(id, text, actorId) {
  const M = getModels();
  const item = await M.ActionItem.findById(Number(id)).lean();
  if (!item) throw new Error('Action item not found');
  const t = String(text || '').trim();
  if (!t) throw new Error('Write a comment first');
  if (t.length > 2000) throw new Error('Keep comments under 2000 characters');
  await M.ActionItem.updateOne({ _id: item._id }, { $push: { comments: { author_id: Number(actorId) || null, text: t, at: ts() } }, $set: { updated_at: ts() } });
  return { id: item._id };
}

// ── Revise Bid requests ──────────────────────────────────────────────────────
async function createRevisionRequest(data, actorId) {
  const M = getModels();
  const bid = await loadBid(data.bid_id);
  if (!['submitted', 'not_awarded'].includes(bid.stage)) throw new Error('Only a bid that has already been submitted can be revised');
  const reason = String(data.reason || '').trim();
  if (!data.due_date) throw new Error('Enter the new due date');
  if (!reason) throw new Error('Enter the reason for repricing');
  if (await M.RevisionRequest.findOne({ bid_id: bid._id, status: 'pending' }).lean()) throw new Error('A revision is already waiting for approval on this bid');
  const id = await nextId('revision_requests');
  await M.RevisionRequest.create({ _id: id, bid_id: bid._id, requested_by: actorId || null, due_date: data.due_date, reason });
  return { id, bid_id: bid._id };
}
async function getRevisionRequests(status) {
  const M = getModels();
  const reqs = await M.RevisionRequest.find(status ? { status } : {}).sort({ created_at: -1 }).limit(200).lean();
  if (!reqs.length) return [];
  const bids = await M.Bid.find({ _id: { $in: reqs.map(r => r.bid_id) } }).lean();
  const projects = await M.Project.find({ _id: { $in: bids.map(b => b.project_id) } }).lean();
  const tm = teamMap(await M.TeamMember.find().lean());
  const bidBy = {}; bids.forEach(b => bidBy[b._id] = b);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  return reqs.map(r => { const b = bidBy[r.bid_id] || {}; return {
    id: r._id, bid_id: r.bid_id, project_id: b.project_id || null, project: pName[b.project_id] || '—', bid_number: b.bid_number || null,
    bid_stage: b.stage || null, current_due_date: b.due_date || null, estimate_amount: b.estimate_amount || null,
    due_date: r.due_date, reason: r.reason, status: r.status, requested_by: tm[r.requested_by] || null,
    estimator: tm[b.estimator_id] || null, created_at: r.created_at,
  }; });
}
// Approve = reactivate the same bid for a new round (people stay as they were); decline just closes the request.
async function decideRevisionRequest(id, approve, actorId) {
  const M = getModels();
  const r = await M.RevisionRequest.findById(Number(id)).lean();
  if (!r) throw new Error('Revision request not found');
  if (r.status !== 'pending') throw new Error('This request was already ' + r.status);
  if (approve) await reactivateBid(r.bid_id, { due_date: r.due_date }, actorId);
  await M.RevisionRequest.updateOne({ _id: r._id }, { $set: { status: approve ? 'approved' : 'declined', decided_by: actorId || null, decided_at: ts() } });
  return { id: r._id, bid_id: r.bid_id, status: approve ? 'approved' : 'declined' };
}

async function deleteActionItem(id, actorId) {
  const M = getModels();
  const item = await M.ActionItem.findById(Number(id)).lean();
  if (!item) throw new Error('Action item not found');
  const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
  if (!actor?.is_admin && item.created_by !== Number(actorId)) throw new Error('Only the creator or an admin can delete this');
  await M.ActionItem.deleteOne({ _id: item._id });
  return { id: item._id };
}

async function createPermit(data, actorId) {
  const M = getModels();
  const fields = permitFields(data, null);
  if (!fields.job_id && !fields.job_number_raw && !fields.job_name) throw new Error('Pick a job, or enter a job # / job name');
  if (fields.job_id) {
    const job = await M.Job.findById(fields.job_id).lean();
    if (!job) throw new Error('Job not found');
    if (!fields.job_number_raw) fields.job_number_raw = job.job_number || null;
    if (job.needs_permit == null) await M.Job.updateOne({ _id: job._id }, { $set: { needs_permit: true, updated_at: ts() } });
  }
  const id = await nextId('permits');
  await M.Permit.create({ _id: id, ...fields, status: fields.status || 'not_filed', source: 'app', created_by: actorId || null });
  return { id };
}
async function updatePermit(id, data) {
  const M = getModels();
  const existing = await loadPermit(id);
  const upd = permitFields(data, existing);
  upd.updated_at = ts();
  // Linking to a job that has no permit qualifier yet marks it as needing one.
  if (upd.job_id) {
    const job = await M.Job.findById(upd.job_id).lean();
    if (!job) throw new Error('Job not found');
    if (job.needs_permit == null) await M.Job.updateOne({ _id: job._id }, { $set: { needs_permit: true, updated_at: ts() } });
  }
  await M.Permit.updateOne({ _id: existing._id }, { $set: upd });
  return { id: existing._id };
}
async function addPermitUpdate(id, text, actorName) {
  const M = getModels();
  if (!text || !String(text).trim()) throw new Error('Update text is required');
  const existing = await loadPermit(id);
  await M.Permit.updateOne({ _id: existing._id }, { $push: { updates: { date: today(), text: String(text).trim(), by: actorName || null } }, $set: { updated_at: ts() } });
  return { id: existing._id };
}
// One-tap status changes for the Permits page (per Pat's workflow — no edit
// form needed to mark a permit filed / approved / picked up). Each one sets
// the right fields AND writes a dated timeline entry, so the Wednesday
// report shows what changed without anyone typing it.
async function permitAction(id, data, actorName) {
  const M = getModels();
  const p = await loadPermit(id);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(data.date || '') ? data.date : today();
  const note = data.note && String(data.note).trim() ? String(data.note).trim() : null;
  const set = { updated_at: ts() };
  let text;
  switch (data.action) {
    case 'filed':
      set.status = 'filed'; set.date_filed = date;
      if (data.permit_number && String(data.permit_number).trim()) set.permit_number = String(data.permit_number).trim();
      text = `Permit filed${set.permit_number ? ' (' + set.permit_number + ')' : ''}`; break;
    case 'corrections':
      set.status = 'corrections'; text = 'L&I corrections needed'; break;
    case 'resubmitted':
      set.status = 'filed'; text = 'Corrections resubmitted to L&I'; break;
    case 'approved':
      set.status = 'approved'; set.approved_for_pickup = true; text = 'Approved — ready for pickup'; break;
    case 'picked_up':
      set.status = 'picked_up'; set.approved_for_pickup = true; set.date_picked_up = date; text = 'Permit picked up'; break;
    case 'closed':
      set.status = 'closed'; text = 'Closed out'; break;
    case 'withdrawn':
      set.status = 'withdrawn'; text = 'Permit withdrawn'; break;
    case 'reopen':
      set.status = p.date_picked_up ? 'picked_up' : (p.date_filed ? 'filed' : 'not_filed'); text = 'Reopened'; break;
    case 'note':
      if (!note) throw new Error('Type a note first');
      await M.Permit.updateOne({ _id: p._id }, { $push: { updates: { date, text: note, by: actorName || null } }, $set: { updated_at: ts() } });
      return { id: p._id, text: `Note: ${note}` };
    default: throw new Error('Unknown permit action');
  }
  const entry = { date, text: note ? `${text} — ${note}` : text, by: actorName || null };
  await M.Permit.updateOne({ _id: p._id }, { $set: set, $push: { updates: entry } });
  return { id: p._id, status: set.status, text: entry.text };
}
// Permits filed (or sent back for corrections) 21+ days ago and not yet
// approved — the "nudge" list. A permit is only re-listed once a week after
// it has been nudged, so the reminder doesn't repeat daily.
const PERMIT_STALE_DAYS = 21;
async function getStalePermits() {
  const M = getModels();
  const [permits, jobs, projects] = await Promise.all([M.Permit.find({ status: { $in: ['filed', 'corrections'] } }).lean(), M.Job.find().lean(), M.Project.find().lean()]);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const daysSince = d => Math.round((Date.now() - new Date(d + 'T12:00:00').getTime()) / 86400000);
  return permits.filter(p => p.date_filed && daysSince(p.date_filed) >= PERMIT_STALE_DAYS && (!p.last_nudged_at || daysSince(p.last_nudged_at) >= 7))
    .map(p => ({ id: p._id, job_number: jobById[p.job_id]?.job_number || p.job_number_raw, job_name: p.job_name || (jobById[p.job_id] ? pName[jobById[p.job_id].project_id] : null),
      permit_number: p.permit_number, status: p.status, date_filed: p.date_filed, days_open: daysSince(p.date_filed) }))
    .sort((a, b) => b.days_open - a.days_open);
}
async function markPermitsNudged(ids) {
  await getModels().Permit.updateMany({ _id: { $in: ids } }, { $set: { last_nudged_at: today() } });
}
async function deletePermit(id) {
  await getModels().Permit.deleteOne({ _id: Number(id) });
  return { ok: true };
}

// ── Change Orders ─────────────────────────────────────────────────────────────
// Shared lookup for CO event payloads — project name + job # via the CO's Job.
async function _coEventContext(M, co) {
  const job = await M.Job.findById(co.job_id).lean();
  if (!job) return { project_id: null, project_name: null, job_number: null };
  const proj = await M.Project.findById(job.project_id).lean();
  return { project_id: job.project_id, project_name: proj?.name || null, job_number: job.job_number || null };
}

// ── CO request pipeline — mirrors the Bid Opportunity → Queue → Start flow ──
// A CO request starts life exactly like a lightweight opportunity: just the
// 4 fields someone actually knows up front (Job, CO #, description, due
// date). It shows up mixed into the Bid Opportunities and Queue pages
// (getBidList) rather than its own dedicated page, per how the team
// actually wants to work this — approve it, it moves to the Queue, then
// "Start" collects the rest (estimator, start date) and promotes it to a
// real 'active_co', identical in every way to one created directly via
// createChangeOrder.
// ── RFC PDF import ───────────────────────────────────────────────────────────
// Read a PM's filled-out RFC PDF and suggest the request's fields + which job it is for.
// Writes nothing — the user reviews/corrects in the form, which then calls createCoRequest.
async function previewRfcPdf(buffer) {
  const M = getModels();
  const r = await require('./rfc-pdf').readRfcPdf(buffer);
  const s = r.suggested;
  let job = null, how = null;
  if (s.job_number) {
    job = await M.Job.findOne({ job_number: permitJobNumber(s.job_number) }).lean();
    if (!job) job = await M.Job.findOne({ job_number: s.job_number }).lean();
    if (job) how = 'job number';
  }
  if (!job && s.project_name) {
    const esc = s.project_name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const projects = await M.Project.find({ name: new RegExp('^' + esc + '$', 'i') }).lean();
    const jobs = projects.length ? await M.Job.find({ project_id: { $in: projects.map(p => p._id) } }).lean() : [];
    if (jobs.length === 1) { job = jobs[0]; how = 'project name'; }
  }
  return { ...r, job_id: job ? job._id : null, job_match: how };
}
async function savePdfAttachment(filename, base64, actorId) {
  const M = getModels();
  const buf = Buffer.from(String(base64 || ''), 'base64');
  if (buf.slice(0, 4).toString() !== '%PDF') throw new Error('The attached file is not a PDF');
  if (buf.length > 10 * 1024 * 1024) throw new Error('The PDF is over 10 MB');
  const id = await nextId('attachments');
  await M.Attachment.create({ _id: id, filename: String(filename || 'rfc.pdf').slice(0, 150), content_type: 'application/pdf', size: buf.length, data: buf, created_by: actorId || null });
  return id;
}
// Any supporting file on a change order: marked-up drawings, sketches, scopes,
// material lists, emails. Stored in Mongo like the RFC PDF (10 MB each).
const CO_ATTACH_TYPES = /\.(pdf|png|jpe?g|gif|webp|heic|tiff?|docx?|xlsx?|xlsm|csv|txt|msg|eml|dwg|dxf|zip)$/i;
async function addCoAttachment(coId, { filename, content_type, base64 }, actorId) {
  const M = getModels();
  const co = await M.ChangeOrder.findById(Number(coId)).lean();
  if (!co) throw new Error('Change order not found');
  const name = String(filename || '').trim().slice(0, 150);
  if (!name || !CO_ATTACH_TYPES.test(name)) throw new Error('That file type is not allowed. Use PDF, images, Word, Excel, Outlook email (.msg/.eml), text, CAD or zip.');
  const buf = Buffer.from(String(base64 || ''), 'base64');
  if (!buf.length) throw new Error('The file is empty');
  if (buf.length > 10 * 1024 * 1024) throw new Error(`${name} is over 10 MB`);
  if ((co.attachment_ids || []).length >= 25) throw new Error('A change order can hold at most 25 attachments');
  const id = await nextId('attachments');
  await M.Attachment.create({ _id: id, filename: name, content_type: String(content_type || 'application/octet-stream').slice(0, 100), size: buf.length, data: buf, created_by: actorId || null });
  await M.ChangeOrder.updateOne({ _id: co._id }, { $push: { attachment_ids: id } });
  return { id, filename: name };
}
async function removeCoAttachment(coId, attachmentId, actorId, isAdmin) {
  const M = getModels();
  const aid = Number(attachmentId);
  const co = await M.ChangeOrder.findById(Number(coId)).lean();
  if (!co || !(co.attachment_ids || []).includes(aid)) throw new Error('Attachment not found on this change order');
  const a = await M.Attachment.findById(aid).select('created_by').lean();
  if (!isAdmin && a?.created_by !== actorId) throw new Error('Only the person who added it or an admin can remove it');
  await M.ChangeOrder.updateOne({ _id: co._id }, { $pull: { attachment_ids: aid } });
  await M.Attachment.deleteOne({ _id: aid });
  return { ok: true };
}
async function getAttachment(id) {
  return getModels().Attachment.findById(Number(id)).lean();
}
// { co id -> {id, filename} } for the CO rows that came from a PDF
async function sourcePdfMap(cos) {
  const ids = [...new Set(cos.flatMap(c => [c.source_pdf_id, ...(c.attachment_ids || [])]).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await getModels().Attachment.find({ _id: { $in: ids } }).select('_id filename content_type size created_by created_at').lean();
  const by = {}; rows.forEach(a => by[a._id] = { id: a._id, filename: a.filename, content_type: a.content_type, size: a.size, created_by: a.created_by, created_at: a.created_at });
  return by;
}

async function createCoRequest(data, actorId) {
  const M = getModels();
  const job = await M.Job.findById(Number(data.job_id)).lean();
  if (!job) throw new Error('A change order cannot exist without a Job');
  require_(data, ['co_number', 'name', 'due_date']);
  const pdfId = data.pdf_base64 ? await savePdfAttachment(data.pdf_filename, data.pdf_base64, actorId) : null;
  const coId = await nextId('change_orders');
  await M.ChangeOrder.create({
    _id: coId, job_id: job._id, stage: 'co_request', source_pdf_id: pdfId,
    co_number: data.co_number, name: data.name, due_date: data.due_date,
    notes: data.notes || null,
  });
  const proj = await M.Project.findById(job.project_id).lean();
  await events.safeEmit('co.created', {
    project_id: job.project_id, job_id: job._id, co_id: coId, actor_id: actorId || null,
    payload: { co_number: data.co_number, name: data.name, project_name: proj?.name || null, job_number: job.job_number || null },
  });
  return { co_id: coId };
}
// assignment: optional { estimator_id, pm_id } — estimator lives on the CO
// itself; PM is a per-Job concept (shared across every CO on that job, same
// as a bid's awarded Job), so pm_id sets Job.pm_id rather than adding a
// second PM field to ChangeOrder.
async function approveCoRequest(id, actorId, assignment) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.stage !== 'co_request') throw new Error(`Cannot approve from stage '${co.stage}'`);
  if (co.approved_to_co) throw new Error('Already approved');
  const upd = { approved_to_co: 1, approved_to_co_at: today(), updated_at: ts() };
  if (assignment?.estimator_id) upd.estimator_id = Number(assignment.estimator_id);
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: upd });
  if (assignment?.pm_id) await M.Job.updateOne({ _id: co.job_id }, { $set: { pm_id: Number(assignment.pm_id), updated_at: ts() } });
  return { co_id: co._id };
}
async function unapproveCoRequest(id) {
  const M = getModels();
  const co = await loadCO(id);
  if (!co.approved_to_co) throw new Error('Not currently approved');
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: { approved_to_co: 0, approved_to_co_at: null, updated_at: ts() } });
  return { co_id: co._id };
}
// Mirrors startBid: reachable regardless of approved_to_co (the frontend
// only surfaces the button once approved, same as Start Bid only showing
// from the Queue page — but nothing here hard-requires it, matching Bid).
async function startCoRequest(id, data, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.stage !== 'co_request') throw new Error(`Cannot start from stage '${co.stage}'`);
  require_(data, ['start_date']);
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: 'active_co', start_date: data.start_date,
    estimator_id: data.estimator_id ? Number(data.estimator_id) : null,
    notes: data.notes || null, updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: 'co_request', to: 'active_co', project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id };
}

async function createChangeOrder(jobId, data, actorId) {
  const M = getModels();
  const job = await M.Job.findById(Number(jobId)).lean();
  if (!job) throw new Error('A change order cannot exist without a Job');
  require_(data, ['co_number', 'name', 'due_date', 'start_date']);
  const coId = await nextId('change_orders');
  await M.ChangeOrder.create({
    _id: coId, job_id: job._id, stage: 'active_co',
    co_number: data.co_number, name: data.name,
    due_date: data.due_date, start_date: data.start_date,
    estimator_id: data.estimator_id ? Number(data.estimator_id) : null,
    notes: data.notes || null,
  });
  const proj = await M.Project.findById(job.project_id).lean();
  await events.safeEmit('co.created', {
    project_id: job.project_id, job_id: job._id, co_id: coId, actor_id: actorId || null,
    payload: { co_number: data.co_number, name: data.name, project_name: proj?.name || null, job_number: job.job_number || null },
  });
  return { co_id: coId };
}

async function submitCO(id, data, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.stage !== 'active_co') throw new Error(`Cannot submit CO from stage '${co.stage}'`);
  require_(data, ['estimate_amount', 'date_submitted', 'approved_by']);
  requireNonZeroAmount(data.estimate_amount);
  const s = await getSettings();
  const next = addWorkingDays(data.date_submitted, s.fu_initial_days);
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: 'submitted_co', was_submitted: 1,
    estimate_amount: Number(data.estimate_amount),
    date_submitted: data.date_submitted, approved_by: data.approved_by,
    next_followup_date: next, updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: 'active_co', to: 'submitted_co', amount: Number(data.estimate_amount), project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id, next_followup_date: next };
}

async function approveCO(id, data, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.stage !== 'submitted_co') throw new Error(`Cannot approve CO from stage '${co.stage}'`);
  require_(data, ['approval_date']);
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: 'approved', approval_date: data.approval_date,
    next_followup_date: null, updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: 'submitted_co', to: 'approved', amount: co.estimate_amount, project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id };
}

async function notApproveCO(id, data, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.stage !== 'submitted_co') throw new Error(`Cannot mark not-approved from stage '${co.stage}'`);
  require_(data, ['date_not_approved']);
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: 'not_approved', date_not_approved: data.date_not_approved,
    not_approved_notes: data.not_approved_notes || null,
    next_followup_date: null, updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: 'submitted_co', to: 'not_approved', amount: co.estimate_amount, project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id };
}

async function voidCO(id, data, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (!['co_request', 'active_co', 'submitted_co'].includes(co.stage)) throw new Error(`Cannot void CO from stage '${co.stage}'`);
  require_(data, ['void_reason']);
  const fromStage = co.stage;
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: 'voided', void_reason: data.void_reason,
    next_followup_date: null, updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: fromStage, to: 'voided', amount: co.estimate_amount, project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id };
}

// Reopen: voided/not_approved → submitted_co if previously submitted, else active_co.
// Anyone can reopen (per spec Q2). Timer restarts when returning to submitted_co.
async function reopenCO(id, actorId) {
  const M = getModels();
  const co = await loadCO(id);
  if (!['voided', 'not_approved'].includes(co.stage)) throw new Error(`Cannot reopen CO from stage '${co.stage}'`);
  const fromStage = co.stage;
  const target = co.was_submitted ? 'submitted_co' : 'active_co';
  const s = await getSettings();
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: {
    stage: target,
    void_reason: null, date_not_approved: null, not_approved_notes: null,
    next_followup_date: target === 'submitted_co' ? addWorkingDays(today(), s.fu_recurring_days) : null,
    updated_at: ts(),
  }});
  const ctx = await _coEventContext(M, co);
  await events.safeEmit('co.stage_changed', {
    project_id: ctx.project_id, job_id: co.job_id, co_id: co._id, actor_id: actorId || null,
    payload: { co_number: co.co_number, from: fromStage, to: target, amount: co.estimate_amount, project_name: ctx.project_name, job_number: ctx.job_number },
  });
  return { co_id: co._id, stage: target };
}

// Revise a change order — scope/pricing changes on a CO happen constantly
// (same idea as a bid revision/re-bid), so rather than editing history in
// place, create a new CO under the same job carrying forward whatever
// wasn't explicitly changed, and mark the old one superseded (hidden from
// active lists, same as a superseded bid, but still visible — dimmed — in
// the project hierarchy for history). Not allowed on an already-superseded
// or voided CO (revise a voided CO by reopening it first).
async function reviseCO(id, data) {
  const M = getModels();
  const co = await loadCO(id);
  if (co.superseded) throw new Error('This CO has already been revised — find the newer version instead.');
  if (co.stage === 'voided') throw new Error("Can't revise a voided CO — reopen it first if it's coming back.");
  const newId = await nextId('change_orders');
  await M.ChangeOrder.create({
    _id: newId, job_id: co.job_id, stage: 'active_co',
    co_number: data.co_number || co.co_number,
    name: data.name || co.name,
    due_date: data.due_date || co.due_date,
    start_date: data.start_date || co.start_date,
    estimator_id: data.estimator_id ? Number(data.estimator_id) : co.estimator_id,
    notes: data.notes || null,
  });
  await M.ChangeOrder.updateOne({ _id: co._id }, { $set: { superseded: 1, next_followup_date: null, updated_at: ts() } });
  return { co_id: newId, job_id: co.job_id };
}

// ═══════════════════════════════════════════════════════════════════════════
// DATA HEALTH — buckets the dataset's quality issues so cleanup is a punch-list
// ═══════════════════════════════════════════════════════════════════════════
function _norm(v) {
  return String(v || '').toLowerCase().replace(/[.']/g, '').replace(/[,"&\/()-]/g, ' ')
    .replace(/\b(inc|llc|llp|lp|corp|co|company|group|construction|builders|contracting|contractors)\b/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/\b([a-z]) (?=[a-z]\b)/g, '$1');
}
function _lev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  const prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { let diag = prev[0]; prev[0] = i; for (let j = 1; j <= n; j++) { const t = prev[j]; prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1)); diag = t; } }
  return prev[n];
}
// Cluster items ({id,name,key,...}) that are the same/typo/prefix of each other.
// `ignore` is a Set of "minId:maxId" pairs that must never be clustered together.
// `opts.firstWordMatch` additionally clusters when one whole normalized name
// IS the first word of the other (e.g. "Gilbane, Inc" normalizes to the bare
// word "gilbane", which is the first word of "Gilbane Building Company"'s
// "gilbane building" — at 7 chars the plain prefix/typo checks below, which
// require 8-10 chars to avoid false positives, miss it). Deliberately
// requires the SHORTER side to be nothing but that one word — a name with
// its own extra words (e.g. "Philadelphia Museum of Art" vs "Philadelphia
// Parking Authority") won't match just because they share a common opening
// word. Opt-in only for company matching: turning this on for contacts
// would false-positive on any two people who share a first name.
function _clusterSimilar(items, ignore, opts = {}) {
  const parent = items.map((_, i) => i);
  const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { parent[find(a)] = find(b); };
  const words = (k) => (k || '').split(' ').filter(Boolean);
  // Default minimum (5) exists so a generic short word doesn't false-match
  // across unrelated records. Company names routinely ARE short — real
  // abbreviations like "D&R", "RC", "DPR" — so callers matching companies
  // pass a lower bareWordMinLength (see the dupCompanies call site); this
  // stays 5 for anything that doesn't opt in, e.g. project names.
  const bareWordMinLength = opts.bareWordMinLength || 5;
  const bareVsFirstWord = (shortWords, longWords) =>
    shortWords.length === 1 && shortWords[0].length >= bareWordMinLength && longWords.length > 1 && longWords[0] === shortWords[0];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i].key, b = items[j].key; if (!a || !b) continue;
    const same = a === b;
    const prefix = a.length >= 10 && b.length >= 10 && (a.startsWith(b) || b.startsWith(a));
    const typo = a.length >= 8 && b.length >= 8 && Math.abs(a.length - b.length) <= 2 && _lev(a, b) <= 1;
    let wordMatch = false;
    if (opts.firstWordMatch) {
      const wa = words(a), wb = words(b);
      wordMatch = bareVsFirstWord(wa, wb) || bareVsFirstWord(wb, wa);
    }
    if (!(same || prefix || typo || wordMatch)) continue;
    if (ignore && ignore.has(Math.min(items[i].id, items[j].id) + ':' + Math.max(items[i].id, items[j].id))) continue;
    union(i, j);
  }
  const groups = {};
  items.forEach((it, i) => { const r = find(i); (groups[r] = groups[r] || []).push(it); });
  return Object.values(groups).filter(g => g.length > 1).sort((a, b) => b.length - a.length);
}

// ── Bid list for a stage (working views) ──────────────────────────────────────
// ── Global search — across Bids AND Change Orders, all stages ────────────────
// Unlike v1 (which only regex-matched Bid.project_name/bid_number/customer/
// job_number, since those were the only fields it had), v2 can match on the
// real entities: Company name (via BidCustomer), Job #, and CO # — no more
// free-text customer guessing. Contact search is added once the Contacts UI
// exists (v1 parity item, tracked separately).
async function getSearchResults(q) {
  const M = getModels();
  const needle = String(q || '').trim().toLowerCase();
  if (needle.length < 2) return { bids: [], change_orders: [], jobs: [] };

  const [bids, cos, jobs, projects, companies, members, bidCustomers] = await Promise.all([
    M.Bid.find({ superseded: { $ne: 1 } }).lean(),
    M.ChangeOrder.find().lean(),
    M.Job.find().lean(),
    M.Project.find().lean(),
    M.Company.find().lean(),
    M.TeamMember.find().lean(),
    M.BidCustomer.find().lean(),
  ]);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  // Site address (street/city/state/zip + freeform location) so a bid can be found by address before a job # exists.
  const pAddr = {}; projects.forEach(p => { pAddr[p._id] = [p.street, p.city, p.state, p.zip, p.location].filter(Boolean).join(', '); });
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const jobByBid = {}; jobs.forEach(j => { if (j.winning_bid_id) jobByBid[j.winning_bid_id] = j; });
  const tm = teamMap(members);
  const custByBid = {}; bidCustomers.forEach(bc => (custByBid[bc.bid_id] = custByBid[bc.bid_id] || []).push(coName[bc.company_id]));
  const hit = (...fields) => fields.some(f => f && String(f).toLowerCase().includes(needle));

  const matchedBids = bids
    .filter(b => hit(pName[b.project_id], pAddr[b.project_id], b.bid_number, jobByBid[b._id]?.job_number, ...(custByBid[b._id] || [])))
    .map(b => ({
      id: b._id, project_id: b.project_id, project: pName[b.project_id] || '—', address: pAddr[b.project_id] || null,
      bid_number: b.bid_number, stage: b.stage,
      // Not every bid has a Job yet (only once awarded) — null until then,
      // same as everywhere else a job # shows up before/after award.
      job_number: jobByBid[b._id]?.job_number || null,
      estimator: tm[b.estimator_id] || null, salesperson: tm[b.salesperson_id] || null,
      customers: [...new Set((custByBid[b._id] || []).filter(Boolean))],
      estimate_amount: b.estimate_amount, due_date: b.due_date, next_followup_date: b.next_followup_date,
      // Vendor-facing due date for RFQs — 1 working day before OUR due date
      // (skipping weekends/holidays same as follow-up scheduling) so there's
      // time to actually work vendor quotes into the bid before it's due.
      vendor_due_date: b.due_date ? addWorkingDays(b.due_date, -1) : null,
    }));

  const matchedCos = cos
    .filter(c => !c.superseded)
    .filter(c => { const j = jobById[c.job_id]; return hit(c.co_number, c.name, j?.job_number, j ? pName[j.project_id] : null, j ? pAddr[j.project_id] : null); })
    .map(c => {
      const job = jobById[c.job_id];
      return {
        id: c._id, co_number: c.co_number, name: c.name, stage: c.stage,
        project: job ? (pName[job.project_id] || '—') : '—', project_id: job ? job.project_id : null,
        job_number: job ? job.job_number : null,
        estimator: tm[c.estimator_id] || null, salesperson: job?.pm_id ? (tm[job.pm_id] || null) : null,
        due_date: c.due_date,
        estimate_amount: c.estimate_amount, next_followup_date: c.next_followup_date,
      };
    });

  // Jobs, as their own result — a job # search (e.g. "34001") previously
  // only ever surfaced its change orders, not the job itself, so there was
  // no way to pick "the job" when no CO happened to match too (or attach
  // to the job rather than one specific CO on it). Every Job matches, not
  // just legacy ones — job_number is the thing people actually search by.
  const matchedJobs = jobs
    .filter(j => hit(j.job_number, pName[j.project_id], pAddr[j.project_id]))
    .map(j => ({
      id: j._id, job_number: j.job_number, project: pName[j.project_id] || '—', project_id: j.project_id,
      pm: tm[j.pm_id] || null,
    }));

  return { bids: matchedBids, change_orders: matchedCos, jobs: matchedJobs };
}

async function getBidList(stage) {
  const M = getModels();
  // 'queue' is a view onto 'opportunity' rows that have been approved to
  // move forward, not a real stage in the bid state machine — approving one
  // pulls it out of the plain Opportunities list (below) and into this one.
  // 'closed'/'incomplete' are both the real 'closed' stage, split by whether
  // a bid # was ever assigned — a bid closed before Start Bid was never more
  // than a declined opportunity; one closed after already had a bid # (real
  // estimating work in flight) is a dropped/incomplete bid, not just a
  // declined opportunity. Same distinction reactivateBid() already uses to
  // decide where "Reactivate" sends it back to.
  const filter = stage === 'queue' ? { stage: 'opportunity', approved_to_bid: true, superseded: { $ne: 1 } }
    : stage === 'opportunity' ? { stage, approved_to_bid: { $ne: true }, superseded: { $ne: 1 } }
    : stage === 'closed' ? { stage: 'closed', bid_number: null, superseded: { $ne: 1 } }
    : stage === 'incomplete' ? { stage: 'closed', bid_number: { $ne: null }, superseded: { $ne: 1 } }
    : { stage, superseded: { $ne: 1 } };
  const bids = await M.Bid.find(filter).sort({ due_date: 1, _id: 1 }).lean();
  const ids = bids.map(b => b._id);
  // Awarded bids also want their Job's number/PM surfaced — that's exactly
  // the data-cleanup gap (missing job # / PM assignment) an "all awarded
  // bids" view exists to catch, so join it only for that stage rather than
  // adding the cost to every other list.
  const [projects, companies, members, bidCustomers, jobs, currentSubs] = await Promise.all([
    M.Project.find().lean(), M.Company.find().lean(), M.TeamMember.find().lean(), M.BidCustomer.find({ bid_id: { $in: ids } }).lean(),
    stage === 'awarded' ? M.Job.find({ winning_bid_id: { $in: ids } }).lean() : Promise.resolve([]),
    // Current submissions for these bids — feeds both the 🔥 awaiting-PO
    // badge (only 'submitted' bids can have one) and each bid's per-customer
    // salespeople (see salesIndex), so a salesperson assigned only on one
    // customer's submission still sees the bid in their lists.
    M.BidSubmission.find({ bid_id: { $in: ids }, is_current: 1 }).lean(),
  ]);
  const salesIdx = salesIndex(currentSubs);
  const pName = {}; const pSize = {}; const pType = {}; const pOnHold = {};
  projects.forEach(p => { pName[p._id] = p.name; pSize[p._id] = p.size_bucket; pType[p._id] = p.type_of_work; pOnHold[p._id] = !!p.on_hold; });
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const tm = teamMap(members);
  const awaitingPoBids = new Set(stage === 'submitted' ? currentSubs.filter(s => s.awaiting_po).map(s => s.bid_id) : []);
  const custByBid = {}; bidCustomers.forEach(bc => (custByBid[bc.bid_id] = custByBid[bc.bid_id] || []).push(coName[bc.company_id]));
  const jobByBid = {}; jobs.forEach(j => { if (j.winning_bid_id) jobByBid[j.winning_bid_id] = j; });
  const rows = bids.map(b => {
    const job = jobByBid[b._id];
    return {
      type: 'bid',
      id: b._id, project_id: b.project_id, project: pName[b.project_id] || '—', size_bucket: pSize[b.project_id] || null,
      type_of_work: pType[b.project_id] || null, project_on_hold: !!pOnHold[b.project_id],
      bid_number: b.bid_number, stage: b.stage, drawing_stage: b.drawing_stage,
      estimator: tm[b.estimator_id] || null, salesperson: tm[b.salesperson_id] || null, apm: tm[b.apm_id] || null,
      // Everyone who's the salesperson on this bid or on any current customer
      // submission (the single `salesperson` above is just the bid default).
      salespeople: [...salesIds(b, salesIdx)].map(id => tm[id]).filter(Boolean),
      owner: tm[b.owner_id] || null, source: b.source, who_will_bid: b.who_will_bid || null, is_budget: !!b.is_budget,
      sub_estimators: (b.sub_estimators || []).map(s => ({ ...(tm[s.estimator_id] || {}), scope: s.scope })),
      customers: [...new Set((custByBid[b._id] || []).filter(Boolean))],
      date_received: b.date_received, date_invited: b.date_invited || null, due_date: b.due_date, due_time: b.due_time,
      rfi_due_date: b.rfi_due_date, rfi_due_time: b.rfi_due_time, folder_url: b.folder_url,
      certified_payroll: b.certified_payroll == null ? null : !!b.certified_payroll,
      tax_exempt: b.tax_exempt == null ? null : !!b.tax_exempt,
      approved_to_bid: !!b.approved_to_bid, approved_to_bid_at: b.approved_to_bid_at,
      walkthroughs: (b.walkthroughs || []).map(w => ({
        id: w._id, date: w.date, time: w.time,
        assignees: (w.assignees || []).map(a => ({ ...(tm[a.member_id] || { id: a.member_id }), rsvp: a.rsvp })),
      })),
      estimate_amount: b.estimate_amount, date_submitted: b.date_submitted, next_followup_date: b.next_followup_date,
      awaiting_po: awaitingPoBids.has(b._id),
      award_date: b.award_date, awarded_company: b.awarded_company_id ? coName[b.awarded_company_id] : null,
      // Before award there's no Job yet, so fall back to the bid's own early
      // pm_id (set at Approve to Bid) — once a Job exists, its own pm_id
      // (which may have been changed at award) is authoritative.
      job_number: job ? job.job_number : null, pm: job?.pm_id ? tm[job.pm_id] : (b.pm_id ? tm[b.pm_id] : null),
      closed_date: b.closed_date, closed_approved_by: b.closed_approved_by, close_reason: b.close_reason,
      date_not_awarded: b.date_not_awarded, not_awarded_notes: b.not_awarded_notes,
    };
  });

  // CO requests live mixed into the same Bid Opportunities/Queue pages, per
  // how the team actually wants to work them — not a real Bid, just shown
  // alongside with a 🔧 tag so it isn't confused for one. Only relevant to
  // these two stages; every other bid-list stage is untouched.
  if (stage === 'opportunity' || stage === 'queue') {
    const coFilter = stage === 'queue' ? { stage: 'co_request', approved_to_co: true, superseded: { $ne: 1 } }
      : { stage: 'co_request', approved_to_co: { $ne: true }, superseded: { $ne: 1 } };
    const coRequests = await M.ChangeOrder.find(coFilter).sort({ due_date: 1, _id: 1 }).lean();
    if (coRequests.length) {
      const jobs2 = await M.Job.find({ _id: { $in: [...new Set(coRequests.map(c => c.job_id))] } }).lean();
      const jobById2 = {}; jobs2.forEach(j => jobById2[j._id] = j);
      const srcPdfList = await sourcePdfMap(coRequests);
      coRequests.forEach(c => {
        const job = jobById2[c.job_id];
        rows.push({
          type: 'co',
          id: c._id, project_id: job?.project_id || null, project: job ? (pName[job.project_id] || '—') : '—',
          project_on_hold: job ? !!pOnHold[job.project_id] : false,
          size_bucket: null, type_of_work: null, drawing_stage: null,
          co_number: c.co_number, name: c.name, stage: c.stage, notes: c.notes,
          source_pdf: c.source_pdf_id ? (srcPdfList[c.source_pdf_id] || null) : null,
          attachments: (c.attachment_ids || []).map(id => srcPdfList[id]).filter(Boolean),
          job_number: job?.job_number || null,
          estimator: tm[c.estimator_id] || null, salesperson: null, apm: null, pm: job?.pm_id ? (tm[job.pm_id] || null) : null,
          customers: [], sub_estimators: [], walkthroughs: [],
          due_date: c.due_date, due_time: null,
          approved_to_co: !!c.approved_to_co, approved_to_co_at: c.approved_to_co_at,
        });
      });
      rows.sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999') || a.id - b.id);
    }
  }
  return rows;
}

// ── Change order list for a stage ─────────────────────────────────────────────
async function getCoList(stage) {
  const M = getModels();
  // A voided CO lives in the same "not approved" list as one the customer
  // explicitly rejected — both are a dead end for that CO, just a different
  // reason, and splitting them into a 4th sidebar page wasn't worth it.
  const filter = stage === 'not_approved' ? { stage: { $in: ['not_approved', 'voided'] }, superseded: { $ne: 1 } }
    : stage ? { stage, superseded: { $ne: 1 } } : { stage: { $in: ['active_co', 'submitted_co'] }, superseded: { $ne: 1 } };
  const cos = await M.ChangeOrder.find(filter).sort({ due_date: 1, _id: 1 }).lean();
  const [jobs, projects, members] = await Promise.all([M.Job.find().lean(), M.Project.find().lean(), M.TeamMember.find().lean()]);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const pName = {}; const pOnHold = {}; projects.forEach(p => { pName[p._id] = p.name; pOnHold[p._id] = !!p.on_hold; });
  const tm = teamMap(members);
  return cos.map(c => {
    const job = jobById[c.job_id];
    return {
      id: c._id, co_number: c.co_number, name: c.name, stage: c.stage,
      project: job ? (pName[job.project_id] || '—') : '—', project_id: job ? job.project_id : null,
      project_on_hold: job ? !!pOnHold[job.project_id] : false,
      job_number: job ? job.job_number : null,
      estimator: tm[c.estimator_id] || null,
      // The job's PM owns CO follow-up (same role a bid's salesperson plays
      // for bid follow-up) — surfaced under the same key so the frontend can
      // treat "who follows up" consistently across bids and COs.
      salesperson: job?.pm_id ? (tm[job.pm_id] || null) : null,
      due_date: c.due_date,
      estimate_amount: c.estimate_amount, date_submitted: c.date_submitted, next_followup_date: c.next_followup_date,
      approval_date: c.approval_date, void_reason: c.void_reason, not_approved_notes: c.not_approved_notes,
    };
  });
}

// ── Dashboard rollups (v2) ────────────────────────────────────────────────────
// ── Weekly Digest — replaces the Monday status meeting ────────────────────────
// Same shape v1's getDigest() produced (so mailer.js's emailDigest template
// works unchanged) plus two v2-only sections (coDueSoon/coOverdueFollowups)
// since v2 splits Change Orders into their own collection instead of folding
// them into Bid rows. Overdue follow-ups intentionally stay LAST in both the
// web and email versions (a prior, explicit ask — don't bury the good news
// under the bad news at the top).
async function getDigest() {
  const M = getModels();
  const todayStr = today();
  const weekAgo = addDays(todayStr, -7);
  const twoWeeksAgo = addDays(todayStr, -14);
  const thirtyAgo = addDays(todayStr, -30);
  const monthAhead = addDays(todayStr, 30);
  const twoWeeksAhead = addDays(todayStr, 14);
  const yearStart = todayStr.slice(0, 4) + '-01-01';
  const CLOSED = ['awarded', 'not_awarded', 'closed'];

  const [bids, cos, jobs, projects, companies, members, bidCustomers, currentSubsAll] = await Promise.all([
    M.Bid.find({ superseded: { $ne: 1 } }).lean(),
    M.ChangeOrder.find({ superseded: { $ne: 1 } }).lean(),
    M.Job.find().lean(),
    M.Project.find().lean(),
    M.Company.find().lean(),
    M.TeamMember.find({ active: 1 }).lean(),
    M.BidCustomer.find().lean(),
    M.BidSubmission.find({ is_current: 1 }).lean(),
  ]);
  const salesIdx = salesIndex(currentSubsAll);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const jobProj = {}; jobs.forEach(j => jobProj[j._id] = j.project_id);
  const tm = teamMap(members);
  const custByBid = {}; bidCustomers.forEach(bc => (custByBid[bc.bid_id] = custByBid[bc.bid_id] || []).push(coName[bc.company_id]));

  const shapeBid = (b) => ({
    id: b._id, project_id: b.project_id, project_name: pName[b.project_id] || '—', bid_number: b.bid_number, stage: b.stage,
    customer: [...new Set((custByBid[b._id] || []).filter(Boolean))].join(', '),
    estimator_initials: tm[b.estimator_id]?.initials || null,
    salesperson_initials: tm[b.salesperson_id]?.initials || null,
    estimate_amount: b.estimate_amount, estimate_due_date: b.due_date, next_followup_date: b.next_followup_date,
  });
  const shapeCo = (c) => {
    const job = jobs.find(j => j._id === c.job_id);
    return {
      id: c._id, project_id: job ? job.project_id : null, project_name: `${c.co_number} — ${c.name}`, bid_number: job ? pName[job.project_id] : null,
      estimator_initials: tm[c.estimator_id]?.initials || null,
      // The job's PM owns CO follow-up, same role the salesperson plays for
      // bids — reuse the salesperson_initials key so the shared row renderer
      // shows "who follows up" consistently for both bids and COs.
      salesperson_initials: job?.pm_id ? (tm[job.pm_id]?.initials || null) : null,
      estimate_amount: c.estimate_amount, estimate_due_date: c.due_date, next_followup_date: c.next_followup_date,
    };
  };

  // Pipeline snapshot: opportunities/active bids/active COs are current
  // pipeline counts (no $ — nothing's been priced/committed yet). Submitted
  // bids & COs are the only rows worth a $ value, shown as both a 30-day
  // window and year-to-date since "currently submitted" isn't the same
  // question as "how much did we submit."
  // "Active Change Orders" means stage === 'active_co' only, matching the
  // Active Change Orders list page — submitted_co is its own separate
  // count/list. `liveCos` (both stages) is only for the due-soon calc below,
  // since a submitted CO can still have an upcoming due date worth flagging.
  const activeCos = cos.filter(c => c.stage === 'active_co');
  const liveCos = cos.filter(c => ['active_co', 'submitted_co'].includes(c.stage));
  const submittedBids30 = bids.filter(b => b.date_submitted && b.date_submitted >= thirtyAgo && b.date_submitted <= todayStr);
  const submittedBidsYTD = bids.filter(b => b.date_submitted && b.date_submitted >= yearStart && b.date_submitted <= todayStr);
  const submittedCos30 = cos.filter(c => c.date_submitted && c.date_submitted >= thirtyAgo && c.date_submitted <= todayStr);
  const submittedCosYTD = cos.filter(c => c.date_submitted && c.date_submitted >= yearStart && c.date_submitted <= todayStr);
  const pipelineSnapshot = {
    opportunities: bids.filter(b => b.stage === 'opportunity').length,
    activeBids: bids.filter(b => b.stage === 'active_bid').length,
    activeCos: activeCos.length,
    submittedBids: {
      last30: { count: submittedBids30.length, value: submittedBids30.reduce((s, b) => s + (b.estimate_amount || 0), 0) },
      ytd: { count: submittedBidsYTD.length, value: submittedBidsYTD.reduce((s, b) => s + (b.estimate_amount || 0), 0) },
    },
    submittedCos: {
      last30: { count: submittedCos30.length, value: submittedCos30.reduce((s, c) => s + (c.estimate_amount || 0), 0) },
      ytd: { count: submittedCosYTD.length, value: submittedCosYTD.reduce((s, c) => s + (c.estimate_amount || 0), 0) },
    },
  };

  const byEstimator = members.filter(m => m.role === 'estimator').map(m => {
    // Counts a bid whether this estimator is the primary or a sub-estimator
    // on a broken-out system (Fire Alarm, Lighting Controls, etc.) — either
    // way it's real work on their plate.
    const l = bids.filter(b => !CLOSED.includes(b.stage) && (b.estimator_id === m._id || (b.sub_estimators || []).some(s => s.estimator_id === m._id)));
    return { id: m._id, name: m.name, initials: m.initials, bid_count: l.length, total_value: l.reduce((s, b) => s + (b.estimate_amount || 0), 0) };
  }).sort((a, b) => b.bid_count - a.bid_count);

  const bySalesperson = members.filter(m => m.role === 'sales').map(m => {
    const l = bids.filter(b => hasSales(b, m._id, salesIdx));
    const overdue = l.filter(b => b.next_followup_date && b.next_followup_date < todayStr && !CLOSED.includes(b.stage)).length;
    return { id: m._id, name: m.name, initials: m.initials, bid_count: l.filter(b => !CLOSED.includes(b.stage)).length, overdue_followups: overdue };
  }).sort((a, b) => b.overdue_followups - a.overdue_followups || b.bid_count - a.bid_count);

  // New this week — split by type so the reader doesn't have to eyeball stage.
  const newBidsThisWeek = bids.filter(b => b.created_at >= weekAgo);
  const newOpportunities = newBidsThisWeek.filter(b => b.stage === 'opportunity').sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')).map(shapeBid);
  const newActiveBids = newBidsThisWeek.filter(b => b.stage === 'active_bid').sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')).map(shapeBid);
  const newActiveCos = cos.filter(c => c.created_at >= weekAgo).sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')).map(shapeCo);

  // Submitted last 2 weeks, grouped by estimator (flat chronological list was
  // hard to scan across a big team — grouping mirrors "By Estimator" above).
  const submittedLast2Weeks = bids.filter(b => b.date_submitted && b.date_submitted >= twoWeeksAgo && b.date_submitted <= todayStr);
  const submittedByEstimator = members.filter(m => m.role === 'estimator').map(m => ({
    id: m._id, name: m.name, initials: m.initials,
    bids: submittedLast2Weeks.filter(b => b.estimator_id === m._id).sort((a, b) => (b.date_submitted || '').localeCompare(a.date_submitted || '')).map(shapeBid),
  })).filter(g => g.bids.length).sort((a, b) => b.bids.length - a.bids.length);
  const submittedNoEstimator = submittedLast2Weeks.filter(b => !b.estimator_id).map(shapeBid);

  const awardedThisWeek = bids.filter(b => b.stage === 'awarded' && b.award_date >= weekAgo && b.award_date <= todayStr).sort((a, b) => (a.award_date || '').localeCompare(b.award_date || '')).map(shapeBid);
  const notAwardedThisWeek = bids.filter(b => b.stage === 'not_awarded' && b.updated_at >= weekAgo).map(shapeBid);
  const upcomingDueDates = bids.filter(b => ['opportunity', 'active_bid', 'submitted'].includes(b.stage) && b.due_date >= todayStr && b.due_date <= monthAhead).sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '')).map(shapeBid);
  const overdueFollowups = bids.filter(b => b.stage === 'submitted' && b.next_followup_date && b.next_followup_date < todayStr).sort((a, b) => (a.next_followup_date || '').localeCompare(b.next_followup_date || '')).map(shapeBid);

  const coDueSoon = liveCos.filter(c => c.due_date >= todayStr && c.due_date <= monthAhead).sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '')).map(shapeCo);
  const coOverdueFollowups = cos.filter(c => c.stage === 'submitted_co' && c.next_followup_date && c.next_followup_date < todayStr).sort((a, b) => (a.next_followup_date || '').localeCompare(b.next_followup_date || '')).map(shapeCo);

  const reminders = await M.Reminder.find({ dismissed: { $ne: 1 }, remind_on: { $gte: todayStr, $lte: twoWeeksAhead } }).sort({ remind_on: 1 }).lean();
  const upcomingReminders = reminders.map(r => {
    if (r.parent_type === 'bid') { const b = bids.find(x => x._id === r.parent_id); return b ? { kind: 'bid', bid_id: b._id, project_id: b.project_id, project_name: pName[b.project_id], bid_number: b.bid_number, rid: r._id, note: r.note, remind_on: r.remind_on } : null; }
    const c = cos.find(x => x._id === r.parent_id); if (!c) return null;
    return { kind: 'co', bid_id: c._id, project_id: jobProj[c.job_id] || null, project_name: `${c.co_number} — ${c.name}`, bid_number: null, rid: r._id, note: r.note, remind_on: r.remind_on };
  }).filter(Boolean);

  // ── Per-person section — "what's on MY plate", so Monday morning opens
  // with the reader's own world before the company-wide numbers. Same
  // "mine" rule used everywhere else (estimator, salesperson, or a
  // sub-estimator on a broken-out system) — built for every active member
  // here rather than lazily per-request, since the digest is only ever
  // generated once a week and the marginal cost per person is small.
  const byPersonId = {};
  members.forEach(m => {
    const mine = (b) => b.estimator_id === m._id || hasSales(b, m._id, salesIdx) || b.apm_id === m._id || (b.sub_estimators || []).some(s => s.estimator_id === m._id);
    const myBids = bids.filter(mine);
    byPersonId[m._id] = {
      activeBids: myBids.filter(b => b.stage === 'active_bid').sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '')).map(shapeBid),
      upcomingDueDates: myBids.filter(b => ['opportunity', 'active_bid', 'submitted'].includes(b.stage) && b.due_date >= todayStr && b.due_date <= monthAhead).sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '')).map(shapeBid),
      recentlySubmitted: myBids.filter(b => b.date_submitted && b.date_submitted >= twoWeeksAgo && b.date_submitted <= todayStr).sort((a, b) => (b.date_submitted || '').localeCompare(a.date_submitted || '')).map(shapeBid),
      overdueFollowups: myBids.filter(b => b.stage === 'submitted' && b.next_followup_date && b.next_followup_date < todayStr).sort((a, b) => (a.next_followup_date || '').localeCompare(b.next_followup_date || '')).map(shapeBid),
      awardedThisWeek: myBids.filter(b => b.stage === 'awarded' && b.award_date >= weekAgo && b.award_date <= todayStr).map(shapeBid),
    };
  });

  return {
    generatedAt: new Date().toISOString(), weekRange: { from: weekAgo, to: todayStr },
    pipelineSnapshot, byEstimator, bySalesperson, byPersonId,
    newOpportunities, newActiveBids, newActiveCos,
    submittedByEstimator, submittedNoEstimator,
    awardedThisWeek, notAwardedThisWeek,
    upcomingDueDates, coDueSoon, upcomingReminders,
    overdueFollowups, coOverdueFollowups,   // always last — rendered at the bottom
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// REPORTS — cross-cutting trend/lessons-learned view over Bids/COs/Jobs.
// Every rollup buckets each event by ITS OWN relevant date (submitted bids by
// date_submitted, awards by award_date, etc.) rather than a bid's current
// stage — same convention as getDigest()'s pipelineSnapshot — so a bid
// submitted in March and awarded in June shows up in March's submitted
// volume AND June's awarded volume, not just wherever it sits today.
// ═══════════════════════════════════════════════════════════════════════════
function bucketKeyFor(dateStr, granularity) {
  if (!dateStr) return null;
  if (granularity === 'year') return dateStr.slice(0, 4);
  if (granularity === 'week') {
    const d = new Date(dateStr + 'T00:00:00');
    const day = (d.getUTCDay() + 6) % 7; // Mon=0..Sun=6
    d.setUTCDate(d.getUTCDate() - day);
    return d.toISOString().split('T')[0]; // Monday of that week
  }
  return dateStr.slice(0, 7); // 'month' (default) -> YYYY-MM
}
function bucketLabel(key, granularity) {
  if (granularity === 'year') return key;
  if (granularity === 'week') return 'Wk of ' + key;
  const [y, m] = key.split('-');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

// Cleanup queue for backfilling gc_awarded on old Not Awarded submissions —
// mainly the ~100 already-logged follow-up calls where a note already says
// whether the GC won, but nobody's gone back to record that as data. Surfaces
// the actual follow-up notes right alongside each submission so answering
// doesn't require opening the bid at all, and never touches the follow-up
// log itself — this only ever sets one field on the submission.
async function getGcAwardReviewQueue() {
  const M = getModels();
  const [subs, followups] = await Promise.all([
    M.BidSubmission.find({ outcome: 'not_awarded', gc_awarded: null }).lean(),
    M.Followup.find({ parent_type: 'bid_submission' }).lean(),
  ]);
  if (!subs.length) return [];
  const bidIds = [...new Set(subs.map(s => s.bid_id))];
  const [bids, companies, members] = await Promise.all([
    M.Bid.find({ _id: { $in: bidIds } }).lean(),
    M.Company.find().lean(),
    M.TeamMember.find().lean(),
  ]);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const projects = await M.Project.find({ _id: { $in: [...new Set(bids.map(b => b.project_id))] } }).lean();
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const tm = teamMap(members);
  const fuBySub = {}; followups.forEach(f => (fuBySub[f.parent_id] = fuBySub[f.parent_id] || []).push(f));

  return subs
    .filter(s => bidById[s.bid_id])
    .map(s => {
      const bid = bidById[s.bid_id];
      return {
        submission_id: s._id, bid_id: bid._id, project_id: bid.project_id,
        project: pName[bid.project_id] || '—', bid_number: bid.bid_number,
        company: coName[s.company_id] || '—',
        amount: s.amount, date_not_awarded: s.date_not_awarded, not_awarded_notes: s.not_awarded_notes,
        followups: (fuBySub[s._id] || [])
          .sort((a, b) => (b.followup_date || '').localeCompare(a.followup_date || ''))
          .map(f => ({ date: f.followup_date, notes: f.notes, contacted_by: tm[f.contacted_by]?.name || null })),
      };
    })
    .sort((a, b) => (b.date_not_awarded || '').localeCompare(a.date_not_awarded || ''));
}
async function setSubmissionGcAwarded(submissionId, gc_awarded) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  if (sub.outcome !== 'not_awarded') throw new Error('Only meaningful once a submission is Not Awarded');
  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: {
    gc_awarded: gc_awarded === '' || gc_awarded == null ? null : (Number(gc_awarded) === 1),
    updated_at: ts(),
  }});
  return { submission_id: sub._id };
}

// The everyday version of the above — reachable on any submission,
// regardless of our own outcome, since hearing whether the GC itself won
// the job is often known well before (or independent of) knowing whether
// LIS specifically got picked. A GC bids their trade packages (mech,
// plumbing, elec, etc.) as one number to the building owner; multiple GCs
// can be bidding the same job, and any of them can lose the job entirely to
// a GC LIS never even submitted to. If a GC didn't win the job at all,
// there's no path left for them to have awarded LIS anything, so a
// still-pending submission with that GC settles to not_awarded
// automatically — no need to separately go mark it.
async function setGcOutcome(submissionId, gcAwarded, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  const bid = await loadBid(sub.bid_id);
  const val = gcAwarded === '' || gcAwarded == null ? null : (Number(gcAwarded) === 1);
  const upd = { gc_awarded: val, updated_at: ts() };
  const settlesOurOutcome = val === false && sub.outcome === 'pending';
  if (settlesOurOutcome) {
    upd.outcome = 'not_awarded';
    upd.date_not_awarded = today();
    upd.not_awarded_notes = sub.not_awarded_notes || 'GC did not win the job.';
    upd.next_followup_date = null;
  }
  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: upd });
  if (settlesOurOutcome) {
    await recomputeBidFollowup(bid._id);
    await reconcileBidOutcome(bid._id, actorId);
  }
  return { submission_id: sub._id, settled_our_outcome: settlesOurOutcome };
}

// "We're getting this, just waiting on paperwork" — see the schema comment
// on BidSubmission.awaiting_po. Only meaningful on a submission still
// actively being decided; a longer default follow-up cadence than the usual
// fu_recurring_days (the team settled on ~3 weeks over the normal ~1) unless
// the bid already has its own explicit follow_up_interval_days override, in
// which case that stays authoritative. Clearing it reverts to the normal
// cadence rather than leaving the stretched-out date in place.
const AWAITING_PO_INTERVAL_DAYS = 15; // ~3 working weeks
async function setAwaitingPo(submissionId, data, actorId) {
  const M = getModels();
  const sub = await loadSubmission(submissionId);
  if (sub.outcome !== 'pending') throw new Error('Only meaningful while still awaiting a decision');
  const bid = await loadBid(sub.bid_id);
  const on = Number(data.awaiting_po) === 1;
  const s = await getSettings();
  const days = bid.follow_up_interval_days || (on ? AWAITING_PO_INTERVAL_DAYS : s.fu_recurring_days);
  const upd = {
    awaiting_po: on,
    awaiting_po_date: on ? today() : null,
    awaiting_po_notes: on ? (data.notes || null) : null,
    next_followup_date: addWorkingDays(today(), days),
    updated_at: ts(),
  };
  await M.BidSubmission.updateOne({ _id: sub._id }, { $set: upd });
  await recomputeBidFollowup(bid._id);
  return { submission_id: sub._id, awaiting_po: on };
}

// personId matches a bid via estimator/salesperson/sub-estimator, a job via
// PM (falling back to the winning bid's estimator/salesperson, same
// fallback getDashboard's mineOnly filter uses), and a CO via its own
// estimator or its parent job's match — "any person relevant" per the ask.
// Shared base for getReports + both drill-downs — the exact same eligible-
// bid cohort every one of them counts from, so a number shown on a chart/
// card and the list you get by clicking into it can never disagree. Filters:
// personId (estimator/salesperson/apm/sub-estimator on the bid), companyId
// (bid has this company on its customer roster), typeOfWork/sizeBucket
// (the bid's Project). All optional/composable.
async function getReportsCohort({ from, to, granularity, personId, companyId, typeOfWork, sizeBucket } = {}) {
  const M = getModels();
  const gran = ['week', 'month', 'year'].includes(granularity) ? granularity : 'month';
  const pid = personId ? Number(personId) : null;
  const cid = companyId ? Number(companyId) : null;
  const inRange = (d) => !!d && (!from || d >= from) && (!to || d <= to);

  const [bids, cos, jobs, projects, companies, members, currentSubs, bidCustomers] = await Promise.all([
    M.Bid.find({ superseded: { $ne: 1 } }).lean(),
    M.ChangeOrder.find({ superseded: { $ne: 1 } }).lean(),
    M.Job.find().lean(),
    M.Project.find().lean(),
    M.Company.find().lean(),
    M.TeamMember.find().lean(),
    M.BidSubmission.find({ is_current: 1 }).lean(),
    cid ? M.BidCustomer.find({ company_id: cid }).lean() : Promise.resolve([]),
  ]);

  const pName = {}; const pType = {}; const pSize = {};
  projects.forEach(p => { pName[p._id] = p.name; pType[p._id] = p.type_of_work || null; pSize[p._id] = p.size_bucket || null; });
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const tm = teamMap(members);
  const bidsWithCompany = cid ? new Set(bidCustomers.map(bc => bc.bid_id)) : null;

  const salesIdx = salesIndex(currentSubs);
  const bidMatchesPerson = (b) => !pid || b.estimator_id === pid || hasSales(b, pid, salesIdx) || b.apm_id === pid || (b.sub_estimators || []).some(s => s.estimator_id === pid);
  const bidMatchesFilters = (b) =>
    bidMatchesPerson(b)
    && (!cid || bidsWithCompany.has(b._id))
    && (!typeOfWork || pType[b.project_id] === typeOfWork)
    && (!sizeBucket || pSize[b.project_id] === sizeBucket);
  const jobMatchesPerson = (j) => {
    if (!pid) return true;
    if (j.pm_id === pid || j.apm_id === pid) return true;
    const wb = j.winning_bid_id ? bidById[j.winning_bid_id] : null;
    return wb ? bidMatchesPerson(wb) : false;
  };
  const coMatchesFilters = (c) => {
    const job = jobById[c.job_id];
    const wb = job?.winning_bid_id ? bidById[job.winning_bid_id] : null;
    if (pid && !(c.estimator_id === pid || (job && jobMatchesPerson(job)))) return false;
    if (cid && (!wb || !bidsWithCompany.has(wb._id))) return false;
    if ((typeOfWork || sizeBucket) && job) {
      if (typeOfWork && pType[job.project_id] !== typeOfWork) return false;
      if (sizeBucket && pSize[job.project_id] !== sizeBucket) return false;
    }
    return true;
  };

  const eligibleBids = bids.filter(bidMatchesFilters);
  const eligibleCos = cos.filter(coMatchesFilters);
  const sumAmt = (arr) => arr.reduce((s, x) => s + (x.estimate_amount || 0), 0);

  // Everything downstream is a FUNNEL anchored on date_submitted:
  // "submitted" is the cohort of bids submitted in this range, and
  // awarded/notAwarded/pending are how THOSE SAME bids turned out —
  // regardless of how long it took to decide. This guarantees awarded +
  // notAwarded + pending == submitted, so the numbers always reconcile (a
  // bid submitted in January and awarded in July shows up as "awarded" in
  // January's cohort, not as an unexplained award with no matching
  // submission in July's).
  const opportunitiesIn = eligibleBids.filter(b => b.stage === 'opportunity' && inRange((b.created_at || '').slice(0, 10)));
  const activeBidsIn    = eligibleBids.filter(b => b.stage === 'active_bid' && inRange((b.created_at || '').slice(0, 10)));
  const submittedIn     = eligibleBids.filter(b => inRange(b.date_submitted));
  const awardedIn       = submittedIn.filter(b => b.stage === 'awarded');
  const notAwardedIn    = submittedIn.filter(b => b.stage === 'not_awarded');
  const pendingIn       = submittedIn.filter(b => b.stage === 'submitted');
  // A submitted bid can later be closed out (e.g. the project got cancelled
  // after submission) without ever being formally awarded/not-awarded —
  // its own bucket so the funnel still reconciles exactly to `submitted`.
  const closedIn        = submittedIn.filter(b => b.stage === 'closed');

  const submittedCosIn = eligibleCos.filter(c => inRange(c.date_submitted));
  const subsByBid = {}; currentSubs.forEach(s => (subsByBid[s.bid_id] = subsByBid[s.bid_id] || []).push(s));

  return {
    gran, inRange, pid, cid, bids, cos, jobs, pName, coName, bidById, jobById, tm, sumAmt,
    eligibleBids, eligibleCos, opportunitiesIn, activeBidsIn, submittedIn, awardedIn, notAwardedIn, pendingIn, closedIn,
    submittedCosIn, subsByBid,
  };
}

const WIN_RATE_MIN_SUBMITTED = 5;
async function getReports(filters = {}) {
  const {
    gran, submittedIn, awardedIn, notAwardedIn, pendingIn, closedIn, submittedCosIn, sumAmt,
    coName, pName, tm, subsByBid, opportunitiesIn, activeBidsIn, pid,
  } = await getReportsCohort(filters);
  const { from, to } = filters;
  const approvedCosIn = submittedCosIn.filter(c => c.stage === 'approved');

  const summary = {
    opportunities: { count: opportunitiesIn.length, value: sumAmt(opportunitiesIn) },
    activeBids:    { count: activeBidsIn.length, value: sumAmt(activeBidsIn) },
    submitted:     { count: submittedIn.length, value: sumAmt(submittedIn) },
    awarded:       { count: awardedIn.length, value: sumAmt(awardedIn) },
    notAwarded:    { count: notAwardedIn.length, value: sumAmt(notAwardedIn) },
    pending:       { count: pendingIn.length, value: sumAmt(pendingIn) },
    closed:        { count: closedIn.length, value: sumAmt(closedIn) },
    // Win rate = Awarded / Submitted (bids submitted in the range).
    winRate:       submittedIn.length ? Math.round((awardedIn.length / submittedIn.length) * 1000) / 10 : null,
    submittedCOs:  { count: submittedCosIn.length, value: sumAmt(submittedCosIn) },
    approvedCOs:   { count: approvedCosIn.length, value: sumAmt(approvedCosIn) },
  };

  // ── Time series — bucketed by date_submitted (one timeline), split by
  // how each submitted bid ultimately turned out. bucketKey is returned
  // per-bucket so the frontend can hand it straight back to the bid
  // drill-down endpoint (same bucketKeyFor() both sides — no separately
  // computed date-range math that could disagree with what's on screen).
  const buckets = {};
  const touch = (b, field) => {
    const key = bucketKeyFor(b.date_submitted, gran);
    if (!key) return;
    if (!buckets[key]) buckets[key] = { key, label: bucketLabel(key, gran), submittedCount: 0, submittedValue: 0, awardedCount: 0, awardedValue: 0, notAwardedCount: 0, notAwardedValue: 0, pendingCount: 0, pendingValue: 0, closedCount: 0, closedValue: 0 };
    const bucket = buckets[key];
    bucket.submittedCount++; bucket.submittedValue += (b.estimate_amount || 0);
    bucket[field + 'Count']++; bucket[field + 'Value'] += (b.estimate_amount || 0);
  };
  submittedIn.forEach(b => touch(b, b.stage === 'awarded' ? 'awarded' : b.stage === 'not_awarded' ? 'notAwarded' : b.stage === 'closed' ? 'closed' : 'pending'));
  const timeSeries = Object.values(buckets).sort((a, b) => a.key.localeCompare(b.key));

  // ── By customer — per-submission ground truth (BidSubmission), not the
  // bid's own overall stage. A multi-customer bid has ONE row per company
  // it was sent to, each with its OWN outcome — the "winner" is awarded,
  // but siblings are typically left 'pending' (per DATA_MODEL_SPEC: "the
  // first awarded submission wins the bid; siblings are LEFT pending,
  // resolved individually"), not automatically not_awarded, and a
  // customer can be marked not_awarded independently even while the bid
  // overall is still 'submitted' (not every customer has answered yet).
  // Bid.stage === 'closed' overrides every submission on it to Closed,
  // since closeBid() never touches BidSubmission — the whole opportunity
  // was called off regardless of what any individual submission still says.
  const custStats = {};
  const ensureCust = (id) => custStats[id] || (custStats[id] = { companyId: id, name: coName[id] || '—', submittedCount: 0, submittedValue: 0, awardedCount: 0, awardedValue: 0, notAwardedCount: 0, pendingCount: 0, closedCount: 0 });
  submittedIn.forEach(b => (subsByBid[b._id] || []).forEach(sub => {
    const s = ensureCust(sub.company_id);
    s.submittedCount++; s.submittedValue += (sub.amount || 0);
    if (b.stage === 'closed') s.closedCount++;
    // Once awarded, the negotiated award_amount (if captured) is the real
    // number — same fallback recomputeBidHeadline already uses for the
    // bid's own headline.
    else if (sub.outcome === 'awarded') { s.awardedCount++; s.awardedValue += (sub.award_amount ?? sub.amount ?? 0); }
    else if (sub.outcome === 'not_awarded') s.notAwardedCount++;
    else s.pendingCount++;
  }));
  // A win rate off one or two bids is noise (a customer we bid once and won
  // shows 100% and tops the win-rate sort — per Keegan), so it's only
  // reported once at least WIN_RATE_MIN_SUBMITTED bids are in the cohort.
  const rate = (won, lost, submitted) => (submitted >= WIN_RATE_MIN_SUBMITTED) ? Math.round((won / submitted) * 1000) / 10 : null;   // Awarded / Submitted
  const byCustomer = Object.values(custStats)
    .map(s => ({ ...s, winRate: rate(s.awardedCount, s.notAwardedCount, s.submittedCount) }))
    .sort((a, b) => b.awardedValue - a.awardedValue || b.submittedValue - a.submittedValue);

  // ── By estimator (lead estimator on the bid) — same bid-level cohort and
  // win-rate definition as the summary card, so one estimator's row can
  // never disagree with the headline when filtered to them.
  const estStats = {};
  submittedIn.forEach(b => {
    const key = b.estimator_id || 0;
    const e = estStats[key] || (estStats[key] = { estimatorId: key || null, name: key ? (tm[key]?.name || 'Unknown') : 'Unassigned', submittedCount: 0, submittedValue: 0, awardedCount: 0, awardedValue: 0, notAwardedCount: 0, pendingCount: 0, closedCount: 0 });
    e.submittedCount++; e.submittedValue += (b.estimate_amount || 0);
    if (b.stage === 'awarded') { e.awardedCount++; e.awardedValue += (b.estimate_amount || 0); }
    else if (b.stage === 'not_awarded') e.notAwardedCount++;
    else if (b.stage === 'closed') e.closedCount++;
    else e.pendingCount++;
  });
  const byEstimator = Object.values(estStats)
    .map(e => ({ ...e, winRate: rate(e.awardedCount, e.notAwardedCount, e.submittedCount) }))
    .sort((a, b) => b.submittedCount - a.submittedCount);

  // ── Not-awarded detail list — the summary card only has a count/value;
  // this backs a "why did we lose these" drill-down with the project name
  // attached so it's actually actionable, not just a number.
  const notAwardedList = notAwardedIn
    .map(b => ({
      bidId: b._id, bidNumber: b.bid_number, projectId: b.project_id, projectName: pName[b.project_id] || '—',
      amount: b.estimate_amount, dateNotAwarded: b.date_not_awarded, notes: b.not_awarded_notes,
      estimator: tm[b.estimator_id]?.name || null,
    }))
    .sort((a, b) => (b.dateNotAwarded || '').localeCompare(a.dateNotAwarded || ''));

  return { summary, timeSeries, byCustomer, byEstimator, winRateMinSubmitted: WIN_RATE_MIN_SUBMITTED, notAwardedList, granularity: gran, from: from || null, to: to || null, person: pid ? (tm[pid]?.name || null) : null };
}

// Powers clicking a Bid Volume Over Time bar — the exact same bids that bar
// aggregates, listed out individually. bucketKey/granularity must match
// what the chart used (bucketKeyFor is the single source of truth both
// sides read from), optionally narrowed to one outcome slice of the bar
// (awarded/notAwarded/pending/closed) if that's what was clicked.
async function getReportsBidDrilldown(filters = {}) {
  const { bucketKey, outcome } = filters;
  const { gran, submittedIn, pName, coName, tm, subsByBid } = await getReportsCohort(filters);
  let rows = submittedIn;
  // Click-through from Win Rate by Estimator: that lead estimator's bids only (0 = Unassigned).
  if (filters.leadEstimatorId !== undefined && filters.leadEstimatorId !== '') rows = rows.filter(b => (b.estimator_id || 0) === Number(filters.leadEstimatorId));
  if (bucketKey) rows = rows.filter(b => bucketKeyFor(b.date_submitted, gran) === bucketKey);
  if (outcome) {
    const stageFor = { awarded: 'awarded', notAwarded: 'not_awarded', pending: 'submitted', closed: 'closed' }[outcome];
    if (stageFor) rows = rows.filter(b => b.stage === stageFor);
  }
  return rows.map(b => {
    const subs = subsByBid[b._id] || [];
    const companies = [...new Set(subs.map(s => coName[s.company_id]).filter(Boolean))];
    return {
      bidId: b._id, bidNumber: b.bid_number, projectId: b.project_id, projectName: pName[b.project_id] || '—',
      companies, amount: b.estimate_amount, stage: b.stage, dateSubmitted: b.date_submitted,
      estimator: tm[b.estimator_id]?.name || null,
    };
  }).sort((a, b) => (b.amount || 0) - (a.amount || 0));
}

// Powers clicking a By Customer row/bar — that ONE company's own submission
// rows (its own amount/outcome, not the bid's overall headline), same
// filters as the table itself.
async function getReportsCustomerDrilldown(filters = {}) {
  const cid = Number(filters.companyId);
  if (!cid) throw new Error('companyId is required');
  const { submittedIn, pName, tm, subsByBid } = await getReportsCohort(filters);
  const rows = [];
  submittedIn.forEach(b => (subsByBid[b._id] || []).forEach(sub => {
    if (sub.company_id !== cid) return;
    const outcome = b.stage === 'closed' ? 'closed' : sub.outcome;
    rows.push({
      bidId: b._id, bidNumber: b.bid_number, projectId: b.project_id, projectName: pName[b.project_id] || '—',
      amount: outcome === 'awarded' ? (sub.award_amount ?? sub.amount) : sub.amount,
      outcome, dateSubmitted: sub.date_submitted, estimator: tm[b.estimator_id]?.name || null,
    });
  }));
  return rows.sort((a, b) => (b.amount || 0) - (a.amount || 0));
}

// mineOnly/userId: "My View" (default in the UI) filters every bubble/list to
// bids/COs/jobs owned by that person — estimator_id or salesperson_id for
// bids, estimator_id for COs, pm_id (falling back to the winning bid's
// estimator/salesperson, since pm_id is often left blank at award time) for
// jobs still awaiting a job #.
async function getDashboard(userId, mineOnly) {
  const M = getModels();
  const [bids, cos, jobs, subs, companies, projects] = await Promise.all([
    M.Bid.find().lean(), M.ChangeOrder.find().lean(), M.Job.find().lean(),
    M.BidSubmission.find().lean(), M.Company.find().lean(), M.Project.find().lean(),
  ]);
  const uid = mineOnly && userId ? Number(userId) : null;
  const today = new Date().toISOString().split('T')[0];
  const yearStart = today.slice(0, 4) + '-01-01';
  const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().split('T')[0];
  const ahead = (n) => new Date(Date.now() + n * 86400000).toISOString().split('T')[0];
  const pName = {}; const pOnHold = {}; projects.forEach(p => { pName[p._id] = p.name; pOnHold[p._id] = !!p.on_hold; });
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const coProjectId = (c) => jobById[c.job_id]?.project_id ?? null;

  const salesIdx = salesIndex(subs);
  const isMyBid = (b) => !uid || b.estimator_id === uid || hasSales(b, uid, salesIdx) || b.apm_id === uid || (b.sub_estimators || []).some(s => s.estimator_id === uid);
  const isMyCo = (c) => !uid || c.estimator_id === uid;
  // jobOwner resolves the single "primary owner" shown for display — apm_id
  // is intentionally NOT folded into this fallback chain (it would silently
  // hide the PM as "owner" whenever an APM is also assigned). isMyJob checks
  // apm_id as an independent OR instead, so a job with both a PM and an APM
  // assigned shows up on both of their dashboards.
  const jobOwner = (j) => j.pm_id || bidById[j.winning_bid_id]?.estimator_id || bidById[j.winning_bid_id]?.salesperson_id || null;
  const isMyJob = (j) => !uid || jobOwner(j) === uid || j.apm_id === uid;

  const myBids = bids.filter(isMyBid), myCos = cos.filter(isMyCo);
  const stageCount = (st) => myBids.filter(b => b.stage === st && !b.superseded).length;
  const pipeline = {
    opportunity: stageCount('opportunity'),
    active_bid: stageCount('active_bid'),
  };
  // "Active Change Orders" bubble means stage === 'active_co' only, matching
  // the Active Change Orders list page it links to — submitted_co is a
  // separate stage with its own list/bubble, not part of this count.
  const activeCos = myCos.filter(c => c.stage === 'active_co' && !c.superseded);

  const submittedYTD = myBids.filter(b => b.date_submitted && b.date_submitted >= yearStart && b.date_submitted <= today);
  const awardedYTD = myBids.filter(b => b.stage === 'awarded' && b.award_date && b.award_date >= yearStart && b.award_date <= today);
  const awardedMissingDate = myBids.filter(b => b.stage === 'awarded' && !b.award_date).length;

  const overdueBids = subs.filter(s => s.is_current && s.outcome === 'pending' && s.next_followup_date && s.next_followup_date < today && !pOnHold[bidById[s.bid_id]?.project_id] && (!uid || (s.salesperson_id || bidById[s.bid_id]?.salesperson_id) === uid || bidById[s.bid_id]?.apm_id === uid));
  const overdueCos = myCos.filter(c => c.stage === 'submitted_co' && !c.superseded && c.next_followup_date && c.next_followup_date < today && !pOnHold[coProjectId(c)]);
  // No date window (was "next 14 days," which hid both overdue items and
  // anything further out) — every active/submitted bid or CO with a due
  // date, oldest/most-overdue first, so the ones that need attention most
  // sort to the top of the card's fixed display slice below.
  // active only, not submitted — a submitted bid/CO's due date has already
  // been met (that's what submitting it means); showing it here as
  // "overdue" was a real regression once the date bounds were removed
  // (previously masked by the 14-day window). Follow-up on a submitted bid
  // is tracked separately (next_followup_date, "Bids to Follow Up On").
  const dueSoon = myBids.filter(b => b.stage === 'active_bid' && !b.superseded && b.due_date && !pOnHold[b.project_id]).sort((a, b) => (a.due_date || '').localeCompare(b.due_date || ''));
  const coDueSoon = myCos.filter(c => c.stage === 'active_co' && !c.superseded && c.due_date && !pOnHold[coProjectId(c)]);

  const myJobsPending = jobs.filter(j => !j.job_number).filter(isMyJob);

  // Group the full YTD award list by calendar month (not just the top-8
  // preview list below) so the Dashboard's "Awarded (YTD)" card can pop a
  // month-by-month breakout — count + value per month, Jan through the
  // current month, zero-filled so a quiet month still shows as $0/0.
  const monthLabel = (ym) => new Date(ym + '-02').toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  const byMonthMap = {};
  const curYear = today.slice(0, 4);
  for (let m = 1; m <= Number(today.slice(5, 7)); m++) {
    const ym = `${curYear}-${String(m).padStart(2, '0')}`;
    byMonthMap[ym] = { month: ym, label: monthLabel(ym), count: 0, value: 0, bids: [] };
  }
  const jobByBid = {}; jobs.forEach(j => { if (j.winning_bid_id) jobByBid[j.winning_bid_id] = j; });
  awardedYTD.forEach(b => {
    const ym = b.award_date.slice(0, 7);
    if (!byMonthMap[ym]) byMonthMap[ym] = { month: ym, label: monthLabel(ym), count: 0, value: 0, bids: [] };
    const bucket = byMonthMap[ym];
    bucket.count++; bucket.value += (b.estimate_amount || 0);
    const jb = jobByBid[b._id];
    bucket.bids.push({ job_id: jb ? jb._id : null, est_turnover: jb && jb.est_turnover != null ? !!jb.est_turnover : null, est_turnover_date: (jb && jb.est_turnover_date) || null, id: b._id, project_id: b.project_id, bid_number: b.bid_number, project: pName[b.project_id], amount: b.estimate_amount, award_date: b.award_date, company: b.awarded_company_id ? coName[b.awarded_company_id] : null });
  });
  const byMonth = Object.values(byMonthMap).sort((a, b) => b.month.localeCompare(a.month))
    .map(bucket => ({ ...bucket, bids: bucket.bids.sort((a, b) => (b.award_date || '').localeCompare(a.award_date || '')) }));

  // Estimating Turnover not yet answered on recently awarded jobs (last 45 days).
  const myActionRows = userId ? await M.ActionItem.find({ assigned_to: Number(userId), status: 'open' }).lean() : [];
  const myActionItemsDue = myActionRows.filter(i => i.due_date && i.due_date <= today).length;
  const myActionItems = (await fmtActionItems(myActionRows)).sort((a, b) => (a.due_date || '9999').localeCompare(b.due_date || '9999')).slice(0, 10);
  const myActionItemsTotal = myActionRows.length;
  const turnoverNeeded = jobs
    .filter(j => j.winning_bid_id && j.est_turnover == null && (j.award_date || '') >= ago(45))
    .filter(j => !uid || (bidById[j.winning_bid_id] && isMyBid(bidById[j.winning_bid_id])) || j.pm_id === uid || j.apm_id === uid)
    .sort((a, b) => (b.award_date || '').localeCompare(a.award_date || ''))
    .map(j => ({ id: j._id, project_id: j.project_id, project: pName[j.project_id] || '—', job_number: j.job_number, award_date: j.award_date }));
  return {
    mineOnly: !!uid,
    myActionItemsDue, myActionItems, myActionItemsTotal,
    turnoverNeeded,
    pipeline,
    activeCoCount: activeCos.length,
    submittedYTD: { count: submittedYTD.length },
    awardedYTD: { count: awardedYTD.length, value: awardedYTD.reduce((s, b) => s + (b.estimate_amount || 0), 0), missingAwardDate: awardedMissingDate,
      list: [...awardedYTD].sort((a,b)=>(b.award_date||'').localeCompare(a.award_date||'')).map(b => ({ id: b._id, project_id: b.project_id, bid_number: b.bid_number, project: pName[b.project_id], amount: b.estimate_amount, award_date: b.award_date, company: b.awarded_company_id ? coName[b.awarded_company_id] : null })),
      byMonth },
    overdueBidCount: overdueBids.length, overdueCoCount: overdueCos.length,
    dueSoonTotal: dueSoon.length + coDueSoon.length,
    dueSoon: [
      ...dueSoon.map(b => ({ type: 'bid', id: b._id, project_id: b.project_id, bid_number: b.bid_number, project: pName[b.project_id], due_date: b.due_date, due_time: b.due_time, stage: b.stage })),
      ...coDueSoon.map(c => { const job = jobById[c.job_id]; return { type: 'co', id: c._id, project_id: job?.project_id || null, co_number: c.co_number, project: job ? (pName[job.project_id] || '—') : '—', due_date: c.due_date, due_time: null, stage: c.stage }; }),
    ].sort((a, b) => (a.due_date || '').localeCompare(b.due_date || '')).slice(0, 30),
    jobsPending: myJobsPending.length,
  };
}

// Dashboard's "Jobs awaiting Job #" box, clicked — always scoped to the
// logged-in user specifically (same jobOwner rule as getDashboard's "mine"
// filter: pm_id, falling back to the winning bid's estimator/salesperson),
// regardless of whether the dashboard itself is currently on My View or
// All. The point is self-service: "what do *I* still need to go enter",
// not whatever the toggle happens to be set to.
async function getMyPendingJobs(userId) {
  const M = getModels();
  const uid = Number(userId);
  if (!uid) return [];
  const [jobs, bids, projects] = await Promise.all([M.Job.find({ job_number: null }).lean(), M.Bid.find().lean(), M.Project.find().lean()]);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const jobOwner = (j) => j.pm_id || bidById[j.winning_bid_id]?.estimator_id || bidById[j.winning_bid_id]?.salesperson_id || null;
  return jobs.filter(j => jobOwner(j) === uid || j.apm_id === uid).map(j => ({
    id: j._id, project_id: j.project_id, project: pName[j.project_id] || '—',
    bid_number: bidById[j.winning_bid_id]?.bid_number || null, created_at: j.created_at,
  })).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
}

// Same box on the dashboard's All view — every job awaiting a job #,
// company-wide, with the assigned PM (falling back to the winning bid's
// estimator/salesperson, same rule as everywhere else this "who owns this
// job" question comes up) so the list can be sorted/filtered by PM,
// including an explicit "no PM assigned" bucket.
async function getAllPendingJobs() {
  const M = getModels();
  const [jobs, bids, projects, members] = await Promise.all([
    M.Job.find({ job_number: null }).lean(), M.Bid.find().lean(), M.Project.find().lean(), M.TeamMember.find().lean(),
  ]);
  const bidById = {}; bids.forEach(b => bidById[b._id] = b);
  const pName = {}; projects.forEach(p => pName[p._id] = p.name);
  const tmName = {}; members.forEach(m => tmName[m._id] = m.name);
  const jobOwner = (j) => j.pm_id || bidById[j.winning_bid_id]?.estimator_id || bidById[j.winning_bid_id]?.salesperson_id || null;
  return jobs.map(j => {
    const ownerId = jobOwner(j);
    return {
      id: j._id, project_id: j.project_id, project: pName[j.project_id] || '—',
      bid_number: bidById[j.winning_bid_id]?.bid_number || null,
      pm_id: ownerId, pm: ownerId ? (tmName[ownerId] || '?') : null,
      created_at: j.created_at,
    };
  }).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
}

async function getDataHealth() {
  const M = getModels();
  const [projects, bids, jobs, cos, companies, bidCustomers, contacts, submissions, reminders, members, followups] = await Promise.all([
    M.Project.find().lean(), M.Bid.find().lean(), M.Job.find().lean(),
    M.ChangeOrder.find().lean(), M.Company.find().lean(), M.BidCustomer.find().lean(),
    M.Contact.find({ active: 1 }).lean(), M.BidSubmission.find().lean(), M.Reminder.find().lean(),
    M.TeamMember.find().lean(), M.Followup.find({ contact_id: { $ne: null } }).lean(),
  ]);
  const tmName = {}; members.forEach(m => tmName[m._id] = m.name);
  const ignoredPairs = await M.IgnoredPair.find().lean();
  const ignoreSet = (kind) => new Set(ignoredPairs.filter(x => x.kind === kind).map(x => Math.min(x.a, x.b) + ':' + Math.max(x.a, x.b)));
  const overrides = (await M.CleanupOverride.find().sort({ _id: -1 }).lean()).map(o => ({ id: o._id, type: o.type, desc: _describeOverride(o) }));

  const bidsByProj = {}, jobsByProj = {}, cosByJob = {}, custByBid = {};
  bids.forEach(b => (bidsByProj[b.project_id] = bidsByProj[b.project_id] || []).push(b));
  jobs.forEach(j => (jobsByProj[j.project_id] = jobsByProj[j.project_id] || []).push(j));
  cos.forEach(c => (cosByJob[c.job_id] = cosByJob[c.job_id] || []).push(c));
  bidCustomers.forEach(bc => (custByBid[bc.bid_id] = custByBid[bc.bid_id] || []).push(bc));
  const projCo = (p) => (jobsByProj[p._id] || []).reduce((s, j) => s + (cosByJob[j._id] || []).length, 0);

  // near-duplicate projects / companies (merge candidates; honors "not a duplicate")
  const dupProjects = _clusterSimilar(projects.map(p => ({ id: p._id, name: p.name, key: _norm(p.name), bids: (bidsByProj[p._id] || []).length, cos: projCo(p) })), ignoreSet('project'));
  const dupCompanies = _clusterSimilar(companies.map(c => ({ id: c._id, name: c.name, key: _norm(c.name) })), ignoreSet('company'), { firstWordMatch: true, bareWordMinLength: 2 });
  // Exact-duplicate bids — same bid # created twice under the same project
  // (e.g. a double-click or double-submit). Project-merge doesn't touch this
  // since it operates one level up; this is its own class of mistake.
  const pNameForDup = {}; projects.forEach(p => pNameForDup[p._id] = p.name);
  const bidsByProjNum = {};
  bids.forEach(b => { if (!b.bid_number || b.superseded) return; (bidsByProjNum[b.project_id + '|' + b.bid_number] = bidsByProjNum[b.project_id + '|' + b.bid_number] || []).push(b); });
  const dupBids = Object.values(bidsByProjNum).filter(g => g.length > 1).map(g => ({
    project_id: g[0].project_id, project: pNameForDup[g[0].project_id] || '?', bid_number: g[0].bid_number,
    bids: g.map(b => ({ id: b._id, stage: b.stage, estimate_amount: b.estimate_amount, created_at: b.created_at })),
  }));
  // projects with no bids — classify: legacy (has job/COs) vs empty (truly removable)
  const noBidProjects = projects.filter(p => !(bidsByProj[p._id])).map(p => {
    const jobN = (jobsByProj[p._id] || []).length, coN = projCo(p);
    return { id: p._id, name: p.name, jobs: jobN, cos: coN, empty: jobN === 0 && coN === 0 };
  }).sort((a, b) => (a.empty === b.empty ? b.cos - a.cos : a.empty ? -1 : 1));
  // jobs with no job # (awaiting accounting) — full list, not just a count,
  // so an admin can actually follow up on the specific ones (who's the PM,
  // how long it's been waiting) instead of just knowing a number.
  const jobsAwaitingNumber = jobs.filter(j => !j.job_number).map(j => ({
    id: j._id, project_id: j.project_id, project: pNameForDup[j.project_id] || '?',
    pm: j.pm_id ? (tmName[j.pm_id] || '?') : null, cos: (cosByJob[j._id] || []).length, created_at: j.created_at,
  })).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
  const jobsNoNumber = jobsAwaitingNumber.length;

  // Exact-duplicate change orders — same CO # created twice under one job
  // (same double-click/double-submit risk as duplicate bids). Voided COs are
  // excluded — a void is an intentional retirement, not a live duplicate.
  const cosByJobNum = {};
  cos.forEach(c => { if (!c.co_number || c.stage === 'voided' || c.superseded) return; (cosByJobNum[c.job_id + '|' + c.co_number] = cosByJobNum[c.job_id + '|' + c.co_number] || []).push(c); });
  const jobById2 = {}; jobs.forEach(j => jobById2[j._id] = j);
  const dupCOs = Object.values(cosByJobNum).filter(g => g.length > 1).map(g => {
    const job = jobById2[g[0].job_id];
    return {
      job_id: g[0].job_id, project: job ? (pNameForDup[job.project_id] || '?') : '?', job_number: job?.job_number || null,
      co_number: g[0].co_number,
      cos: g.map(c => ({ id: c._id, stage: c.stage, name: c.name, estimate_amount: c.estimate_amount, created_at: c.created_at })),
    };
  });

  // Duplicate jobs (same job # under one project) — the per-project hierarchy
  // view already surfaces + merges these one project at a time; this is the
  // same check run across ALL projects so it's visible without hunting.
  const jobsByProjNum = {};
  jobs.forEach(j => { if (!j.job_number) return; (jobsByProjNum[j.project_id + '|' + j.job_number] = jobsByProjNum[j.project_id + '|' + j.job_number] || []).push(j); });
  const dupJobs = Object.values(jobsByProjNum).filter(g => g.length > 1).map(g => ({
    project_id: g[0].project_id, project: pNameForDup[g[0].project_id] || '?', job_number: g[0].job_number,
    jobs: g.map(j => ({ id: j._id, winning_bid_id: j.winning_bid_id, cos: (cosByJob[j._id] || []).length })),
  }));

  // Duplicate contacts — same (normalized, fuzzy-matched) name at the SAME
  // company. Scoped per-company on purpose: two different real people
  // coincidentally named "John Smith" at two different companies are not a
  // duplicate. Confirmed happening in practice as a side effect of the
  // duplicate-bid bug (adding customers/contacts to both copies before the
  // duplicate bid was noticed).
  const companyName = {}; companies.forEach(c => companyName[c._id] = c.name);
  const contactsByCompany = {};
  contacts.forEach(c => { if (!c.company_id) return; (contactsByCompany[c.company_id] = contactsByCompany[c.company_id] || []).push(c); });
  let dupContacts = [];
  const flaggedContactIds = new Set();
  for (const [companyId, list] of Object.entries(contactsByCompany)) {
    const items = list.map(c => ({ id: c._id, name: [c.first_name, c.last_name].filter(Boolean).join(' ') || '(no name)', key: _norm([c.first_name, c.last_name].filter(Boolean).join(' ')), phone: c.phone, email: c.email }));
    const groups = _clusterSimilar(items, ignoreSet('contact'));
    groups.forEach(g => { dupContacts.push({ company_id: Number(companyId), company: companyName[companyId] || '?', contacts: g }); g.forEach(x => flaggedContactIds.add(x.id)); });
  }
  // First-name-only + has calls logged, at a company that also has a fuller
  // record with the same first name — e.g. a bare "Maggie" gets a call
  // logged before anyone notices "Maggie Higgins" already exists. The name
  // clustering above requires ~10 chars to safely prefix-match, which a bare
  // first name almost never clears, so it's caught separately here — gated
  // on having a logged call so an incomplete-but-otherwise-untouched record
  // doesn't get flagged just for lacking a last name.
  const contactIdsWithCalls = new Set(followups.map(f => f.contact_id));
  for (const [companyId, list] of Object.entries(contactsByCompany)) {
    const bareWithCalls = list.filter(c => c.first_name && !c.last_name && contactIdsWithCalls.has(c._id) && !flaggedContactIds.has(c._id));
    for (const bare of bareWithCalls) {
      const fuller = list.find(c => c._id !== bare._id && !flaggedContactIds.has(c._id)
        && _norm(c.first_name) === _norm(bare.first_name) && c.last_name);
      if (!fuller) continue;
      const pairKey = Math.min(bare._id, fuller._id) + ':' + Math.max(bare._id, fuller._id);
      if (ignoreSet('contact').has(pairKey)) continue;
      dupContacts.push({
        company_id: Number(companyId), company: companyName[companyId] || '?',
        contacts: [
          { id: fuller._id, name: [fuller.first_name, fuller.last_name].filter(Boolean).join(' '), phone: fuller.phone, email: fuller.email },
          { id: bare._id, name: bare.first_name, phone: bare.phone, email: bare.email },
        ],
      });
      flaggedContactIds.add(bare._id).add(fuller._id);
    }
  }

  // Companies with zero activity anywhere (no bids ever bid to them, no
  // contacts, never awarded) — safe to delete outright, same idea as
  // "Projects with no bids."
  const companyIdsWithActivity = new Set([
    ...bidCustomers.map(bc => bc.company_id),
    ...contacts.map(c => c.company_id).filter(Boolean),
    ...submissions.map(s => s.company_id),
    ...bids.filter(b => b.awarded_company_id).map(b => b.awarded_company_id),
    ...jobs.filter(j => j.awarded_company_id).map(j => j.awarded_company_id),
  ]);
  const emptyCompanies = companies.filter(c => !companyIdsWithActivity.has(c._id)).map(c => ({ id: c._id, name: c.name }));

  // FK integrity — counts of any reference pointing at a record that no
  // longer exists. Should always be zero; if not, it's a symptom of a bug
  // elsewhere, not something to silently paper over, so this just reports
  // counts rather than offering a one-click "fix."
  const projectIds = new Set(projects.map(p => p._id));
  const bidIds = new Set(bids.map(b => b._id));
  const companyIds = new Set(companies.map(c => c._id));
  const jobIds = new Set(jobs.map(j => j._id));
  const coIds = new Set(cos.map(c => c._id));
  const orphans = {
    bidCustomersBadBid: bidCustomers.filter(bc => !bidIds.has(bc.bid_id)).length,
    bidCustomersBadCompany: bidCustomers.filter(bc => !companyIds.has(bc.company_id)).length,
    contactsBadCompany: contacts.filter(c => c.company_id && !companyIds.has(c.company_id)).length,
    submissionsBadBid: submissions.filter(s => !bidIds.has(s.bid_id)).length,
    submissionsBadCompany: submissions.filter(s => !companyIds.has(s.company_id)).length,
    changeOrdersBadJob: cos.filter(c => !jobIds.has(c.job_id)).length,
    jobsBadProject: jobs.filter(j => !projectIds.has(j.project_id)).length,
    bidsBadProject: bids.filter(b => !projectIds.has(b.project_id)).length,
    remindersBadParent: reminders.filter(r => r.parent_type === 'bid' ? !bidIds.has(r.parent_id) : r.parent_type === 'change_order' ? !coIds.has(r.parent_id) : false).length,
  };

  // Bids missing data the stage REQUIRES. Opportunities require none of these
  // (bid #, customer, estimator are collected at Start Bid), so they're excluded.
  const needsData = bids.filter(b => ['active_bid', 'submitted'].includes(b.stage) && !b.superseded);
  const pById = {}; projects.forEach(p => pById[p._id] = p.name);
  const tag = (b) => ({ id: b._id, label: `${b.bid_number || '(no #)'} — ${pById[b.project_id] || '?'}` });
  const missing = {
    no_customer: needsData.filter(b => !(custByBid[b._id])).map(tag),
    no_estimator: needsData.filter(b => !b.estimator_id).map(tag),
    no_bid_number: needsData.filter(b => !b.bid_number).map(tag),
    submitted_no_amount: bids.filter(b => b.stage === 'submitted' && !b.superseded && !b.estimate_amount).map(tag),
  };

  return {
    counts: { projects: projects.length, bids: bids.length, jobs: jobs.length, change_orders: cos.length, companies: companies.length },
    dupProjects, dupCompanies, dupBids, dupCOs, dupJobs, dupContacts, emptyCompanies, orphans,
    noBidProjects, jobsNoNumber, jobsAwaitingNumber, missing, overrides,
  };
}

function _describeOverride(o) {
  const k = (s) => (s || '').replace(/^job:/, 'Job ').replace(/^name:/, '');
  switch (o.type) {
    case 'company_alias':  return `Company alias — "${o.from}" → "${o.to}"`;
    case 'project_name':   return `Project rename — ${k(o.key)} → "${o.name}"`;
    case 'project_merge':  return `Project merge → "${o.name}" (${(o.keys || []).map(k).join(', ')})`;
    case 'project_delete': return `Deleted empty project — ${k(o.key)}`;
    case 'not_dup':        return `Not a duplicate (${o.kind}) — ${(o.keys || []).map(k).join(' · ')}`;
    default:               return o.type;
  }
}

// Remove a saved cleanup override. For not_dup, also clears the live ignored_pairs
// so the group reappears immediately; other types fully revert on next re-import.
async function removeOverride(id) {
  const M = getModels();
  const o = await M.CleanupOverride.findById(Number(id)).lean();
  if (!o) throw new Error('Override not found');
  if (o.type === 'not_dup') {
    const ids = [];
    if (o.kind === 'company') { const cs = await M.Company.find().lean(); (o.keys || []).forEach(key => { const c = cs.find(x => _norm(x.name) === key); if (c) ids.push(c._id); }); }
    else { for (const key of (o.keys || [])) { const p = await M.Project.findOne({ source_key: key }).lean(); if (p) ids.push(p._id); } }
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      await M.IgnoredPair.deleteOne({ kind: o.kind, a: Math.min(ids[i], ids[j]), b: Math.max(ids[i], ids[j]) });
    }
  }
  await M.CleanupOverride.deleteOne({ _id: o._id });
  return { removed: o._id, live_reverted: o.type === 'not_dup' };
}

// Stable key for a project (survives re-import): its import source_key, else its name.
async function _projKey(M, id) { const p = await M.Project.findById(Number(id)).lean(); return p ? (p.source_key || ('name:' + _norm(p.name))) : null; }
async function _recordOverride(doc) { const M = getModels(); await M.CleanupOverride.create({ _id: await nextId('cleanup_overrides'), ...doc }); }

// ── core merges (no override recording — used by both UI actions and replay) ──
async function _mergeProjectsCore(M, sid, ids) {
  await M.Bid.updateMany({ project_id: { $in: ids } }, { $set: { project_id: sid, updated_at: ts() } });
  await M.Job.updateMany({ project_id: { $in: ids } }, { $set: { project_id: sid, updated_at: ts() } });
  await M.Project.deleteMany({ _id: { $in: ids } });
}
async function _mergeCompaniesCore(M, sid, ids) {
  await M.Bid.updateMany({ awarded_company_id: { $in: ids } }, { $set: { awarded_company_id: sid, updated_at: ts() } });
  await M.Job.updateMany({ awarded_company_id: { $in: ids } }, { $set: { awarded_company_id: sid, updated_at: ts() } });
  await M.BidSubmission.updateMany({ company_id: { $in: ids } }, { $set: { company_id: sid, updated_at: ts() } });
  await M.Contact.updateMany({ company_id: { $in: ids } }, { $set: { company_id: sid, updated_at: ts() } });
  await M.BidCustomer.updateMany({ company_id: { $in: ids } }, { $set: { company_id: sid } });
  const dups = await M.BidCustomer.aggregate([{ $match: { company_id: sid } }, { $group: { _id: '$bid_id', rows: { $push: '$$ROOT' }, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }]);
  for (const d of dups) {
    const [keep, ...extra] = d.rows;
    const contacts = [...new Set(d.rows.flatMap(r => r.contact_ids || []))];
    await M.BidCustomer.updateOne({ _id: keep._id }, { $set: { contact_ids: contacts } });
    await M.BidCustomer.deleteMany({ _id: { $in: extra.map(r => r._id) } });
  }
  await M.Company.deleteMany({ _id: { $in: ids } });
}

// ── Merge duplicate projects (UI) — also records a project_merge override ──
async function mergeProjects(survivorId, mergeIds) {
  const M = getModels();
  const sid = Number(survivorId);
  const ids = (mergeIds || []).map(Number).filter(x => x && x !== sid);
  if (!ids.length) throw new Error('Nothing to merge');
  const survivor = await M.Project.findById(sid).lean();
  if (!survivor) throw new Error('Survivor project not found');
  const keys = [survivor.source_key || ('name:' + _norm(survivor.name))];
  for (const id of ids) { const k = await _projKey(M, id); if (k) keys.push(k); }
  await _mergeProjectsCore(M, sid, ids);
  await _recordOverride({ type: 'project_merge', keys: [...new Set(keys)], name: survivor.name });
  return { survivor: sid, merged: ids.length };
}

// ── Merge duplicate companies (UI) — records company_alias overrides ──
async function mergeCompanies(survivorId, mergeIds) {
  const M = getModels();
  const sid = Number(survivorId);
  const ids = (mergeIds || []).map(Number).filter(x => x && x !== sid);
  if (!ids.length) throw new Error('Nothing to merge');
  const survivor = await M.Company.findById(sid).lean();
  if (!survivor) throw new Error('Survivor company not found');
  const merged = await M.Company.find({ _id: { $in: ids } }).lean();
  await _mergeCompaniesCore(M, sid, ids);
  for (const c of merged) await _recordOverride({ type: 'company_alias', from: _norm(c.name), to: survivor.name });
  return { survivor: sid, merged: ids.length };
}

// ── Merge duplicate contacts — repoints any BidCustomer.contact_ids arrays
// and any Followup.contact_id (communications timeline) that reference a
// merged id to the survivor (deduping in case a bid somehow ended up
// referencing both), then deletes the merged rows.
async function mergeContacts(survivorId, mergeIds) {
  const M = getModels();
  const sid = Number(survivorId);
  const ids = (mergeIds || []).map(Number).filter(x => x && x !== sid);
  if (!ids.length) throw new Error('Nothing to merge');
  const survivor = await M.Contact.findById(sid).lean();
  if (!survivor) throw new Error('Survivor contact not found');
  const bcRows = await M.BidCustomer.find({ contact_ids: { $in: ids } }).lean();
  for (const bc of bcRows) {
    const newIds = [...new Set(bc.contact_ids.map(cid => ids.includes(cid) ? sid : cid))];
    await M.BidCustomer.updateOne({ _id: bc._id }, { $set: { contact_ids: newIds } });
  }
  await M.Followup.updateMany({ contact_id: { $in: ids } }, { $set: { contact_id: sid } });
  await M.Contact.deleteMany({ _id: { $in: ids } });
  return { survivor: sid, merged: ids.length };
}

// Delete a company with zero activity anywhere (Data Health "Empty
// companies"). Re-verifies at delete time (not just trusting the health
// snapshot) so a company that picked up activity in between can't be
// silently deleted out from under real data.
async function deleteCompany(id) {
  const M = getModels();
  const cid = Number(id);
  const company = await M.Company.findById(cid).lean();
  if (!company) throw new Error('Company not found');
  const [hasBidCustomer, hasContact, hasSubmission, hasAwardedBid, hasAwardedJob] = await Promise.all([
    M.BidCustomer.exists({ company_id: cid }), M.Contact.exists({ company_id: cid }),
    M.BidSubmission.exists({ company_id: cid }), M.Bid.exists({ awarded_company_id: cid }), M.Job.exists({ awarded_company_id: cid }),
  ]);
  if (hasBidCustomer || hasContact || hasSubmission || hasAwardedBid || hasAwardedJob) throw new Error('This company has activity — no longer empty, refresh Data Health.');
  await M.Company.deleteOne({ _id: cid });
  return { deleted: cid };
}

// Delete a duplicate change order (Data Health "Duplicate change orders" —
// same CO # created twice under one job, same double-click risk as
// duplicate bids). Only allowed at active_co — once it's been submitted,
// that's real progress, not a clean accident to undo.
async function deleteChangeOrder(id) {
  const M = getModels();
  const co = await M.ChangeOrder.findById(Number(id)).lean();
  if (!co) throw new Error('Change order not found');
  if (co.stage !== 'active_co') throw new Error(`Can't delete — this CO is already ${co.stage}, that's real progress.`);
  const label = [co.co_number, co.name].filter(Boolean).join(' — ') || `CO #${co._id}`;
  await M.Followup.deleteMany({ parent_type: 'change_order', parent_id: co._id });
  await M.Reminder.deleteMany({ parent_type: 'change_order', parent_id: co._id });
  await M.ChangeOrder.deleteOne({ _id: co._id });
  return { deleted: co._id, label };
}

// ── Merge duplicate jobs: move change orders to the survivor, carry over any
// fields it's missing (winning bid / company / PM / award date), delete the rest.
// Live-only fix for old-import artifacts (the job#-grouped importer prevents new
// duplicates, so no replay override is needed).
async function mergeJobs(survivorId, mergeIds) {
  const M = getModels();
  const sid = Number(survivorId);
  const ids = (mergeIds || []).map(Number).filter(x => x && x !== sid);
  if (!ids.length) throw new Error('Nothing to merge');
  const survivor = await M.Job.findById(sid).lean();
  if (!survivor) throw new Error('Survivor job not found');
  const merged = await M.Job.find({ _id: { $in: ids } }).lean();
  await M.ChangeOrder.updateMany({ job_id: { $in: ids } }, { $set: { job_id: sid, updated_at: ts() } });
  const fill = {};
  for (const j of merged) {
    if (!survivor.winning_bid_id && j.winning_bid_id) fill.winning_bid_id = j.winning_bid_id;
    if (!survivor.job_number && j.job_number) fill.job_number = j.job_number;
    if (!survivor.awarded_company_id && j.awarded_company_id) fill.awarded_company_id = j.awarded_company_id;
    if (!survivor.pm_id && j.pm_id) fill.pm_id = j.pm_id;
    if (!survivor.award_date && j.award_date) fill.award_date = j.award_date;
  }
  if (Object.keys(fill).length) await M.Job.updateOne({ _id: sid }, { $set: { ...fill, updated_at: ts() } });
  await M.Job.deleteMany({ _id: { $in: ids } });
  return { survivor: sid, merged: ids.length };
}

// ── "Not a duplicate": live ignored_pairs + a not_dup override (stable keys) ──
async function dismissDuplicates(kind, ids) {
  const M = getModels();
  const list = (ids || []).map(Number).filter(Boolean);
  if (list.length < 2) throw new Error('Need at least two ids');
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = Math.min(list[i], list[j]), b = Math.max(list[i], list[j]);
    if (!(await M.IgnoredPair.findOne({ kind, a, b }))) await M.IgnoredPair.create({ _id: await nextId('ignored_pairs'), kind, a, b });
  }
  // Stable keys for replay-on-reimport — only meaningful for projects/
  // companies, which the importer rebuilds. Contacts are never touched by
  // any import/rebuild, so the IgnoredPair rows above (keyed by their own
  // stable ids) are sufficient on their own; recording a CleanupOverride
  // for them would be storing a key that's never replayed against anything.
  if (kind === 'project' || kind === 'company') {
    let keys;
    if (kind === 'project') { keys = []; for (const id of list) { const k = await _projKey(M, id); if (k) keys.push(k); } }
    else { const cs = await M.Company.find({ _id: { $in: list } }).lean(); keys = cs.map(c => _norm(c.name)); }
    await _recordOverride({ type: 'not_dup', kind, keys: [...new Set(keys)] });
  }
  return { dismissed: list.length };
}

// ── Delete a truly-empty project (UI) — records a project_delete override ──
async function deleteEmptyProject(id) {
  const M = getModels();
  const pid = Number(id);
  if (await M.Bid.countDocuments({ project_id: pid })) throw new Error('Project still has bids');
  const jobs = await M.Job.find({ project_id: pid }).lean();
  for (const j of jobs) if (await M.ChangeOrder.countDocuments({ job_id: j._id })) throw new Error('Project still has change orders');
  const key = await _projKey(M, pid);
  await M.Job.deleteMany({ project_id: pid });
  await M.Project.deleteOne({ _id: pid });
  if (key) await _recordOverride({ type: 'project_delete', key });
  return { deleted: pid };
}

// Delete a truly-duplicate bid (Data Health "Duplicate bids" card — same
// bid # created twice under the same project by mistake, e.g. a double
// submit). Blocked on anything that represents real activity rather than a
// clean accident: a submission, or a decided (awarded/not_awarded) stage.
// NOTE: "closed" is NOT automatically blocked — closed is reachable straight
// from opportunity/active_bid with no submission ever happening (e.g. bids
// manually closed as "not pursuing" before the Excel import), so a closed
// duplicate with no submission is still a clean accident, not real history.
async function deleteBid(id, opts = {}) {
  const M = getModels();
  const bid = await M.Bid.findById(Number(id)).lean();
  if (!bid) throw new Error('Bid not found');
  const DECIDED = ['awarded', 'not_awarded'];
  if (DECIDED.includes(bid.stage)) throw new Error(`Can't delete — this bid is already ${bid.stage}, that's real history.`);
  const subs = await M.BidSubmission.find({ bid_id: bid._id }).lean();
  if (subs.length) {
    // An admin can force-delete an accidental duplicate even though it was submitted — but only while
    // nothing has been decided on it and no job came from it.
    if (!opts.force) throw new Error("Can't delete — this bid already has a submission. An admin can delete it as a duplicate from Data Health, or close it instead.");
    if (subs.some(s => s.outcome && s.outcome !== 'pending')) throw new Error("Can't delete — a customer on this bid already has an award/not-awarded decision, that's real history.");
    if (await M.Job.exists({ winning_bid_id: bid._id })) throw new Error("Can't delete — a job was created from this bid.");
    const subIds = subs.map(s => s._id);
    await M.Followup.deleteMany({ $or: [{ parent_type: 'bid', parent_id: bid._id }, { parent_type: 'bid_submission', parent_id: { $in: subIds } }] });
    await M.BidSubmission.deleteMany({ bid_id: bid._id });
  }
  await M.Note.deleteMany({ parent_type: 'bid', parent_id: bid._id });
  await M.ActionItem.deleteMany({ bid_id: bid._id });
  const label = [bid.bid_number, bid.project_name].filter(Boolean).join(' ') || `bid #${bid._id}`;
  await M.BidCustomer.deleteMany({ bid_id: bid._id });
  await M.Reminder.deleteMany({ parent_type: 'bid', parent_id: bid._id });
  // Gate 1-4 pilot task pack (if this bid has one) — would otherwise orphan.
  const gateTasks = await M.BidGateTask.find({ bid_id: bid._id }).lean();
  if (gateTasks.length) {
    await M.BidGateTaskEvent.deleteMany({ task_id: { $in: gateTasks.map(t => t._id) } });
    await M.BidGateTask.deleteMany({ bid_id: bid._id });
  }
  await M.Bid.deleteOne({ _id: bid._id });
  const proj = await M.Project.findById(bid.project_id).lean();
  const leftover = (await M.Bid.countDocuments({ project_id: bid.project_id })) + (await M.Job.countDocuments({ project_id: bid.project_id }));
  return { deleted: bid._id, label, project_id: bid.project_id, project_name: proj?.name || null, project_empty: leftover === 0 };
}

// ── Replay cleanup overrides onto freshly-imported data (called by import.js) ──
// company_alias is applied during the import build; this handles the rest.
async function applyCleanupOverrides() {
  const M = getModels();
  const overrides = await M.CleanupOverride.find().lean();
  const applied = { renames: 0, merges: 0, deletes: 0, not_dup: 0 };
  const findByKey = async (key) => {
    if (key.startsWith('job:')) return M.Project.findOne({ source_key: key }).lean();
    return (await M.Project.findOne({ source_key: key }).lean()) || M.Project.findOne({ name: new RegExp('^' + key.replace(/^name:/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') }).lean();
  };

  // 1. project merges (do before renames so the survivor exists)
  for (const o of overrides.filter(o => o.type === 'project_merge')) {
    const projs = [];
    for (const k of o.keys) { const p = await findByKey(k); if (p) projs.push(p); }
    if (projs.length < 2) continue;
    const survivor = projs.find(p => p.name === o.name) || projs[0];
    const others = projs.filter(p => p._id !== survivor._id).map(p => p._id);
    await _mergeProjectsCore(M, survivor._id, others);
    if (o.name) await M.Project.updateOne({ _id: survivor._id }, { $set: { name: o.name } });
    applied.merges++;
  }
  // 2. project renames
  for (const o of overrides.filter(o => o.type === 'project_name')) {
    const r = await M.Project.updateOne({ source_key: o.key }, { $set: { name: o.name } });
    if (r.matchedCount) applied.renames++;
  }
  // 3. empty project deletes
  for (const o of overrides.filter(o => o.type === 'project_delete')) {
    const p = await findByKey(o.key); if (!p) continue;
    if (await M.Bid.countDocuments({ project_id: p._id })) continue;
    const jobs = await M.Job.find({ project_id: p._id }).lean();
    let hasCo = false; for (const j of jobs) if (await M.ChangeOrder.countDocuments({ job_id: j._id })) hasCo = true;
    if (hasCo) continue;
    await M.Job.deleteMany({ project_id: p._id }); await M.Project.deleteOne({ _id: p._id }); applied.deletes++;
  }
  // 4. not-a-duplicate pairs → rebuild ignored_pairs from stable keys
  const allCompanies = await M.Company.find().lean();
  for (const o of overrides.filter(o => o.type === 'not_dup')) {
    const ids = [];
    for (const k of o.keys) {
      if (o.kind === 'project') { const p = await findByKey(k); if (p) ids.push(p._id); }
      else { const c = allCompanies.find(x => _norm(x.name) === k); if (c) ids.push(c._id); }
    }
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const a = Math.min(ids[i], ids[j]), b = Math.max(ids[i], ids[j]);
      if (!(await M.IgnoredPair.findOne({ kind: o.kind, a, b }))) await M.IgnoredPair.create({ _id: await nextId('ignored_pairs'), kind: o.kind, a, b });
    }
    applied.not_dup++;
  }
  return applied;
}

// ── Personal calendar subscription feed (webcal) ──────────────────────────────
// One token per team member, doubling as the public feed URL's auth (a
// calendar app polls this with no session/cookie, so the token itself has
// to be the unguessable secret). Feed contents mirror exactly what the
// in-app calendar's "My View" shows: due dates, follow-ups, walkthroughs,
// RFI due dates for bids/COs where this person is estimator, salesperson,
// or a sub-estimator — reuses getBidList/getCoList rather than re-deriving
// the same "mine" filter against raw Mongo queries.
async function getOrCreateCalendarToken(teamMemberId) {
  const M = getModels();
  const id = Number(teamMemberId);
  const existing = await M.CalendarToken.findOne({ team_member_id: id }).lean();
  if (existing) return existing._id;
  const token = crypto.randomBytes(24).toString('hex');
  await M.CalendarToken.create({ _id: token, team_member_id: id });
  return token;
}
async function resetCalendarToken(teamMemberId) {
  const M = getModels();
  const id = Number(teamMemberId);
  await M.CalendarToken.deleteMany({ team_member_id: id });
  const token = crypto.randomBytes(24).toString('hex');
  await M.CalendarToken.create({ _id: token, team_member_id: id });
  return token;
}
async function getTeamMemberIdByCalendarToken(token) {
  const M = getModels();
  const doc = await M.CalendarToken.findById(token).lean();
  return doc ? doc.team_member_id : null;
}
// Estimator out-of-office days, for the Calendar tab's "who's out" banner
// — cross-references the HR team's published shared calendar (a plain
// .ics link, see v2/hrCalendarFeed.js) against the team roster. Each
// all-day HR event is matched to a team member by their first name
// appearing as a whole word in the event summary (e.g. "Joe - PTO"
// matches Joe Monchek) — good enough for a single-person-per-event
// convention without needing a stricter/fragile full-name match. Returns
// {} (no banner anywhere) whenever the feed isn't configured or the read
// fails — this is a convenience overlay, never something that should
// break the calendar.
async function getEstimatorAvailability(startDate, endDate) {
  const hrCalendar = require('./hrCalendarFeed');
  if (!hrCalendar.isConfigured()) return {};
  const M = getModels();
  // Only estimators belong on this banner (plus Carrie Yaffe, who has
  // estimating oversight but role:'oversight' rather than 'estimator') —
  // sales/other oversight staff being out isn't relevant to bid coverage.
  // Project Managers (anyone assigned as a job's / bid's PM or APM, plus the APM
  // role) are on it too, so PM time off shows alongside the estimators'.
  const [events, pmJobIds, pmBidIds, apmJobIds, apmBidIds] = await Promise.all([
    hrCalendar.getHrCalendarEvents(startDate, endDate),
    M.Job.distinct('pm_id'), M.Bid.distinct('pm_id'), M.Job.distinct('apm_id'), M.Bid.distinct('apm_id'),
  ]);
  const pmIds = [...new Set([...pmJobIds, ...pmBidIds, ...apmJobIds, ...apmBidIds].filter(x => x != null))];
  const members = await M.TeamMember.find({ active: 1, $or: [{ role: { $in: ['estimator', 'apm'] } }, { _id: { $in: pmIds } }, { email: 'cyaffe@libertyintegrated.com' }] }).lean();
  const namedMembers = members
    .map(m => ({ id: m._id, name: m.name, initials: m.initials, first: (m.name || '').trim().split(/\s+/)[0] }))
    .filter(m => m.first);

  const byDate = {};
  for (const ev of events) {
    // Full name first ("Kevin Clark - Out" → Kevin Clark only) — matters
    // whenever two team members share a first name (e.g. Kevin Clark and
    // Kevin Landis), where a bare first-name match would wrongly flag both
    // off the same event. Only fall back to first-name-only (for titles
    // that never had a last name, like "Ray - Vacation") when no full-name
    // match was found at all.
    const fullMatches = namedMembers.filter(m => m.name && ev.summary.toLowerCase().includes(m.name.toLowerCase()));
    const matched = fullMatches.length ? fullMatches : namedMembers.filter(m => {
      const escaped = m.first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // A whole-word first-name hit isn't enough on its own — "Pat" matches
      // both "Pat McCreesh - Out" AND "Pat Bray - Out" (a field guy who
      // isn't even in this roster), and used to silently flag Pat McCreesh
      // for someone else's time off (confirmed happening for Pat McCreesh/
      // Pat Bray and Darren Delaney/Darren Kelly). If a name-shaped word
      // immediately follows the matched first name — almost always a real
      // surname, per the "First Last - Reason" convention — only accept the
      // match when it's actually THIS member's own last name; a bare first
      // name with nothing (or just the reason) following it, like
      // "Ray - Vacation", still matches as before.
      const hit = new RegExp(`\\b${escaped}\\b(?:\\s+([A-Za-z][\\w'-]*))?`, 'i').exec(ev.summary);
      if (!hit) return false;
      const following = hit[1];
      if (!following) return true;
      const last = (m.name || '').trim().split(/\s+/).slice(1).join(' ');
      return !last || following.toLowerCase() === last.toLowerCase();
    });
    if (!matched.length) continue;
    // end is exclusive per Graph/iCalendar convention for all-day events —
    // walk [start, end) so a single-day absence (end = start+1) still
    // resolves to exactly the one day it's actually for.
    let d = new Date(ev.start + 'T00:00:00Z');
    const endD = new Date((ev.end || ev.start) + 'T00:00:00Z');
    if (endD <= d) endD.setUTCDate(d.getUTCDate() + 1);
    while (d < endD) {
      const ds = d.toISOString().slice(0, 10);
      (byDate[ds] = byDate[ds] || []).push(...matched.map(m => ({ id: m.id, name: m.name, initials: m.initials })));
      d.setUTCDate(d.getUTCDate() + 1);
    }
  }
  Object.keys(byDate).forEach(ds => {
    const seen = new Set();
    byDate[ds] = byDate[ds].filter(m => !seen.has(m.id) && seen.add(m.id));
  });
  return byDate;
}

// ── TV Kiosk (v2) — replaces the old v1-only /api/tv/data aggregation.
// Same response shape the existing tv.js already renders (bids/wins/stats),
// just sourced from v2's Bid + ChangeOrder instead of v1's single Bid
// collection (which conflated a CO into `stage: 'active_co'` on the same
// document — v2 keeps them as genuinely separate entities, so this merges
// them back into one list with that same stage string tv.js already
// branches on). `customer` is a single display string, not a real field in
// v2 (a bid can have several) — joined from BidCustomer for a Bid, or the
// awarded company for a CO (COs don't have their own customer roster,
// they belong to a Job that's already been awarded to one).
// LOOKAHEAD_DAYS mirrors tv.js's own client-side window (renderRows filters
// to the same 14 days) — kept in sync here so the walkthrough rows this
// sends actually fall inside what the table will show.
const TV_WALKTHROUGH_LOOKAHEAD_DAYS = 14;
async function getTvData() {
  const M = getModels();
  // Unlike the old v1 board (a due-date list only), this also needs every
  // upcoming/today walk-through regardless of the bid's own stage — a
  // walk-through is usually scheduled well before a bid even reaches
  // active_bid, and stays relevant through submitted too — so bids are
  // fetched broadly (any non-superseded stage) rather than the narrower
  // active_bid/awarded set the due-date list itself still uses.
  const todayStr0 = new Date().toISOString().slice(0, 10);
  const [bids, cos, jobs, projects, companies, bidCustomers, members, oooToday] = await Promise.all([
    M.Bid.find({ superseded: { $ne: 1 } }).lean(),
    M.ChangeOrder.find({ stage: 'active_co', superseded: { $ne: 1 } }).lean(),
    M.Job.find().lean(),
    M.Project.find().lean(),
    M.Company.find().lean(),
    M.BidCustomer.find().lean(),
    M.TeamMember.find().lean(),
    M.OutOfOffice.find({ date: todayStr0, checked_in_at: null }).lean(),
  ]);
  const pName = {}; const pOnHold = {};
  projects.forEach(p => { pName[p._id] = p.name; pOnHold[p._id] = !!p.on_hold; });
  const coName = {}; companies.forEach(c => coName[c._id] = c.name);
  const jobById = {}; jobs.forEach(j => jobById[j._id] = j);
  const tm = {}; members.forEach(m => tm[m._id] = m);
  const custNamesByBid = {};
  bidCustomers.forEach(bc => (custNamesByBid[bc.bid_id] = custNamesByBid[bc.bid_id] || []).push(coName[bc.company_id]));

  const today = new Date().toISOString().slice(0, 10);
  const in7 = new Date(); in7.setDate(in7.getDate() + 7);
  const weekEnd = in7.toISOString().slice(0, 10);
  const lookaheadCutoff = new Date(); lookaheadCutoff.setDate(lookaheadCutoff.getDate() + TV_WALKTHROUGH_LOOKAHEAD_DAYS);
  const lookaheadStr = lookaheadCutoff.toISOString().slice(0, 10);
  const pType = {}; projects.forEach(p => pType[p._id] = p.type_of_work || null);

  // An on-hold project's bids/COs shouldn't show as due/overdue on a shared
  // TV board any more than they should on the Dashboard (same bug, same
  // fix as getDashboard's pOnHold guard) — walk-throughs stay visible
  // either way, since those are real scheduled commitments regardless of
  // whether the bid itself is paused.
  const activeBids = bids.filter(b => b.stage === 'active_bid' && !pOnHold[b.project_id]);
  // Sub-estimators, shaped the same way walk-through assignees are (id/
  // name/initials/scope) — per Joe, shown as a real named line with their
  // scope (not just a small chip) plus their own avatar next to the lead
  // estimator's.
  const subEstimatorsFor = (b) => (b.sub_estimators || [])
    .map(s => tm[s.estimator_id] ? { id: s.estimator_id, name: tm[s.estimator_id].name, initials: tm[s.estimator_id].initials, scope: s.scope } : null)
    .filter(Boolean);

  // Walk-throughs — computed up front so each bid can carry its own
  // nearest upcoming one as real column data (see fmtBid's
  // next_walkthrough_date), not just as a separate row that might be
  // pages away by the time it scrolls past. "if you don't see someone at
  // their desk, check the board" (per Joe) still gets outToday (always
  // visible, never paged away) and walkthroughRows (its own row in the
  // table, for anything in the lookahead window).
  const outToday = [];
  const walkthroughRows = [];
  const nextWalkthroughByBid = {};
  for (const b of bids) {
    for (const w of (b.walkthroughs || [])) {
      if (!w.date) continue;
      const assignees = (w.assignees || [])
        .map(a => tm[a.member_id] ? { id: a.member_id, name: tm[a.member_id].name, initials: tm[a.member_id].initials } : null)
        .filter(Boolean);
      const siteCompany = w.company_id ? coName[w.company_id] : null;
      const projectName = pName[b.project_id] || '—';
      if (w.date === today) {
        outToday.push({ type: 'walkthrough', project_name: projectName, company: siteCompany, time: w.time || null, all_day: false, assignees });
      }
      if (w.date >= today && w.date <= lookaheadStr) {
        walkthroughRows.push({
          id: `wt-${b._id}-${w._id}`, bid_number: b.bid_number || null, stage: 'walkthrough',
          project_name: projectName, project_type: pType[b.project_id] || null, customer: siteCompany,
          estimate_due_date: w.date, due_time: w.time || null, estimate_amount: null,
          estimate_pct_complete: 0, award_date: null, rfi_due_date: null, next_walkthrough_date: null, next_walkthrough_time: null,
          estimator_id: assignees[0]?.id || null, estimator_initials: assignees[0]?.initials || null,
          estimator_name: assignees[0]?.name || null, salesperson_initials: null,
          sub_estimators: [], assignees,
        });
        const existing = nextWalkthroughByBid[b._id];
        if (!existing || w.date < existing.date || (w.date === existing.date && (w.time || '99:99') < (existing.time || '99:99'))) {
          nextWalkthroughByBid[b._id] = { date: w.date, time: w.time || null };
        }
      }
    }
  }
  // Logged "out of office" entries (2026-09-25) — a person working
  // somewhere other than their desk for any reason (walkthrough, meeting,
  // site visit, personal), not just the walkthrough-specific case above.
  // Same outToday list, so "if you don't see someone, check the board"
  // covers every reason someone might be away, not only walk-throughs.
  const resolveOooParent = await resolveOooParents(M, oooToday);
  oooToday.forEach(o => {
    const member = tm[o.team_member_id];
    if (!member) return;
    const parent = o.parent_type ? resolveOooParent(o.parent_type, o.parent_id) : null;
    outToday.push({
      type: 'ooo', reason: o.reason, all_day: !!o.all_day, time: o.all_day ? null : (o.time || null),
      parent_label: parent?.label || null, parent_project: parent?.project_name || null,
      assignees: [{ id: o.team_member_id, name: member.name, initials: member.initials }],
    });
  });
  outToday.sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99'));

  const fmtBid = b => ({
    id: b._id, bid_number: b.bid_number || null, stage: b.stage,
    project_name: pName[b.project_id] || '—', project_type: pType[b.project_id] || null,
    customer: (custNamesByBid[b._id] || []).filter(Boolean).join(', ') || null,
    estimate_due_date: b.due_date || null, estimate_amount: b.estimate_amount || null,
    estimate_pct_complete: 0, award_date: b.award_date || null,
    // RFI Due and Walkthrough are their own columns now, not crammed into
    // one catch-all "Details" cell — per Joe, that made it unclear which
    // was which and left no room for anything else.
    rfi_due_date: b.rfi_due_date || null,
    next_walkthrough_date: nextWalkthroughByBid[b._id]?.date || null,
    next_walkthrough_time: nextWalkthroughByBid[b._id]?.time || null,
    estimator_id: b.estimator_id || null, estimator_initials: tm[b.estimator_id]?.initials || null,
    estimator_name: tm[b.estimator_id]?.name || null, salesperson_initials: tm[b.salesperson_id]?.initials || null,
    sub_estimators: subEstimatorsFor(b),
  });
  const fmtCo = c => {
    const job = jobById[c.job_id];
    return {
      id: c._id, bid_number: c.co_number || null, stage: 'active_co',
      project_name: job ? (pName[job.project_id] || '—') : '—', project_type: job ? (pType[job.project_id] || null) : null,
      customer: job?.awarded_company_id ? coName[job.awarded_company_id] : null,
      description: c.name || null,
      estimate_due_date: c.due_date || null, estimate_amount: c.estimate_amount || null,
      estimate_pct_complete: 0, award_date: null, rfi_due_date: null, next_walkthrough_date: null, next_walkthrough_time: null,
      estimator_id: c.estimator_id || null, estimator_initials: tm[c.estimator_id]?.initials || null,
      estimator_name: tm[c.estimator_id]?.name || null, salesperson_initials: null,
      sub_estimators: [],
    };
  };
  const activeCos = cos.filter(c => { const job = jobById[c.job_id]; return !job || !pOnHold[job.project_id]; });
  const merged = [...activeBids.map(fmtBid), ...activeCos.map(fmtCo)];

  const since = new Date(); since.setDate(since.getDate() - 60);
  const sinceStr = since.toISOString().slice(0, 10);
  const wins = bids
    .filter(b => b.stage === 'awarded' && b.award_date && b.award_date >= sinceStr)
    .sort((a, b) => (b.award_date || '').localeCompare(a.award_date || ''))
    .slice(0, 15)
    .map(fmtBid);

  // RFI cutoffs are a real, currently-missing deadline for a bid still
  // being priced — unlike a dollar figure (which doesn't exist yet pre-
  // submission and was mostly blank on the board), this is genuine,
  // forward-looking, actionable data at exactly the stage this board is
  // actually about. Reports (not this board) is where monthly $ totals
  // belong — that page already has real drill-down for it.
  const rfisDueThisWeek = activeBids.filter(b => b.rfi_due_date && b.rfi_due_date >= today && b.rfi_due_date <= weekEnd).length;

  return {
    bids: [...merged, ...walkthroughRows],
    wins,
    outToday,
    stats: {
      activeBids: activeBids.length,
      activeCOs: activeCos.length,
      rfisDueThisWeek,
      dueThisWeek: merged.filter(b => b.estimate_due_date >= today && b.estimate_due_date <= weekEnd).length,
      overdueCount: merged.filter(b => b.estimate_due_date && b.estimate_due_date < today).length,
      walkthroughsToday: outToday.length,
    },
    timestamp: new Date().toISOString(),
  };
}

async function buildIcsFeed(teamMemberId) {
  const M = getModels();
  const id = Number(teamMemberId);
  const [member, opp, active, sub, activeCo, subCo] = await Promise.all([
    M.TeamMember.findById(id).lean(),
    getBidList('opportunity'), getBidList('active_bid'), getBidList('submitted'),
    getCoList('active_co'), getCoList('submitted_co'),
  ]);
  const mine = r => r.estimator?.id === id || r.salesperson?.id === id || (r.sub_estimators || []).some(se => se.id === id);
  const bids = [...opp, ...active, ...sub].filter(mine);
  const cos = [...activeCo, ...subCo].filter(mine);

  // getBidList's shaping doesn't carry each walk-through's site
  // contact/company (list views only ever showed the date chip) — pull the
  // raw walkthroughs straight off the Bid docs so the feed can resolve and
  // include the site contact's name/phone in each walk-through's event.
  const rawWalkthroughsByBid = {};
  if (bids.length) {
    const rawBids = await M.Bid.find({ _id: { $in: bids.map(b => b.id) } }, { walkthroughs: 1 }).lean();
    rawBids.forEach(rb => { rawWalkthroughsByBid[rb._id] = rb.walkthroughs || []; });
  }
  const wtContactIds = Object.values(rawWalkthroughsByBid).flat().map(w => w.contact_id).filter(Boolean);
  const wtCompanyIds = Object.values(rawWalkthroughsByBid).flat().map(w => w.company_id).filter(Boolean);
  const [wtContacts, wtCompanies] = await Promise.all([
    wtContactIds.length ? M.Contact.find({ _id: { $in: wtContactIds } }).lean() : [],
    wtCompanyIds.length ? M.Company.find({ _id: { $in: wtCompanyIds } }).lean() : [],
  ]);
  const wtContactById = {}; wtContacts.forEach(c => { wtContactById[c._id] = c; });
  const wtCompanyById = {}; wtCompanies.forEach(c => { wtCompanyById[c._id] = c; });

  const vevents = [];
  const HOST = 'lis-estimating-calendar.onrender.com';
  for (const b of bids) {
    const label = `${b.project}${b.bid_number ? ` (#${b.bid_number})` : ''}`;
    if (b.due_date) vevents.push(ics.buildVEvent({
      uid: `bid-${b.id}-due@${HOST}`, summary: `Due: ${label}`,
      description: b.customers?.length ? `Customer(s): ${b.customers.join(', ')}` : undefined,
      dateStr: b.due_date, timeStr: b.due_time,
    }));
    if (b.next_followup_date) vevents.push(ics.buildVEvent({
      uid: `bid-${b.id}-followup@${HOST}`, summary: `Follow-up: ${label}`, dateStr: b.next_followup_date,
    }));
    for (const w of b.walkthroughs || []) {
      if (!w.date) continue;
      const rawW = (rawWalkthroughsByBid[b.id] || []).find(x => x._id === w.id);
      const contact = rawW?.contact_id ? wtContactById[rawW.contact_id] : null;
      const company = rawW?.company_id ? wtCompanyById[rawW.company_id] : null;
      const contactName = contact ? [contact.first_name, contact.last_name].filter(Boolean).join(' ') : null;
      const descParts = [];
      if (contactName) descParts.push(`Site contact: ${contactName}${company ? ` (${company.name})` : ''}${contact.phone ? ' — ' + contact.phone : ''}`);
      vevents.push(ics.buildVEvent({
        uid: `bid-${b.id}-walkthrough-${w.id}@${HOST}`, summary: `🚶 Walkthrough: ${label}`,
        description: descParts.length ? descParts.join('\n') : undefined,
        dateStr: w.date, timeStr: w.time,
      }));
    }
    if (b.rfi_due_date) vevents.push(ics.buildVEvent({
      uid: `bid-${b.id}-rfi@${HOST}`, summary: `RFI Due: ${label}`, dateStr: b.rfi_due_date, timeStr: b.rfi_due_time,
    }));
  }
  for (const c of cos) {
    const label = `${c.co_number} — ${c.name}`;
    if (c.due_date) vevents.push(ics.buildVEvent({
      uid: `co-${c.id}-due@${HOST}`, summary: `CO Due: ${label}`, dateStr: c.due_date,
    }));
    if (c.next_followup_date) vevents.push(ics.buildVEvent({
      uid: `co-${c.id}-followup@${HOST}`, summary: `CO Follow-up: ${label}`, dateStr: c.next_followup_date,
    }));
  }
  return ics.buildCalendar(vevents, `${member?.name || 'My'} — LIS Estimating`);
}

// ── Gate 1-4 pilot (docs/GATES_1_4_IMPLEMENTATION_PLAN.md) ───────────────────
// New Bids only. Never blocks a Calendar transition — every call site below
// runs strictly AFTER the transition's own primary write already succeeded,
// same placement convention as events.safeEmit(). No liberty-core emission
// yet (plan §6/§8 — deliberately deferred to a later phase).
const { GATE_TASK_TEMPLATE, SOP_DOCUMENT_NUMBER, SOP_VERSION, TEMPLATE_VERSION } = require('./gateTaskTemplate');
const GATE_UPDATE_STATUSES = ['verified', 'on_hold', 'needs_information'];

// Stamps the full 44-task template (all Gate 1-4 criteria, plan §6.2.2 — the
// set is not trimmed) onto a brand-new Bid. Called once, from
// createOpportunity — createDirectBid delegates through createOpportunity
// internally, so this naturally covers both entry points (lead/opportunity
// creation and direct active_bid creation) without a second call site.
// Failure here must never break bid creation itself.
async function createGateTaskPack(bidId, projectId, actorId) {
  try {
    const M = getModels();
    const n = GATE_TASK_TEMPLATE.length;
    const [actor, taskIds, eventIds] = await Promise.all([
      actorId ? M.TeamMember.findById(Number(actorId)).lean() : null,
      nextIdBlock('bid_gate_tasks', n),
      nextIdBlock('bid_gate_task_events', n),
    ]);
    const taskDocs = GATE_TASK_TEMPLATE.map((tpl, i) => ({
      _id: taskIds[i], bid_id: bidId, project_id: projectId,
      task_key: tpl.task_key, criterion_text: tpl.criterion_text, plain_text: tpl.plain_text || null,
      sop_document_number: SOP_DOCUMENT_NUMBER, sop_version: SOP_VERSION, template_version: TEMPLATE_VERSION,
      gate: tpl.gate, phase: tpl.phase, evidence_class: tpl.evidence_class, responsible_role: tpl.responsible_role,
      pilot_exception: tpl.pilot_exception || null, created_by: actorId || null, origin: 'new_bid',
    }));
    const eventDocs = GATE_TASK_TEMPLATE.map((tpl, i) => ({
      _id: eventIds[i], task_id: taskIds[i], bid_id: bidId, actor_id: actorId || null, actor_snapshot: actor?.name || null,
      event_type: 'task_created', status: 'not_started',
    }));
    // Two bulk inserts instead of 44 x 4 sequential round-trips (was the
    // whole app's slowdown — see nextIdBlock's comment).
    await Promise.all([M.BidGateTask.insertMany(taskDocs), M.BidGateTaskEvent.insertMany(eventDocs)]);
  } catch (e) { console.error('[gate pilot] createGateTaskPack failed:', e.message); }
}

// Appends one automatic-evidence event to the named task, if this bid has a
// task pack at all (older, pre-pilot bids don't — silently no-ops, exactly
// like a missing task is meant to be informational-only per plan §6.1).
// Never throws — always called after the real Calendar write it's
// observing has already succeeded.
async function recordGateAutomaticEvidence(bidId, taskKey, evidenceLabel, actorId) {
  try {
    const M = getModels();
    const task = await M.BidGateTask.findOne({ bid_id: Number(bidId), task_key: taskKey }).lean();
    if (!task) return;
    const actor = actorId ? await M.TeamMember.findById(Number(actorId)).lean() : null;
    const eventId = await nextId('bid_gate_task_events');
    await M.BidGateTaskEvent.create({
      _id: eventId, task_id: task._id, bid_id: task.bid_id, actor_id: actorId || null, actor_snapshot: actor?.name || null,
      event_type: 'automatic_evidence_recorded', status: 'evidence_recorded',
      evidence: [{ type: 'calendar_action', label: evidenceLabel, ref: null, captured_at: ts() }],
    });
  } catch (e) { console.error('[gate pilot] recordGateAutomaticEvidence failed:', e.message); }
}

// Read model for the Bid Gate Checklist UI — current status/latest note/
// latest evidence are DERIVED from the event history each call (plan
// §4.1's disposable read projection), never stored as a mutable field.
async function getGateTasksForBid(bidId) {
  const M = getModels();
  const tasks = await M.BidGateTask.find({ bid_id: Number(bidId) }).sort({ gate: 1, _id: 1 }).lean();
  if (!tasks.length) return [];
  const taskIds = tasks.map(t => t._id);
  const events = await M.BidGateTaskEvent.find({ task_id: { $in: taskIds } }).sort({ _id: 1 }).lean();
  const eventsByTask = {};
  events.forEach(e => (eventsByTask[e.task_id] = eventsByTask[e.task_id] || []).push(e));
  return tasks.map(t => {
    const evs = eventsByTask[t._id] || [];
    const latest = evs[evs.length - 1] || null;
    const lastWithNote = [...evs].reverse().find(e => e.note);
    const lastWithEvidence = [...evs].reverse().find(e => e.evidence?.length);
    return {
      id: t._id, gate: t.gate, phase: t.phase, task_key: t.task_key,
      criterion_text: t.criterion_text, plain_text: t.plain_text,
      evidence_class: t.evidence_class, responsible_role: t.responsible_role,
      pilot_exception: t.pilot_exception,
      status: latest?.status || 'not_started',
      latest_note: lastWithNote ? { note: lastWithNote.note, by: lastWithNote.actor_snapshot, at: lastWithNote.at } : null,
      latest_evidence: lastWithEvidence ? lastWithEvidence.evidence : [],
      history_count: evs.length,
      updated_at: latest?.at || t.created_at,
    };
  });
}

// The PC's update action — one append-only event capturing whatever was
// actually submitted (a note, an evidence reference, a status decision, or
// any combination), never a mutation of a prior event. Status only moves
// when the PC explicitly picks verified/on_hold/needs_information; a
// plain note-only update carries the currently-effective status forward
// unchanged so the history doesn't read as a status change that never happened.
async function addGateTaskUpdate(taskId, data, actor) {
  const M = getModels();
  const task = await M.BidGateTask.findById(Number(taskId)).lean();
  if (!task) throw new Error('Gate task not found');
  const note = data.note ? String(data.note).trim() : null;
  const evidenceLabel = data.evidence_label ? String(data.evidence_label).trim() : null;
  const evidenceRef = data.evidence_url ? String(data.evidence_url).trim() : null;
  const status = GATE_UPDATE_STATUSES.includes(data.status) ? data.status : null;
  if (!note && !evidenceLabel && !evidenceRef && !status) {
    throw new Error('Add a note, an evidence reference, or a status to record an update.');
  }
  const lastEvent = await M.BidGateTaskEvent.findOne({ task_id: task._id }).sort({ _id: -1 }).lean();
  const effectiveStatus = status || lastEvent?.status || 'not_started';
  // Gate 4's verification task carries a documented pilot exception (plan
  // §Pilot Decisions) — stamp it onto the verification event itself, not
  // just the static template, so the exception is visible in the audit
  // trail at the moment it was actually used, not only in the task description.
  const exception = (task.task_key === 'g4.pilot_verification' && status === 'verified') ? {
    pilot_exception: true,
    reason: 'PC verified Gate 4 during the pilot — a documented exception to the current draft SOP, which assigns Gate 4 verification to the Operations Manager (PC recused).',
  } : null;
  const eventId = await nextId('bid_gate_task_events');
  await M.BidGateTaskEvent.create({
    _id: eventId, task_id: task._id, bid_id: task.bid_id, actor_id: actor?.id || null, actor_snapshot: actor?.name || null,
    event_type: status === 'verified' ? 'verified' : status ? 'returned' : 'manual_update',
    status: effectiveStatus, note, evidence: (evidenceLabel || evidenceRef) ? [{ type: 'other', label: evidenceLabel, ref: evidenceRef, captured_at: ts() }] : [],
    verifier_id: status === 'verified' ? (actor?.id || null) : null,
    verified_at: status === 'verified' ? ts() : null,
    verification_decision: status === 'verified' ? 'verified' : null,
    exception,
  });
  return { task_id: task._id, status: effectiveStatus };
}

module.exports = {
  getProjects, getJobsPicker, getProjectDetail, getMeta, getDashboard, getBidList, getCoList, getSearchResults, getDataHealth, mergeProjects, mergeCompanies, mergeJobs,
  dismissDuplicates, deleteEmptyProject, applyCleanupOverrides, removeOverride,
  recomputeBidHeadline, recomputeBidFollowup, nextId, getHolidays, getHolidaysAround, getHolidayNames, getHolidayNamesAround, addWorkingDays, isWeekendOrHoliday,
  createOpportunity, createDirectBid, startBid, submitBid, addSubmission, reactivateBid, addBidCustomers, updateOpportunity, adminUpdate,
  promoteLead, demoteToLead,
  getReleaseNotes, createReleaseNote, deleteReleaseNote, getUnseenReleaseCount, markReleasesSeen,
  getMyPendingJobs, getAllPendingJobs,
  getGateTasksForBid, addGateTaskUpdate,
  getContacts, getContactDetail, createContact, updateContact, deleteContact, getContactBids, getCompanyBids,
  getCompanyCommunications, getContactCommunications, getAllCommunications,
  addBidCustomerContact, removeBidCustomerContact, setBidCustomerPortalUrl,
  awardSubmission, notAwardSubmission, revertAward, revertNotAwarded, closeBid, approveToBid, unapproveToBid, logFollowupV2, updateFollowup,
  createLegacyJob, updateJob, updateJobPermits, setJobTurnover, requestFaQuote, getFaQuoteDetail, enterFaQuote, cancelFaQuote, loadFaQuote, previewRfcPdf, getAttachment, addCoAttachment, removeCoAttachment, getTurnovers, getActionItems, createActionItem, updateActionItem, setActionItemDone, addActionItemComment, setCompanySalespeople, getCustomerAssignments, createRevisionRequest, getRevisionRequests, decideRevisionRequest, deleteActionItem, fmtActionItems, getPermitsOverview, createPermit, updatePermit, addPermitUpdate, loadJob, permitAction, getStalePermits, markPermitsNudged, deletePermit, permitJobNumber,
  createChangeOrder, submitCO, approveCO, notApproveCO, voidCO, reopenCO, reviseCO,
  createCoRequest, approveCoRequest, unapproveCoRequest, startCoRequest,
  _norm, resolveCompanyByName, ensureBidCustomer, teamMap,
  addReminder, dismissReminder, deleteReminder, getRemindersFor, getDueReminders, markReminderEmailed, setProjectOnHold,
  addWalkthrough, updateWalkthrough, removeWalkthrough, getBidsNeedingWalkthroughReminder, markWalkthroughReminderSent, setWalkthroughRsvp,
  addNote, updateNote, deleteNote, getNotesFor,
  logOutOfOffice, getOutOfOfficeUpcoming, getOutOfOfficeHistory, deleteOutOfOffice, checkInOutOfOffice,
  getDigest,
  getTeamV2, createTeamMemberV2, updateTeamMemberV2, updateMyNotificationPrefs, updateSettingsV2, getSettings,
  removeBidCustomer, createCompanyV2, deleteBid, addSubEstimator, removeSubEstimator,
  updateBidDueDate, updateCoDueDate,
  logActivity, getActivityLog, undoActivity, bidLabel, coLabel, loadBid, loadCO, loadSubmission,
  mergeContacts, deleteCompany, deleteChangeOrder,
  getVendors, VENDOR_CATEGORIES,
  getReports, getReportsBidDrilldown, getReportsCustomerDrilldown, getGcAwardReviewQueue, setSubmissionGcAwarded, setGcOutcome, setAwaitingPo, projectLabel,
  getOrCreateCalendarToken, resetCalendarToken, getTeamMemberIdByCalendarToken, buildIcsFeed, getEstimatorAvailability, getTvData,
};
