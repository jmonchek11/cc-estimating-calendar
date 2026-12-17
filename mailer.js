const nodemailer = require('nodemailer');

const APP_URL = 'https://lis-estimating-calendar.onrender.com';

let _transporter = null;
function getTransporter() {
  if (!_transporter) {
    _transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
    });
  }
  return _transporter;
}

// Every email this app sends was HTML-only — no text/plain part. A manually
// typed email always has both (Gmail generates the plain-text part for
// you); an HTML-only message is a well-known spam/phishing signal to most
// mail security gateways (GoDaddy/Microsoft included), and several can
// silently discard it AFTER accepting it during the SMTP handshake — no
// bounce, no visible quarantine entry, exactly the symptom that sent us
// looking here. Deriving a plain-text alternative from the HTML fixes this
// for every email template at once, in the one shared place they all funnel
// through, rather than touching each individual template.
function htmlToPlainText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)>/gi, '  ')
    .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Every category a person can individually opt out of, and the label shown
// for it in Settings — the one place this list needs to stay in sync with
// the toggles rendered there (public/v2.html renderSettings). Idea/issue
// submission-to-admin is deliberately NOT here: it always goes to one fixed
// admin inbox, not a roster of people who might want to turn it off.
const NOTIFICATION_CATEGORIES = {
  assigned: 'Bid/CO assignment',
  followup: 'Follow-up logged',
  awarded: 'Bid awarded (team-wide)',
  submitted: 'Bid submitted to my customer',
  permit: 'Permit updates & reminders',
  reminder: 'Reminders due',
  walkthrough: 'Jobsite walk-throughs',
  digest: 'Weekly digest',
  ideas: 'Idea/issue status updates',
  co_decided: 'Change order approved / not approved',
};

// Missing member, missing prefs object, or missing key all mean "send it" —
// opt-OUT, not opt-in, so accounts that predate this feature (or a lookup
// that failed) keep getting what they already got rather than silently
// going dark. Only an explicit `false` suppresses a category.
function wantsNotification(member, category) {
  return member?.notification_prefs?.[category] !== false;
}

async function sendMail({ to, subject, html }) {
  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    console.log('[email] skipped — no credentials configured');
    return;
  }
  const toArr = (Array.isArray(to) ? to : [to]).filter(Boolean);
  if (!toArr.length) return;
  try {
    await getTransporter().sendMail({
      from: `"LIS Estimating Calendar" <${process.env.EMAIL_USER}>`,
      to: toArr.join(', '),
      subject,
      html,
      text: htmlToPlainText(html),
    });
    console.log('[email] sent:', subject, '->', toArr.join(', '));
  } catch (e) {
    console.error('[email] FAILED:', subject, e.message);
  }
}

