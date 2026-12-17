/**
 * v2/routes.js — v2 preview API, mounted by the main server.
 *
 * All paths begin with /api/v2/ so the global auth middleware in server.js
 * protects them automatically (any /api/* path requires a session).
 * Reads ONLY the isolated estimating_v2_test database.
 */
const express = require('express');
const v2db = require('./db');
const jis = require('./jis');
const bulkAddr = require('./bulkAddressImport');
const notify = require('./notify');
const maindb = require('../db');   // v1 db — for the logged-in user's admin flag
const directory = require('./directory');

const router = express.Router();

// Admin gate — the logged-in user is a real v1 user; check their is_admin flag.
async function requireAdmin(req, res, next) {
  try {
    const actor = await maindb.getMember(req.session.userId);
    if (!actor?.is_admin) return res.status(403).json({ error: 'Admin only' });
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}

// Same generic editor as requireAdmin gates, but a bid/CO's own assigned
// estimator or salesperson (bid) / estimator (CO) can also edit it, even
// without admin rights — same courtesy extends to a bid_submission via its
// parent bid's assignment. Everything else routed through this editor
// (project/company/job, or a bid/CO/submission they AREN'T assigned to)
// still requires real admin. Scoped to just the :entity/:id PATCH route,
// not the merge/delete/other admin-only actions.
async function requireAdminOrAssigned(req, res, next) {
  try {
    const actor = await maindb.getMember(req.session.userId);
    if (actor?.is_admin) return next();
    const { entity, id } = req.params;
    if (actor && entity === 'bid') {
      const bid = await v2db.loadBid(id).catch(() => null);
      if (bid && (bid.estimator_id === actor.id || bid.salesperson_id === actor.id)) return next();
    } else if (actor && entity === 'change_order') {
      const co = await v2db.loadCO(id).catch(() => null);
      if (co && co.estimator_id === actor.id) return next();
    } else if (actor && entity === 'bid_submission') {
      const sub = await v2db.loadSubmission(id).catch(() => null);
      const bid = sub ? await v2db.loadBid(sub.bid_id).catch(() => null) : null;
      if (sub && sub.salesperson_id === actor.id) return next();   // the customer's own salesperson
      if (bid && (bid.estimator_id === actor.id || bid.salesperson_id === actor.id)) return next();
    }
    return res.status(403).json({ error: 'Admin only' });
  } catch (e) { res.status(500).json({ error: e.message }); }
}

router.get('/api/v2/projects', async (req, res) => {
  try { res.json(await v2db.getProjects()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/jobs-picker', async (req, res) => {
  try { res.json(await v2db.getJobsPicker()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/jobs-pending-mine', async (req, res) => {
  try { res.json(await v2db.getMyPendingJobs(req.session.userId)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/jobs-pending-all', async (req, res) => {
  try { res.json(await v2db.getAllPendingJobs()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/projects/:id', async (req, res) => {
  try {
    const detail = await v2db.getProjectDetail(req.params.id);
    if (!detail) return res.status(404).json({ error: 'Not found' });
    res.json(detail);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/dashboard', async (req, res) => {
  try { res.json(await v2db.getDashboard(req.session.userId, req.query.mine_only === 'true')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/bid-list', async (req, res) => {
  try { res.json(await v2db.getBidList(req.query.stage)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/co-list', async (req, res) => {
  try { res.json(await v2db.getCoList(req.query.stage)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/search', async (req, res) => {
  try { res.json(await v2db.getSearchResults(req.query.q)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/digest', async (req, res) => {
  try { res.json(await v2db.getDigest()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Team (v2's own roster — see v2/notify.js for the id-space note) ───────────
router.get('/api/v2/team',            async (req, res) => { try { res.json(await v2db.getTeamV2()); } catch (e) { res.status(500).json({ error: e.message }); } });

// ── Settings (v2's own follow-up timer config) ────────────────────────────────
router.get('/api/v2/settings',        async (req, res) => { try { res.json(await v2db.getSettings()); } catch (e) { res.status(500).json({ error: e.message }); } });

// ── Personal calendar subscription feed (webcal) ──────────────────────────────
// mailer.js hardcodes this same URL (no env-driven APP_URL exists yet) —
// keep the two in sync if the domain ever changes.
const APP_URL = 'https://lis-estimating-calendar.onrender.com';
function calendarFeedUrls(token) {
  const path = `/api/v2/calendar-feed/${token}/calendar.ics`;
  return { token, ics_url: `${APP_URL}${path}`, webcal_url: `webcal://${APP_URL.replace(/^https?:\/\//, '')}${path}` };
}
router.get('/api/v2/my-calendar-feed', async (req, res) => {
  try { res.json(calendarFeedUrls(await v2db.getOrCreateCalendarToken(req.session.userId))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/v2/my-calendar-feed/reset', async (req, res) => {
  try { res.json(calendarFeedUrls(await v2db.resetCalendarToken(req.session.userId))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// PUBLIC route (see PUBLIC_API in server.js) — a calendar app polls this
// directly with no session/cookie, so the token in the URL IS the auth.
router.get('/api/v2/calendar-feed/:token/calendar.ics', async (req, res) => {
  try {
    const teamMemberId = await v2db.getTeamMemberIdByCalendarToken(req.params.token);
    if (!teamMemberId) return res.status(404).type('text/plain').send('Calendar feed not found.');
    const feed = await v2db.buildIcsFeed(teamMemberId);
    res.type('text/calendar; charset=utf-8').send(feed);
  } catch (e) { res.status(500).type('text/plain').send('Error generating calendar feed.'); }
});
// Authenticated (normal /api/v2/* session gate) — the Calendar tab's
// "who's out" banner. Returns {} whenever the HR calendar feed isn't
// configured/reachable (see v2/hrCalendarFeed.js), so this never breaks
// the calendar page itself.
router.get('/api/v2/estimator-availability', async (req, res) => {
  try { res.json(await v2db.getEstimatorAvailability(req.query.start, req.query.end)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/api/v2/admin/send-digest', requireAdmin, async (req, res) => {
  try {
    const mailer = require('../mailer');
    const [digest, allUsers] = await Promise.all([v2db.getDigest(), maindb.getActiveUserEmails()]);
    const users = allUsers.filter(u => mailer.wantsNotification(u, 'digest'));
    const { subject, html } = mailer.emailDigest(digest);
    await mailer.sendMail({ to: users.map(u => u.email), subject, html });
    res.json({ ok: true, sent_to: users.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/health', async (req, res) => {
  try { res.json(await v2db.getDataHealth()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/api/v2/meta', async (req, res) => {
  try {
    const meta = await v2db.getMeta();
    let current_user = null;
    try {
      // TeamMember is one shared collection (v2/merge-team-ids.js, July 2026)
      // so m.id is directly comparable to v2's bid.estimator_id/salesperson_id
      // ("mine only" etc) — no cross-database name bridging needed anymore.
      const m = await maindb.getMember(req.session.userId);
      if (m) {
        const liberty_apps = await directory.getMyApps({ ms_oid: m.ms_oid, email: m.email });
        const unseen_release_count = await v2db.getUnseenReleaseCount(m.id).catch(() => 0);
        // Ideas approval is locked to Carrie specifically (per Joe, 2026-09-16)
        // — surfaced here so the frontend can hide the Approve/Decline buttons
        // from other admins instead of showing them a control that 403s.
        current_user = { id: m.id, name: m.name, is_admin: !!m.is_admin, can_manage_permits: !!(m.is_admin || m.permit_manager), is_fa_quoter: !!m.fa_quoter, role: m.role, liberty_apps, notification_prefs: m.notification_prefs, unseen_release_count, can_approve_ideas: require('../idea-approvers').includes(m.email) };
      }
    } catch { /* ignore — current_user stays null */ }
    res.json({ ...meta, current_user });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── State machine: bids ────────────────────────────────────────────────────────
// Transition endpoints return 400 with a clear message on illegal transitions
// or missing required fields (validation lives in v2/db.js).
// `meta(req, result)` — when given, logs an audit-trail row AFTER a
// successful mutation. Fire-and-forget: a logging failure must never affect
// the response the user already got. `meta` may be async (e.g. to look up
// a bid/CO's human-readable label via v2db.bidLabel/coLabel) — it's awaited
// before logging. Most actions here aren't safely auto-reversible, so `meta`
// normally returns no `undo` payload — see UNDOABLE_ACTIONS in v2/db.js for
// the handful that are.
const t = (fn, meta) => async (req, res) => {
  try {
    const result = await fn(req);
    res.json(result);
    if (meta) {
      (async () => {
        try {
          const actor = await actorOf(req);
          const m = await meta(req, result);
          if (m) await v2db.logActivity({ actor_id: actor?.id, actor_name: actor?.name, ...m });
        } catch { /* logging must never surface to the user */ }
      })();
    }
  } catch (e) { res.status(400).json({ error: e.message }); }
};
async function actorOf(req) {
  try { return await maindb.getMember(req.session.userId); } catch { return null; }
}

router.post('/api/v2/projects/:id/on-hold', t(req => v2db.setProjectOnHold(req.params.id, req.body.on_hold, req.session.userId, req.body.until_date),
  async (req, r) => ({ action: 'project.on_hold', summary: `${r.on_hold ? 'Put' : 'Took'} project "${await v2db.projectLabel(r.project_id)}" ${r.on_hold ? 'on hold' : 'off hold'}`, entity_type: 'project', entity_id: r.project_id })));

// Fire assignment emails for whichever of estimator_id/salesperson_id/pm_id
// actually changed to a new, non-null person (never for the person making
// the change). Fire-and-forget — called after the response is already sent,
// same pattern as the award-email flow below.
function notifyAssignmentDiff(bidId, oldBid, newData, actorId) {
  const newEstId = newData.estimator_id != null ? Number(newData.estimator_id) : undefined;
  if (newEstId && newEstId !== oldBid?.estimator_id) notify.notifyAssigned(bidId, newEstId, actorId, 'estimator');
  const newSpId = newData.salesperson_id != null ? Number(newData.salesperson_id) : undefined;
  if (newSpId && newSpId !== oldBid?.salesperson_id) notify.notifyAssigned(bidId, newSpId, actorId, 'salesperson');
  const newPmId = newData.pm_id != null ? Number(newData.pm_id) : undefined;
  if (newPmId && newPmId !== oldBid?.pm_id) notify.notifyAssigned(bidId, newPmId, actorId, 'pm');
}

// Audit trail — admin-only, same gate as Data Health merges (visibility
// into everyone's activity across the team).
router.get('/api/v2/activity', requireAdmin, async (req, res) => {
  try { res.json(await v2db.getActivityLog({ limit: req.query.limit })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/v2/activity/:id/undo', requireAdmin, t(req => v2db.undoActivity(req.params.id)));

// ── Team (v2's own roster — see v2/notify.js for the id-space note) ───────────
router.post('/api/v2/team',           requireAdmin, t(req => v2db.createTeamMemberV2(req.body),
  (req, r) => ({ action: 'team.create', summary: `Added team member "${req.body.name}"`, entity_type: 'team_member', entity_id: r.id })));
router.patch('/api/v2/team/:id',      requireAdmin, t(req => v2db.updateTeamMemberV2(req.params.id, req.body),
  (req) => ({ action: 'team.update', summary: `Edited team member #${req.params.id} (${Object.keys(req.body).join(', ')})`, entity_type: 'team_member', entity_id: Number(req.params.id) })));
// Self-service — no admin gate, always operates on the logged-in user's own id.
router.patch('/api/v2/me/notification-prefs', t(req => v2db.updateMyNotificationPrefs(req.session.userId, req.body)));

// ── Settings (v2's own follow-up timer config) ────────────────────────────────
router.put('/api/v2/settings',        requireAdmin, t(req => v2db.updateSettingsV2(req.body)));

// ── "What's New" release notes ─────────────────────────────────────────────
// Reading/marking-seen is open to anyone logged in; posting/removing an
// entry is admin-only (only Joe posts these).
router.get('/api/v2/release-notes',    t(() => v2db.getReleaseNotes()));
router.post('/api/v2/release-notes',   requireAdmin, t(req => v2db.createReleaseNote(req.body, req.session.userId),
  async (req, r) => ({ action: 'release_note.create', summary: `Posted a What's New entry: "${req.body.title}"`, entity_type: 'release_note', entity_id: r.id })));
router.delete('/api/v2/release-notes/:id', requireAdmin, t(req => v2db.deleteReleaseNote(req.params.id),
  (req) => ({ action: 'release_note.delete', summary: `Removed What's New entry #${req.params.id}`, entity_type: 'release_note', entity_id: Number(req.params.id) })));
router.post('/api/v2/release-notes/seen', t(req => v2db.markReleasesSeen(req.session.userId)));

router.post('/api/v2/opportunities',          t(async req => {
    const actor = await actorOf(req);
    const r = await v2db.createOpportunity({ ...req.body, created_by: req.session.userId });
    notify.notifyNewOpportunity(r.bid_id, actor?.name);
    return r;
  },
  async (req, r) => ({ action: 'bid.create_opportunity', summary: `Created opportunity ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));
router.post('/api/v2/leads',                  t(req => v2db.createOpportunity({ ...req.body, created_by: req.session.userId, stage: 'lead' }),
  async (req, r) => ({ action: 'bid.create_lead', summary: `Created lead ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));
router.post('/api/v2/bids/:id/promote-to-opportunity', t(async req => {
    const actor = await actorOf(req);
    const r = await v2db.promoteLead(req.params.id, req.body, req.session.userId);
    notify.notifyNewOpportunity(req.params.id, actor?.name);
    return r;
  },
  async (req) => ({ action: 'bid.promote_lead', summary: `Promoted lead to opportunity ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/demote-to-lead', t(async req => v2db.demoteToLead(req.params.id, req.session.userId),
  async (req) => ({ action: 'bid.demote_lead', summary: `Moved opportunity ${await v2db.bidLabel(req.params.id)} back to Lead`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids',                   t(async req => {
    // createDirectBid goes straight to active_bid (skips the opportunity
    // stage, and with it the /start route's own notifyAssignmentDiff call)
    // — an estimator/salesperson assigned right here at creation (the normal
    // case for "+ New Bid") was never getting notified. No prior bid to
    // diff against, so any assignment counts as new.
    const r = await v2db.createDirectBid({ ...req.body, created_by: req.session.userId });
    notifyAssignmentDiff(r.bid_id, null, req.body, req.session.userId);
    return r;
  },
  async (req, r) => ({ action: 'bid.create', summary: `Created bid ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));
router.post('/api/v2/bids/:id/start',         t(async req => {
    const oldBid = await v2db.loadBid(req.params.id).catch(() => null);
    const r = await v2db.startBid(req.params.id, req.body, req.session.userId);
    notifyAssignmentDiff(Number(req.params.id), oldBid, req.body, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.start', summary: `Started bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/submit',        t(async req => {
    const r = await v2db.submitBid(req.params.id, req.body, req.session.userId);
    notify.notifyBidSubmitted(Number(req.params.id), r.submission_ids, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.submit', summary: `Submitted bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));

// Generic edit for any entity: project | bid | job | change_order | bid_submission.
// Admin-only, EXCEPT a bid/CO's own assigned estimator/salesperson can also
// edit that specific one — see requireAdminOrAssigned above.
router.patch('/api/v2/admin/:entity/:id',     requireAdminOrAssigned, async (req, res, next) => {
  // Award amount / date are admin-only, even for a bid's own estimator or salesperson.
  if (req.params.entity === 'bid_submission' && ('award_amount' in req.body || 'award_date' in req.body)) {
    const actor = await maindb.getMember(req.session.userId).catch(() => null);
    if (!actor?.is_admin) return res.status(403).json({ error: 'Only an admin can change the awarded amount or date' });
  }
  next();
}, t(async req => {
    const oldBid = req.params.entity === 'bid' ? await v2db.loadBid(req.params.id).catch(() => null) : null;
    const oldCO = req.params.entity === 'change_order' ? await v2db.loadCO(req.params.id).catch(() => null) : null;
    const r = await v2db.adminUpdate(req.params.entity, req.params.id, req.body);
    if (req.params.entity === 'bid') {
      notifyAssignmentDiff(Number(req.params.id), oldBid, req.body, req.session.userId);
      if ('due_date' in req.body) notify.notifyDueDateChanged('bid', req.params.id, oldBid?.due_date || null, req.body.due_date || null, req.session.userId);
    } else if (req.params.entity === 'change_order' && 'due_date' in req.body) {
      notify.notifyDueDateChanged('co', req.params.id, oldCO?.due_date || null, req.body.due_date || null, req.session.userId);
    }
    return r;
  },
  async (req) => {
    const label = req.params.entity === 'bid' ? await v2db.bidLabel(req.params.id)
      : req.params.entity === 'change_order' ? await v2db.coLabel(req.params.id)
      : `${req.params.entity} #${req.params.id}`;
    return { action: 'admin.edit', summary: `Edited ${label} (${Object.keys(req.body).join(', ')})`, entity_type: req.params.entity, entity_id: Number(req.params.id) };
  }));
router.post('/api/v2/admin/merge-projects',   requireAdmin, t(req => v2db.mergeProjects(req.body.survivor_id, req.body.merge_ids),
  (req) => ({ action: 'admin.merge_projects', summary: `Merged ${(req.body.merge_ids||[]).length} project(s) into #${req.body.survivor_id}`, entity_type: 'project', entity_id: Number(req.body.survivor_id) })));
router.post('/api/v2/admin/merge-companies',  requireAdmin, t(req => v2db.mergeCompanies(req.body.survivor_id, req.body.merge_ids),
  (req) => ({ action: 'admin.merge_companies', summary: `Merged ${(req.body.merge_ids||[]).length} compan(y/ies) into #${req.body.survivor_id}`, entity_type: 'company', entity_id: Number(req.body.survivor_id) })));
router.post('/api/v2/admin/merge-jobs',       requireAdmin, t(req => v2db.mergeJobs(req.body.survivor_id, req.body.merge_ids),
  (req) => ({ action: 'admin.merge_jobs', summary: `Merged ${(req.body.merge_ids||[]).length} job(s) into #${req.body.survivor_id}`, entity_type: 'job', entity_id: Number(req.body.survivor_id) })));
router.post('/api/v2/admin/dismiss-duplicate', requireAdmin, t(req => v2db.dismissDuplicates(req.body.kind, req.body.ids)));
router.delete('/api/v2/admin/project/:id',     requireAdmin, t(req => v2db.deleteEmptyProject(req.params.id),
  (req) => ({ action: 'admin.delete_project', summary: `Deleted empty project #${req.params.id}`, entity_type: 'project', entity_id: Number(req.params.id) })));
router.delete('/api/v2/admin/bid/:id',         requireAdmin, t(req => v2db.deleteBid(req.params.id, { force: req.query.force === '1' }),
  (req, r) => ({ action: 'admin.delete_bid', summary: `Deleted bid ${r.label}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/admin/merge-contacts',    requireAdmin, t(req => v2db.mergeContacts(req.body.survivor_id, req.body.merge_ids),
  (req) => ({ action: 'admin.merge_contacts', summary: `Merged ${(req.body.merge_ids||[]).length} contact(s) into #${req.body.survivor_id}`, entity_type: 'contact', entity_id: Number(req.body.survivor_id) })));
router.delete('/api/v2/admin/company/:id',     requireAdmin, t(req => v2db.deleteCompany(req.params.id),
  (req) => ({ action: 'admin.delete_company', summary: `Deleted empty company #${req.params.id}`, entity_type: 'company', entity_id: Number(req.params.id) })));
router.delete('/api/v2/admin/change-order/:id', requireAdmin, t(req => v2db.deleteChangeOrder(req.params.id),
  (req, r) => ({ action: 'admin.delete_co', summary: `Deleted change order ${r.label}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.delete('/api/v2/admin/override/:id',    requireAdmin, t(req => v2db.removeOverride(req.params.id)));
router.post('/api/v2/bids/:id/approve-to-bid', t(async req => {
    const actor = await actorOf(req);
    const oldBid = await v2db.loadBid(req.params.id).catch(() => null);
    const r = await v2db.approveToBid(req.params.id, actor, { estimator_id: req.body?.estimator_id, salesperson_id: req.body?.salesperson_id, pm_id: req.body?.pm_id });
    notifyAssignmentDiff(Number(req.params.id), oldBid, req.body || {}, req.session.userId);
    notify.notifyApprovedToBid(Number(req.params.id), actor?.name);
    notify.notifyOwnerToForwardInvite(Number(req.params.id), actor?.name);
    return r;
  }));
router.post('/api/v2/bids/:id/unapprove-to-bid', t(async req => v2db.unapproveToBid(req.params.id, await actorOf(req))));
router.post('/api/v2/bids/:id/close',         t(async req => {
    const actor = await actorOf(req);
    const r = await v2db.closeBid(req.params.id, req.body, req.session.userId);
    if (r.from_stage === 'opportunity') notify.notifyOpportunityClosed(r.bid_id, actor?.name);
    return r;
  },
  async (req) => ({ action: 'bid.close', summary: `Closed bid ${await v2db.bidLabel(req.params.id)} — ${req.body.close_reason || 'no reason given'}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/submissions',   t(async req => {
    const r = await v2db.addSubmission(req.params.id, req.body, req.session.userId);
    notify.notifyBidSubmitted(Number(req.params.id), r.submission_ids, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.add_submission', summary: `Added a submission to bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/reactivate',    t(req => v2db.reactivateBid(req.params.id, req.body, req.session.userId),
  async (req) => ({ action: 'bid.reactivate', summary: `Reactivated bid ${await v2db.bidLabel(req.params.id)} for a new round`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/customers',     t(req => v2db.addBidCustomers(req.params.id, req.body, req.session.userId),
  async (req) => ({ action: 'bid.add_customers', summary: `Added customer(s) to bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
// A bid can have several walk-throughs — its own dedicated add/update/remove
// actions, not the generic admin PATCH, since scheduling one needs
// find-or-create logic for the site company/contact that the generic
// whitelist path can't do. Same permission rule as requireAdminOrAssigned
// (admin, or the bid's own assigned estimator/salesperson), inlined here
// since that middleware reads req.params.entity, which these routes don't have.
async function requireBidAssignedOrAdmin(req) {
  const bid = await v2db.loadBid(req.params.id).catch(() => null);
  const actor = await actorOf(req);
  const allowed = actor?.is_admin || (bid && actor && (bid.estimator_id === actor.id || bid.salesperson_id === actor.id));
  if (!allowed) throw new Error('Only an admin or this bid\'s assigned estimator/salesperson can manage its walk-throughs');
  return bid;
}
router.post('/api/v2/bids/:id/walkthroughs',   t(async req => {
    await requireBidAssignedOrAdmin(req);
    const r = await v2db.addWalkthrough(req.params.id, req.body, req.session.userId);
    if (req.body.date) notify.notifyWalkthroughSet(Number(req.params.id), r.walkthrough_id, req.session.userId);
    notify.notifyWalkthroughAssignees(Number(req.params.id), r.walkthrough_id, r.new_assignee_ids, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.add_walkthrough', summary: `Added a walk-through for bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.patch('/api/v2/bids/:id/walkthroughs/:wid', t(async req => {
    const oldBid = await requireBidAssignedOrAdmin(req);
    const oldW = oldBid?.walkthroughs?.find(w => w._id === Number(req.params.wid));
    const r = await v2db.updateWalkthrough(req.params.id, req.params.wid, req.body, req.session.userId);
    const dateChanged = (req.body.date || null) !== (oldW?.date || null);
    const timeChanged = (req.body.time || null) !== (oldW?.time || null);
    if ((dateChanged || timeChanged) && req.body.date) notify.notifyWalkthroughSet(Number(req.params.id), Number(req.params.wid), req.session.userId);
    notify.notifyWalkthroughAssignees(Number(req.params.id), Number(req.params.wid), r.new_assignee_ids, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.update_walkthrough', summary: `Updated a walk-through for bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.delete('/api/v2/bids/:id/walkthroughs/:wid', t(async req => {
    await requireBidAssignedOrAdmin(req);
    return v2db.removeWalkthrough(req.params.id, req.params.wid);
  },
  async (req) => ({ action: 'bid.remove_walkthrough', summary: `Removed a walk-through from bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
// PUBLIC route (see PUBLIC_API in server.js) — clicked straight from the
// assignment email, no login. The token is scoped to exactly one person's
// answer on exactly one walk-through, so no session is needed to trust it.
// A plain GET (not POST) on purpose: it has to work as a bare emailed link
// with no JS/form involved.
router.get('/api/v2/walkthrough-rsvp/:token/:status', async (req, res) => {
  try {
    const result = await v2db.setWalkthroughRsvp(req.params.token, req.params.status);
    if (!result) return res.status(404).type('text/html').send(rsvpPage('Link not found', 'This RSVP link is no longer valid.'));
    const escHtml = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const whenStr = result.date ? `${escHtml(result.date)}${result.time ? ' at ' + escHtml(result.time) : ''}` : 'the walk-through';
    const label = result.status === 'attending' ? "You're marked as attending" : "You're marked as not attending";
    res.type('text/html').send(rsvpPage(label, `${escHtml(result.member_name) || 'You'} — ${escHtml(result.project_name || result.bid_number) || 'walk-through'} on ${whenStr}. You can click the other link in the email any time to change your answer.`));
  } catch (e) { res.status(400).type('text/html').send(rsvpPage('Something went wrong', e.message)); }
});
function rsvpPage(title, message) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${title} — LIS Estimating</title>
    <style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f1f5f9;color:#1e293b;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}
    .card{background:#fff;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.08);padding:32px;max-width:420px;text-align:center}
    h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#64748b;line-height:1.5;margin:0}</style></head>
    <body><div class="card"><h1>${title}</h1><p>${message}</p></div></body></html>`;
}
router.patch('/api/v2/bids/:id/opportunity',  t(async req => {
    const oldBid = await v2db.loadBid(req.params.id).catch(() => null);
    const r = await v2db.updateOpportunity(req.params.id, req.body);
    notifyAssignmentDiff(Number(req.params.id), oldBid, req.body, req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.opportunity_edit', summary: `Edited opportunity ${await v2db.bidLabel(req.params.id)} (${Object.keys(req.body).join(', ')})`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.post('/api/v2/bids/:id/sub-estimators',   t(async req => {
    const r = await v2db.addSubEstimator(req.params.id, req.body, await actorOf(req));
    if (req.body.estimator_id) notify.notifyAssigned(Number(req.params.id), Number(req.body.estimator_id), req.session.userId, 'sub_estimator', req.body.scope);
    return r;
  }));
router.delete('/api/v2/bids/:id/sub-estimators', t(async req => v2db.removeSubEstimator(req.params.id, req.body.estimator_id, req.body.scope, await actorOf(req))));
router.delete('/api/v2/bid-customers/:id',    t(req => v2db.removeBidCustomer(req.params.id),
  async (req, r) => ({ action: 'bid.remove_customer', summary: `Removed a customer from bid ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));

// Per-submission win/loss
router.post('/api/v2/submissions/:id/award', async (req, res) => {
  try {
    const result = await v2db.awardSubmission(req.params.id, req.body, req.session.userId);
    res.json(result);
    // fire-and-forget — never let a mail failure (or a logging failure) affect the award itself
    maindb.getMember(req.session.userId).then(async actor => {
      notify.notifyAwarded(result.bid_id, actor?.name);
      notify.notifyRoleAward(result.bid_id, actor?.name);
      v2db.logActivity({ actor_id: actor?.id, actor_name: actor?.name, action: 'bid.award',
        summary: `Awarded bid ${await v2db.bidLabel(result.bid_id)}`, entity_type: 'bid', entity_id: result.bid_id }).catch(() => {});
    }).catch(() => {});
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/api/v2/submissions/:id/not-awarded',  t(req => v2db.notAwardSubmission(req.params.id, req.body, req.session.userId),
  async (req, r) => ({ action: 'bid.not_awarded', summary: `Marked a submission not awarded on bid ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));
// Admin-only corrections for a mistaken Award/Not Awarded — see revertAward/
// revertNotAwarded in v2/db.js for the safety checks (won't silently delete
// a Job that already has a Job # or change orders on it).
router.post('/api/v2/submissions/:id/revert-award', requireAdmin, t(req => v2db.revertAward(req.params.id, req.session.userId),
  async (req, r) => ({ action: 'bid.revert_award', summary: `Reverted award on bid ${await v2db.bidLabel(r.bid_id)}${r.job_deleted ? ' (Job deleted)' : ''}`, entity_type: 'bid', entity_id: r.bid_id })));
router.post('/api/v2/submissions/:id/revert-not-awarded', requireAdmin, t(req => v2db.revertNotAwarded(req.params.id, req.session.userId),
  async (req, r) => ({ action: 'bid.revert_not_awarded', summary: `Reverted not-awarded on bid ${await v2db.bidLabel(r.bid_id)}`, entity_type: 'bid', entity_id: r.bid_id })));

// ── Import Bid from JIS (Job Information Sheet) ───────────────────────────────
// file_base64: the .xlsx file, base64-encoded (existing express.json limit is
// 25mb, plenty for a JIS). Preview writes nothing; apply performs the actual
// create-or-enrich after the user has reviewed/corrected any matches.
router.post('/api/v2/jis/preview', async (req, res) => {
  try {
    if (!req.body.file_base64) return res.status(400).json({ error: 'No file provided' });
    const buffer = Buffer.from(req.body.file_base64, 'base64');
    res.json(await jis.previewJISImport(buffer));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/api/v2/jis/apply', t(req => jis.applyJISImport(req.body)));

// Retroactive job-address backfill (see v2/bulkAddressImport.js) — admin
// compiles a spreadsheet, this matches each row to an existing Project by
// Bid # (preferred) or fuzzy project-name match; nothing is written until
// the admin reviews the matches and confirms via /apply. Admin-gated since
// it's a bulk write across projects, unlike the single-bid JIS import above.
router.post('/api/v2/admin/bulk-address-import/preview', requireAdmin, async (req, res) => {
  try {
    if (!req.body.file_base64) return res.status(400).json({ error: 'No file provided' });
    const buffer = Buffer.from(req.body.file_base64, 'base64');
    res.json(await bulkAddr.previewBulkAddressImport(buffer));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.post('/api/v2/admin/bulk-address-import/apply', requireAdmin, t(req => bulkAddr.applyBulkAddressImport(req.body.rows),
  (req, r) => ({ action: 'admin.bulk_address_import', summary: `Bulk-imported job addresses for ${r.applied} project(s)`, entity_type: 'project', entity_id: null })));

// ── Contacts ──────────────────────────────────────────────────────────────────
router.get('/api/v2/contacts',           async (req, res) => { try { res.json(await v2db.getContacts(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/contacts/:id',       async (req, res) => { try { const c = await v2db.getContactDetail(req.params.id); if (!c) return res.status(404).json({ error: 'Not found' }); res.json(c); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/contacts/:id/bids',  async (req, res) => { try { res.json(await v2db.getContactBids(req.params.id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/contacts/:id/communications', async (req, res) => { try { res.json(await v2db.getContactCommunications(req.params.id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/contacts',          t(req => v2db.createContact(req.body)));
router.patch('/api/v2/contacts/:id',     t(req => v2db.updateContact(req.params.id, req.body)));
router.delete('/api/v2/contacts/:id',    requireAdmin, t(req => v2db.deleteContact(req.params.id)));

router.get('/api/v2/vendors', async (req, res) => { try { res.json(await v2db.getVendors(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });
// Vendor list as a spreadsheet — honours the same category and search filters as the Vendors page.
router.get('/api/v2/vendors/export.xlsx', async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const rows = await v2db.getVendors({ category: req.query.category || undefined, search: req.query.search || undefined });
    const data = rows.map(c => ({ Company: c.company?.name || '', Name: c.full_name || '', Title: c.title || '', Email: c.email || '', Phone: c.phone || '', Categories: (c.vendor_categories || []).join(', '), Brands: (c.brands || []).join(', '), Notes: c.notes || '' }));
    const ws = XLSX.utils.json_to_sheet(data.length ? data : [{ Company: 'No vendors match' }]);
    ws['!cols'] = [30, 24, 22, 32, 16, 28, 28, 40].map(wch => ({ wch }));
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Vendors');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="LIS-Vendors-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.send(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reports → Excel. Same filters as the page; one sheet per table so it opens ready to pivot/chart.
router.get('/api/v2/reports/export.xlsx', async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const [rep, bids] = await Promise.all([v2db.getReports(req.query), v2db.getReportsBidDrilldown(req.query)]);
    const wb = XLSX.utils.book_new();
    const add = (name, rows) => {
      const ws = XLSX.utils.json_to_sheet(rows.length ? rows : [{ '': 'No data' }]);
      const cols = Object.keys(rows[0] || {});
      cols.forEach((h, c) => {
        const fmt = /\$|Amount|Value/.test(h) ? '$#,##0' : /Win Rate/.test(h) ? '0.0%' : null;
        for (let r = 1; fmt && r <= rows.length; r++) { const cell = ws[XLSX.utils.encode_cell({ r, c })]; if (cell && typeof cell.v === 'number') cell.z = fmt; }
      });
      ws['!cols'] = cols.map(h => ({ wch: Math.min(40, Math.max(12, h.length + 4)) }));
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    const s = rep.summary;
    add('Summary', [
      { Metric: 'Date range', Count: `${rep.from || 'start'} to ${rep.to || 'today'}`, Value: '' },
      { Metric: 'Submitted', Count: s.submitted.count, Value: s.submitted.value },
      { Metric: 'Awarded', Count: s.awarded.count, Value: s.awarded.value },
      { Metric: 'Not Awarded', Count: s.notAwarded.count, Value: s.notAwarded.value },
      { Metric: 'Pending', Count: s.pending.count, Value: s.pending.value },
      { Metric: 'Closed', Count: s.closed.count, Value: s.closed.value },
      { Metric: 'Win Rate (Awarded / Submitted)', Count: s.winRate == null ? '' : s.winRate / 100, Value: '' },
    ]);
    add('Win Rate by Estimator', (rep.byEstimator || []).map(e => ({ Estimator: e.name, Submitted: e.submittedCount, 'Submitted $': e.submittedValue, Awarded: e.awardedCount, 'Awarded $': e.awardedValue, 'Not Awarded': e.notAwardedCount, Pending: e.pendingCount, 'Win Rate': e.winRate == null ? '' : e.winRate / 100 })));
    add('By Customer', (rep.byCustomer || []).map(c => ({ Customer: c.name, Submitted: c.submittedCount, 'Submitted $': c.submittedValue, Awarded: c.awardedCount, 'Awarded $': c.awardedValue, 'Not Awarded': c.notAwardedCount, Pending: c.pendingCount, 'Win Rate': c.winRate == null ? '' : c.winRate / 100 })));
    add('Over Time', (rep.timeSeries || []).map(t => ({ Period: t.label, Submitted: t.submittedCount, 'Submitted $': t.submittedValue, Awarded: t.awardedCount, 'Awarded $': t.awardedValue, 'Not Awarded': t.notAwardedCount })));
    const stageLabel = { awarded: 'Awarded', not_awarded: 'Not Awarded', submitted: 'Pending', closed: 'Closed' };
    add('Submitted Bids', bids.map(b => ({ 'Bid #': b.bidNumber || '', Project: b.projectName, Customers: (b.companies || []).join(', '), Estimator: b.estimator || '', Outcome: stageLabel[b.stage] || b.stage, Amount: b.amount || 0, 'Date Submitted': b.dateSubmitted || '' })));
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="LIS-Reports-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    res.send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.get('/api/v2/reports', async (req, res) => { try { res.json(await v2db.getReports(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });
// Drill-down: same filters as /api/v2/reports (plus bucketKey/outcome or
// companyId) — the actual bids behind a chart bar or table row, so a click
// never shows a number without a way to see what it's made of.
router.get('/api/v2/reports/bid-drilldown', async (req, res) => { try { res.json(await v2db.getReportsBidDrilldown(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/reports/customer-drilldown', async (req, res) => { try { res.json(await v2db.getReportsCustomerDrilldown(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });

// Data-cleanup queue for backfilling gc_awarded on old Not Awarded
// submissions — admin-only, same as the other cleanup/Data Health tools.
router.get('/api/v2/gc-award-review', requireAdmin, async (req, res) => { try { res.json(await v2db.getGcAwardReviewQueue()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/submissions/:id/gc-awarded', requireAdmin, t(req => v2db.setSubmissionGcAwarded(req.params.id, req.body.gc_awarded)));
// Everyday version — any logged-in user, any submission outcome, since
// hearing a GC's own fate isn't gated behind our own decision with them.
router.post('/api/v2/submissions/:id/gc-outcome', t(req => v2db.setGcOutcome(req.params.id, req.body.gc_awarded, req.session.userId)));
router.post('/api/v2/submissions/:id/awaiting-po', t(req => v2db.setAwaitingPo(req.params.id, req.body, req.session.userId)));

router.get('/api/v2/companies/:id/bids', async (req, res) => { try { res.json(await v2db.getCompanyBids(req.params.id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/companies/:id/communications', async (req, res) => { try { res.json(await v2db.getCompanyCommunications(req.params.id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/communications', async (req, res) => { try { res.json(await v2db.getAllCommunications(req.query)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/companies',         t(req => v2db.createCompanyV2(req.body)));
router.get('/api/v2/customer-assignments', async (req, res) => { try { res.json(await v2db.getCustomerAssignments()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.patch('/api/v2/companies/:id/salespeople', t(req => v2db.setCompanySalespeople(req.params.id, req.body.salesperson_ids),
  (req) => ({ action: 'company.set_salespeople', summary: `Changed sales rep(s) for company #${req.params.id}`, entity_type: 'company', entity_id: Number(req.params.id) })));

// Per-bid-customer contact linking (bid flyout's per-customer contact list)
router.post('/api/v2/bid-customers/:id/contacts',              t(req => v2db.addBidCustomerContact(req.params.id, req.body.contact_id)));
router.delete('/api/v2/bid-customers/:id/contacts/:contactId', t(req => v2db.removeBidCustomerContact(req.params.id, req.params.contactId)));
router.patch('/api/v2/bid-customers/:id/portal-url',           t(req => v2db.setBidCustomerPortalUrl(req.params.id, req.body.portal_url)));

// ── Follow-ups (bid_submission or change_order parent) ────────────────────────
router.post('/api/v2/followups', async (req, res) => {
  try {
    const contacted_by = req.body.contacted_by || req.session.userId;
    const result = await v2db.logFollowupV2({ ...req.body, contacted_by });
    res.json(result);
    // fire-and-forget — a mail failure must never affect the follow-up itself
    notify.notifyFollowup(req.body.parent_type, req.body.parent_id,
      { notes: req.body.notes, next_followup_date: result.next_followup_date }, contacted_by).catch(() => {});
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.patch('/api/v2/followups/:id',          t(req => v2db.updateFollowup(req.params.id, req.body, req.session.userId),
  (req) => ({ action: 'followup.edit', summary: `Corrected a follow-up entry (#${req.params.id})`, entity_type: 'followup', entity_id: Number(req.params.id) })));

// ── Reminders (polymorphic — bid or change_order) ─────────────────────────────
router.get('/api/v2/reminders',                async (req, res) => { try { res.json(await v2db.getRemindersFor(req.query.parent_type, req.query.parent_id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/reminders',               t(req => v2db.addReminder(req.body.parent_type, req.body.parent_id, req.body)));
router.put('/api/v2/reminders/:id/dismiss',    t(req => v2db.dismissReminder(req.params.id),
  (req) => ({ action: 'reminder.dismiss', summary: `Dismissed reminder #${req.params.id}`, entity_type: 'reminder', entity_id: Number(req.params.id), undo: { reminder_id: Number(req.params.id) } })));
router.delete('/api/v2/reminders/:id',         t(req => v2db.deleteReminder(req.params.id)));

// ── Notes (polymorphic — bid or change_order; dateless, separate from Reminders) ──
router.get('/api/v2/notes',                    async (req, res) => { try { res.json(await v2db.getNotesFor(req.query.parent_type, req.query.parent_id)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/notes',                   t(req => v2db.addNote(req.body.parent_type, req.body.parent_id, req.body, req.session.userId)));
router.patch('/api/v2/notes/:id',              t(req => v2db.updateNote(req.params.id, req.body.text)));
router.delete('/api/v2/notes/:id',             t(req => v2db.deleteNote(req.params.id)));

// Out of Office — check-in/check-out for "I'll be out but still working"
// (2026-09-25). GET returns today-onward so the log-it modal can also show
// what's upcoming, not just today.
router.get('/api/v2/out-of-office/history',    async (req, res) => { try { res.json(await v2db.getOutOfOfficeHistory()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/api/v2/out-of-office',            async (req, res) => { try { res.json(await v2db.getOutOfOfficeUpcoming()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/out-of-office',           t(req => v2db.logOutOfOffice(req.body, req.session.userId)));
router.post('/api/v2/out-of-office/:id/check-in', async (req, res) => {
  try {
    const actor = await maindb.getMember(req.session.userId);
    await v2db.checkInOutOfOffice(req.params.id, req.session.userId, !!actor?.is_admin);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.delete('/api/v2/out-of-office/:id',     async (req, res) => {
  try {
    const actor = await maindb.getMember(req.session.userId);
    await v2db.deleteOutOfOffice(req.params.id, req.session.userId, !!actor?.is_admin);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Jobs ──────────────────────────────────────────────────────────────────────
router.post('/api/v2/jobs',                   t(req => v2db.createLegacyJob({ ...req.body, created_by: req.session.userId }),
  (req, r) => ({ action: 'job.create_legacy', summary: `Created legacy job #${r.job_id || r.id}`, entity_type: 'job', entity_id: r.job_id || r.id })));
router.patch('/api/v2/jobs/:id',              t(req => v2db.updateJob(req.params.id, req.body, req.session.userId),
  (req) => ({ action: 'job.update', summary: `Edited job #${req.params.id} (${Object.keys(req.body).join(', ')})`, entity_type: 'job', entity_id: Number(req.params.id) })));
router.get('/api/v2/turnovers',               async (req, res) => { try { res.json(await v2db.getTurnovers()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/jobs/:id/turnover',      t(req => v2db.setJobTurnover(req.params.id, 'est_turnover' in req.body ? req.body.est_turnover : undefined, 'est_turnover_date' in req.body ? req.body.est_turnover_date : undefined, 'foreman' in req.body ? req.body.foreman : undefined),
  (req) => ({ action: 'job.update', summary: `Set Estimating Turnover on job #${req.params.id} to ${req.body.est_turnover === '' || req.body.est_turnover == null ? 'unanswered' : (Number(req.body.est_turnover) === 1 ? 'Yes' : 'No')}`, entity_type: 'job', entity_id: Number(req.params.id) })));
router.patch('/api/v2/jobs/:id/permits',      t(async req => {
    const before = await v2db.loadJob(req.params.id).catch(() => null);
    const r = await v2db.updateJobPermits(req.params.id, req.body);
    // Newly marked as needing a permit -> let the permit manager know.
    if (before && before.needs_permit !== true && ['1', 1, true].includes(req.body.needs_permit)) notify.notifyPermitRequired(req.params.id, req.session.userId);
    return r;
  },
  (req) => ({ action: 'job.update_permits', summary: `Edited permits on job #${req.params.id} (${Object.keys(req.body).join(', ')})`, entity_type: 'job', entity_id: Number(req.params.id) })));
// Potter fire alarm quotes — request from the in-house quoter, who enters the costs as proof it was done.
router.post('/api/v2/bids/:id/fa-quote-request', t(async req => {
    const r = await v2db.requestFaQuote(req.params.id, req.body || {}, req.session.userId);
    if (!r.existing) notify.notifyFaQuoteRequested(r.id, req.session.userId);
    return r;
  },
  async (req, r) => r.existing ? null : ({ action: 'fa_quote.request', summary: `Requested a Potter FA quote on ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));
router.get('/api/v2/fa-quotes/:id',           async (req, res) => { try { res.json(await v2db.getFaQuoteDetail(req.params.id, req.session.userId)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/api/v2/fa-quotes/:id/quote',    t(async req => {
    const r = await v2db.enterFaQuote(req.params.id, req.body || {}, req.session.userId);
    notify.notifyFaQuoteEntered(req.params.id, req.session.userId);
    return r;
  },
  async (req, r) => { const q = await v2db.loadFaQuote(req.params.id).catch(() => null); return { action: 'fa_quote.quoted', summary: `Entered the Potter FA quote${r.revised ? ' (revised)' : ''} — $${Number(r.total).toLocaleString()}`, entity_type: 'bid', entity_id: q ? q.bid_id : null }; }));
router.post('/api/v2/fa-quotes/:id/cancel',   t(req => v2db.cancelFaQuote(req.params.id, req.session.userId)));
// Action Items — per-bid estimating to-dos. Everyone can read/create; completing emails the bid's estimator.
router.get('/api/v2/action-items',            async (req, res) => { try { res.json(await v2db.getActionItems()); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/action-items',           t(async req => {
    const r = await v2db.createActionItem(req.body, req.session.userId);
    notify.notifyActionItemAssigned(r.id, req.session.userId);
    return r;
  },
  (req, r) => ({ action: 'action_item.create', summary: `Created action item "${String(req.body.title || '').slice(0, 60)}"`, entity_type: 'bid', entity_id: Number(req.body.bid_id) })));
router.patch('/api/v2/action-items/:id',      t(async req => {
    const r = await v2db.updateActionItem(req.params.id, req.body, req.session.userId);
    if (r.assigned_changed) notify.notifyActionItemAssigned(req.params.id, req.session.userId);
    return r;
  }));
router.post('/api/v2/action-items/:id/done',  t(async req => {
    const done = !(req.body && (req.body.done === false || req.body.done === 0));
    const r = await v2db.setActionItemDone(req.params.id, done, req.session.userId);
    if (done && r.was_open) notify.notifyActionItemDone(req.params.id, req.session.userId);
    return r;
  }));
router.post('/api/v2/action-items/:id/comments', t(async req => {
    const r = await v2db.addActionItemComment(req.params.id, req.body?.text, req.session.userId);
    notify.notifyActionItemComment(req.params.id, String(req.body?.text || '').trim(), req.session.userId);
    return r;
  }));
// Revise Bid — request → approval → the same bid goes back to active with the new due date.
router.get('/api/v2/revision-requests',       async (req, res) => { try { res.json(await v2db.getRevisionRequests(req.query.status || undefined)); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/api/v2/revision-requests',      t(async req => {
    const r = await v2db.createRevisionRequest(req.body, req.session.userId);
    notify.notifyRevisionRequest(r.id, 'requested', req.session.userId);
    return r;
  },
  async (req) => ({ action: 'bid.revision_request', summary: `Requested a revision of bid ${await v2db.bidLabel(req.body.bid_id)}`, entity_type: 'bid', entity_id: Number(req.body.bid_id) })));
router.post('/api/v2/revision-requests/:id/approve', t(async req => {
    const r = await v2db.decideRevisionRequest(req.params.id, true, req.session.userId);
    notify.notifyRevisionRequest(r.id, 'approved', req.session.userId);
    return r;
  },
  (req, r) => ({ action: 'bid.revision_approved', summary: 'Approved a bid revision — bid reactivated', entity_type: 'bid', entity_id: r.bid_id })));
router.post('/api/v2/revision-requests/:id/decline', t(async req => {
    const r = await v2db.decideRevisionRequest(req.params.id, false, req.session.userId);
    notify.notifyRevisionRequest(r.id, 'declined', req.session.userId);
    return r;
  }));
router.delete('/api/v2/action-items/:id',     t(req => v2db.deleteActionItem(req.params.id, req.session.userId)));
// Company-wide Permits view — every job needing a permit, grouped by status.
router.get('/api/v2/permits',                 async (req, res) => { try { res.json(await v2db.getPermitsOverview()); } catch (e) { res.status(500).json({ error: e.message }); } });
// Creating/editing permit records is limited to admins and anyone flagged
// permit_manager (Pat) — everyone else can read the Permits page.
async function requirePermitManager(req, res, next) {
  try {
    const actor = await maindb.getMember(req.session.userId);
    if (!actor?.is_admin && !actor?.permit_manager) return res.status(403).json({ error: 'Only admins or the permit manager can edit permits' });
    next();
  } catch (e) { res.status(500).json({ error: e.message }); }
}
router.post('/api/v2/permits',                requirePermitManager, t(async req => {
    const r = await v2db.createPermit(req.body, req.session.userId);
    notify.notifyPermitUpdate(r.id, req.body.date_filed ? 'Permit filed' : 'Permit record started', req.session.userId);
    return r;
  },
  (req, r) => ({ action: 'permit.create', summary: `Created permit record #${r.id}${req.body.permit_number ? ' (' + req.body.permit_number + ')' : ''}`, entity_type: 'permit', entity_id: r.id })));
router.patch('/api/v2/permits/:id',           requirePermitManager, t(req => v2db.updatePermit(req.params.id, req.body),
  (req) => ({ action: 'permit.update', summary: `Edited permit #${req.params.id} (${Object.keys(req.body).join(', ')})`, entity_type: 'permit', entity_id: Number(req.params.id) })));
router.post('/api/v2/permits/:id/updates',    requirePermitManager, t(async req => v2db.addPermitUpdate(req.params.id, req.body.text, (await actorOf(req))?.name)));
router.post('/api/v2/permits/:id/action',     requirePermitManager, t(async req => {
    const r = await v2db.permitAction(req.params.id, req.body, (await actorOf(req))?.name);
    notify.notifyPermitUpdate(r.id, r.text, req.session.userId);   // the job's PM gets an email
    return r;
  },
  (req) => ({ action: 'permit.' + (req.body.action || 'action'), summary: `Permit #${req.params.id}: ${req.body.action}`, entity_type: 'permit', entity_id: Number(req.params.id) })));
router.delete('/api/v2/permits/:id',          requireAdmin, t(req => v2db.deletePermit(req.params.id),
  (req) => ({ action: 'permit.delete', summary: `Deleted permit #${req.params.id}`, entity_type: 'permit', entity_id: Number(req.params.id) })));
router.post('/api/v2/jobs/:id/change-orders', t(req => v2db.createChangeOrder(req.params.id, req.body, req.session.userId),
  async (req, r) => ({ action: 'co.create', summary: `Created CO ${await v2db.coLabel(r.co_id)} on job #${req.params.id}`, entity_type: 'change_order', entity_id: r.co_id })));

// ── CO request pipeline (mirrors Bid opportunity → queue → start) ─────────────
// PM's RFC PDF → suggested request fields (nothing is saved until the form is submitted).
router.post('/api/v2/co-requests/pdf-preview', async (req, res) => {
  try {
    if (!req.body.file_base64) return res.status(400).json({ error: 'No file provided' });
    const buffer = Buffer.from(req.body.file_base64, 'base64');
    if (buffer.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'The PDF is over 10 MB' });
    res.json(await v2db.previewRfcPdf(buffer));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
router.get('/api/v2/attachments/:id', async (req, res) => {
  try {
    const a = await v2db.getAttachment(req.params.id);
    if (!a) return res.status(404).json({ error: 'Not found' });
    const ct = String(a.content_type || 'application/pdf').toLowerCase();
    const inline = ct === 'application/pdf' || /^image\/(png|jpe?g|gif|webp)$/.test(ct);
    res.setHeader('Content-Type', inline ? ct : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${String(a.filename).replace(/[^\w.\- ]/g, '_')}"`);
    res.send(a.data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/v2/co-requests', t(req => v2db.createCoRequest({ ...req.body, created_by: req.session.userId }, req.session.userId),
  async (req, r) => ({ action: 'co.create_request', summary: `Requested CO ${await v2db.coLabel(r.co_id)}`, entity_type: 'change_order', entity_id: r.co_id })));
router.post('/api/v2/change-orders/:id/attachments', t(req => v2db.addCoAttachment(req.params.id, req.body || {}, req.session.userId),
  async (req, r) => ({ action: 'co.attachment_add', summary: `Attached ${r.filename} to CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.delete('/api/v2/change-orders/:id/attachments/:aid', t(async req => {
    const actor = await actorOf(req);
    return v2db.removeCoAttachment(req.params.id, req.params.aid, req.session.userId, !!actor?.is_admin);
  },
  async (req) => ({ action: 'co.attachment_remove', summary: `Removed an attachment from CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/approve-request', t(async req => {
    const actor = await actorOf(req);
    const r = await v2db.approveCoRequest(req.params.id, req.session.userId, { estimator_id: req.body?.estimator_id, pm_id: req.body?.pm_id });
    notify.notifyCoQueued(r.co_id, actor?.name);
    return r;
  },
  async (req) => ({ action: 'co.approve_request', summary: `Approved CO request ${await v2db.coLabel(req.params.id)} — moved to Queue`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/unapprove-request', t(req => v2db.unapproveCoRequest(req.params.id),
  async (req) => ({ action: 'co.unapprove_request', summary: `Moved CO request ${await v2db.coLabel(req.params.id)} back out of the Queue`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/start', t(req => v2db.startCoRequest(req.params.id, req.body, req.session.userId),
  async (req) => ({ action: 'co.start', summary: `Started CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));

// ── Change orders ─────────────────────────────────────────────────────────────
router.post('/api/v2/change-orders/:id/submit',       t(req => v2db.submitCO(req.params.id, req.body, req.session.userId),
  async (req) => ({ action: 'co.submit', summary: `Submitted CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/approve',      t(async req => {
    const r = await v2db.approveCO(req.params.id, req.body, req.session.userId);
    notify.notifyCoDecided(req.params.id, 'approved', req.session.userId);
    return r;
  },
  async (req) => ({ action: 'co.approve', summary: `Approved CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/not-approved', t(async req => {
    const r = await v2db.notApproveCO(req.params.id, req.body, req.session.userId);
    notify.notifyCoDecided(req.params.id, 'not_approved', req.session.userId);
    return r;
  },
  async (req) => ({ action: 'co.not_approved', summary: `Marked CO ${await v2db.coLabel(req.params.id)} not approved`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/void',         t(req => v2db.voidCO(req.params.id, req.body, req.session.userId),
  async (req) => ({ action: 'co.void', summary: `Voided CO ${await v2db.coLabel(req.params.id)} — ${req.body.void_reason || 'no reason given'}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/reopen',       t(req => v2db.reopenCO(req.params.id, req.session.userId),
  async (req) => ({ action: 'co.reopen', summary: `Reopened CO ${await v2db.coLabel(req.params.id)}`, entity_type: 'change_order', entity_id: Number(req.params.id) })));
router.post('/api/v2/change-orders/:id/revise',       t(req => v2db.reviseCO(req.params.id, req.body),
  async (req, r) => ({ action: 'co.revise', summary: `Revised CO ${await v2db.coLabel(req.params.id)} → new CO ${await v2db.coLabel(r.co_id)}`, entity_type: 'change_order', entity_id: r.co_id })));
router.patch('/api/v2/bids/:id/due-date',             t(async req => {
    const r = await v2db.updateBidDueDate(req.params.id, req.body.due_date, await actorOf(req));
    notify.notifyDueDateChanged('bid', req.params.id, r.due_date_before, r.due_date, req.session.userId);
    return r;
  }));
router.patch('/api/v2/change-orders/:id/due-date',    t(async req => {
    const r = await v2db.updateCoDueDate(req.params.id, req.body.due_date, await actorOf(req));
    notify.notifyDueDateChanged('co', req.params.id, r.due_date_before, r.due_date, req.session.userId);
    return r;
  }));

// ── Gate 1-4 pilot (docs/GATES_1_4_IMPLEMENTATION_PLAN.md) — new bids only.
// Open to any logged-in user for the pilot (see plan §5 / the summary
// after this build): the Calendar's TeamMember.role doesn't yet model a
// PC role to gate this behind. Read-only for older bids with no task pack
// (returns []) — never an error, never a block.
router.get('/api/v2/bids/:id/gate-tasks', async (req, res) => {
  try { res.json(await v2db.getGateTasksForBid(req.params.id)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/api/v2/bids/:id/gate-tasks/:taskId/update', t(async req => v2db.addGateTaskUpdate(req.params.taskId, req.body, await actorOf(req)),
  async (req) => ({ action: 'gate_task.update', summary: `Updated Gate task #${req.params.taskId} on bid ${await v2db.bidLabel(req.params.id)}`, entity_type: 'bid', entity_id: Number(req.params.id) })));

module.exports = router;