// ── Base template ─────────────────────────────────────────────────────────────
// The logo (same file as the login screen) is white-on-transparent, so it
// only reads against a dark ground — hence the navy header rather than a
// plain white one. accent-bar echoes the red/blue/star rule under the
// wordmark in that same logo, the one visual through-line tying the email
// back to the app itself.
function base(content) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;background:#e8ecf3;margin:0;padding:32px 16px}
  .wrap{max-width:600px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 1px 2px rgba(15,23,42,.04),0 12px 32px rgba(15,23,42,.10)}
  .hdr{background:#0f172a;padding:28px 28px 24px;text-align:center}
  .hdr img{width:180px;max-width:60%;height:auto;display:inline-block}
  .accent-bar{height:4px;line-height:4px;font-size:0;background:linear-gradient(90deg,#5b8bb0 0%,#5b8bb0 33%,#dc2626 33%,#dc2626 50%,#2c4a6e 50%,#2c4a6e 67%,#dc2626 67%,#dc2626 84%,#5b8bb0 84%,#5b8bb0 100%)}
  .bdy{padding:32px 28px 8px;color:#1e293b}
  .icon-row td{border:none;padding:0;vertical-align:middle}
  .icon-badge{width:38px;height:38px;border-radius:10px;display:block}
  h2{font-size:19px;margin:0;color:#0f172a;font-weight:800;letter-spacing:-.2px}
  p{margin:0 0 14px;font-size:14px;line-height:1.65;color:#475569}
  table{width:100%;border-collapse:collapse;margin:16px 0}
  th{text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#64748b;padding:7px 0;border-bottom:2px solid #eef1f6}
  td{padding:9px 0;font-size:14px;color:#1e293b;border-bottom:1px solid #eef1f6;vertical-align:top}
  td.lbl{font-size:11.5px;font-weight:700;text-transform:uppercase;letter-spacing:.4px;color:#94a3b8;width:112px;padding-right:12px}
  .btn-row-wrap{text-align:center;margin:22px 0 8px}
  .btn-row td{padding:0;border:none}
  .btn-row td.gap{width:10px}
  .btn{display:inline-block;background:#2563eb;color:#fff!important;padding:12px 22px;border-radius:9px;text-decoration:none;font-size:14px;font-weight:700;box-shadow:0 4px 10px rgba(37,99,235,.28)}
  .btn-outline{display:inline-block;background:#fff;color:#1e293b!important;padding:11px 20px;border-radius:9px;text-decoration:none;font-size:14px;font-weight:700;border:1.5px solid #dbe1ea}
  .pill{display:inline-block;padding:3px 10px;border-radius:99px;font-size:11.5px;font-weight:700}
  .pill-green{background:#dcfce7;color:#166534}
  .pill-red{background:#fee2e2;color:#991b1b}
  .pill-blue{background:#dbeafe;color:#1e40af}
  .pill-amber{background:#fef3c7;color:#92400e}
  .pill-gray{background:#f1f5f9;color:#475569}
  .ftr{background:#f8fafc;padding:18px 28px;border-top:1px solid #eef1f6;font-size:12px;color:#94a3b8;text-align:center}
  .ftr a{color:#2563eb;text-decoration:none;font-weight:600}
  .section{margin-bottom:26px}
  .section-title{font-size:12.5px;font-weight:800;text-transform:uppercase;letter-spacing:.5px;color:#64748b;margin-bottom:10px;padding-bottom:7px;border-bottom:1px solid #eef1f6}
  .bid-row{padding:11px 0;border-bottom:1px solid #f4f6f9}
  .bid-name{font-weight:700;font-size:14px;color:#0f172a}
  .bid-meta{font-size:12px;color:#64748b;margin-top:2px}
  .amount{font-weight:700;color:#166534}
  .overdue{color:#dc2626}
  @media(max-width:480px){.bdy{padding:24px 18px 4px}.hdr{padding:22px 18px 18px}}
</style></head><body>
<div class="wrap">
  <div class="hdr"><img src="${APP_URL}/logo.png" alt="Liberty Integrated Solutions — Estimating Calendar"></div>
  <div class="accent-bar">&nbsp;</div>
  <div class="bdy">${content}</div>
  <div class="ftr">
    <a href="${APP_URL}">Open App</a> &nbsp;·&nbsp; Estimating Calendar &nbsp;·&nbsp; libertyintegrated.com
  </div>
</div>
</body></html>`;
}

// Icon + heading, laid out as a table so Outlook's Word rendering engine
// (no flexbox support) still lines them up instead of stacking.
function iconHeading(iconUrl, text) {
  return `<table class="icon-row" role="presentation" cellpadding="0" cellspacing="0" style="margin-bottom:16px"><tr>
    <td style="width:38px"><img class="icon-badge" src="${iconUrl}" alt=""></td>
    <td style="padding-left:12px"><h2>${text}</h2></td>
  </tr></table>`;
}

// Two-up button row (primary action + an optional secondary one) — a
// centered table, so Outlook's Word rendering engine (no flexbox, and
// unreliable margin:auto on tables) still centers it; align="center" is
// the belt-and-suspenders attribute form Word actually honors.
function buttonRow(primary, secondary) {
  return `<div class="btn-row-wrap"><table class="btn-row" role="presentation" align="center" cellpadding="0" cellspacing="0"><tr>
    <td><a href="${primary.href}" class="btn">${primary.label}</a></td>
    ${secondary ? `<td class="gap">&nbsp;</td><td><a href="${secondary.href}" class="btn-outline">${secondary.label}</a></td>` : ''}
  </tr></table></div>`;
}

// Pure string/integer arithmetic on a "YYYY-MM-DD" + "HH:MM" pair — deliberately
// avoids the real Date object for this, since Date always resolves through
// SOME timezone (the server's, usually UTC on Render) and these values are
// meant to be taken as-is, wall-clock, in whatever timezone the recipient's
// own calendar is in. Only used to add a duration for the calendar link's
// end time, never to reinterpret the value in a different zone.
function addMinutesToDateTime(dateStr, timeStr, minutes) {
  const [h, m] = timeStr.split(':').map(Number);
  const totalMin = h * 60 + m + minutes;
  const dayOffset = Math.floor(totalMin / 1440);
  const remMin = ((totalMin % 1440) + 1440) % 1440;
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + dayOffset);
  return { date: d.toISOString().slice(0, 10), time: `${String(Math.floor(remMin / 60)).padStart(2, '0')}:${String(remMin % 60).padStart(2, '0')}` };
}

// "Add to Outlook" — Outlook Web's own compose-event deep link (no .ics
// attachment involved, which matters here: an attachment is one more thing
// a mail security gateway could flag, and we've already been burned once by
// this exact recipient's filtering). All-day when there's no specific time
// (a due date is just a date); a real 1-hour timed event when there is
// (a walk-through has an actual time on the clock).
function outlookCalendarLink({ subject, dateStr, timeStr, durationMinutes = 60, body }) {
  if (!dateStr) return null;
  const params = { path: '/calendar/action/compose', rru: 'addevent', subject: subject || 'Estimating Calendar', body: body || '' };
  if (timeStr) {
    const end = addMinutesToDateTime(dateStr, timeStr, durationMinutes);
    Object.assign(params, { startdt: `${dateStr}T${timeStr}:00`, enddt: `${end.date}T${end.time}:00` });
  } else {
    Object.assign(params, { allday: 'true', startdt: dateStr, enddt: addMinutesToDateTime(dateStr, '00:00', 24 * 60).date });
  }
  return `https://outlook.office.com/calendar/0/deeplink/compose?${new URLSearchParams(params).toString()}`;
}

// Every template that shows a single bid/CO ends with this — the primary
// "open it" action, plus an "Add to Outlook" button whenever there's a due
// date to attach (per-template callers no longer need to build the
// calendar link by hand).
function actionButtons(bid, primary) {
  const calLink = bid?.estimate_due_date ? outlookCalendarLink({
    subject: `Due: ${bid.project_name || bid.bid_number || 'Estimating Calendar'}`,
    dateStr: bid.estimate_due_date,
    body: [bid.bid_number ? `Bid #${bid.bid_number}` : null, bid.customer ? `Customer: ${bid.customer}` : null, primary.href].filter(Boolean).join('\n'),
  }) : null;
  return buttonRow(primary, calLink ? { href: calLink, label: '📅 Add Due Date to Outlook' } : null);
}

// A separate, always-optional row (not folded into actionButtons/buttonRow's
// primary+secondary pair) so it can be dropped into any template that has a
// bid/CO shape carrying folder_url, without disturbing each template's own
// primary action or "Add to Outlook" button.
function folderButtonHtml(bid) {
  if (!bid?.folder_url) return '';
  return buttonRow({ href: bid.folder_url, label: '📁 Open Project Folder' });
}

function fmtCurrency(n) {
  if (!n) return null;
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);
}

function fmtDate(d) {
  if (!d) return null;
  const [y, m, day] = d.split('-');
  return new Date(Number(y), Number(m) - 1, Number(day)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function fmtTime(t) {
  if (!t) return null;
  const [h, m] = t.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function stageName(s) {
  return { opportunity: 'Opportunity', active_bid: 'Active Bid', active_co: 'Change Order', submitted_co: 'CO Submitted', approved: 'Approved', not_approved: 'Not Approved', voided: 'Voided', follow_up: 'Follow-up', awarded: 'Awarded', not_awarded: 'Not Awarded', closed: 'Closed' }[s] || s;
}

function bidTable(bid) {
  const rows = [
    ['Bid Name',  bid.project_name],
    ['Bid #',     bid.bid_number],
    ['Project',   bid.project_entity_name || bid.project_name],
    ['Customer',  bid.customer],
    ['Stage',     bid.stage ? stageName(bid.stage) : null],
    ['Due Date',  bid.estimate_due_date ? fmtDate(bid.estimate_due_date) : null],
    ['Value',     bid.estimate_amount ? fmtCurrency(bid.estimate_amount) : null],
  ].filter(([, v]) => v);

  return `<table>${rows.map(([l, v]) => `<tr><td class="lbl">${l}</td><td>${v}</td></tr>`).join('')}</table>`;
}

// ── Email builders ─────────────────────────────────────────────────────────────

function emailAssigned(bid, recipientName, actorName, role, scope) {
  const roleText = role === 'salesperson' ? 'the salesperson' : role === 'pm' ? 'the PM' : role === 'sub_estimator' ? 'a sub-estimator' : 'an estimator';
  // Deep-links straight to the bid's flyout when the caller's shape includes
  // ids (v2's bidEmailShape does); older/v1-shaped bid objects just don't
  // have these fields and fall back to the bare app URL.
  const hasDeepLink = bid.project_id && bid.bid_id;
  const link = hasDeepLink ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  return {
    subject: `You've been added to a bid — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'New Bid Assignment')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> has added you as ${roleText} on a bid${role === 'sub_estimator' && scope ? ` — scope: <strong>${scope}</strong>` : ''}.</p>
      ${bidTable(bid)}
      ${actionButtons(bid, { href: link, label: hasDeepLink ? 'Open Bid' : 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

function emailActionItem(bid, item, recipientName, actorName, kind, assigneeName, commentText) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const hasBid = !!bid.bid_id;
  const link = bid.project_id && bid.bid_id ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const done = kind === 'done';
  const fyi = kind === 'assigned_fyi';
  const cmt = kind === 'comment';
  const esc2 = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  if (cmt) return {
    subject: `New comment on action item — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'New Comment')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> commented on an action item:</p>
      <p style="font-size:15px;font-weight:700;margin:10px 0">${item.title}</p>
      <p style="margin:10px 0;padding:10px 12px;background:#f1f5f9;border-radius:8px">${esc2(commentText)}</p>
      ${hasBid ? bidTable(bid) : ''}
      ${hasBid ? actionButtons(bid, { href: link, label: 'Open Bid' }) : buttonRow({ href: `${APP_URL}/#action-items`, label: 'Open Action Items' })}
    `),
  };
  return {
    subject: done ? `Action item completed — ${label}` : fyi ? `Action item assigned on your bid — ${label}` : `New action item for you — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, done ? 'Action Item Completed' : fyi ? 'Action Item Assigned' : 'New Action Item')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> ${done ? 'marked an action item complete on your bid' : fyi ? `assigned ${assigneeName || 'a team member'} an action item on your bid` : (hasBid ? 'gave you an action item on a bid' : 'gave you an action item')}:</p>
      <p style="font-size:15px;font-weight:700;margin:10px 0">${item.title}${!done && item.due_date ? ` <span style="font-weight:400;color:#64748b">— due ${fmtDate(item.due_date)}</span>` : ''}</p>
      ${hasBid ? bidTable(bid) : ''}
      ${hasBid ? actionButtons(bid, { href: link, label: 'Open Bid' }) : buttonRow({ href: `${APP_URL}/#action-items`, label: 'Open Action Items' })}
    `),
  };
}

function emailRevisionRequest(bid, rr, recipientName, actorName, requesterName, kind) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const link = bid.project_id && bid.bid_id ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const esc2 = (t) => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
  const head = kind === 'approved' ? 'Bid Revision Approved' : kind === 'declined' ? 'Bid Revision Declined' : 'Bid Revision Requested';
  const intro = kind === 'approved' ? `<strong>${actorName}</strong> approved a revision of this bid — it is back in Active Bids with a new due date of <strong>${fmtDate(rr.due_date)}</strong>, under the original estimator, PM and salesperson.`
    : kind === 'declined' ? `<strong>${actorName}</strong> declined your request to revise this bid.`
    : `<strong>${requesterName}</strong> asked to revise this already-submitted bid — new due date <strong>${fmtDate(rr.due_date)}</strong>. It needs approval in the Opportunities page.`;
  return {
    subject: `${head} — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, head)}
      <p>Hi <strong>${recipientName}</strong>, ${intro}</p>
      <p style="margin:10px 0;padding:10px 12px;background:#f1f5f9;border-radius:8px"><strong>Reason for repricing:</strong><br>${esc2(rr.reason)}</p>
      ${bidTable(bid)}
      ${actionButtons(bid, { href: kind === 'requested' ? `${APP_URL}/#opportunities` : link, label: kind === 'requested' ? 'Review Request' : 'Open Bid' })}
    `),
  };
}

function emailFaQuote(bid, q, recipientName, actorName, kind) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const link = bid.project_id && bid.bid_id ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const money = (n) => n == null ? '—' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const quoted = kind === 'quoted';
  const row = (l, v) => `<tr><td style="padding:4px 14px 4px 0;color:#64748b">${l}</td><td style="padding:4px 0;font-weight:600;text-align:right">${v}</td></tr>`;
  return {
    subject: quoted ? `Potter quote ready — ${label}` : `Potter fire alarm quote requested — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, quoted ? 'Potter Quote Ready' : 'Potter Quote Requested')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> ${quoted ? 'entered the Potter fire alarm quote for this bid' : 'asked you for a Potter fire alarm quote on this bid'}${!quoted && q.due_date ? ` — needed by <strong>${fmtDate(q.due_date)}</strong>` : ''}.</p>
      ${quoted ? `<table style="margin:10px 0;font-size:14px;border-collapse:collapse">${row('Equipment', money(q.equipment_cost))}${row('Engineering', money(q.engineering_cost))}${row(`Tech time${q.tech_hours ? ' (' + q.tech_hours + ' hr)' : ''}`, money(q.tech_cost))}
        <tr><td style="padding:8px 14px 0 0;border-top:1px solid #e2e8f0;font-weight:700">Total</td><td style="padding:8px 0 0;border-top:1px solid #e2e8f0;font-weight:800;text-align:right">${money(q.total)}</td></tr></table>
        ${q.quote_number ? `<p style="margin:4px 0;color:#64748b">Quote #: ${q.quote_number}${q.valid_until ? ' · valid until ' + fmtDate(q.valid_until) : ''}</p>` : ''}${q.notes ? `<p style="margin:8px 0;padding:10px 12px;background:#f1f5f9;border-radius:6px">${q.notes}</p>` : ''}`
        : (q.request_notes ? `<p style="margin:8px 0;padding:10px 12px;background:#f1f5f9;border-radius:6px">${q.request_notes}</p>` : '')}
      ${bidTable(bid)}
      ${actionButtons(bid, { href: link, label: 'Open Bid' })}
    `),
  };
}

function emailDueDateChanged(bid, oldDate, newDate, recipientName, actorName, kind) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const noun = kind === 'co' ? 'change order' : 'bid';
  const change = !oldDate ? `set to <strong>${fmtDate(newDate)}</strong>`
    : !newDate ? `removed (was <strong>${fmtDate(oldDate)}</strong>)`
    : `changed from <strong>${fmtDate(oldDate)}</strong> to <strong>${fmtDate(newDate)}</strong>`;
  return {
    subject: `📅 Due date changed — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-reminder.png`, 'Due Date Changed')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> ${change} the due date on this ${noun}.</p>
      ${bidTable(bid)}
      ${actionButtons(bid, { href: APP_URL, label: 'Open App' })}
    `),
  };
}

function emailFollowup(bid, note, nextDate, loggedByName) {
  return {
    subject: `Follow-up logged — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-followup.png`, 'Follow-up Logged')}
      <p><strong>${loggedByName}</strong> logged a follow-up on a bid you're involved with.</p>
      ${bidTable(bid)}
      ${note ? `<div style="margin:14px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid #cbd5e1;border-radius:4px;font-size:14px;color:#475569;font-style:italic">"${note}"</div>` : ''}
      ${nextDate ? `<p style="margin-top:12px">Next follow-up scheduled: <strong>${fmtDate(nextDate)}</strong></p>` : ''}
      ${actionButtons(bid, { href: APP_URL, label: 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

// Tells a salesperson that a number just went out to a customer they own
// (2026-10, per Carrie) — `lines` is [{ customer, amount, date }], one per
// submission assigned to them in this batch.
function emailBidSubmitted(bid, recipientName, actorName, lines) {
  const hasDeepLink = bid.project_id && bid.bid_id;
  const link = hasDeepLink ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const rows = lines.map(l => `<li><strong>${l.customer}</strong>${l.amount ? ` — ${fmtCurrency(l.amount)}` : ''}${l.date ? ` (submitted ${fmtDate(l.date)})` : ''}</li>`).join('');
  return {
    subject: `Bid submitted — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'Bid Submitted')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> submitted a bid to ${lines.length === 1 ? 'a customer' : 'customers'} you're the salesperson for:</p>
      <ul style="margin:10px 0 14px;padding-left:20px;font-size:14px;color:#334155">${rows}</ul>
      ${bidTable(bid)}
      ${actionButtons(bid, { href: link, label: hasDeepLink ? 'Open Bid' : 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

// ── Permit emails (2026-10) ──────────────────────────────────────────────────
function emailPermitUpdate(p, recipientName, actorName, text) {
  const link = p.project_id ? `${APP_URL}/#project/${p.project_id}` : `${APP_URL}/#permits`;
  const label = [p.job_number, p.job_name].filter(Boolean).join(' — ') || 'a job';
  return {
    subject: `Permit update — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'Permit Update')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> updated the permit on a job you're the PM for:</p>
      <div style="margin:14px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid #2563eb;border-radius:4px;font-size:15px;color:#0f172a"><strong>${label}</strong><br>${text}${p.permit_number ? `<br><span style="color:#64748b;font-size:13px">Permit # ${p.permit_number}</span>` : ''}</div>
      ${buttonRow({ href: link, label: p.project_id ? 'Open Job' : 'Open Permits' }, { href: `${APP_URL}/#permits`, label: 'All Permits' })}
    `),
  };
}
function emailPermitRequired(job, recipientName, actorName) {
  const label = [job.job_number, job.project_name].filter(Boolean).join(' — ') || 'a job';
  const yn = v => v === true ? 'Yes' : v === false ? 'No' : 'TBD';
  return {
    subject: `Permit required — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'New Permit Required')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> marked <strong>${label}</strong> as needing a permit.</p>
      <div style="margin:14px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid #d97706;border-radius:4px;font-size:14px;color:#334155;line-height:1.7">
        Rough-in permit: <strong>${yn(job.needs_rough_in_permit)}</strong> &nbsp;·&nbsp; Accelerated: <strong>${yn(job.needs_accelerated_permit)}</strong><br>
        Fire alarm drawings: <strong>${yn(job.needs_fire_alarm_drawings)}</strong> &nbsp;·&nbsp; EZ permit: <strong>${yn(job.ez_permit_eligible)}</strong>
      </div>
      ${buttonRow({ href: `${APP_URL}/#permits`, label: 'Open Permits' }, { href: `${APP_URL}/#project/${job.project_id}`, label: 'Open Job' })}
    `),
  };
}
function emailPermitNudge(list, recipientName) {
  const rows = list.map(p => `<li><strong>${[p.job_number, p.job_name].filter(Boolean).join(' — ') || 'Unnamed'}</strong>${p.permit_number ? ` (${p.permit_number})` : ''} — filed ${fmtDate(p.date_filed)}, <strong>${p.days_open} days</strong>${p.status === 'corrections' ? ' · corrections needed' : ''}</li>`).join('');
  return {
    subject: `Permits waiting over 3 weeks (${list.length})`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-reminder.png`, 'Permits Waiting on L&I')}
      <p>Hi <strong>${recipientName}</strong>, ${list.length === 1 ? 'this permit has' : 'these permits have'} been filed for over 3 weeks without being approved — time to follow up with L&I:</p>
      <ul style="margin:10px 0 14px;padding-left:20px;font-size:14px;color:#334155;line-height:1.7">${rows}</ul>
      ${buttonRow({ href: `${APP_URL}/#permits`, label: 'Open Permits' })}
    `),
  };
}

function emailAwarded(bid, actorName) {
  const amtStr = fmtCurrency(bid.estimate_amount);
  return {
    subject: `🎉 Bid Awarded — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-awarded.png`, 'Bid Awarded!')}
      <p><strong>${actorName}</strong> marked a bid as awarded${amtStr ? ` for <strong>${amtStr}</strong>` : ''}.</p>
      ${bidTable(bid)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

// Role-gated award notice — sent to whoever the Liberty Hub directory has
// tagged with a given role (accounting for certified payroll, purchasing
// for tax exempt) the moment a bid is awarded, so that team finds out about
// a project needing their attention as soon as it's won rather than
// whenever someone remembers to loop them in. `reasonLabel` is the flag
// that triggered it ("Certified Payroll" / "Tax Exempt"); `recipientName`
// comes from the Hub directory, not TeamMember, since these people may not
// have an Estimating Calendar login at all.
function emailRoleAwardNotice(bid, actorName, reasonLabel, recipientName) {
  const amtStr = fmtCurrency(bid.estimate_amount);
  return {
    subject: `⚠️ ${reasonLabel} Job Awarded — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-awarded.png`, `${reasonLabel} Job Awarded`)}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> just marked a bid flagged <strong>${reasonLabel}</strong> as awarded${amtStr ? ` for <strong>${amtStr}</strong>` : ''} — heads up for whenever this project needs your attention.</p>
      ${bidTable(bid)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

// Sent to whoever Settings has configured as the Queue notification
// recipient (e.g. Carrie) the moment an opportunity is approved to move
// forward, so setup can start — bid #, folder, estimator assignment, etc.
// haven't happened yet at this point, this is just the "yes, bid it" signal.
function emailOpportunityClosed(bid, actorName, closeReason) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  return {
    subject: `✗ Opportunity Declined — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'Opportunity Closed — No Bid')}
      <p>The opportunity you added has been marked <strong>No Bid</strong> by <strong>${actorName}</strong>.</p>
      ${bidTable(bid)}
      ${closeReason ? `<div style="margin:14px 0;padding:12px 16px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:14px;color:#7f1d1d"><strong>Reason:</strong> ${closeReason}</div>` : ''}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

function emailNewOpportunity(bid, actorName) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  return {
    subject: `💡 New Bid Opportunity — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'New Bid Opportunity')}
      <p><strong>${actorName}</strong> just added a new bid opportunity — a heads-up so there's time to review before the 8am meeting.</p>
      ${bidTable(bid)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

function emailCoQueued(co, actorName) {
  return {
    subject: `🔧 Change Order Ready for Setup — ${co.project_name || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'CO Approved — Queue')}
      <p><strong>${actorName}</strong> just approved this change order to move forward — it's in the Queue and ready for setup.</p>
      ${bidTable(co)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

// Estimator + PM hear when a submitted CO comes back approved or not approved.
function emailCoDecided(co, recipientName, actorName, outcome, notes) {
  const ok = outcome === 'approved';
  const label = co.project_name || 'Unnamed';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return {
    subject: `${ok ? '✅ Change Order Approved' : '❌ Change Order Not Approved'} — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-${ok ? 'awarded' : 'active-bids'}.png`, ok ? 'Change Order Approved' : 'Change Order Not Approved')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> marked this change order <strong>${ok ? 'approved' : 'not approved'}</strong>.</p>
      ${!ok && notes ? `<p><strong>Notes:</strong> ${esc(notes)}</p>` : ''}
      ${bidTable(co)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

function emailApprovedToBid(bid, actorName) {
  return {
    subject: `📋 Ready for Setup — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'Approved to Bid')}
      <p><strong>${actorName}</strong> just approved this opportunity to move forward — it's in the Queue and ready for bid setup.</p>
      ${bidTable(bid)}
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

// Fires once, right when the opportunity owner's bid is approved into the
// Queue — a nudge to go find and forward the actual bid invite/RFQ email
// (or any other paperwork the customer sent) to PC/estimating, since that
// often only lives in the owner's own inbox and setup can't start without it.
function emailForwardBidInvite(bid, recipientName, actorName) {
  const hasDeepLink = bid.project_id && bid.bid_id;
  const link = hasDeepLink ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  return {
    subject: `📋 Forward the bid invite — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-active-bids.png`, 'Approved to Bid')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> just approved your opportunity to move forward — it's in the Queue and ready for bid setup.</p>
      <p>If you haven't already, please forward the bid invite/RFQ email (or any other paperwork the customer sent) to the PC/estimating email so setup can begin.</p>
      ${bidTable(bid)}
      ${actionButtons(bid, { href: link, label: hasDeepLink ? 'Open Bid' : 'Open App' })}
    `),
  };
}

function emailReminder(bid, reminder, recipientName) {
  return {
    subject: `⏰ Reminder — ${bid.project_name || bid.bid_number || 'Unnamed'}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-reminder.png`, 'Bid Reminder')}
      <p>Hi <strong>${recipientName}</strong>, you have a reminder due today.</p>
      ${bidTable(bid)}
      ${reminder.note ? `<div style="margin:14px 0;padding:12px 16px;background:#fffbeb;border-left:3px solid #f59e0b;border-radius:4px;font-size:14px;color:#78350f">${reminder.note}</div>` : ''}
      ${actionButtons(bid, { href: APP_URL, label: 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

function walkthroughContactLine(contact) {
  if (!contact?.name && !contact?.phone) return '';
  return `<div style="margin:14px 0;padding:12px 16px;background:#ecfeff;border-left:3px solid #0891b2;border-radius:4px;font-size:14px;color:#0e7490">
    <strong>Site contact:</strong> ${contact.name || '—'}${contact.phone ? ` · ${contact.phone}` : ''}
  </div>`;
}

// Fires once, right when a walk-through date/time is set or rescheduled.
function emailWalkthroughSet(bid, walkthroughDate, walkthroughTime, recipientName, actorName, contact) {
  const hasDeepLink = bid.project_id && bid.bid_id;
  const link = hasDeepLink ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const whenStr = fmtDate(walkthroughDate) + (walkthroughTime ? ` at ${fmtTime(walkthroughTime)}` : '');
  const calLink = outlookCalendarLink({
    subject: `Jobsite Walk-through: ${label}`,
    dateStr: walkthroughDate, timeStr: walkthroughTime,
    body: [bid.bid_number ? `Bid #${bid.bid_number}` : null, bid.customer ? `Customer: ${bid.customer}` : null, contact?.name ? `Site contact: ${contact.name}${contact.phone ? ' (' + contact.phone + ')' : ''}` : null, link].filter(Boolean).join('\n'),
  });
  return {
    subject: `🚶 Jobsite Walk-through Scheduled — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-walkthrough.png`, 'Jobsite Walk-through Scheduled')}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> scheduled a jobsite walk-through for this bid — <strong>${whenStr}</strong>.</p>
      ${bidTable(bid)}
      ${walkthroughContactLine(contact)}
      ${buttonRow({ href: link, label: hasDeepLink ? 'Open Bid' : 'Open App' }, calLink ? { href: calLink, label: '📅 Add Walk-through to Outlook' } : null)}
      ${folderButtonHtml(bid)}
    `),
  };
}

// Fires once per person, right when they're added as an assigned attendee
// on a walk-through — separate from emailWalkthroughSet (which goes to the
// whole bid team on schedule/reschedule) since this is a personal "you're
// on this one" ping with an RSVP action attached. The two buttons are
// plain GET links (no login, no JS) so they work by just being clicked
// from the email — the token in the URL is itself the auth, scoped to
// this one person's answer on this one walk-through (see
// setWalkthroughRsvp() in v2/db.js).
function emailWalkthroughAssigned(bid, walkthroughDate, walkthroughTime, recipientName, actorName, contact, rsvpToken) {
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const whenStr = fmtDate(walkthroughDate) + (walkthroughTime ? ` at ${fmtTime(walkthroughTime)}` : '');
  const attendUrl = `${APP_URL}/api/v2/walkthrough-rsvp/${rsvpToken}/attending`;
  const notAttendUrl = `${APP_URL}/api/v2/walkthrough-rsvp/${rsvpToken}/not_attending`;
  const calLink = outlookCalendarLink({
    subject: `Jobsite Walk-through: ${label}`,
    dateStr: walkthroughDate, timeStr: walkthroughTime,
    body: [bid.bid_number ? `Bid #${bid.bid_number}` : null, bid.customer ? `Customer: ${bid.customer}` : null, contact?.name ? `Site contact: ${contact.name}${contact.phone ? ' (' + contact.phone + ')' : ''}` : null].filter(Boolean).join('\n'),
  });
  return {
    subject: `🚶 You're assigned to a walk-through — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-walkthrough.png`, "You're Assigned to a Walk-through")}
      <p>Hi <strong>${recipientName}</strong>, <strong>${actorName}</strong> assigned you to attend a jobsite walk-through — <strong>${whenStr}</strong>.</p>
      ${bidTable(bid)}
      ${walkthroughContactLine(contact)}
      <p style="margin:18px 0 6px;font-weight:600">Will you be there?</p>
      ${buttonRow({ href: attendUrl, label: '✅ Will Attend' }, { href: notAttendUrl, label: '❌ Will Not Attend' })}
      ${calLink ? buttonRow({ href: calLink, label: '📅 Add Walk-through to Outlook' }) : ''}
      ${folderButtonHtml(bid)}
    `),
  };
}

// Fires ~24 hours before, via the hourly cron in server.js.
function emailWalkthroughReminder(bid, walkthroughDate, walkthroughTime, recipientName, contact) {
  const hasDeepLink = bid.project_id && bid.bid_id;
  const link = hasDeepLink ? `${APP_URL}/#project/${bid.project_id}/bid/${bid.bid_id}` : APP_URL;
  const label = bid.project_name || bid.bid_number || 'Unnamed';
  const whenStr = walkthroughTime ? `tomorrow at ${fmtTime(walkthroughTime)}` : 'tomorrow';
  return {
    subject: `🚶 Walk-through Tomorrow — ${label}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-walkthrough.png`, 'Walk-through Tomorrow')}
      <p>Hi <strong>${recipientName}</strong>, reminder — the jobsite walk-through for this bid is <strong>${whenStr}</strong>.</p>
      ${bidTable(bid)}
      ${walkthroughContactLine(contact)}
      ${buttonRow({ href: link, label: hasDeepLink ? 'Open Bid' : 'Open App' })}
      ${folderButtonHtml(bid)}
    `),
  };
}

function emailDigest(digest, personal, recipientName) {
  const today = new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

  // Pipeline snapshot — counts only for opportunities/active bids/active COs
  // (nothing's been priced/committed yet); $ values only make sense once
  // something's actually been submitted, shown as both a 30-day window and
  // year-to-date.
  const ps = digest.pipelineSnapshot || {};
  const pipelineRows = `
    <tr><td>Opportunities</td><td style="text-align:center;font-weight:700">${ps.opportunities || 0}</td><td></td></tr>
    <tr><td>Active Bids</td><td style="text-align:center;font-weight:700">${ps.activeBids || 0}</td><td></td></tr>
    <tr><td>Active Change Orders</td><td style="text-align:center;font-weight:700">${ps.activeCos || 0}</td><td></td></tr>
    <tr><td>Submitted Bids — 30d</td><td style="text-align:center;font-weight:700">${ps.submittedBids?.last30?.count || 0}</td><td style="text-align:right;color:#166534">${fmtCurrency(ps.submittedBids?.last30?.value) || '—'}</td></tr>
    <tr><td>Submitted Bids — YTD</td><td style="text-align:center;font-weight:700">${ps.submittedBids?.ytd?.count || 0}</td><td style="text-align:right;color:#166534">${fmtCurrency(ps.submittedBids?.ytd?.value) || '—'}</td></tr>
    <tr><td>Submitted COs — 30d</td><td style="text-align:center;font-weight:700">${ps.submittedCos?.last30?.count || 0}</td><td style="text-align:right;color:#166534">${fmtCurrency(ps.submittedCos?.last30?.value) || '—'}</td></tr>
    <tr><td>Submitted COs — YTD</td><td style="text-align:center;font-weight:700">${ps.submittedCos?.ytd?.count || 0}</td><td style="text-align:right;color:#166534">${fmtCurrency(ps.submittedCos?.ytd?.value) || '—'}</td></tr>`;

  function bidListRows(bids, showAmt = false) {
    if (!bids || !bids.length) return `<p style="color:#94a3b8;font-size:13px;margin:6px 0">None this week</p>`;
    return bids.slice(0, 10).map(b => `
      <div class="bid-row">
        <div class="bid-name">${b.project_name || '—'}${b.bid_number ? ` <span style="color:#94a3b8;font-weight:400">#${b.bid_number}</span>` : ''}</div>
        <div class="bid-meta">
          ${b.customer || ''}${b.customer && (b.estimator_initials || b.salesperson_initials) ? ' · ' : ''}
          ${b.estimator_initials ? `Est: ${b.estimator_initials}` : ''}
          ${b.salesperson_initials ? ` Sales: ${b.salesperson_initials}` : ''}
          ${showAmt && b.estimate_amount ? ` · <span class="amount">${fmtCurrency(b.estimate_amount)}</span>` : ''}
        </div>
      </div>`).join('');
  }

  function dueDateRows(bids) {
    if (!bids || !bids.length) return `<p style="color:#94a3b8;font-size:13px;margin:6px 0">None upcoming</p>`;
    return bids.slice(0, 10).map(b => `
      <div class="bid-row">
        <div class="bid-name">${b.project_name || '—'}${b.bid_number ? ` <span style="color:#94a3b8;font-weight:400">#${b.bid_number}</span>` : ''}</div>
        <div class="bid-meta">
          Due <strong>${fmtDate(b.estimate_due_date)}</strong>
          ${b.estimator_initials ? ` · Est: ${b.estimator_initials}` : ''}
        </div>
      </div>`).join('');
  }

  function overdueRows(bids) {
    if (!bids || !bids.length) return `<p style="color:#166534;font-size:13px;font-weight:600;margin:6px 0">✅ No overdue follow-ups — great work!</p>`;
    return bids.slice(0, 10).map(b => `
      <div class="bid-row">
        <div class="bid-name">${b.project_name || '—'}${b.bid_number ? ` <span style="color:#94a3b8;font-weight:400">#${b.bid_number}</span>` : ''}</div>
        <div class="bid-meta">
          <span class="overdue">Follow-up due ${fmtDate(b.next_followup_date)}</span>
          ${b.salesperson_initials ? ` · Sales: ${b.salesperson_initials}` : ''}
          ${b.estimator_initials ? ` · Est: ${b.estimator_initials}` : ''}
        </div>
      </div>`).join('');
  }

  // Personal section — "what's on my plate" — goes first, above the
  // company-wide numbers, so the reader's own week is the first thing they
  // see Monday morning. Only rendered when a per-person digest was passed in
  // (the admin's on-demand "send test digest" can still call this without
  // one for a quick company-wide preview).
  const personalSection = personal ? `
      <div class="section" style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:14px 16px;margin-bottom:20px">
        <div class="section-title" style="margin-top:0">👋 Your Week${recipientName ? `, ${recipientName.split(' ')[0]}` : ''}</div>

        <div style="font-weight:700;font-size:13px;margin:10px 0 2px">Active Bids (${(personal.activeBids || []).length})</div>
        ${bidListRows(personal.activeBids, true)}

        <div style="font-weight:700;font-size:13px;margin:10px 0 2px">Your Upcoming Due Dates</div>
        ${dueDateRows(personal.upcomingDueDates)}

        <div style="font-weight:700;font-size:13px;margin:10px 0 2px">Recently Submitted (last 2 weeks)</div>
        ${bidListRows(personal.recentlySubmitted, true)}

        ${(personal.awardedThisWeek || []).length ? `
        <div style="font-weight:700;font-size:13px;margin:10px 0 2px">🎉 You Won This Week</div>
        ${bidListRows(personal.awardedThisWeek, true)}` : ''}

        <div style="font-weight:700;font-size:13px;margin:10px 0 2px">Your Overdue Follow-ups</div>
        ${overdueRows(personal.overdueFollowups)}
      </div>` : '';

  return {
    subject: `📊 Weekly Estimating Digest — ${today}`,
    html: base(`
      ${iconHeading(`${APP_URL}/icon-digest.png`, 'Weekly Digest')}
      <p style="color:#64748b">${today}</p>

      ${personalSection}

      ${personal ? '<p style="color:#64748b;font-weight:700;font-size:13px;margin:22px 0 4px">Company-Wide</p>' : ''}
      <div class="section">
        <div class="section-title">Pipeline Snapshot</div>
        <table>
          <thead><tr><th>Stage</th><th style="text-align:center">Count</th><th style="text-align:right">Value</th></tr></thead>
          <tbody>${pipelineRows}</tbody>
        </table>
      </div>

      ${(digest.awardedThisWeek || []).length ? `
      <div class="section">
        <div class="section-title">🎉 Awarded This Week</div>
        ${bidListRows(digest.awardedThisWeek, true)}
      </div>` : ''}

      <div class="section">
        <div class="section-title">📅 Upcoming Due Dates</div>
        ${dueDateRows(digest.upcomingDueDates)}
      </div>

      ${(digest.newOpportunities || []).length ? `
      <div class="section">
        <div class="section-title">🆕 New Opportunities This Week (${digest.newOpportunities.length})</div>
        ${bidListRows(digest.newOpportunities)}
      </div>` : ''}

      ${(digest.newActiveBids || []).length ? `
      <div class="section">
        <div class="section-title">🆕 New Active Bids This Week (${digest.newActiveBids.length})</div>
        ${bidListRows(digest.newActiveBids)}
      </div>` : ''}

      ${(digest.newActiveCos || []).length ? `
      <div class="section">
        <div class="section-title">🆕 New Change Orders This Week (${digest.newActiveCos.length})</div>
        ${bidListRows(digest.newActiveCos)}
      </div>` : ''}

      <div class="section">
        <div class="section-title">⚠️ Overdue Follow-ups</div>
        ${overdueRows(digest.overdueFollowups)}
      </div>

      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

const IDEA_STATUS_LABEL = { new: 'New', reviewed: 'Reviewed', done: 'Done', wontfix: "Won't Fix" };
const IDEA_TYPE_ICON = t => t === 'issue' ? '🐛 Bug/Issue' : '💡 Idea/Enhancement';
const ideaIconUrl = t => `${APP_URL}/${t === 'issue' ? 'icon-issue' : 'icon-idea'}.png`;

function emailIdeaSubmitted(idea, submitterName) {
  return {
    subject: `${idea.type === 'issue' ? '🐛' : '💡'} New ${idea.type === 'issue' ? 'bug report' : 'idea'} — ${idea.title}`,
    html: base(`
      ${iconHeading(ideaIconUrl(idea.type), IDEA_TYPE_ICON(idea.type))}
      <p><strong>${submitterName || 'Someone'}</strong> just submitted a new ${idea.type === 'issue' ? 'bug report' : 'idea'}${idea.approved_by_name ? `, approved by <strong>${idea.approved_by_name}</strong>` : ''}.</p>
      <table>
        <tr><td class="lbl">Title</td><td><strong>${idea.title}</strong></td></tr>
        ${idea.body ? `<tr><td class="lbl">Details</td><td>${idea.body}</td></tr>` : ''}
        ${idea.page ? `<tr><td class="lbl">Page</td><td>${idea.page}</td></tr>` : ''}
        ${idea.approved_by_name ? `<tr><td class="lbl">Approved by</td><td>${idea.approved_by_name}</td></tr>` : ''}
      </table>
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

function emailIdeaNeedsApproval(idea, submitterName) {
  return {
    subject: `⏳ Needs approval: ${idea.type === 'issue' ? 'bug report' : 'idea'} — ${idea.title}`,
    html: base(`
      ${iconHeading(ideaIconUrl(idea.type), IDEA_TYPE_ICON(idea.type))}
      <p><strong>${submitterName || 'Someone'}</strong> submitted a new ${idea.type === 'issue' ? 'bug report' : 'idea'} that needs approval before it's posted to the board.</p>
      <table>
        <tr><td class="lbl">Title</td><td><strong>${idea.title}</strong></td></tr>
        ${idea.body ? `<tr><td class="lbl">Details</td><td>${idea.body}</td></tr>` : ''}
        ${idea.page ? `<tr><td class="lbl">Page</td><td>${idea.page}</td></tr>` : ''}
      </table>
      ${buttonRow({ href: APP_URL, label: 'Review & Approve' })}
    `),
  };
}

function emailIdeaStatusChanged(idea, newStatus) {
  const label = IDEA_STATUS_LABEL[newStatus] || newStatus;
  const pillClass = newStatus === 'done' ? 'pill-green' : newStatus === 'wontfix' ? 'pill-gray' : 'pill-blue';
  return {
    subject: `${IDEA_TYPE_ICON(idea.type).split(' ')[0]} Your ${idea.type === 'issue' ? 'bug report' : 'idea'} was marked "${label}" — ${idea.title}`,
    html: base(`
      ${iconHeading(ideaIconUrl(idea.type), `Update on your ${idea.type === 'issue' ? 'bug report' : 'idea'}`)}
      <p><strong>${idea.title}</strong> is now <span class="pill ${pillClass}">${label}</span>.</p>
      ${buttonRow({ href: APP_URL, label: 'Open App' })}
    `),
  };
}

module.exports = { sendMail, emailRevisionRequest, emailFaQuote, emailOpportunityClosed, emailNewOpportunity, emailCoQueued, emailCoDecided, emailActionItem, emailAssigned, emailFollowup, emailBidSubmitted, emailPermitUpdate, emailPermitRequired, emailPermitNudge, emailAwarded, emailRoleAwardNotice, emailApprovedToBid, emailForwardBidInvite, emailDueDateChanged, emailReminder, emailWalkthroughSet, emailWalkthroughAssigned, emailWalkthroughReminder, emailDigest, emailIdeaSubmitted, emailIdeaNeedsApproval, emailIdeaStatusChanged, wantsNotification, NOTIFICATION_CATEGORIES };
